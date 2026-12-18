-- 2026-12-10 배차관리자 여러 명 · 담당업체 · 긴급건
-- * profiles.master: 총관리자(true) / 배차관리자(false). 기존 관리자 계정은 모두 총관리자로 둔다.
-- * profiles.companies: 배차관리자가 직접 고른 담당업체(고객사명 배열). 화면 필터용이며 권한 범위는 바꾸지 않는다.
-- * orders.urgent: 배차신청 시 긴급건 체크.
begin;
alter table dispatch_private.orders add column urgent boolean not null default false;
alter table dispatch_private.profiles add column master boolean not null default false;
alter table dispatch_private.profiles add column companies jsonb not null default '[]'
  check(jsonb_typeof(companies)='array' and jsonb_array_length(companies)<=500);
update dispatch_private.profiles set master=true where role='admin';

create or replace function public.dispatch_save_orders(batch jsonb) returns void language plpgsql security definer
set search_path = '' as $$
declare
  who dispatch_private.profiles%rowtype;
  item jsonb; patch jsonb; k text; order_id uuid; expected integer; tenant text;
  old_row dispatch_private.orders%rowtype; updated dispatch_private.orders%rowtype;
  before_data jsonb; after_data jsonb; changes jsonb; id_count integer;
  amount bigint; cfg dispatch_private.company_settings%rowtype; incoming_origin text;
  allowed text[] := array['pickupAt','origin','destination','tonnage','cargo','notes','pickupMode','arrivalMode','arrivalTime','palletCount','arrivalDate','distanceKm','urgent'];
begin
  select * into who from dispatch_private.profiles where id = auth.uid() and active for share;
  if not found then raise exception using errcode='PT401', message='로그인이 필요합니다.'; end if;
  if who.role = 'admin' then allowed := allowed || array['status','vehicle','driver','phone','bill','pay','billSource']; end if;
  if jsonb_typeof(batch) is distinct from 'array' or jsonb_array_length(batch) not between 1 and 200 then
    raise exception using errcode='PT400', message='한 번에 1~200건을 저장할 수 있습니다.';
  end if;
  select count(distinct (value->>'id')::uuid) into id_count from jsonb_array_elements(batch);
  if id_count <> jsonb_array_length(batch) then raise exception using errcode='PT400', message='중복된 접수번호입니다.'; end if;
  -- A single transaction and consistent lock ordering protect pasted batches and concurrent edits.
  for item in select value from jsonb_array_elements(batch) order by (value->>'id')::uuid loop
    order_id := (item->>'id')::uuid;
    expected := (item->>'version')::int;
    patch := item->'changes';
    if order_id is null or expected is null or expected < 0 or jsonb_typeof(patch) is distinct from 'object'
        or patch = '{}'::jsonb then raise exception using errcode='PT400', message='저장할 행을 확인해 주세요.'; end if;
    for k in select jsonb_object_keys(patch) loop
      if not k = any(allowed) then raise exception using errcode='PT403', message='수정 권한이 없는 항목입니다.'; end if;
      if k='distanceKm' then
        if jsonb_typeof(patch->k)<>'null' and (jsonb_typeof(patch->k)<>'number' or (patch->>k)::numeric<0 or (patch->>k)::numeric>3000) then raise exception using errcode='PT400',message='도로거리를 확인하세요.';end if;
      elsif k='urgent' then
        if jsonb_typeof(patch->k)<>'boolean' then raise exception using errcode='PT400',message='긴급 여부를 확인하세요.';end if;
      elsif k='palletCount' then
        if jsonb_typeof(patch->k)<>'number' or patch->>k !~ '^[0-9]{1,3}$' then raise exception using errcode='PT400',message='파레트 수는 1~999개의 정수로 입력하세요.';end if;
      elsif k='billSource' then
        if patch->>k is distinct from 'quote' then raise exception using errcode='PT400',message='자동운임 전환 값을 확인하세요.';end if;
      elsif k = any(array['bill','pay']) then
        if jsonb_typeof(patch->k) <> 'number' or patch->>k !~ '^[0-9]{1,11}$' then
          raise exception using errcode='PT400', message='운임은 0원 이상의 정수로 입력해 주세요.'; end if;
      elsif jsonb_typeof(patch->k) <> 'string' then
        raise exception using errcode='PT400', message='입력 형식을 확인해 주세요.';
      end if;
    end loop;
    if who.role='customer' and item ? 'companyId' and item->>'companyId' is distinct from who."companyId" then
      raise exception using errcode='PT403',message='해당 업체에 접수할 수 없습니다.';end if;
    select * into cfg from dispatch_private.company_settings where "companyId"=case when who.role='customer' then who."companyId" else coalesce(item->>'companyId',(select "companyId" from dispatch_private.orders where id=order_id),who."companyId") end for share;
    if who.role='admin' and patch ?| array['vehicle','driver','phone']
      and btrim(coalesce(patch->>'vehicle',(select vehicle from dispatch_private.orders where id=order_id),''))<>''
      and btrim(coalesce(patch->>'driver',(select driver from dispatch_private.orders where id=order_id),''))<>''
      and btrim(coalesce(patch->>'phone',(select phone from dispatch_private.orders where id=order_id),''))<>'' then
      patch:=patch||'{"status":"배차완료"}'::jsonb;
    end if;
    if expected = 0 then
      tenant := coalesce(item->>'companyId', who."companyId");
      if who.role = 'customer' and tenant <> who."companyId" then
        raise exception using errcode='PT403', message='해당 고객사에 접수할 수 없습니다.';
      end if;
      if who.role = 'admin' and not exists (select 1 from dispatch_private.profiles
          where role = 'customer' and active and "companyId" = tenant) then
        raise exception using errcode='PT400', message='사용 중인 고객사를 선택해 주세요.';
      end if;
      insert into dispatch_private.orders
        (id,"companyId","pickupAt",origin,destination,tonnage,cargo,notes,status,vehicle,driver,phone,version,"pickupMode","arrivalMode","arrivalTime","palletCount","arrivalDate","distanceKm",urgent)
        values (order_id,tenant,patch->>'pickupAt',patch->>'origin',patch->>'destination',patch->>'tonnage',
          patch->>'cargo',coalesce(patch->>'notes',''),coalesce(patch->>'status','배차전'),
          coalesce(patch->>'vehicle',''),coalesce(patch->>'driver',''),coalesce(patch->>'phone',''),1,coalesce(patch->>'pickupMode','time'),coalesce(patch->>'arrivalMode','instant'),coalesce(patch->>'arrivalTime',''),coalesce((patch->>'palletCount')::integer,0),coalesce(patch->>'arrivalDate',''),(patch->>'distanceKm')::double precision,coalesce((patch->>'urgent')::boolean,false))
        returning * into updated;
      insert into dispatch_private.rates(id,bill,pay) values
        (order_id,coalesce((patch->>'bill')::bigint,0),coalesce((patch->>'pay')::bigint,0));
      before_data := '{}'::jsonb;
    else
      select * into old_row from dispatch_private.orders o where o.id = order_id
        and (who.role = 'admin' or o."companyId" = who."companyId") for update;
      if not found then raise exception using errcode='PT404', message='접수 내역을 찾을 수 없습니다.'; end if;
      tenant := old_row."companyId";
      if item ? 'companyId' and tenant is distinct from item->>'companyId' then
        raise exception using errcode='PT403', message='고객사를 변경할 수 없습니다.'; end if;
      if who.role = 'customer' and old_row.status <> '배차전' then
        raise exception using errcode='PT403', message='배차가 확정된 건은 담당자에게 문의해 주세요.'; end if;
      if old_row.version <> expected then raise exception using errcode='PT409', message='다른 사용자가 수정했습니다. 최신 내역을 확인해 주세요.'; end if;
      select to_jsonb(old_row) || (to_jsonb(f)-'id') into before_data from dispatch_private.rates f where f.id=order_id;
      update dispatch_private.orders set
        "pickupAt"=coalesce(patch->>'pickupAt',old_row."pickupAt"), origin=coalesce(patch->>'origin',old_row.origin),
        destination=coalesce(patch->>'destination',old_row.destination), tonnage=coalesce(patch->>'tonnage',old_row.tonnage),
        cargo=coalesce(patch->>'cargo',old_row.cargo), notes=coalesce(patch->>'notes',old_row.notes),
        status=coalesce(patch->>'status',old_row.status), vehicle=coalesce(patch->>'vehicle',old_row.vehicle),
        driver=coalesce(patch->>'driver',old_row.driver), phone=coalesce(patch->>'phone',old_row.phone),
        "pickupMode"=coalesce(patch->>'pickupMode',old_row."pickupMode"), "arrivalMode"=coalesce(patch->>'arrivalMode',old_row."arrivalMode"), "arrivalTime"=coalesce(patch->>'arrivalTime',old_row."arrivalTime"),
        "palletCount"=coalesce((patch->>'palletCount')::integer,old_row."palletCount"),
        "arrivalDate"=coalesce(patch->>'arrivalDate',old_row."arrivalDate"),
        "distanceKm"=case when patch ? 'distanceKm' then (patch->>'distanceKm')::double precision else old_row."distanceKm" end,
        urgent=coalesce((patch->>'urgent')::boolean,old_row.urgent),
        version=old_row.version+1, "updatedAt"=clock_timestamp() where id=order_id returning * into updated;
      if patch ?| array['bill','pay'] then update dispatch_private.rates
        set bill=coalesce((patch->>'bill')::bigint,bill), pay=coalesce((patch->>'pay')::bigint,pay) where id=order_id; end if;
    end if;
    if who.role='admin' and patch ? 'bill' then
      update dispatch_private.rates set "billSource"='manual' where id=order_id;
    elsif expected=0 or patch ?| array['origin','destination','tonnage','billSource'] then
      amount:=dispatch_private.quote_amount(updated."companyId",updated.origin,updated.destination,updated.tonnage,updated."distanceKm");
      update dispatch_private.rates set bill=coalesce(amount,0),"billSource"=case when amount is null then 'unmatched' else 'quote' end where id=order_id;
    end if;
    select to_jsonb(updated) || (to_jsonb(f)-'id') into after_data from dispatch_private.rates f where f.id=order_id;
    select coalesce(jsonb_object_agg(key,jsonb_build_object('이전',before_data->key,'이후',value)), '{}'::jsonb)
      into changes from jsonb_each(after_data - array['id','version','updatedAt'])
      where before_data->key is distinct from value;
    insert into dispatch_private.audit ("orderId",actor,actor_id,action,detail)
      values (order_id::text,who.name || ' (' || who."loginId" || ')',who.id,
        case when expected=0 then '배차 접수' else '배차 수정' end,changes::text);
    perform dispatch_private.signal_company(tenant);
  end loop;
exception when unique_violation then
  raise exception using errcode='PT409', message='이미 등록된 접수번호입니다. 새로고침해 주세요.';
when check_violation or not_null_violation or invalid_text_representation or datetime_field_overflow
  or invalid_datetime_format or numeric_value_out_of_range then
  raise exception using errcode='PT400', message='필수항목·상차일시·운임·기사정보를 확인해 주세요.';
end $$;

-- 계정 명령: 고객사 계정은 모든 관리자, 배차관리자(role=admin) 계정은 총관리자만 만들고 바꾼다.
create or replace function dispatch_private.apply_account_command() returns trigger language plpgsql security definer
set search_path = '' as $$
declare
  cmd jsonb := new.raw_app_meta_data->'dispatch_command';
  manager dispatch_private.profiles%rowtype;
  target dispatch_private.profiles%rowtype;
  previous_cmd jsonb;
  record_action text;
  new_role text := coalesce(cmd->>'role','customer');
begin
  if tg_op = 'UPDATE' then
    previous_cmd := old.raw_app_meta_data->'dispatch_command';
  end if;
  if cmd is null or cmd->>'nonce' is not distinct from previous_cmd->>'nonce' then
    return new;
  end if;
  select * into manager from dispatch_private.profiles where id=(cmd->>'by')::uuid
    and role='admin' and active for share;
  if not found then raise exception using errcode='PT403', message='관리자 권한이 필요합니다.'; end if;
  if cmd->>'action'='create' and not exists(select from dispatch_private.profiles where id=new.id) then
    if new.email is distinct from ((cmd->>'loginId') || '@dispatch.internal.example') then
      raise exception 'Invalid account identity'; end if;
    if new_role not in ('customer','admin') then raise exception 'Invalid account role'; end if;
    if new_role='admin' and not manager.master then
      raise exception using errcode='PT403', message='배차관리자 계정은 총관리자만 만들 수 있습니다.'; end if;
    insert into dispatch_private.profiles(id,"loginId",name,"companyId",role,master)
      values (new.id,cmd->>'loginId',btrim(cmd->>'name'),btrim(cmd->>'companyId'),new_role,false) returning * into target;
    record_action := case when new_role='admin' then '배차관리자 계정 생성' else '고객사 계정 생성' end;
  elsif tg_op='UPDATE' and cmd->>'action'='update' then
    select * into target from dispatch_private.profiles where id=new.id for update;
    if not found then raise exception 'Account not found'; end if;
    if target.role='admin' and (not manager.master or target.id=manager.id) then
      raise exception using errcode='PT403', message='배차관리자 계정은 총관리자만 관리할 수 있습니다.'; end if;
    if cmd ? 'active' then update dispatch_private.profiles set active=(cmd->>'active')::boolean
      where id=target.id returning * into target; end if;
    record_action := concat_ws(' · ',case when cmd ? 'active' then
      case when target.active then '계정 활성화' else '계정 비활성화' end end,
      case when (cmd->>'resetPassword')::boolean then '비밀번호 변경' end);
  else
    raise exception 'Invalid dispatch account operation';
  end if;
  insert into dispatch_private.audit(actor,actor_id,subject_id,action,detail) values
    (manager.name || ' (' || manager."loginId" || ')',manager.id,target.id,record_action,
      target."companyId" || ' / ' || target."loginId");
  perform dispatch_private.signal_company(target."companyId");
  return new;
end $$;

-- 관리자 화면의 계정 목록에 배차관리자도 포함한다(담당업체 표시·조율용).
create or replace function public.dispatch_state() returns jsonb language plpgsql stable security invoker
set search_path = '' as $$
declare actor jsonb := public.dispatch_actor(); is_admin boolean := actor->>'role' = 'admin';
begin
  return jsonb_build_object('actor', actor,
    'orders', coalesce((select jsonb_agg(
      to_jsonb(o) || case when is_admin then jsonb_build_object('bill',coalesce(f.bill,0),'pay',coalesce(f.pay,0),'billSource',f."billSource")
        when o.status = '배차전' then jsonb_build_object('vehicle','','driver','','phone','') else '{}'::jsonb end
      order by o."pickupAt" desc, o.id) from dispatch_private.orders o
        left join dispatch_private.rates f on f.id = o.id), '[]'::jsonb),
    'accounts', case when is_admin then coalesce((select jsonb_agg(to_jsonb(p) order by p.role desc, p."companyId", p."loginId")
      from dispatch_private.profiles p), '[]'::jsonb) else '[]'::jsonb end,
    'audit', case when is_admin then coalesce((select jsonb_agg(to_jsonb(h) - array['actor_id','subject_id','transaction_id'] order by h.at desc)
      from dispatch_private.audit h), '[]'::jsonb) else '[]'::jsonb end);
end $$;

-- 담당업체 저장: 배차관리자는 본인 것만, 총관리자는 모든 배차관리자 것을 바꾼다.
create function public.dispatch_staff_companies(target_id uuid, items jsonb) returns void language plpgsql security definer
set search_path = '' as $$
declare who dispatch_private.profiles%rowtype; target dispatch_private.profiles%rowtype;
begin
  select * into who from dispatch_private.profiles where id=auth.uid() and active and role='admin' for share;
  if not found then raise exception using errcode='PT403', message='관리자 권한이 필요합니다.'; end if;
  select * into target from dispatch_private.profiles where id=target_id and role='admin' for update;
  if not found then raise exception using errcode='PT404', message='계정을 찾을 수 없습니다.'; end if;
  if target.id<>who.id and not who.master then
    raise exception using errcode='PT403', message='담당업체를 바꿀 권한이 없습니다.'; end if;
  if jsonb_typeof(items) is distinct from 'array' or jsonb_array_length(items)>500
     or exists(select from jsonb_array_elements(items) e where jsonb_typeof(e.value)<>'string'
       or length(btrim(e.value#>>'{}')) not between 1 and 100)
     or (select count(distinct e.value) from jsonb_array_elements(items) e)<>jsonb_array_length(items) then
    raise exception using errcode='PT400', message='담당업체 목록을 확인하세요.'; end if;
  update dispatch_private.profiles set companies=items where id=target.id;
  insert into dispatch_private.audit(actor,actor_id,subject_id,action,detail) values
    (who.name || ' (' || who."loginId" || ')',who.id,target.id,'담당업체',target."loginId" || ' · ' || jsonb_array_length(items) || '개');
end $$;

-- 계정 관리 대상 확인: 고객사 계정은 모든 관리자, 다른 배차관리자 계정은 총관리자만.
create function public.dispatch_managed_account(target_id uuid) returns jsonb language sql stable security invoker
set search_path = '' as $$
  select to_jsonb(p) from dispatch_private.profiles p
  where p.id=target_id and (select dispatch_private.my_role())='admin'
    and (p.role='customer' or (p.role='admin' and p.id<>(select auth.uid())
      and exists(select from dispatch_private.profiles m where m.id=(select auth.uid()) and m.active and m.master)))
$$;

revoke all on function dispatch_private.apply_account_command() from public, anon, authenticated;
revoke all on function public.dispatch_staff_companies(uuid,jsonb), public.dispatch_managed_account(uuid) from public, anon, authenticated;
grant execute on function public.dispatch_staff_companies(uuid,jsonb), public.dispatch_managed_account(uuid) to authenticated;
commit;
