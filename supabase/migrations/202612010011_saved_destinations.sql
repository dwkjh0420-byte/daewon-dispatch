-- 2026-12-17 하차지 등록(업체 공통 목록) + 하차 특이사항 + 상·하차 업체명/주소 분리
-- * company_settings."originNames": 등록 상차지(주소)별 업체명 [{origin, name}]. origins는 계속 주소 목록이다.
-- * orders."originName": 상차 업체명(선택, 100자). origin은 주소만 담아 거리 조회에 쓴다.
-- * company_settings.destinations: 업체 공통 하차지 목록 [{name(업체명), destination(주소), note}] (상차지와 상관없음, origin은 예전 저장분 호환) (최대 1000개).
--   고객사는 자기 회사 것만, 관리자는 모든 업체 것을 접수 화면의 +/−로 관리한다. 상차지 목록과 같은 version을 쓴다.
-- * orders."destinationNote": 하차 특이사항(선택, 500자), orders."destinationName": 하차 업체명(선택, 100자).
--   destination은 주소만 담는다(거리 계산·단가). 등록 하차지를 고르면 업체명·주소·특이사항이 같이 채워진다.
-- * dispatch_settings()는 to_jsonb(c)라 destinations가 자동으로 포함되고, dispatch_settings_save는 이 열을 건드리지 않는다.
begin;
alter table dispatch_private.company_settings add column destinations jsonb not null default '[]'
  check(jsonb_typeof(destinations)='array' and jsonb_array_length(destinations)<=1000);
alter table dispatch_private.orders add column "destinationNote" text not null default ''
  check(length("destinationNote")<=500);
alter table dispatch_private.orders add column "destinationName" text not null default ''
  check(length("destinationName")<=100);
alter table dispatch_private.orders add column "originName" text not null default ''
  check(length("originName")<=100);
-- 12/17: 오더 등록(접수) 시각. 새 오더는 저장 시각, 예전 오더는 변경 이력의 첫 기록(없으면 마지막 수정 시각)으로 채운다.
alter table dispatch_private.orders add column "createdAt" timestamptz not null default clock_timestamp();
update dispatch_private.orders o set "createdAt"=coalesce((select min(h.at) from dispatch_private.audit h where h."orderId"=o.id::text),o."updatedAt");
alter table dispatch_private.company_settings add column "originNames" jsonb not null default '[]'
  check(jsonb_typeof("originNames")='array' and jsonb_array_length("originNames")<=100);

create or replace function public.dispatch_save_orders(batch jsonb) returns void language plpgsql security definer
set search_path = '' as $$
declare
  who dispatch_private.profiles%rowtype;
  item jsonb; patch jsonb; k text; order_id uuid; expected integer; tenant text;
  old_row dispatch_private.orders%rowtype; updated dispatch_private.orders%rowtype;
  before_data jsonb; after_data jsonb; changes jsonb; id_count integer;
  amount bigint; cfg dispatch_private.company_settings%rowtype; incoming_origin text;
  allowed text[] := array['pickupAt','origin','destination','tonnage','cargo','notes','pickupMode','arrivalMode','arrivalTime','palletCount','arrivalDate','distanceKm','urgent','destinationNote','destinationName','originName'];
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
        (id,"companyId","pickupAt",origin,destination,tonnage,cargo,notes,status,vehicle,driver,phone,version,"pickupMode","arrivalMode","arrivalTime","palletCount","arrivalDate","distanceKm",urgent,"destinationNote","destinationName","originName")
        values (order_id,tenant,patch->>'pickupAt',patch->>'origin',patch->>'destination',patch->>'tonnage',
          patch->>'cargo',coalesce(patch->>'notes',''),coalesce(patch->>'status','배차전'),
          coalesce(patch->>'vehicle',''),coalesce(patch->>'driver',''),coalesce(patch->>'phone',''),1,coalesce(patch->>'pickupMode','time'),coalesce(patch->>'arrivalMode','instant'),coalesce(patch->>'arrivalTime',''),coalesce((patch->>'palletCount')::integer,0),coalesce(patch->>'arrivalDate',''),(patch->>'distanceKm')::double precision,coalesce((patch->>'urgent')::boolean,false),btrim(coalesce(patch->>'destinationNote','')),btrim(coalesce(patch->>'destinationName','')),btrim(coalesce(patch->>'originName','')))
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
        "destinationNote"=coalesce(btrim(patch->>'destinationNote'),old_row."destinationNote"),
        "destinationName"=coalesce(btrim(patch->>'destinationName'),old_row."destinationName"),
        "originName"=coalesce(btrim(patch->>'originName'),old_row."originName"),
        version=old_row.version+1, "updatedAt"=clock_timestamp() where id=order_id returning * into updated;
      if patch ?| array['bill','pay'] then update dispatch_private.rates
        set bill=coalesce((patch->>'bill')::bigint,bill), pay=coalesce((patch->>'pay')::bigint,pay) where id=order_id; end if;
    end if;
    if who.role='admin' and patch ? 'bill' then
      update dispatch_private.rates set "billSource"='manual' where id=order_id;
    elsif expected=0 or patch ?| array['origin','destination','tonnage','billSource'] then
      -- 12/17: 상·하차지 칸이 여러 줄이면 첫 줄(주소)로만 견적을 찾는다.
      amount:=dispatch_private.quote_amount(updated."companyId",split_part(updated.origin,E'\n',1),split_part(updated.destination,E'\n',1),updated.tonnage,updated."distanceKm");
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

create function public.dispatch_destinations_save(tenant text,expected integer,items jsonb) returns void language plpgsql security definer
set search_path='' as $$
declare who dispatch_private.profiles%rowtype; current_version integer; item jsonb;
begin
 select * into who from dispatch_private.profiles where id=auth.uid() and active for share;
 if not found then raise exception using errcode='PT401',message='로그인이 필요합니다.';end if;
 if who.role<>'admin' and tenant is distinct from who."companyId" then raise exception using errcode='PT403',message='자기 회사의 하차지만 관리할 수 있습니다.';end if;
 if tenant is null or length(tenant) not between 1 and 100 or expected is null or expected<0
   or not exists(select from dispatch_private.profiles where "companyId"=tenant and role='customer') then raise exception using errcode='PT400',message='고객사를 확인하세요.';end if;
 if jsonb_typeof(items) is distinct from 'array' or jsonb_array_length(items)>1000 then raise exception using errcode='PT400',message='등록 하차지는 1000개까지 저장할 수 있습니다.';end if;
 for item in select value from jsonb_array_elements(items) loop
  if jsonb_typeof(item) is distinct from 'object'
    or (item ? 'origin' and (jsonb_typeof(item->'origin') is distinct from 'string' or length(item->>'origin')>250))
    or jsonb_typeof(item->'destination') is distinct from 'string' or length(btrim(item->>'destination')) not between 1 and 250
    or (item ? 'note' and (jsonb_typeof(item->'note') is distinct from 'string' or length(item->>'note')>500))
    or (item ? 'name' and (jsonb_typeof(item->'name') is distinct from 'string' or length(item->>'name')>100)) then
   raise exception using errcode='PT400',message='등록 하차지의 업체명·주소·특이사항을 확인하세요.';end if;
 end loop;
 if (select count(distinct (dispatch_private.route_key(coalesce(value->>'origin','')),dispatch_private.route_key(coalesce(value->>'name','')),dispatch_private.route_key(value->>'destination'))) from jsonb_array_elements(items))<>jsonb_array_length(items) then
  raise exception using errcode='PT400',message='같은 하차지가 이미 등록돼 있습니다.';end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(tenant,87));
 select version into current_version from dispatch_private.company_settings where "companyId"=tenant for update;
 if coalesce(current_version,0)<>expected then raise exception using errcode='PT409',message='하차지 목록이 변경됐습니다. 다시 확인하세요.';end if;
 insert into dispatch_private.company_settings("companyId",version,destinations) values(tenant,expected+1,items)
  on conflict("companyId") do update set version=excluded.version,destinations=excluded.destinations;
 insert into dispatch_private.audit(actor,actor_id,action,detail) values(who.name,who.id,'하차지 목록',tenant||' · '||jsonb_array_length(items)||'개');
 perform dispatch_private.signal_company(tenant);
end $$;
revoke all on function public.dispatch_destinations_save(text,integer,jsonb) from public,anon,authenticated;
grant execute on function public.dispatch_destinations_save(text,integer,jsonb) to authenticated;

-- 상차지 목록 + 업체명 저장(기존 dispatch_origins_save와 같은 권한·검사, 업체명만 더 받는다).
create function public.dispatch_origins_names_save(tenant text,expected integer,items jsonb,names jsonb) returns void language plpgsql security definer
set search_path='' as $$
declare item jsonb;
begin
 if jsonb_typeof(names) is distinct from 'array' or jsonb_array_length(names)>100 then raise exception using errcode='PT400',message='상차 업체명을 확인하세요.';end if;
 for item in select value from jsonb_array_elements(names) loop
  if jsonb_typeof(item) is distinct from 'object' or jsonb_typeof(item->'origin') is distinct from 'string' or jsonb_typeof(item->'name') is distinct from 'string'
    or length(btrim(item->>'name')) not between 1 and 100
    or not exists(select from jsonb_array_elements_text(items) o where dispatch_private.route_key(o)=dispatch_private.route_key(item->>'origin')) then
   raise exception using errcode='PT400',message='상차 업체명을 확인하세요.';end if;
 end loop;
 if (select count(distinct dispatch_private.route_key(value->>'origin')) from jsonb_array_elements(names))<>jsonb_array_length(names) then
  raise exception using errcode='PT400',message='상차 업체명을 확인하세요.';end if;
 perform public.dispatch_origins_save(tenant,expected,items);
 update dispatch_private.company_settings set "originNames"=names where "companyId"=tenant;
end $$;
revoke all on function public.dispatch_origins_names_save(text,integer,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.dispatch_origins_names_save(text,integer,jsonb,jsonb) to authenticated;
commit;
