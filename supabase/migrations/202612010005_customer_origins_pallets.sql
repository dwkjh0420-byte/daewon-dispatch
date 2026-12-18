begin;
alter table dispatch_private.orders add column "palletCount" integer not null default 0 check("palletCount" between 0 and 999);
alter table dispatch_private.orders add constraint dispatch_pallet_request check(tonnage<>'차종 확인' or "palletCount">0);
create or replace function dispatch_private.quote_amount(tenant text,origin text,destination text,tonnage text) returns bigint language sql stable
set search_path='' as $$
 select (r->>'bill')::bigint from dispatch_private.company_quotes q, jsonb_array_elements(q.rates) r
 where tonnage<>'차종 확인' and q."companyId"=tenant
  and dispatch_private.route_key(r->>'destination')=dispatch_private.route_key(destination)
  and dispatch_private.ton_key(r->>'tonnage')=dispatch_private.ton_key(tonnage)
  and (r->>'origin'='' or dispatch_private.route_key(r->>'origin')=dispatch_private.route_key(origin))
 order by (r->>'origin'<>'') desc limit 1
$$;
create or replace function public.dispatch_save_orders(batch jsonb) returns void language plpgsql security definer
set search_path = '' as $$
declare
  who dispatch_private.profiles%rowtype;
  item jsonb; patch jsonb; k text; order_id uuid; expected integer; tenant text;
  old_row dispatch_private.orders%rowtype; updated dispatch_private.orders%rowtype;
  before_data jsonb; after_data jsonb; changes jsonb; id_count integer;
  amount bigint; cfg dispatch_private.company_settings%rowtype; incoming_origin text;
  allowed text[] := array['pickupAt','origin','destination','tonnage','cargo','notes','pickupMode','arrivalMode','arrivalTime','palletCount'];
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
      if k='palletCount' then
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
        (id,"companyId","pickupAt",origin,destination,tonnage,cargo,notes,status,vehicle,driver,phone,version,"pickupMode","arrivalMode","arrivalTime","palletCount")
        values (order_id,tenant,patch->>'pickupAt',patch->>'origin',patch->>'destination',patch->>'tonnage',
          patch->>'cargo',coalesce(patch->>'notes',''),coalesce(patch->>'status','배차전'),
          coalesce(patch->>'vehicle',''),coalesce(patch->>'driver',''),coalesce(patch->>'phone',''),1,coalesce(patch->>'pickupMode','time'),coalesce(patch->>'arrivalMode','instant'),coalesce(patch->>'arrivalTime',''),coalesce((patch->>'palletCount')::integer,0))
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

-- Customers may edit only their own origin list. Quotes, rates and accounts stay protected.
create function public.dispatch_origins_save(tenant text,expected integer,items jsonb) returns void language plpgsql security definer
set search_path='' as $$
declare who dispatch_private.profiles%rowtype; current_version integer; item jsonb;
begin
 select * into who from dispatch_private.profiles where id=auth.uid() and active for share;
 if not found then raise exception using errcode='PT401',message='로그인이 필요합니다.';end if;
 if who.role<>'admin' and tenant is distinct from who."companyId" then raise exception using errcode='PT403',message='자기 회사의 상차지만 관리할 수 있습니다.';end if;
 if tenant is null or length(tenant) not between 1 and 100 or expected is null or expected<0
   or not exists(select from dispatch_private.profiles where "companyId"=tenant and role='customer') then raise exception using errcode='PT400',message='고객사를 확인하세요.';end if;
 if jsonb_typeof(items) is distinct from 'array' or jsonb_array_length(items)>100 then raise exception using errcode='PT400',message='상차지 목록은 최대 100개입니다.';end if;
 for item in select value from jsonb_array_elements(items) loop
  if jsonb_typeof(item)<>'string' or length(btrim(item#>>'{}')) not between 1 and 250 then raise exception using errcode='PT400',message='상차지를 확인하세요.';end if;
 end loop;
 if (select count(distinct dispatch_private.route_key(value#>>'{}')) from jsonb_array_elements(items))<>jsonb_array_length(items) then raise exception using errcode='PT400',message='같은 상차지가 중복됩니다.';end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(tenant,87));
 select version into current_version from dispatch_private.company_settings where "companyId"=tenant for update;
 if coalesce(current_version,0)<>expected then raise exception using errcode='PT409',message='상차지 목록이 변경됐습니다. 다시 확인하세요.';end if;
 insert into dispatch_private.company_settings("companyId",version,origins,"defaultOrigin","lockedOrigin") values(tenant,expected+1,items,'',false)
  on conflict("companyId") do update set version=excluded.version,origins=excluded.origins,
   "defaultOrigin"=case when excluded.origins ? company_settings."defaultOrigin" then company_settings."defaultOrigin" else '' end,"lockedOrigin"=false;
 insert into dispatch_private.audit(actor,actor_id,action,detail) values(who.name,who.id,'상차지 목록',tenant||' · '||jsonb_array_length(items)||'개');
 perform dispatch_private.signal_company(tenant);
end $$;
revoke all on function public.dispatch_origins_save(text,integer,jsonb) from public,anon,authenticated;
grant execute on function public.dispatch_origins_save(text,integer,jsonb) to authenticated;

commit;
