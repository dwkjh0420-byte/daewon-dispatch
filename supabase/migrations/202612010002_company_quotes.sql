begin;

-- Upgrade persisted statuses before enforcing the two-state workflow.
alter table dispatch_private.orders drop constraint orders_status_check;
alter table dispatch_private.orders drop constraint orders_check;
update dispatch_private.orders set status=case when status='미배차' then '배차전' else '배차완료' end;
alter table dispatch_private.orders alter column status set default '배차전';
alter table dispatch_private.orders add constraint orders_status_check check(status in ('배차전','배차완료'));
alter table dispatch_private.orders add constraint orders_check check(status='배차전' or (btrim(vehicle)<>'' and btrim(driver)<>'' and btrim(phone)<>''));
alter table dispatch_private.rates add column "billSource" text not null default 'unmatched' check("billSource" in ('quote','manual','unmatched'));
update dispatch_private.rates set "billSource"='manual' where bill<>0;

create table dispatch_private.company_settings (
  "companyId" text primary key,
  version integer not null check(version>0),
  origins jsonb not null default '[]',
  "defaultOrigin" text not null default '',
  "lockedOrigin" boolean not null default false
);
create table dispatch_private.company_quotes (
  "companyId" text primary key references dispatch_private.company_settings("companyId"),
  rates jsonb not null default '[]',
  "quoteFile" text not null default ''
);
alter table dispatch_private.company_settings enable row level security;
alter table dispatch_private.company_quotes enable row level security;
revoke all on dispatch_private.company_settings,dispatch_private.company_quotes from public,anon,authenticated;
grant select on dispatch_private.company_settings,dispatch_private.company_quotes to authenticated;
create policy company_settings_read on dispatch_private.company_settings for select to authenticated
  using((select dispatch_private.my_role())='admin' or "companyId"=(select dispatch_private.my_company()));
create policy company_quotes_admin on dispatch_private.company_quotes for select to authenticated
  using((select dispatch_private.my_role())='admin');

create function dispatch_private.route_key(v text) returns text language sql immutable
set search_path='' as $$ select lower(regexp_replace(v,'\s','','g')) $$;
create function dispatch_private.ton_key(v text) returns text language sql immutable
set search_path='' as $$ select regexp_replace(regexp_replace(dispatch_private.route_key(v),'(톤|t)$',''),'^(\d+)\.0+$','\1') $$;
create function dispatch_private.quote_amount(tenant text,origin text,destination text,tonnage text) returns bigint language sql stable
set search_path='' as $$
  select (r->>'bill')::bigint from dispatch_private.company_quotes q, jsonb_array_elements(q.rates) r
  where q."companyId"=tenant
    and dispatch_private.route_key(r->>'destination')=dispatch_private.route_key(destination)
    and dispatch_private.ton_key(r->>'tonnage')=dispatch_private.ton_key(tonnage)
    and (r->>'origin'='' or dispatch_private.route_key(r->>'origin')=dispatch_private.route_key(origin))
  order by (r->>'origin'<>'') desc limit 1
$$;
create function public.dispatch_settings() returns jsonb language plpgsql stable security invoker
set search_path='' as $$
declare who jsonb:=public.dispatch_actor();
begin
  return coalesce((select jsonb_agg(to_jsonb(c)||jsonb_build_object('rates',coalesce(q.rates,'[]'),'quoteFile',coalesce(q."quoteFile",'')))
    from dispatch_private.company_settings c left join dispatch_private.company_quotes q using("companyId")),'[]');
end $$;

create function public.dispatch_settings_save(payload jsonb) returns void language plpgsql security definer
set search_path='' as $$
declare who dispatch_private.profiles%rowtype; tenant text:=payload->>'companyId'; expected integer;
  item jsonb; route_count integer; current_version integer;
begin
  select * into who from dispatch_private.profiles where id=auth.uid() and active and role='admin' for share;
  if not found then raise exception using errcode='PT403',message='관리자 권한이 필요합니다.';end if;
  expected:=(payload->>'version')::integer;
  if expected is null or expected<0 or tenant is null or length(tenant) not between 1 and 100
    or not exists(select from dispatch_private.profiles where "companyId"=tenant and role='customer') then
    raise exception using errcode='PT400',message='등록된 업체를 선택하세요.';end if;
  -- Serialize creation as well as replacement of a company's configuration.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(tenant,87));
  select version into current_version from dispatch_private.company_settings where "companyId"=tenant for update;
  if coalesce(current_version,0)<>expected then raise exception using errcode='PT409',message='업체 설정이 변경됐습니다. 다시 확인하세요.';end if;
  if jsonb_typeof(payload->'origins') is distinct from 'array' or jsonb_array_length(payload->'origins')>100
    or jsonb_typeof(payload->'defaultOrigin') is distinct from 'string'
    or jsonb_typeof(payload->'lockedOrigin') is distinct from 'boolean'
    or jsonb_typeof(payload->'quoteFile') is distinct from 'string' or length(payload->>'quoteFile')>250
    or jsonb_typeof(payload->'rates') is distinct from 'array' or jsonb_array_length(payload->'rates')>3000 then
    raise exception using errcode='PT400',message='상차지와 견적표 정보를 확인하세요.';end if;
  for item in select value from jsonb_array_elements(payload->'origins') loop
    if jsonb_typeof(item)<>'string' or length(btrim(item#>>'{}')) not between 1 and 250 then
      raise exception using errcode='PT400',message='상차지를 확인하세요.';end if;
  end loop;
  if (select count(distinct dispatch_private.route_key(value#>>'{}')) from jsonb_array_elements(payload->'origins'))<>jsonb_array_length(payload->'origins')
    or (payload->>'defaultOrigin'<>'' and not (payload->'origins' ? (payload->>'defaultOrigin')))
    or ((payload->>'lockedOrigin')::boolean and payload->>'defaultOrigin'='') then
    raise exception using errcode='PT400',message='상차지 중복·기본값·고정 설정을 확인하세요.';end if;
  for item in select value from jsonb_array_elements(payload->'rates') loop
    if jsonb_typeof(item->'origin') is distinct from 'string' or length(item->>'origin')>250
      or jsonb_typeof(item->'destination') is distinct from 'string' or length(btrim(item->>'destination')) not between 1 and 250
      or jsonb_typeof(item->'tonnage') is distinct from 'string' or length(btrim(item->>'tonnage')) not between 1 and 80
      or jsonb_typeof(item->'bill') is distinct from 'number' or item->>'bill' !~ '^[0-9]{1,11}$' then
      raise exception using errcode='PT400',message='견적 행의 형식을 확인하세요.';end if;
  end loop;
  select count(*) into route_count from (select distinct dispatch_private.route_key(r->>'origin'),dispatch_private.route_key(r->>'destination'),dispatch_private.ton_key(r->>'tonnage') from jsonb_array_elements(payload->'rates') r) keys;
  if route_count<>jsonb_array_length(payload->'rates') then raise exception using errcode='PT400',message='견적 구간과 톤수가 중복됩니다.';end if;
  insert into dispatch_private.company_settings values(tenant,expected+1,payload->'origins',payload->>'defaultOrigin',(payload->>'lockedOrigin')::boolean)
    on conflict("companyId") do update set version=excluded.version,origins=excluded.origins,"defaultOrigin"=excluded."defaultOrigin","lockedOrigin"=excluded."lockedOrigin";
  insert into dispatch_private.company_quotes values(tenant,payload->'rates',payload->>'quoteFile')
    on conflict("companyId") do update set rates=excluded.rates,"quoteFile"=excluded."quoteFile";
  insert into dispatch_private.audit(actor,actor_id,action,detail) values(who.name,who.id,'업체 설정',tenant||' · 견적 '||route_count||'건 · '||(payload->>'quoteFile'));
  perform dispatch_private.signal_company(tenant);
exception when invalid_text_representation or numeric_value_out_of_range then
  raise exception using errcode='PT400',message='업체 설정의 형식을 확인하세요.';
end $$;

create function public.dispatch_rates_apply(tenant text,expected integer) returns void language plpgsql security definer
set search_path='' as $$
declare who dispatch_private.profiles%rowtype; o dispatch_private.orders%rowtype; amount bigint; current_version integer;
begin
  select * into who from dispatch_private.profiles where id=auth.uid() and active and role='admin' for share;
  if not found then raise exception using errcode='PT403',message='관리자 권한이 필요합니다.';end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(tenant,87));
  select version into current_version from dispatch_private.company_settings where "companyId"=tenant for share;
  if current_version is distinct from expected then raise exception using errcode='PT409',message='최신 견적표를 확인하세요.';end if;
  for o in select d.* from dispatch_private.orders d join dispatch_private.rates r on r.id=d.id
    where d."companyId"=tenant and d.status='배차전' and r."billSource"<>'manual' order by d.id for update of d loop
    amount:=dispatch_private.quote_amount(tenant,o.origin,o.destination,o.tonnage);
    update dispatch_private.rates set bill=coalesce(amount,0),"billSource"=case when amount is null then 'unmatched' else 'quote' end where id=o.id;
    update dispatch_private.orders set version=version+1,"updatedAt"=clock_timestamp() where id=o.id;
    insert into dispatch_private.audit("orderId",actor,actor_id,action,detail)
      values(o.id::text,who.name,who.id,'견적표 적용',coalesce(amount::text,'견적 확인'));
  end loop;
  perform dispatch_private.signal_company(tenant);
end $$;

revoke all on function dispatch_private.route_key(text),dispatch_private.ton_key(text),dispatch_private.quote_amount(text,text,text,text) from public,anon,authenticated;
revoke all on function public.dispatch_settings(),public.dispatch_settings_save(jsonb),public.dispatch_rates_apply(text,integer) from public,anon,authenticated;
grant execute on function public.dispatch_settings(),public.dispatch_settings_save(jsonb),public.dispatch_rates_apply(text,integer) to authenticated;

-- Order RPC replacements below preserve atomic saves and audit records.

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
    'accounts', case when is_admin then coalesce((select jsonb_agg(to_jsonb(p) order by p."companyId", p."loginId")
      from dispatch_private.profiles p where p.role = 'customer'), '[]'::jsonb) else '[]'::jsonb end,
    'audit', case when is_admin then coalesce((select jsonb_agg(to_jsonb(h) - array['actor_id','subject_id','transaction_id'] order by h.at desc)
      from dispatch_private.audit h), '[]'::jsonb) else '[]'::jsonb end);
end $$;


create or replace function public.dispatch_save_orders(batch jsonb) returns void language plpgsql security definer
set search_path = '' as $$
declare
  who dispatch_private.profiles%rowtype;
  item jsonb; patch jsonb; k text; order_id uuid; expected integer; tenant text;
  old_row dispatch_private.orders%rowtype; updated dispatch_private.orders%rowtype;
  before_data jsonb; after_data jsonb; changes jsonb; id_count integer;
  amount bigint; cfg dispatch_private.company_settings%rowtype; incoming_origin text;
  allowed text[] := array['pickupAt','origin','destination','tonnage','cargo','notes'];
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
      if k='billSource' then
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
    if who.role='customer' and cfg."lockedOrigin" and patch ? 'origin' and patch->>'origin'<>cfg."defaultOrigin" then
      raise exception using errcode='PT403',message='고정된 상차지는 변경할 수 없습니다.';end if;
    if who.role='customer' and patch ? 'origin' and jsonb_array_length(cfg.origins)>0
      and not(cfg.origins ? (patch->>'origin')) and not exists(select from dispatch_private.orders where id=order_id and origin=patch->>'origin') then
      raise exception using errcode='PT400',message='등록된 상차지를 선택하세요.';end if;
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
        (id,"companyId","pickupAt",origin,destination,tonnage,cargo,notes,status,vehicle,driver,phone,version)
        values (order_id,tenant,patch->>'pickupAt',patch->>'origin',patch->>'destination',patch->>'tonnage',
          patch->>'cargo',coalesce(patch->>'notes',''),coalesce(patch->>'status','배차전'),
          coalesce(patch->>'vehicle',''),coalesce(patch->>'driver',''),coalesce(patch->>'phone',''),1)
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
        version=old_row.version+1, "updatedAt"=clock_timestamp() where id=order_id returning * into updated;
      if patch ?| array['bill','pay'] then update dispatch_private.rates
        set bill=coalesce((patch->>'bill')::bigint,bill), pay=coalesce((patch->>'pay')::bigint,pay) where id=order_id; end if;
    end if;
    if who.role='admin' and patch ? 'bill' then
      update dispatch_private.rates set "billSource"='manual' where id=order_id;
    elsif expected=0 or patch ?| array['origin','destination','tonnage','billSource'] then
      amount:=dispatch_private.quote_amount(updated."companyId",updated.origin,updated.destination,updated.tonnage);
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


commit;
