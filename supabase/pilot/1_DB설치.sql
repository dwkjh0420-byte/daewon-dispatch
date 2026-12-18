-- 대원물류 배차운영센터 가출시 DB 설치 (migration 001~016 + 하차지·차도리 코드 seed). 새 Supabase 프로젝트의 SQL Editor에 통째로 붙여넣고 Run 한 번.

-- ===== 202612010001_dispatch.sql =====
begin;

create schema dispatch_private;
revoke all on schema dispatch_private from public, anon, authenticated;
grant usage on schema dispatch_private to authenticated;

create table dispatch_private.profiles (
  id uuid primary key references auth.users(id) on delete restrict,
  "loginId" text unique not null check ("loginId" ~ '^[a-z0-9][a-z0-9._-]{2,39}$'),
  name text not null check (length(btrim(name)) between 1 and 100),
  "companyId" text not null check (length(btrim("companyId")) between 1 and 100),
  role text not null check (role in ('customer','admin')),
  active boolean not null default true
);

create table dispatch_private.orders (
  id uuid primary key,
  "companyId" text not null,
  "pickupAt" text not null check ("pickupAt" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}$'
    and to_char("pickupAt"::timestamp, 'YYYY-MM-DD"T"HH24:MI') = "pickupAt"),
  origin text not null check (length(btrim(origin)) between 1 and 250),
  destination text not null check (length(btrim(destination)) between 1 and 250),
  tonnage text not null check (length(btrim(tonnage)) between 1 and 80),
  cargo text not null check (length(btrim(cargo)) between 1 and 2000),
  notes text not null default '' check (length(notes) <= 2000),
  status text not null default '미배차' check (status in ('미배차','배차완료','운송완료')),
  vehicle text not null default '' check (length(vehicle) <= 80),
  driver text not null default '' check (length(driver) <= 100),
  phone text not null default '' check (length(phone) <= 50),
  version integer not null check (version > 0),
  "updatedAt" timestamptz not null default now(),
  check (status = '미배차' or (btrim(vehicle) <> '' and btrim(driver) <> '' and btrim(phone) <> ''))
);
create index dispatch_orders_tenant_date on dispatch_private.orders ("companyId", "pickupAt" desc);
create table dispatch_private.rates (
  id uuid primary key references dispatch_private.orders(id),
  bill bigint not null default 0 check (bill between 0 and 99999999999),
  pay bigint not null default 0 check (pay between 0 and 99999999999)
);
create table dispatch_private.audit (
  id uuid primary key default gen_random_uuid(),
  "orderId" text not null default '',
  actor text not null,
  actor_id uuid not null,
  subject_id uuid,
  transaction_id bigint not null default txid_current(),
  action text not null,
  at timestamptz not null default clock_timestamp(),
  detail text not null
);
create index dispatch_audit_at on dispatch_private.audit (at desc);

-- The only published table contains tenant-specific invalidations, never dispatch or rate data.
create table public.dispatch_signals (
  "companyId" text primary key,
  revision bigint not null default 1
);
alter table dispatch_private.profiles enable row level security;
alter table dispatch_private.orders enable row level security;
alter table dispatch_private.rates enable row level security;
alter table dispatch_private.audit enable row level security;
alter table public.dispatch_signals enable row level security;
revoke all on all tables in schema dispatch_private from public, anon, authenticated;
revoke all on public.dispatch_signals from public, anon, authenticated;
grant select on all tables in schema dispatch_private to authenticated;
grant select on public.dispatch_signals to authenticated;

create function dispatch_private.my_role() returns text language sql stable security definer
set search_path = '' as $$
  select role from dispatch_private.profiles where id = (select auth.uid()) and active
$$;
create function dispatch_private.my_company() returns text language sql stable security definer
set search_path = '' as $$
  select "companyId" from dispatch_private.profiles where id = (select auth.uid()) and active
$$;
create policy dispatch_profiles_read on dispatch_private.profiles for select to authenticated
  using ((select dispatch_private.my_role()) = 'admin'
    or (active and id = (select auth.uid())));
create policy dispatch_orders_read on dispatch_private.orders for select to authenticated
  using ((select dispatch_private.my_role()) = 'admin'
    or "companyId" = (select dispatch_private.my_company()));
create policy dispatch_rates_admin on dispatch_private.rates for select to authenticated
  using ((select dispatch_private.my_role()) = 'admin');
create policy dispatch_audit_admin on dispatch_private.audit for select to authenticated
  using ((select dispatch_private.my_role()) = 'admin');
create policy dispatch_signals_read on public.dispatch_signals for select to authenticated
  using ((select dispatch_private.my_role()) = 'admin'
    or "companyId" = (select dispatch_private.my_company()));

create function public.dispatch_actor() returns jsonb language plpgsql stable security invoker
set search_path = '' as $$
declare actor jsonb;
begin
  select to_jsonb(p) into actor from dispatch_private.profiles p where id = auth.uid() and active;
  if actor is null then raise exception using errcode='PT401', message='로그인이 필요합니다.'; end if;
  return actor;
end $$;

-- Only GoTrue's administrative API can set raw_app_meta_data. Account provisioning
-- and its audit event commit or roll back together with the corresponding Auth change.
create function dispatch_private.apply_account_command() returns trigger language plpgsql security definer
set search_path = '' as $$
declare
  cmd jsonb := new.raw_app_meta_data->'dispatch_command';
  manager dispatch_private.profiles%rowtype;
  target dispatch_private.profiles%rowtype;
  previous_cmd jsonb;
  record_action text;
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
    insert into dispatch_private.profiles(id,"loginId",name,"companyId",role)
      values (new.id,cmd->>'loginId',btrim(cmd->>'name'),btrim(cmd->>'companyId'),'customer') returning * into target;
    record_action := '고객사 계정 생성';
  elsif tg_op='UPDATE' and cmd->>'action'='update' then
    select * into target from dispatch_private.profiles where id=new.id and role='customer' for update;
    if not found then raise exception 'Customer account not found'; end if;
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

-- GoTrue can update a password and administrator metadata in separate statements of
-- the same transaction. Attribute self-service password changes after those statements.
create function dispatch_private.audit_password_change() returns trigger language plpgsql security definer
set search_path = '' as $$
declare target dispatch_private.profiles%rowtype;
begin
  select * into target from dispatch_private.profiles where id=new.id;
  if found and not exists (select from dispatch_private.audit where transaction_id=txid_current()
      and subject_id=new.id and action like '%비밀번호 변경%') then
    insert into dispatch_private.audit(actor,actor_id,subject_id,action,detail) values
      (target."loginId",target.id,target.id,'본인 비밀번호 변경',target."loginId");
  end if;
  return null;
end $$;

create function public.dispatch_state() returns jsonb language plpgsql stable security invoker
set search_path = '' as $$
declare actor jsonb := public.dispatch_actor(); is_admin boolean := actor->>'role' = 'admin';
begin
  return jsonb_build_object('actor', actor,
    'orders', coalesce((select jsonb_agg(
      to_jsonb(o) || case when is_admin then jsonb_build_object('bill',coalesce(f.bill,0),'pay',coalesce(f.pay,0))
        when o.status = '미배차' then jsonb_build_object('vehicle','','driver','','phone','') else '{}'::jsonb end
      order by o."pickupAt" desc, o.id) from dispatch_private.orders o
        left join dispatch_private.rates f on f.id = o.id), '[]'::jsonb),
    'accounts', case when is_admin then coalesce((select jsonb_agg(to_jsonb(p) order by p."companyId", p."loginId")
      from dispatch_private.profiles p where p.role = 'customer'), '[]'::jsonb) else '[]'::jsonb end,
    'audit', case when is_admin then coalesce((select jsonb_agg(to_jsonb(h) - array['actor_id','subject_id','transaction_id'] order by h.at desc)
      from dispatch_private.audit h), '[]'::jsonb) else '[]'::jsonb end);
end $$;

create function dispatch_private.signal_company(tenant text) returns void language sql
set search_path = '' as $$
  insert into public.dispatch_signals ("companyId") values (tenant)
  on conflict ("companyId") do update set revision = public.dispatch_signals.revision + 1
$$;

create function public.dispatch_save_orders(batch jsonb) returns void language plpgsql security definer
set search_path = '' as $$
declare
  who dispatch_private.profiles%rowtype;
  item jsonb; patch jsonb; k text; order_id uuid; expected integer; tenant text;
  old_row dispatch_private.orders%rowtype; updated dispatch_private.orders%rowtype;
  before_data jsonb; after_data jsonb; changes jsonb; id_count integer;
  allowed text[] := array['pickupAt','origin','destination','tonnage','cargo','notes'];
begin
  select * into who from dispatch_private.profiles where id = auth.uid() and active for share;
  if not found then raise exception using errcode='PT401', message='로그인이 필요합니다.'; end if;
  if who.role = 'admin' then allowed := allowed || array['status','vehicle','driver','phone','bill','pay']; end if;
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
      if k = any(array['bill','pay']) then
        if jsonb_typeof(patch->k) <> 'number' or patch->>k !~ '^[0-9]{1,11}$' then
          raise exception using errcode='PT400', message='운임은 0원 이상의 정수로 입력해 주세요.'; end if;
      elsif jsonb_typeof(patch->k) <> 'string' then
        raise exception using errcode='PT400', message='입력 형식을 확인해 주세요.';
      end if;
    end loop;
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
          patch->>'cargo',coalesce(patch->>'notes',''),coalesce(patch->>'status','미배차'),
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
      if who.role = 'customer' and old_row.status <> '미배차' then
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

create trigger dispatch_account_command after insert or update of raw_app_meta_data,encrypted_password
on auth.users for each row execute function dispatch_private.apply_account_command();
create constraint trigger dispatch_password_audit after update on auth.users deferrable initially deferred
  for each row when (old.encrypted_password is distinct from new.encrypted_password)
  execute function dispatch_private.audit_password_change();

create function public.dispatch_order_access(ids uuid[]) returns jsonb language sql stable security invoker
set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id',id,'companyId',"companyId",'status',status)), '[]'::jsonb)
  from dispatch_private.orders where id = any(ids)
$$;
create function public.dispatch_customer_account(target_id uuid) returns jsonb language sql stable security invoker
set search_path = '' as $$
  select to_jsonb(p) from dispatch_private.profiles p where id=target_id and role='customer'
    and (select dispatch_private.my_role())='admin'
$$;

revoke all on all functions in schema dispatch_private from public, anon, authenticated;
grant execute on function dispatch_private.my_role(), dispatch_private.my_company() to authenticated;
revoke all on function public.dispatch_actor(), public.dispatch_state(), public.dispatch_save_orders(jsonb),
  public.dispatch_order_access(uuid[]), public.dispatch_customer_account(uuid)
  from public, anon, authenticated;
grant execute on function public.dispatch_actor(), public.dispatch_state(), public.dispatch_save_orders(jsonb),
  public.dispatch_order_access(uuid[]), public.dispatch_customer_account(uuid)
  to authenticated;
do $$ begin
  if exists (select 1 from pg_publication where pubname='supabase_realtime')
     and not exists (select 1 from pg_publication_tables where pubname='supabase_realtime'
       and schemaname='public' and tablename='dispatch_signals') then
    alter publication supabase_realtime add table public.dispatch_signals;
  end if;
end $$;
commit;


-- ===== 202612010002_company_quotes.sql =====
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


-- ===== 202612010003_exception_origins.sql =====
-- Allow per-request exception origins; all tenant and field permissions remain enforced.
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


-- ===== 202612010004_simple_schedule.sql =====
alter table dispatch_private.orders
 add column "pickupMode" text not null default 'time' check("pickupMode" in ('now','time')),
 add column "arrivalMode" text not null default 'instant' check("arrivalMode" in ('instant','same','next')),
 add column "arrivalTime" text not null default '';
alter table dispatch_private.orders add constraint dispatch_arrival_schedule check (
 ("arrivalMode"='instant' and "arrivalTime"='') or
 ("arrivalMode" in ('same','next') and "arrivalTime" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
  and ("arrivalMode"<>'next' or "arrivalTime"<'09:00')
  and ("arrivalMode"<>'same' or "arrivalTime">=substring("pickupAt" from 12 for 5)))
);
-- Allow per-request exception origins; all tenant and field permissions remain enforced.
create or replace function public.dispatch_save_orders(batch jsonb) returns void language plpgsql security definer
set search_path = '' as $$
declare
  who dispatch_private.profiles%rowtype;
  item jsonb; patch jsonb; k text; order_id uuid; expected integer; tenant text;
  old_row dispatch_private.orders%rowtype; updated dispatch_private.orders%rowtype;
  before_data jsonb; after_data jsonb; changes jsonb; id_count integer;
  amount bigint; cfg dispatch_private.company_settings%rowtype; incoming_origin text;
  allowed text[] := array['pickupAt','origin','destination','tonnage','cargo','notes','pickupMode','arrivalMode','arrivalTime'];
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
        (id,"companyId","pickupAt",origin,destination,tonnage,cargo,notes,status,vehicle,driver,phone,version,"pickupMode","arrivalMode","arrivalTime")
        values (order_id,tenant,patch->>'pickupAt',patch->>'origin',patch->>'destination',patch->>'tonnage',
          patch->>'cargo',coalesce(patch->>'notes',''),coalesce(patch->>'status','배차전'),
          coalesce(patch->>'vehicle',''),coalesce(patch->>'driver',''),coalesce(patch->>'phone',''),1,coalesce(patch->>'pickupMode','time'),coalesce(patch->>'arrivalMode','instant'),coalesce(patch->>'arrivalTime',''))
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


-- ===== 202612010005_customer_origins_pallets.sql =====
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


-- ===== 202612010006_friday_distance.sql =====
begin;
alter table dispatch_private.orders
 add column "arrivalDate" text not null default '',
 add column "distanceKm" double precision check("distanceKm" between 0 and 3000);
alter table dispatch_private.orders drop constraint "orders_arrivalMode_check";
alter table dispatch_private.orders drop constraint dispatch_arrival_schedule;
alter table dispatch_private.orders add constraint "orders_arrivalMode_check" check("arrivalMode" in ('instant','same','next','date'));
alter table dispatch_private.orders add constraint dispatch_arrival_schedule check (
 ("arrivalMode"='instant' and "arrivalTime"='') or
 ("arrivalMode" in ('same','next') and "arrivalTime" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
  and ("arrivalMode"<>'next' or "arrivalTime"<'09:00')
  and ("arrivalMode"<>'same' or "arrivalTime">=substring("pickupAt" from 12 for 5))) or
 ("arrivalMode"='date' and "arrivalTime" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
  and extract(isodow from "pickupAt"::timestamp)=5
  and "arrivalDate" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
  and "arrivalDate"::date > "pickupAt"::date and "arrivalDate"::date <= "pickupAt"::date+3)
);
create or replace function public.dispatch_save_orders(batch jsonb) returns void language plpgsql security definer
set search_path = '' as $$
declare
  who dispatch_private.profiles%rowtype;
  item jsonb; patch jsonb; k text; order_id uuid; expected integer; tenant text;
  old_row dispatch_private.orders%rowtype; updated dispatch_private.orders%rowtype;
  before_data jsonb; after_data jsonb; changes jsonb; id_count integer;
  amount bigint; cfg dispatch_private.company_settings%rowtype; incoming_origin text;
  allowed text[] := array['pickupAt','origin','destination','tonnage','cargo','notes','pickupMode','arrivalMode','arrivalTime','palletCount','arrivalDate','distanceKm'];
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
        (id,"companyId","pickupAt",origin,destination,tonnage,cargo,notes,status,vehicle,driver,phone,version,"pickupMode","arrivalMode","arrivalTime","palletCount","arrivalDate","distanceKm")
        values (order_id,tenant,patch->>'pickupAt',patch->>'origin',patch->>'destination',patch->>'tonnage',
          patch->>'cargo',coalesce(patch->>'notes',''),coalesce(patch->>'status','배차전'),
          coalesce(patch->>'vehicle',''),coalesce(patch->>'driver',''),coalesce(patch->>'phone',''),1,coalesce(patch->>'pickupMode','time'),coalesce(patch->>'arrivalMode','instant'),coalesce(patch->>'arrivalTime',''),coalesce((patch->>'palletCount')::integer,0),coalesce(patch->>'arrivalDate',''),(patch->>'distanceKm')::double precision)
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


-- ===== 202612010007_distance_rates.sql =====
-- 업체별 거리 구간 단가: 지역별(구간) 단가가 없으면 도로거리(km)가 maxKm 이하인 가장 짧은 구간 금액을 적용한다.
begin;
alter table dispatch_private.company_quotes add column "distanceRates" jsonb not null default '[]'
  check(jsonb_typeof("distanceRates")='array' and jsonb_array_length("distanceRates")<=500);

create function dispatch_private.quote_amount(tenant text,origin text,destination text,tonnage text,km double precision) returns bigint language sql stable
set search_path='' as $$
 with bands as (
   select b->>'tonnage' t,(b->>'maxKm')::double precision k,(b->>'bill')::bigint bill
   from dispatch_private.company_quotes q, jsonb_array_elements(q."distanceRates") b where q."companyId"=tenant),
 exact as (select * from bands where dispatch_private.ton_key(t)=dispatch_private.ton_key(tonnage)),
 loose as (select * from bands where dispatch_private.ton_key(pg_catalog.regexp_replace(t,'\([^)]*\)','','g'))
   =dispatch_private.ton_key(pg_catalog.regexp_replace(tonnage,'\([^)]*\)','','g'))),
 pick as (select * from exact union all
   select * from loose where not exists(select from exact) and (select count(distinct dispatch_private.ton_key(t)) from loose)=1)
 select coalesce(dispatch_private.quote_amount(tenant,origin,destination,tonnage),
  (select bill from pick where tonnage<>'차종 확인' and km is not null and km<=k order by k limit 1))
$$;
revoke all on function dispatch_private.quote_amount(text,text,text,text,double precision) from public,anon,authenticated;

create or replace function public.dispatch_settings() returns jsonb language plpgsql stable security invoker
set search_path='' as $$
declare who jsonb:=public.dispatch_actor();
begin
  return coalesce((select jsonb_agg(to_jsonb(c)||jsonb_build_object('rates',coalesce(q.rates,'[]'),'quoteFile',coalesce(q."quoteFile",''),'distanceRates',coalesce(q."distanceRates",'[]')))
    from dispatch_private.company_settings c left join dispatch_private.company_quotes q using("companyId")),'[]');
end $$;

create or replace function public.dispatch_settings_save(payload jsonb) returns void language plpgsql security definer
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
  if jsonb_typeof(coalesce(payload->'distanceRates','[]')) is distinct from 'array' or jsonb_array_length(coalesce(payload->'distanceRates','[]'))>500 then
    raise exception using errcode='PT400',message='거리 구간별 단가는 500행까지 저장할 수 있습니다.';end if;
  for item in select value from jsonb_array_elements(coalesce(payload->'distanceRates','[]')) loop
    if jsonb_typeof(item->'tonnage') is distinct from 'string' or length(btrim(item->>'tonnage')) not between 1 and 80
      or jsonb_typeof(item->'maxKm') is distinct from 'number' or (item->>'maxKm')::double precision<=0 or (item->>'maxKm')::double precision>3000
      or jsonb_typeof(item->'bill') is distinct from 'number' or item->>'bill' !~ '^[0-9]{1,11}$' then
      raise exception using errcode='PT400',message='거리 구간별 단가의 톤수·거리·청구금액을 확인하세요.';end if;
  end loop;
  if (select count(distinct (dispatch_private.ton_key(b->>'tonnage'),(b->>'maxKm')::double precision)) from jsonb_array_elements(coalesce(payload->'distanceRates','[]')) b)
    <>jsonb_array_length(coalesce(payload->'distanceRates','[]')) then
    raise exception using errcode='PT400',message='같은 톤수·거리의 구간 단가가 중복됩니다.';end if;
  select count(*) into route_count from (select distinct dispatch_private.route_key(r->>'origin'),dispatch_private.route_key(r->>'destination'),dispatch_private.ton_key(r->>'tonnage') from jsonb_array_elements(payload->'rates') r) keys;
  if route_count<>jsonb_array_length(payload->'rates') then raise exception using errcode='PT400',message='견적 구간과 톤수가 중복됩니다.';end if;
  insert into dispatch_private.company_settings values(tenant,expected+1,payload->'origins',payload->>'defaultOrigin',(payload->>'lockedOrigin')::boolean)
    on conflict("companyId") do update set version=excluded.version,origins=excluded.origins,"defaultOrigin"=excluded."defaultOrigin","lockedOrigin"=excluded."lockedOrigin";
  insert into dispatch_private.company_quotes("companyId",rates,"quoteFile","distanceRates") values(tenant,payload->'rates',payload->>'quoteFile',coalesce(payload->'distanceRates','[]'))
    on conflict("companyId") do update set rates=excluded.rates,"quoteFile"=excluded."quoteFile","distanceRates"=excluded."distanceRates";
  insert into dispatch_private.audit(actor,actor_id,action,detail) values(who.name,who.id,'업체 설정',tenant||' · 지역 단가 '||route_count||'건 · 거리 구간 '||jsonb_array_length(coalesce(payload->'distanceRates','[]'))||'건 · '||(payload->>'quoteFile'));
  perform dispatch_private.signal_company(tenant);
exception when invalid_text_representation or numeric_value_out_of_range then
  raise exception using errcode='PT400',message='업체 설정의 형식을 확인하세요.';
end $$;

create or replace function public.dispatch_rates_apply(tenant text,expected integer) returns void language plpgsql security definer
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
    amount:=dispatch_private.quote_amount(tenant,o.origin,o.destination,o.tonnage,o."distanceKm");
    update dispatch_private.rates set bill=coalesce(amount,0),"billSource"=case when amount is null then 'unmatched' else 'quote' end where id=o.id;
    update dispatch_private.orders set version=version+1,"updatedAt"=clock_timestamp() where id=o.id;
    insert into dispatch_private.audit("orderId",actor,actor_id,action,detail)
      values(o.id::text,who.name,who.id,'견적표 적용',coalesce(amount::text,'견적 확인'));
  end loop;
  perform dispatch_private.signal_company(tenant);
end $$;

create or replace function public.dispatch_save_orders(batch jsonb) returns void language plpgsql security definer
set search_path = '' as $$
declare
  who dispatch_private.profiles%rowtype;
  item jsonb; patch jsonb; k text; order_id uuid; expected integer; tenant text;
  old_row dispatch_private.orders%rowtype; updated dispatch_private.orders%rowtype;
  before_data jsonb; after_data jsonb; changes jsonb; id_count integer;
  amount bigint; cfg dispatch_private.company_settings%rowtype; incoming_origin text;
  allowed text[] := array['pickupAt','origin','destination','tonnage','cargo','notes','pickupMode','arrivalMode','arrivalTime','palletCount','arrivalDate','distanceKm'];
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
        (id,"companyId","pickupAt",origin,destination,tonnage,cargo,notes,status,vehicle,driver,phone,version,"pickupMode","arrivalMode","arrivalTime","palletCount","arrivalDate","distanceKm")
        values (order_id,tenant,patch->>'pickupAt',patch->>'origin',patch->>'destination',patch->>'tonnage',
          patch->>'cargo',coalesce(patch->>'notes',''),coalesce(patch->>'status','배차전'),
          coalesce(patch->>'vehicle',''),coalesce(patch->>'driver',''),coalesce(patch->>'phone',''),1,coalesce(patch->>'pickupMode','time'),coalesce(patch->>'arrivalMode','instant'),coalesce(patch->>'arrivalTime',''),coalesce((patch->>'palletCount')::integer,0),coalesce(patch->>'arrivalDate',''),(patch->>'distanceKm')::double precision)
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

commit;


-- ===== 202612010008_dispatchers_urgent.sql =====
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


-- ===== 202612010009_bill_visibility.sql =====
-- 2026-12-17 업체별 청구금액 공개/비공개
-- * company_settings."showBill": true면 그 고객사 화면에 청구금액을 보여준다.
--   기본값 false(비공개, 월말 일괄 청구). 지급운임·운임 적용방식은 계속 관리자만 본다.
-- * dispatch_billing_save: 관리자가 업체별로 공개 여부를 바꾼다. 단가 설정 version은 올리지 않는다.
begin;
alter table dispatch_private.company_settings add column "showBill" boolean not null default false;

-- 고객사 본인 업체가 공개 설정일 때만 청구금액을 돌려준다(rates 표는 관리자 전용 RLS라 정의자 권한으로 읽는다).
create function dispatch_private.customer_bills() returns jsonb language sql stable security definer
set search_path = '' as $$
  select coalesce(jsonb_object_agg(f.id::text, f.bill), '{}'::jsonb)
  from dispatch_private.rates f
  join dispatch_private.orders o on o.id = f.id
  join dispatch_private.company_settings c on c."companyId" = o."companyId" and c."showBill"
  join dispatch_private.profiles p on p.id = auth.uid() and p.active and p.role = 'customer' and p."companyId" = o."companyId"
$$;
revoke all on function dispatch_private.customer_bills() from public, anon, authenticated;
grant execute on function dispatch_private.customer_bills() to authenticated;

create or replace function public.dispatch_state() returns jsonb language plpgsql stable security invoker
set search_path = '' as $$
declare actor jsonb := public.dispatch_actor(); is_admin boolean := actor->>'role' = 'admin';
  shown boolean := false; bills jsonb := '{}'::jsonb;
begin
  if not is_admin then
    shown := exists(select from dispatch_private.company_settings c where c."companyId" = actor->>'companyId' and c."showBill");
    if shown then bills := dispatch_private.customer_bills(); end if;
  end if;
  return jsonb_build_object('actor', actor,
    'orders', coalesce((select jsonb_agg(
      to_jsonb(o) || case when is_admin then jsonb_build_object('bill',coalesce(f.bill,0),'pay',coalesce(f.pay,0),'billSource',f."billSource")
        else (case when o.status = '배차전' then jsonb_build_object('vehicle','','driver','','phone','') else '{}'::jsonb end)
          || (case when shown then jsonb_build_object('bill', coalesce((bills->>(o.id::text))::bigint, 0)) else '{}'::jsonb end) end
      order by o."pickupAt" desc, o.id) from dispatch_private.orders o
        left join dispatch_private.rates f on f.id = o.id), '[]'::jsonb),
    'accounts', case when is_admin then coalesce((select jsonb_agg(to_jsonb(p) order by p.role desc, p."companyId", p."loginId")
      from dispatch_private.profiles p), '[]'::jsonb) else '[]'::jsonb end,
    'audit', case when is_admin then coalesce((select jsonb_agg(to_jsonb(h) - array['actor_id','subject_id','transaction_id'] order by h.at desc)
      from dispatch_private.audit h), '[]'::jsonb) else '[]'::jsonb end);
end $$;

create function public.dispatch_billing_save(tenant text, visible boolean) returns void language plpgsql security definer
set search_path = '' as $$
declare who dispatch_private.profiles%rowtype;
begin
  select * into who from dispatch_private.profiles where id = auth.uid() and active and role = 'admin' for share;
  if not found then raise exception using errcode='PT403', message='관리자 권한이 필요합니다.'; end if;
  if tenant is null or visible is null or length(tenant) not between 1 and 100
     or not exists(select from dispatch_private.profiles where "companyId" = tenant and role = 'customer') then
    raise exception using errcode='PT400', message='등록된 고객사를 선택하세요.'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(tenant, 87));
  insert into dispatch_private.company_settings("companyId", version, "showBill") values(tenant, 1, visible)
    on conflict("companyId") do update set "showBill" = excluded."showBill";
  insert into dispatch_private.audit(actor, actor_id, action, detail) values
    (who.name, who.id, '청구금액 공개', tenant || ' · ' || case when visible then '공개' else '비공개(월말 청구)' end);
  perform dispatch_private.signal_company(tenant);
end $$;

revoke all on function public.dispatch_billing_save(text, boolean) from public, anon, authenticated;
grant execute on function public.dispatch_billing_save(text, boolean) to authenticated;
commit;


-- ===== 202612010010_optional_cargo.sql =====
-- 2026-12-17 화물정보 선택 입력
-- 화물은 배차팀이 이미 아는 경우가 많아 필수에서 뺀다. 빈 값('')을 허용하고, 값이 오지 않으면 ''로 저장한다.
begin;
alter table dispatch_private.orders drop constraint if exists orders_cargo_check;
alter table dispatch_private.orders alter column cargo set default '';
alter table dispatch_private.orders add constraint orders_cargo_check check (length(cargo) <= 2000);

create function dispatch_private.blank_cargo() returns trigger language plpgsql
set search_path = '' as $$
begin
  new.cargo := btrim(coalesce(new.cargo, ''));
  return new;
end $$;
revoke all on function dispatch_private.blank_cargo() from public, anon, authenticated;
create trigger dispatch_blank_cargo before insert or update of cargo on dispatch_private.orders
  for each row execute function dispatch_private.blank_cargo();
commit;


-- ===== 202612010011_saved_destinations.sql =====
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


-- ===== 202612010012_order_alerts.sql =====
-- 12/17: 배차관리자 PC 알림 프로그램용 오더 접수·수정 목록.
-- 변경이력(audit)에서 since 이후의 '배차 접수'·'배차 수정'을 시간순으로 돌려준다.
-- 늦게 커밋된 기록을 놓치지 않도록 2분을 겹쳐 읽고, 프로그램이 이력 id로 중복을 거른다.
-- 한 번에 1000건을 넘으면 more=true와 마지막 시각을 주고, 다음 호출은 겹치지 않게(overlap=false) 이어 읽는다.
begin;

create index if not exists dispatch_audit_alerts on dispatch_private.audit (at)
  where action in ('배차 접수','배차 수정');

create or replace function public.dispatch_alerts(since timestamptz default null, overlap boolean default true) returns jsonb
language plpgsql stable security invoker
set search_path = '' as $$
declare
  actor jsonb := public.dispatch_actor();
  top timestamptz := clock_timestamp();
  items jsonb; total integer; last_at timestamptz;
begin
  if actor->>'role' is distinct from 'admin' then
    raise exception using errcode='PT403', message='배차관리자 계정만 알림을 받을 수 있습니다.';
  end if;
  if since is null then
    return jsonb_build_object('cursor', top, 'more', false, 'events', '[]'::jsonb);
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', h.id, 'at', h.at, 'action', h.action, 'orderId', h."orderId", 'actor', h.actor,
      'actorId', h.actor_id, 'byRole', coalesce(p.role, ''), 'detail', h.detail,
      'order', case when o.id is null then null else jsonb_build_object(
        'companyId', o."companyId", 'pickupAt', o."pickupAt", 'origin', o.origin, 'originName', o."originName",
        'destination', o.destination, 'destinationName', o."destinationName", 'tonnage', o.tonnage,
        'palletCount', o."palletCount", 'urgent', o.urgent, 'status', o.status) end
    ) order by h.at, h.id), '[]'::jsonb), count(*), max(h.at)
    into items, total, last_at
  from (select a.* from dispatch_private.audit a
         where a.action in ('배차 접수','배차 수정')
           and a.at > since - case when overlap then interval '2 minutes' else interval '0' end and a.at <= top
         order by a.at, a.id limit 1000) h
  left join dispatch_private.profiles p on p.id = h.actor_id
  left join dispatch_private.orders o on o.id::text = h."orderId";
  return jsonb_build_object('cursor', case when total >= 1000 then last_at else top end,
    'more', total >= 1000, 'events', items);
end $$;

revoke all on function public.dispatch_alerts(timestamptz,boolean) from public, anon, authenticated;
grant execute on function public.dispatch_alerts(timestamptz,boolean) to authenticated;
commit;


-- ===== 202612010013_chadori_report.sql =====
-- 2026-12-17 차도리 배차일보 내려받기
-- * dispatch_private.partner_codes: 차도리 거래처 코드표 한 벌(매출처·매입처 공통) {version, codes:[{name, code, main?}]}.
--   같은 이름에 코드가 여럿이면 배차일보를 처음 내려받을 때 고른 코드에 main=true를 둔다.
-- * dispatch_private.order_buyers: 오더별 매입처(24시콜·원콜·화물맨 등 코드표의 이름). 관리자만 보고 고친다.
--   배차일보용 정보라 오더 version을 올리지 않는다(고치던 오더와 충돌하지 않고, PC 알림도 나가지 않는다).
-- * 12/18: 같은 표에 배차관리자 비고(remark, 200자, 차도리 AG 비고)·오더NO(order_no, 50자, 차도리 AF 오더/기타)도 둔다.
--   items의 buyer·remark·orderNo는 보낸 것만 고친다.
-- * dispatch_report(): 관리자에게 코드표와 매입처를 준다(lib/supabase-server.ts productionRead가 오더에 합친다).
begin;
create table dispatch_private.partner_codes (
  id integer primary key default 1 check (id = 1),
  version integer not null default 0 check (version >= 0),
  codes jsonb not null default '[]' check (jsonb_typeof(codes) = 'array' and jsonb_array_length(codes) <= 5000)
);
insert into dispatch_private.partner_codes(id) values (1);
create table dispatch_private.order_buyers (
  id uuid primary key references dispatch_private.orders(id) on delete cascade,
  buyer text not null default '' check (length(buyer) <= 100),
  remark text not null default '' check (length(remark) <= 200),
  order_no text not null default '' check (length(order_no) <= 50)
);
alter table dispatch_private.partner_codes enable row level security;
alter table dispatch_private.order_buyers enable row level security;

create function public.dispatch_report() returns jsonb language plpgsql stable security definer
set search_path = '' as $$
begin
  if not exists (select from dispatch_private.profiles where id = auth.uid() and active and role = 'admin') then
    raise exception using errcode='PT403', message='관리자 권한이 필요합니다.'; end if;
  return jsonb_build_object(
    'codes', (select codes from dispatch_private.partner_codes where id = 1),
    'codesVersion', (select version from dispatch_private.partner_codes where id = 1),
    'buyers', coalesce((select jsonb_object_agg(b.id::text, b.buyer) from dispatch_private.order_buyers b where b.buyer <> ''), '{}'::jsonb),
    'remarks', coalesce((select jsonb_object_agg(b.id::text, b.remark) from dispatch_private.order_buyers b where b.remark <> ''), '{}'::jsonb),
    'orderNos', coalesce((select jsonb_object_agg(b.id::text, b.order_no) from dispatch_private.order_buyers b where b.order_no <> ''), '{}'::jsonb));
end $$;

create function public.dispatch_codes_save(expected integer, items jsonb) returns void language plpgsql security definer
set search_path = '' as $$
declare who dispatch_private.profiles%rowtype; current_version integer; before_count integer; item jsonb;
begin
  select * into who from dispatch_private.profiles where id = auth.uid() and active and role = 'admin' for share;
  if not found then raise exception using errcode='PT403', message='관리자 권한이 필요합니다.'; end if;
  if expected is null or expected < 0 or jsonb_typeof(items) is distinct from 'array' or jsonb_array_length(items) > 5000 then
    raise exception using errcode='PT400', message='거래처 코드는 5000개까지 저장할 수 있습니다.'; end if;
  for item in select value from jsonb_array_elements(items) loop
    if jsonb_typeof(item) is distinct from 'object' or jsonb_typeof(item->'name') is distinct from 'string'
      or length(btrim(item->>'name')) not between 1 and 100 or item->>'name' <> btrim(item->>'name')
      or jsonb_typeof(item->'code') is distinct from 'string' or item->>'code' !~ '^[0-9A-Za-z][0-9A-Za-z-]{0,19}$'
      or (item ? 'main' and jsonb_typeof(item->'main') is distinct from 'boolean') then
      raise exception using errcode='PT400', message='거래처 이름(100자까지)과 코드(숫자·영문 20자까지)를 확인하세요.'; end if;
  end loop;
  if (select count(distinct (lower(regexp_replace(value->>'name', '\s', '', 'g')), value->>'code')) from jsonb_array_elements(items)) <> jsonb_array_length(items) then
    raise exception using errcode='PT400', message='같은 이름·코드가 두 번 있습니다.'; end if;
  if exists (select from jsonb_array_elements(items) where (value->>'main')::boolean
      group by lower(regexp_replace(value->>'name', '\s', '', 'g')) having count(*) > 1) then
    raise exception using errcode='PT400', message='대표 코드는 이름마다 하나만 고를 수 있습니다.'; end if;
  select version, jsonb_array_length(codes) into current_version, before_count from dispatch_private.partner_codes where id = 1 for update;
  if current_version is distinct from expected then
    raise exception using errcode='PT409', message='다른 사람이 거래처 코드를 먼저 고쳤습니다. 다시 확인하세요.'; end if;
  update dispatch_private.partner_codes set version = expected + 1, codes = items where id = 1;
  insert into dispatch_private.audit(actor, actor_id, action, detail)
    values (who.name, who.id, '거래처 코드', before_count || '개 → ' || jsonb_array_length(items) || '개');
end $$;

create function public.dispatch_buyers_save(items jsonb) returns void language plpgsql security definer
set search_path = '' as $$
declare who dispatch_private.profiles%rowtype; item jsonb; target dispatch_private.orders%rowtype; old_buyer text; new_buyer text; old_remark text; new_remark text; old_no text; new_no text;
begin
  select * into who from dispatch_private.profiles where id = auth.uid() and active and role = 'admin' for share;
  if not found then raise exception using errcode='PT403', message='관리자 권한이 필요합니다.'; end if;
  if jsonb_typeof(items) is distinct from 'array' or jsonb_array_length(items) not between 1 and 500 then
    raise exception using errcode='PT400', message='한 번에 1~500건의 매입처를 저장할 수 있습니다.'; end if;
  for item in select value from jsonb_array_elements(items) order by value->>'id' loop
    if jsonb_typeof(item) is distinct from 'object' or not (item ? 'buyer' or item ? 'remark' or item ? 'orderNo')
      or (item ? 'buyer' and (jsonb_typeof(item->'buyer') is distinct from 'string' or length(item->>'buyer') > 100))
      or (item ? 'remark' and (jsonb_typeof(item->'remark') is distinct from 'string' or length(item->>'remark') > 200))
      or (item ? 'orderNo' and (jsonb_typeof(item->'orderNo') is distinct from 'string' or length(item->>'orderNo') > 50))
      or coalesce(item->>'id', '') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
      raise exception using errcode='PT400', message='매입처는 100자, 비고는 200자, 오더NO는 50자까지 입력할 수 있습니다.'; end if;
    select * into target from dispatch_private.orders where id = (item->>'id')::uuid for share;
    if not found then raise exception using errcode='PT404', message='오더를 찾을 수 없습니다.'; end if;
    select buyer, remark, order_no into old_buyer, old_remark, old_no from dispatch_private.order_buyers where id = target.id for update;
    old_buyer := coalesce(old_buyer, ''); old_remark := coalesce(old_remark, ''); old_no := coalesce(old_no, '');
    new_buyer := case when item ? 'buyer' then btrim(item->>'buyer') else old_buyer end;
    new_remark := case when item ? 'remark' then btrim(item->>'remark') else old_remark end;
    new_no := case when item ? 'orderNo' then btrim(item->>'orderNo') else old_no end;
    if old_buyer = new_buyer and old_remark = new_remark and old_no = new_no then continue; end if;
    insert into dispatch_private.order_buyers(id, buyer, remark, order_no) values (target.id, new_buyer, new_remark, new_no)
      on conflict (id) do update set buyer = excluded.buyer, remark = excluded.remark, order_no = excluded.order_no;
    if old_buyer <> new_buyer then
      insert into dispatch_private.audit("orderId", actor, actor_id, action, detail)
        values (target.id::text, who.name, who.id, '매입처', coalesce(nullif(old_buyer, ''), '없음') || ' → ' || coalesce(nullif(new_buyer, ''), '없음')); end if;
    if old_remark <> new_remark then
      insert into dispatch_private.audit("orderId", actor, actor_id, action, detail)
        values (target.id::text, who.name, who.id, '비고', coalesce(nullif(old_remark, ''), '없음') || ' → ' || coalesce(nullif(new_remark, ''), '없음')); end if;
    if old_no <> new_no then
      insert into dispatch_private.audit("orderId", actor, actor_id, action, detail)
        values (target.id::text, who.name, who.id, '오더NO', coalesce(nullif(old_no, ''), '없음') || ' → ' || coalesce(nullif(new_no, ''), '없음')); end if;
    perform dispatch_private.signal_company(target."companyId");
  end loop;
end $$;

revoke all on function public.dispatch_report(), public.dispatch_codes_save(integer, jsonb), public.dispatch_buyers_save(jsonb) from public, anon, authenticated;
grant execute on function public.dispatch_report(), public.dispatch_codes_save(integer, jsonb), public.dispatch_buyers_save(jsonb) to authenticated;
commit;


-- ===== 202612010014_self_companies.sql =====
-- 2026-12-18 담당업체는 배차관리자 본인만 고른다.
-- * 총관리자가 다른 배차관리자의 담당업체를 정하던 길을 막는다.
-- * 담당업체는 여전히 화면 기본 보기와 알림 범위일 뿐 권한 범위가 아니다(배차관리자는 모든 업체 오더를 볼 수 있다).
begin;
create or replace function public.dispatch_staff_companies(target_id uuid, items jsonb) returns void language plpgsql security definer
set search_path = '' as $$
declare who dispatch_private.profiles%rowtype;
begin
  select * into who from dispatch_private.profiles where id=auth.uid() and active and role='admin' for update;
  if not found then raise exception using errcode='PT403', message='관리자 권한이 필요합니다.'; end if;
  if target_id is distinct from who.id or who.master then
    raise exception using errcode='PT403', message='담당업체는 배차관리자 본인만 고를 수 있습니다.'; end if;
  if jsonb_typeof(items) is distinct from 'array' or jsonb_array_length(items)>500
     or exists(select from jsonb_array_elements(items) e where jsonb_typeof(e.value)<>'string'
       or length(btrim(e.value#>>'{}')) not between 1 and 100)
     or (select count(distinct e.value) from jsonb_array_elements(items) e)<>jsonb_array_length(items) then
    raise exception using errcode='PT400', message='담당업체 목록을 확인하세요.'; end if;
  update dispatch_private.profiles set companies=items where id=who.id;
  insert into dispatch_private.audit(actor,actor_id,subject_id,action,detail) values
    (who.name || ' (' || who."loginId" || ')',who.id,who.id,'담당업체',who."loginId" || ' · ' || jsonb_array_length(items) || '개');
end $$;
revoke all on function public.dispatch_staff_companies(uuid,jsonb) from public, anon, authenticated;
grant execute on function public.dispatch_staff_companies(uuid,jsonb) to authenticated;
commit;


-- ===== 202612010015_contacts_password.sql =====
-- 2026-12-18 정환: 고객사가 비밀번호를 직접 바꾸고, 자기 회사 담당자를 추가한다.
-- * 본인 비밀번호 변경: 모든 계정(고객사·배차관리자·총관리자)이 자기 계정만(by = 본인, active 변경 없음).
-- * 고객사 담당자 추가: 사용 중인 고객사 계정이 같은 고객사명의 고객사 계정만 만든다. 아이디는 서버가 정한다(print01 → print02).
-- * 고객사는 자기 회사 담당자 목록(아이디·이름·상태)만 본다.
begin;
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
  select * into manager from dispatch_private.profiles where id=(cmd->>'by')::uuid and active for share;
  if not found then raise exception using errcode='PT403', message='관리자 권한이 필요합니다.'; end if;
  if cmd->>'action'='create' and not exists(select from dispatch_private.profiles where id=new.id) then
    if new.email is distinct from ((cmd->>'loginId') || '@dispatch.internal.example') then
      raise exception 'Invalid account identity'; end if;
    if new_role not in ('customer','admin') then raise exception 'Invalid account role'; end if;
    if manager.role<>'admin' and (new_role<>'customer' or btrim(cmd->>'companyId') is distinct from manager."companyId") then
      raise exception using errcode='PT403', message='자기 회사 담당자만 추가할 수 있습니다.'; end if;
    if new_role='admin' and not manager.master then
      raise exception using errcode='PT403', message='배차관리자 계정은 총관리자만 만들 수 있습니다.'; end if;
    insert into dispatch_private.profiles(id,"loginId",name,"companyId",role,master)
      values (new.id,cmd->>'loginId',btrim(cmd->>'name'),btrim(cmd->>'companyId'),new_role,false) returning * into target;
    record_action := case when new_role='admin' then '배차관리자 계정 생성'
      when manager.role<>'admin' then '담당자 추가' else '고객사 계정 생성' end;
  elsif tg_op='UPDATE' and cmd->>'action'='update' then
    select * into target from dispatch_private.profiles where id=new.id for update;
    if not found then raise exception 'Account not found'; end if;
    if target.id=manager.id then
      -- 본인: 비밀번호만 바꾼다.
      if cmd ? 'active' or not coalesce((cmd->>'resetPassword')::boolean,false) then
        raise exception using errcode='PT403', message='본인 계정은 비밀번호만 바꿀 수 있습니다.'; end if;
    elsif manager.role<>'admin' then
      raise exception using errcode='PT403', message='관리자 권한이 필요합니다.';
    elsif target.role='admin' and not manager.master then
      raise exception using errcode='PT403', message='배차관리자 계정은 총관리자만 관리할 수 있습니다.';
    end if;
    if cmd ? 'active' then update dispatch_private.profiles set active=(cmd->>'active')::boolean
      where id=target.id returning * into target; end if;
    record_action := concat_ws(' · ',case when cmd ? 'active' then
      case when target.active then '계정 활성화' else '계정 비활성화' end end,
      case when (cmd->>'resetPassword')::boolean then
        case when target.id=manager.id then '비밀번호 변경(본인)' else '비밀번호 변경' end end);
  else
    raise exception 'Invalid dispatch account operation';
  end if;
  insert into dispatch_private.audit(actor,actor_id,subject_id,action,detail) values
    (manager.name || ' (' || manager."loginId" || ')',manager.id,target.id,record_action,
      target."companyId" || ' / ' || target."loginId");
  perform dispatch_private.signal_company(target."companyId");
  return new;
end $$;
revoke all on function dispatch_private.apply_account_command() from public, anon, authenticated;

-- 고객사 화면 '담당자' 목록: 자기 회사 고객사 계정만, 필요한 칸만.
create or replace function public.dispatch_company_contacts() returns jsonb language sql stable security definer
set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id',p.id,'loginId',p."loginId",'name',p.name,'companyId',p."companyId",
    'role',p.role,'active',p.active) order by p."loginId"),'[]'::jsonb)
  from dispatch_private.profiles p
  join dispatch_private.profiles me on me.id=(select auth.uid()) and me.active and me.role='customer'
  where p.role='customer' and p."companyId"=me."companyId"
$$;
revoke all on function public.dispatch_company_contacts() from public, anon, authenticated;
grant execute on function public.dispatch_company_contacts() to authenticated;
commit;


-- ===== 202612010016_order_lock_editor.sql =====
-- 2026-12-18 정환: 고객사가 접수한 오더의 접수 내용은 배차관리자가 못 고친다(총관리자는 가능). 오더마다 최종 수정자를 남긴다.
-- * orders."createdRole"(접수한 계정 종류), "updatedBy"(마지막으로 고친 사람 이름), "updatedRole".
-- * BEFORE INSERT/UPDATE 트리거가 로그인한 사람(auth.uid())으로 채우고, 배차관리자의 고객 접수 내용 변경을 막는다.
--   dispatch_state는 to_jsonb(o)라 새 열이 자동으로 내려간다.
begin;
alter table dispatch_private.orders add column if not exists "createdRole" text not null default '';
alter table dispatch_private.orders add column if not exists "updatedBy" text not null default '';
alter table dispatch_private.orders add column if not exists "updatedRole" text not null default '';
-- 이미 있는 오더: 처음 '배차 접수' 기록의 계정 종류·마지막 기록의 이름으로 채운다.
update dispatch_private.orders o set
  "createdRole"=coalesce((select p.role from dispatch_private.audit a join dispatch_private.profiles p on p.id=a.actor_id
    where a."orderId"=o.id::text and a.action='배차 접수' order by a.at limit 1),''),
  "updatedBy"=coalesce((select p.name from dispatch_private.audit a join dispatch_private.profiles p on p.id=a.actor_id
    where a."orderId"=o.id::text and a.action in ('배차 접수','배차 수정') order by a.at desc limit 1),''),
  "updatedRole"=coalesce((select p.role from dispatch_private.audit a join dispatch_private.profiles p on p.id=a.actor_id
    where a."orderId"=o.id::text and a.action in ('배차 접수','배차 수정') order by a.at desc limit 1),'');

create or replace function dispatch_private.order_editor() returns trigger language plpgsql security definer
set search_path = '' as $$
declare who dispatch_private.profiles%rowtype;
begin
  select * into who from dispatch_private.profiles where id=auth.uid();
  if not found then return new; end if;  -- SQL Editor 등 로그인 없는 변경은 그대로
  if tg_op='INSERT' then
    new."createdRole" := who.role;
  else
    new."createdRole" := old."createdRole";
    if who.role='admin' and not who.master and old."createdRole"='customer' and
       row(new."pickupAt",new.origin,new.destination,new.tonnage,new.cargo,new.notes,new."pickupMode",new."arrivalMode",new."arrivalTime",
           new."palletCount",new."arrivalDate",new."destinationNote",new."destinationName",new."originName")
       is distinct from
       row(old."pickupAt",old.origin,old.destination,old.tonnage,old.cargo,old.notes,old."pickupMode",old."arrivalMode",old."arrivalTime",
           old."palletCount",old."arrivalDate",old."destinationNote",old."destinationName",old."originName") then
      raise exception using errcode='PT403', message='고객사가 접수한 내용(상·하차·시간·톤수·화물)은 총관리자만 고칠 수 있습니다. 기사정보·운임·상태만 입력하세요.';
    end if;
    if new.version is not distinct from old.version then return new; end if;  -- 버전이 안 바뀐 내부 갱신은 수정자 그대로
  end if;
  new."updatedBy" := who.name; new."updatedRole" := who.role;
  return new;
end $$;
revoke all on function dispatch_private.order_editor() from public, anon, authenticated;
drop trigger if exists dispatch_order_editor on dispatch_private.orders;
create trigger dispatch_order_editor before insert or update on dispatch_private.orders
  for each row execute function dispatch_private.order_editor();
commit;

-- 2026-12-18 정환: 총관리자는 고객사 계정을 삭제할 수 있다. 프로필을 먼저 지우고(서버가 이어서 Auth 사용자 삭제),
-- 변경 이력에는 이름·아이디 글자로 남는다(이력 actor_id에는 외래키가 없음). 오더는 업체(고객사명)에 붙어 있어 그대로 남는다.
begin;
create or replace function public.dispatch_account_delete(target_id uuid) returns void language plpgsql security definer
set search_path = '' as $$
declare who dispatch_private.profiles%rowtype; target dispatch_private.profiles%rowtype;
begin
  select * into who from dispatch_private.profiles where id=auth.uid() and active and role='admin' and master for share;
  if not found then raise exception using errcode='PT403', message='고객사 계정 삭제는 총관리자만 할 수 있습니다.'; end if;
  select * into target from dispatch_private.profiles where id=target_id for update;
  if not found then raise exception using errcode='PT404', message='계정을 찾을 수 없습니다.'; end if;
  if target.role<>'customer' then raise exception using errcode='PT403', message='고객사 계정만 삭제할 수 있습니다.'; end if;
  delete from dispatch_private.profiles where id=target.id;
  insert into dispatch_private.audit(actor,actor_id,subject_id,action,detail) values
    (who.name || ' (' || who."loginId" || ')',who.id,target.id,'고객사 계정 삭제',target."companyId" || ' / ' || target."loginId" || ' · ' || target.name);
  perform dispatch_private.signal_company(target."companyId");
end $$;
revoke all on function public.dispatch_account_delete(uuid) from public, anon, authenticated;
grant execute on function public.dispatch_account_delete(uuid) to authenticated;
commit;


-- ===== printbox_destinations.sql =====
-- 2026-12-17 프린트박스 등록 하차지 160곳(두 번째 정리: 연락처는 주소 다음 줄, 전표 없음 메모 제외).
-- 011 마이그레이션 뒤, 프린트박스 고객사 계정을 만든 다음 실행한다. 여러 번 실행해도 된다.
-- 같은 업체명 + 주소 첫 줄이 이미 있으면 그 항목을 이 목록 값(연락처 줄·특이사항 포함)으로 바꾸고, 없으면 더한다.
begin;
insert into dispatch_private.company_settings("companyId",version) values('프린트박스',1) on conflict("companyId") do nothing;
with pack(v) as (select '[{"name": "대용익산", "destination": "전북 익산시 팔봉동 839번지\n황용수 과장 010-6325-4869", "note": ""}, {"name": "프리닉스", "destination": "경기도 수원시 권선구 산업로156번길 197-50 (고색동)\n반복 기재 번호(유사 번호 표기, 확인) 010-7496-4859, 김성남 책임 010-4642-0851, 이창호 010-9002-6082, 조정숙 책임 010-5054-1335", "note": ""}, {"name": "상명산업", "destination": "경기도 고양시 일산동구 장항동 551-6\n031-906-0136, 백종두 공장장 010-3899-0188", "note": "하차업체 점심시간 13:30까지, 도착시간 준수"}, {"name": "신도피앤지 김포", "destination": "경기도 김포시 승가로 128\n010-4434-8528", "note": "13:00 이후 하차 요청 반복(시간 확인)"}, {"name": "썬에프앤비(썬에프엠 표기)", "destination": "경기도 파주시 탄현면 평화로574번길 73-3", "note": "6m급 차량 길이 제한 요청"}, {"name": "신합수출포장", "destination": "경기도 김포시 대곶면 종생로50번길 33", "note": "차량 길이 제한(6.2m 이상 진입불가 공지 및 8m 이상 하차불가 언급, 배차 전 확인), 카고 또는 윙 높이 2300mm 요청"}, {"name": "옵티무빙 / 선경해운", "destination": "경기도 고양시 일산동구 장진천길 30-95\n옵티무빙 010-5432-0879", "note": "하차 지게차 운전 가능 기사 필요"}, {"name": "에스에프비(에프에스비 표기)", "destination": "경기도 안양시 만안구 전파로44번길 57, 지하1층 104·105·106·107호\n박세웅 매니저 010-9318-2505, 010-9384-6447", "note": ""}, {"name": "코텍", "destination": "인천광역시 연수구 송도동 10-43\n신기현 매니저 010-3812-2387, 010-2999-0174", "note": "점심 12:30~13:30, 검수 없음으로 안내됨"}, {"name": "신도피앤지 인천공장", "destination": "인천광역시 남동구 남동서로270번길 28", "note": ""}, {"name": "웰코스 춘천", "destination": "강원도 춘천시 퇴계공단1길 21-12\n김남두 주임 010-8790-4935", "note": "도착예약 시간 확인"}, {"name": "이지피 신공장", "destination": "경기도 군포시 공단로 39-5", "note": "동적 시 6.2m급 요청, 긴 차량 입고 제한"}, {"name": "이지피 본사", "destination": "경기도 군포시 당정로27번길 30-3", "note": "6m~6.2m급 요청, 큰 차량 입고 제한"}, {"name": "에스테르", "destination": "인천광역시 남동구 남동서로270번길 54\n이소희 매니저 010-2737-8578, 노하정 010-2435-8993, 곽상원 010-3936-6732", "note": ""}, {"name": "이룸디엔피", "destination": "경기도 화성시 장안면 3.1만세로 641-109 1동\n010-3349-2412", "note": ""}, {"name": "조인엔터프라이즈", "destination": "경기도 용인시 처인구 남사면 경기동로 45\n010-5272-6105", "note": ""}, {"name": "아메리카콘솔사 / 무브스코리아", "destination": "경기도 고양시 일산동구 설문동 153-84\n아메리카 문재석 팀장(변경 안내) 010-8956-5989", "note": "하차 지게차 운전 가능 기사 필요, 도착 10분 전 전화 및 기사 직접 문 개방 요청"}, {"name": "대명수출포장", "destination": "경기도 시흥시 공단1대로196번길 61 (대광산업 내)\n김승현 부장 010-6402-7136", "note": ""}, {"name": "코스메카코리아 음성", "destination": "충북 음성군 대소면 대금로196번길 17-12\n임진택 010-4344-6666", "note": "하차 검수 있음, 도착예약 시간 엄수, 대기시간 발생 가능, 경험 기사 요청"}, {"name": "로덱스", "destination": "경기도 군포시 공단로140번길 46, 410호", "note": ""}, {"name": "그린코스", "destination": "인천광역시 서구 마중로 115\n물류 010-8204-9370", "note": "도착예약 시간 엄수"}, {"name": "가스트론", "destination": "경기도 군포시 군포첨단산업1로 23\n010-8940-2790, 김봉조 대리 010-6328-7486", "note": ""}, {"name": "그린코스 외부창고", "destination": "인천광역시 서구 오류동 1623-4 (한종이엔지)\n성연재 사원 010-3729-0578, 김민호 파트장 010-8669-4912", "note": ""}, {"name": "아랑 하남센터", "destination": "경기도 하남시 검단로 40, 1층", "note": "3.5톤 일반폭 요청(광폭 제외)"}, {"name": "다해산업", "destination": "경기도 화성시 마도면 청원산단3길 61-7\n010-2061-9880", "note": ""}, {"name": "씨엔에프 뷰티캠퍼스", "destination": "경기도 안성시 미양면 제2공단2길 67\n이영웅 대리 010-4939-7085, 이푸름 주임 070-8874-5199", "note": ""}, {"name": "하나코스(웰코스 표기)", "destination": "강원도 횡성군 둔내면 덕송로 160\n김태호 팀장 033-345-6148, 김승연 010-2204-7953, 이병렬 부장 010-2329-4271", "note": ""}, {"name": "현대양행", "destination": "경기도 김포시 하성면 오정동로 57 나동", "note": ""}, {"name": "소나무", "destination": "경기도 양주시 은현면 화합로719번길 45\n010-9400-1988", "note": ""}, {"name": "무브스코리아", "destination": "경기도 고양시 일산동구 문원길 49", "note": "하차 지게차 운전 가능 기사 필요, 7.5m 초과 차량 제한 동적 요청"}, {"name": "조은플라텍", "destination": "경기도 화성시 팔탄면 삼천병마로 543-11\n김하정 대리 010-4146-5010", "note": "윙바디 요청"}, {"name": "드림푸드", "destination": "경기도 시흥시 월곶중앙로14번길 24, 105호\n031-312-2820", "note": "11시 이후 하차 및 점심시간 이후 도착 요청(건별 확인)"}, {"name": "대용산업", "destination": "경기도 시흥시 공단3대로 115\n정문 연락 010-9310-6634", "note": "정문에서 담당자 전화"}, {"name": "에스에스", "destination": "경기도 용인시 처인구 남사읍 상동로 78-7\n엄현우 차장 010-2926-2115", "note": ""}, {"name": "생활공작소", "destination": "경기도 파주시 탄현면 문지리 175-13", "note": ""}, {"name": "반다비", "destination": "경기도 파주시 법원읍 법원리 225-6", "note": "점심 11:40~13:00 요청"}, {"name": "산촌들", "destination": "경기도 여주시 대신면 대신1로 311", "note": "하차 지게차 운전 가능 기사 필요, 점심 11:30~13:00 하차 제외 요청"}, {"name": "에스씨케이", "destination": "경기도 안산시 상록구 성안길 78-2", "note": "하차 수작업"}, {"name": "대한글로지스", "destination": "경기도 고양시 일산동구 진밭로45번길 24", "note": "하차 지게차 운전 가능 기사 필요"}, {"name": "케미탑 광혜원공장", "destination": "충북 진천군 광혜원면 진광로 1278-21", "note": "11:00~13:00 하차 불가"}, {"name": "브룩스 / 제이패스너", "destination": "경기도 용인시 기흥구 중부대로 184 (힉스유타워, 브룩스 A동 720호 / 제이패스너 H14 A동 B281호)", "note": ""}, {"name": "푸드시스템제이에스", "destination": "경기도 고양시 덕양구 고골길 208\n김철식 대표 010-4260-2000", "note": ""}, {"name": "아울렛", "destination": "경기도 평택시 서탄면 서탄2로 97", "note": "하차 지게차 운전 가능 기사 필요, 본관·신관 2곳 하차 가능, 점심 11:30~13:30"}, {"name": "엔코스", "destination": "경기도 평택시 서탄면 발안로 925", "note": "하차 검수 있음, 점심 11:50~13:00"}, {"name": "코리아나화장품", "destination": "충남 천안시 서북구 성거읍 삼곡2길 6\n041-560-9960, 권민철 매니저 010-7386-8883, 검수실 한대훈 010-3844-9148, 041-560-9930", "note": "도착예약 시간 엄수, 윙 요청"}, {"name": "영완", "destination": "경기도 시흥시 엠티브이28로 26\n박정태 대리 010-5098-5938", "note": ""}, {"name": "태진지엔에스", "destination": "인천광역시 남동구 능허대로577번길 163", "note": ""}, {"name": "진코스텍", "destination": "경기도 시흥시 군자천로 227 (한진물류창고 7번)\n지선근 계장 010-2265-8426", "note": ""}, {"name": "스틸코리아케이에이", "destination": "경기도 화성시 서신면 전곡산단11길 31-13\n김재광 010-8156-6260", "note": ""}, {"name": "콜마유엑스 세종(구 HNG)", "destination": "세종특별자치시 전의면 산단길 21-164\n044-861-5466, 김도호 책임 010-9400-4032", "note": "하차 검수 있음, 대기 가능, 13:30 이후 하차 요청"}, {"name": "서울화장품", "destination": "인천광역시 남동구 남동동로63번길 12\n유영민 팀장 010-2333-6954, 김동환 담당 010-9720-7734", "note": ""}, {"name": "제이디아이코스메틱 / 레스큐어", "destination": "경기도 평택시 산단로 63-19\n레스큐어 손상일 010-9639-5882, 제이디아이코스메틱 김바름 대리 010-5315-9367", "note": ""}, {"name": "아이케이푸드", "destination": "경기도 부천시 삼작로115번길 65", "note": ""}, {"name": "코리아하이테크", "destination": "인천광역시 서구 가재울로 24", "note": ""}, {"name": "우리해운", "destination": "경기도 고양시 일산동구 성석동 93-3\n황수민 차장 010-2581-9724", "note": "하차 지게차 운전 가능 기사 필요, 점심 하차 불가"}, {"name": "신세계식품", "destination": "경기도 안산시 상록구 양상동 66-2", "note": "하차 수작업"}, {"name": "대한교역", "destination": "서울특별시 금천구 가산디지털2로 115, 305호\n김태영 과장 010-4098-1069", "note": "리프트 차량 요청"}, {"name": "조은폼", "destination": "경기도 화성시 봉담읍 쇠틀길 20", "note": ""}, {"name": "엠에스물류", "destination": "경기도 고양시 일산동구 진밭로70번길 86-57", "note": "하차 지게차 운전 가능 기사 요청"}, {"name": "코스맥스(알앤알물류)", "destination": "경기도 평택시 청북읍 청북중앙로 832-43\n검수 문의 배동현 대리 010-3298-5918", "note": "하차 검수 있음, 도착예약 시간 엄수, 대기 가능, 2층·5층 하차 위치 및 샘플 확인"}, {"name": "프라임메디칼", "destination": "경기도 화성시 남양읍 남양로 335", "note": ""}, {"name": "파머스그레인코리아", "destination": "충남 공주시 이인면 남공주산단길 190\n손정민 팀장 010-2744-7216, 윤승엽 사원 010-5769-7909", "note": ""}, {"name": "위너스", "destination": "경기도 용인시 처인구 남사읍 북리 868-1", "note": ""}, {"name": "덴티움(아레나스 영종)", "destination": "인천광역시 중구 영종순환로900번길 30, 3층 A20\n이경택 과장 010-6510-0628", "note": "도착예약 시간 엄수"}, {"name": "티리로케이션", "destination": "경기도 고양시 일산동구 장진천길46번길 22-53", "note": "하차 지게차 운전 가능 기사 필요, 하차지 인원 없음·도착 시 전화하여 출입 확인 요청"}, {"name": "대일포장", "destination": "인천광역시 계양구 아나지로417번길 12\n032-675-7100", "note": ""}, {"name": "케이탑푸드", "destination": "경기도 수원시 권선구 효탑로16번길 66, 가동 1층", "note": "6m급 차량 길이 제한(6m 이상 금지 표기, 배차 전 확인)"}, {"name": "켐트로스 진천공장", "destination": "충북 진천군 이월면 산수산단2로 170\n박찬주 대리 010-5040-3250, 정종화 대리 010-4809-0653", "note": ""}, {"name": "라온커머스", "destination": "인천광역시 남동구 논현고잔로54번길 33, 2층\n이사님 010-9096-5427", "note": ""}, {"name": "엠에스바이오텍", "destination": "충북 음성군 대소면 미산길 25\n문다영 대리 010-4916-0626, 문다영 대리(유선) 070-4907-1859", "note": ""}, {"name": "오픈텔레콤", "destination": "서울특별시 금천구 가산동 569-21, 대륭테크노타워 2차 803호\n이영환 차장 010-9277-8842", "note": ""}, {"name": "안평센터", "destination": "경기도 이천시 호법면 중부대로 797-37", "note": "지게차 사용 가능 시간 확인(15시 이후 도착 요청)"}, {"name": "우진고분자 군산공장", "destination": "전북 군산시 무역로 90\n안중섭 과장 010-2654-4823", "note": ""}, {"name": "포포리너", "destination": "인천광역시 계양구 서운산단로4길 19", "note": ""}, {"name": "삼신", "destination": "경기도 고양시 덕양구 용두동 59", "note": "하차 수작업 요청"}, {"name": "지오무빙", "destination": "경기도 고양시 일산동구 장진천길 30-75", "note": "하차 지게차 운전 가능 기사 요청"}, {"name": "TS해운항공", "destination": "경기도 고양시 일산동구 장진천길 88-12", "note": "하차 지게차 운전 가능 기사 요청"}, {"name": "코스메카코리아 진천(성진티엘에스)", "destination": "충북 진천군 이월면 용사길 120\n진천창고 현장 담당 010-2757-6210", "note": "하차 검수 있음, 도착예약 시간 엄수(미준수 시 회차 안내), 대기시간 가능"}, {"name": "디아이머티리얼즈", "destination": "경기도 안산시 상록구 안산테콤1길 36\n유선영 010-9799-4972", "note": "일반 하차로 안내됨"}, {"name": "대동식품", "destination": "경기도 안산시 상록구 부곡동 659-8", "note": "하차 수작업, 기사 혼자 골목 이동·적재 요청(도움 인원 없음)"}, {"name": "엔에프씨", "destination": "인천광역시 연수구 갯벌로 54", "note": "하차 검수 있음, 도착예약 확인"}, {"name": "신우에프엠", "destination": "인천광역시 서구 소담로58번길 9", "note": ""}, {"name": "씨엔이", "destination": "경기도 화성시 서신면 전곡산단15길 8\n김현수 팀장 010-2249-4968", "note": ""}, {"name": "한도씨앤에스", "destination": "서울특별시 금천구 가산디지털1로 33-33, 대륭테크노타운2차 지하1층 105호", "note": "수작업 상하차, 점심 11:30~12:30 하차 금지"}, {"name": "리더스코스메틱", "destination": "경기도 안산시 단원구 신원로 66\n010-4434-4168, 010-9214-5647, 010-9121-3835", "note": ""}, {"name": "디에스티", "destination": "경기도 군포시 엘에스로 172, 한림휴먼타워 418호\n박찬익 과장 010-3132-3203, 박현준 대리 010-9388-3839", "note": "도착예약 시간 확인"}, {"name": "YPK로지스", "destination": "인천광역시 서구 원창동 488, Logis Hub 8층 802호\n황현철 매니저 010-6861-1001", "note": ""}, {"name": "예그리나", "destination": "인천광역시 남동구 앵고개로621번길 39\n김장우 대리 010-4689-4487", "note": ""}, {"name": "상명산업 장항공장", "destination": "경기도 고양시 일산동구 장대길105번길 96-7\n백종두 공장장 010-3899-0188, 031-906-0136", "note": ""}, {"name": "메가코스", "destination": "경기도 화성시 마도면 청원산단5길 37\n탁운선 사원 010-8438-8284", "note": ""}, {"name": "김포파주인삼농협", "destination": "경기도 김포시 대곶면 대명항로 516-29", "note": ""}, {"name": "사임당화장품", "destination": "충북 청주시 청원구 오창읍 양청송대길 143\n육태용 과장 010-9425-8102, 한지우 매니저 010-8131-2453, 손준명 매니저 010-5252-9714", "note": "하차 검수 있음 요청"}, {"name": "씰스타", "destination": "서울특별시 영등포구 국회대로54길 53-6, 태화빌딩 1층\n010-7739-9610", "note": "하차 수작업 가능성 있음(배차 전 확인)"}, {"name": "디원", "destination": "경기도 김포시 통진읍 고정로 236\n010-5505-1595", "note": ""}, {"name": "일진코스메틱", "destination": "경기도 시흥시 공단1대로 86\n신형란 마스터 010-8578-8956", "note": ""}, {"name": "디디에스엠", "destination": "경기도 시흥시 정왕동 2087-6 (시화공단 2마 706호)\n최재영 이사 010-2658-8527", "note": "하차 수작업"}, {"name": "다해산업 2공장(다해테크)", "destination": "경기도 화성시 마도면 청원산단3길 59\n다해테크 010-3795-2266, 다해산업 010-2061-9880", "note": ""}, {"name": "조영산업", "destination": "전북 김제시 흥사동 207-39\n063-545-2433", "note": ""}, {"name": "불끈몰", "destination": "서울특별시 양천구 목동로9길 16-2", "note": "하차 수작업(수작업 상하차)"}, {"name": "파코팩", "destination": "경기도 화성시 우정읍 쌍봉로 382-6\n조성남 대리 010-5612-1611", "note": ""}, {"name": "고려은단헬스케어 2캠퍼스", "destination": "경기도 안산시 단원구 해봉로 244", "note": ""}, {"name": "데이그린", "destination": "경기도 광주시 매자리길 53-23\n김유석 부장 010-9036-3846, 현승렬 대표 010-7277-5946", "note": "점심 12:00~13:00에도 하차 가능 안내"}, {"name": "영해산업", "destination": "경기도 안산시 단원구 성곡동 701-8 (시화공단 4마 402-1)\n010-7173-0270, 031-319-4370", "note": ""}, {"name": "패션테인먼트", "destination": "경기도 동두천시 상패동 330-1", "note": ""}, {"name": "모든에듀", "destination": "경기도 고양시 일산동구 중산로 306-190\n010-8953-2067", "note": ""}, {"name": "씨엔티드림", "destination": "충남 천안시 서북구 백석공단7로 60\n박석훈 대리 010-8808-4180, 이형미 과장 010-4855-0212, 태명기 주임 010-8798-9310", "note": ""}, {"name": "코스아더", "destination": "경기도 용인시 기흥구 서천로201번길 14\n장윤정 대표 010-3687-6993", "note": ""}, {"name": "리치온", "destination": "경기도 부천시 원미구 옥산로214번길 37, 3층\n정병훈 이사 010-2588-8434", "note": ""}, {"name": "한국복합물류", "destination": "경기도 군포시 번영로 82-30 Q동 7층\n정은영 대리 010-7200-0922", "note": ""}, {"name": "우인기업", "destination": "경기도 용인시 기흥구 고매로 42-4\n전수민 대리 010-2249-1269", "note": ""}, {"name": "몸엔용바이오 제1물류창고", "destination": "충북 청주시 청원구 북이면 신대석성로 492-19\n김승기 대리 010-8731-9237", "note": ""}, {"name": "현대릴코코", "destination": "경기도 하남시 초광로294번길 50-49", "note": "하차 지게차 운전 가능 기사 요청"}, {"name": "바로가", "destination": "경기도 파주시 운정로 146-110\n신현진 차장 010-4444-9430", "note": "13:00 이후 하차 요청, 중앙피앤아이 건으로 전달 요청"}, {"name": "한국콜마", "destination": "세종특별자치시 전의면 산단길 35\n물류팀 044-850-6396", "note": "하차 검수 있음, 도착예약 시간 확인, 대기 가능"}, {"name": "윈텍시스템", "destination": "경기도 의왕시 벌모루앞길 14\n010-8313-5294", "note": "하차 수작업"}, {"name": "코바스", "destination": "경기도 파주시 신촌동 722-6\n김재호 대리 010-7731-5868", "note": "점심 12:30~13:30"}, {"name": "화인글로벌랩", "destination": "인천광역시 남동구 청능대로 359\n이동규 대리 010-7337-6516, 이동규 대리(유선) 070-4346-0616", "note": ""}, {"name": "성산물산", "destination": "부산광역시 수영구 수영로487번길 27\n010-2884-7179", "note": ""}, {"name": "남영판지", "destination": "경기도 시흥시 공단1대로28번길 120\n김민정 대리 010-8526-0325", "note": ""}, {"name": "우진금속", "destination": "경기도 부천시 오정구 삼작로171번길 77", "note": "점심 12:00~13:00"}, {"name": "성은물류", "destination": "경기도 안성시 원곡면 성은리 171-8 A동 3층", "note": "점심 12:30~14:00"}, {"name": "나우코스 2공장", "destination": "세종특별자치시 소정면 고등리 226", "note": "하차 검수 있음"}, {"name": "씨엔텍 평택1공장", "destination": "경기도 평택시 산단로 36\n김영선 계장 010-9285-9148, 하태서 010-5844-4026", "note": ""}, {"name": "일리정공", "destination": "경기도 포천시 가산면 정교2길 95\n이사님 010-8478-8482, 사장님(2026-03 기재) 010-3589-8482, 사장님(2026-09 기재) 010-3589-3550", "note": ""}, {"name": "브이엠", "destination": "인천광역시 남동구 남동서로362번길 47\n박민현 부장 010-2029-8348", "note": ""}, {"name": "리함해운", "destination": "경기도 고양시 일산동구 문봉길62번길 107-22", "note": "하차 지게차 운전 가능 기사 필요"}, {"name": "코르피아", "destination": "경기도 시흥시 정왕동 1361-9\n010-8384-8442", "note": ""}, {"name": "한농화성", "destination": "전북 군산시 소룡동 587\n권휘영 사원 063-467-0637", "note": ""}, {"name": "에토종합인쇄", "destination": "경기도 고양시 일산동구 노첨길 58\n010-8778-7734", "note": ""}, {"name": "신도 파주물류", "destination": "경기도 파주시 송촌동 462-3\n김민준 물류담당 010-9959-7462", "note": ""}, {"name": "뉴겐코스메틱", "destination": "인천광역시 남동구 남동서로113번길 12\n고태호 주임 010-6551-4575", "note": ""}, {"name": "엘루오", "destination": "경기도 화성시 양감면 초록로 572-18\n박시훈 대리 010-7568-0254, 송기민 차장 010-9487-2064", "note": ""}, {"name": "삼정씨앤에스", "destination": "경기도 안산시 단원구 범지기로141번길 86\n010-5036-9996", "note": "상차지 점심 12:00~13:00"}, {"name": "형제포장", "destination": "경기도 안산시 상록구 안산벌말길 126-9", "note": "8m 이상 차량 금지, 큰 차량 진입 제약(6m급 요청)"}, {"name": "다산물류", "destination": "경기도 가평군 청평면 경춘로 29, 4층\n최미혜 주임 010-7110-7397", "note": ""}, {"name": "더블유어스", "destination": "경기도 김포시 대포산단1로 45\n고봉섭 이사 010-5426-7574", "note": ""}, {"name": "대한제당", "destination": "인천광역시 중구 월미로 116\n강상원 반장 010-5597-8537", "note": ""}, {"name": "지아이전자", "destination": "경기도 안산시 단원구 초지동 744-2, 2층\n010-5503-8903", "note": "하차 수작업 요청"}, {"name": "동화기업", "destination": "경기도 시흥시 미산동 170", "note": "하차 수작업"}, {"name": "중앙피앤아이", "destination": "경기도 고양시 일산동구 장대길105번길 5\n이종규 상무 010-4249-0616", "note": ""}, {"name": "송림물류", "destination": "경기도 이천시 호법면 덕평로 257-21", "note": ""}, {"name": "영해산업", "destination": "경기도 안산시 단원구 번영1로 94\n이민영 대리 010-7173-0270", "note": ""}, {"name": "스타일피앤디", "destination": "경기도 화성시 팔탄면 도이3길 39-13, 2동", "note": ""}, {"name": "리봄화장품", "destination": "세종특별자치시 연동면 명학산단서로 6\n010-8957-8210, 박지현 팀장 010-9913-9586", "note": ""}, {"name": "해담푸드", "destination": "경기도 시흥시 금오로190번길 49", "note": ""}, {"name": "펫프렌즈 은봉리센터", "destination": "경기도 여주시 가남읍 은봉리 233, 1층", "note": ""}, {"name": "유니바이오테크", "destination": "충남 예산군 신암면 추사로 235-22", "note": ""}, {"name": "신한포장기계", "destination": "경기도 파주시 월롱면 한태말길 184-9", "note": ""}, {"name": "루트무빙", "destination": "경기도 고양시 일산동구 설문동 145-16", "note": "하차 지게차 운전 가능 기사 필요"}, {"name": "월드물류 / 나비물류", "destination": "경기도 고양시 일산동구 장진천길 22-50", "note": "하차 지게차 운전 가능 기사 요청, 7.5m 초과 차량 제한 동적 요청"}, {"name": "코스앤피플", "destination": "인천광역시 부평구 안남로 414\n김영섭 차장 010-3012-0741", "note": ""}, {"name": "라비오", "destination": "경기도 평택시 청북읍 율북리 1125-7\n박영빈 대리 010-4014-4584", "note": ""}, {"name": "대경인프라", "destination": "경기도 화성시 송산면 사강리 390", "note": ""}, {"name": "다산로지스 2센터 / 문화유통북스 2센터", "destination": "경기도 파주시 탄현면 방촌로 541-43", "note": ""}, {"name": "탑해운", "destination": "경기도 고양시 일산동구 장진천길82번길 25", "note": "하차 지게차 운전 가능 기사 요청"}, {"name": "서창에스피", "destination": "경기도 화성시 팔탄면 온천로460번길 29-6", "note": ""}, {"name": "부영누텍", "destination": "경기도 고양시 일산동구 은마길 31-32", "note": "현장 지게차 하차(기사 운전 불필요 안내)"}, {"name": "대용산업", "destination": "경기도 시흥시 정왕동 2593-1\n031-500-2817", "note": ""}, {"name": "정한테크", "destination": "경기도 안산시 단원구 엠티브이12로21번길 16", "note": ""}, {"name": "나로기획", "destination": "충남 청양군 애당길 46-1\n나로기획 010-8824-6056", "note": "축차 입고 불가 요청, 6.2m급 요청"}]'::jsonb)
update dispatch_private.company_settings c set version=c.version+1,
  destinations=coalesce((select jsonb_agg(o) from jsonb_array_elements(c.destinations) o
    where not exists(select from jsonb_array_elements(pack.v) n where dispatch_private.route_key(coalesce(o->>'name',''))||'|'||dispatch_private.route_key(split_part(o->>'destination',E'\n',1))=dispatch_private.route_key(coalesce(n->>'name',''))||'|'||dispatch_private.route_key(split_part(n->>'destination',E'\n',1)))),'[]'::jsonb)||pack.v
from pack
where c."companyId"='프린트박스';
commit;


-- ===== chadori_codes.sql =====
-- 2026-12-17 차도리 거래처 코드표(정환 제공, 2117개). migration 013 뒤에 SQL Editor에서 한 번 실행한다.
-- 코드표가 비어 있을 때만 넣는다(이미 '거래처 코드' 화면에서 고친 코드표는 덮어쓰지 않음). 다시 실행해도 안전하다.
update dispatch_private.partner_codes
   set codes = '[{"name":"금강농산","code":"10394"},{"name":"한양정밀","code":"10627"},{"name":"거명철강","code":"10750"},{"name":"경희케미칼","code":"10757"},{"name":"남광엔지니어링","code":"10743"},{"name":"뉴그린테크","code":"10617"},{"name":"포장드림","code":"11350"},{"name":"뉴미래","code":"10587"},{"name":"다원","code":"10646"},{"name":"배가건설/인덕원","code":"11339"},{"name":"차종식","code":"09999"},{"name":"디어프렌즈","code":"11246"},{"name":"다원정밀","code":"10657"},{"name":"대원물류-인천","code":"50482"},{"name":"두영테크","code":"11304"},{"name":"대원철강","code":"10733"},{"name":"한성글로벌","code":"11372"},{"name":"웅빈하우징","code":"11417"},{"name":"드로우케이","code":"11425"},{"name":"종성산업","code":"11414"},{"name":"대정그린우드","code":"10482"},{"name":"길바이오","code":"11305"},{"name":"다나테크","code":"11363"},{"name":"케이엔테크","code":"11422"},{"name":"용진특수","code":"11421"},{"name":"대하","code":"10742"},{"name":"대한스틸","code":"10279"},{"name":"대화파이프","code":"10371"},{"name":"더리빙","code":"10204"},{"name":"동희","code":"10014"},{"name":"디엠에이","code":"10704"},{"name":"디지탈아이티에스","code":"10599"},{"name":"라인플랜트","code":"10280"},{"name":"래도","code":"10724"},{"name":"모든창호","code":"10658"},{"name":"미광화학","code":"10623"},{"name":"미림","code":"10735"},{"name":"밀성산업가스","code":"10725"},{"name":"부성해양개발","code":"10663"},{"name":"에이치와이엔씨","code":"11430"},{"name":"비젼인텍","code":"10586"},{"name":"비츠로시스","code":"10728"},{"name":"삼성전기자재","code":"10771"},{"name":"삼진에이치아이씨신평공장","code":"10566"},{"name":"상일기업","code":"10492"},{"name":"서방이엔티","code":"10534"},{"name":"서울화물","code":"50487"},{"name":"서진인스-쿨","code":"10567"},{"name":"선강산업","code":"10756"},{"name":"성보로지스틱","code":"50444"},{"name":"성욱철강","code":"10188"},{"name":"성원디엔씨","code":"50447"},{"name":"성원특수강","code":"10680"},{"name":"성진와셔","code":"10596"},{"name":"성창정공(지점)","code":"10721"},{"name":"성창켐텍","code":"10703"},{"name":"세양강업","code":"10711"},{"name":"세영기계","code":"10569"},{"name":"시그너스정공대구공장","code":"10640"},{"name":"신기씨앤에스","code":"10656"},{"name":"신영로지스틱","code":"50490"},{"name":"씨엠유니버샬","code":"10751"},{"name":"아사이실리카코리아","code":"10765"},{"name":"아이엔티","code":"10536"},{"name":"아이티씨","code":"10597"},{"name":"안산리더종합물류","code":"50478"},{"name":"알텍코리아","code":"10784"},{"name":"애코프랜","code":"10695"},{"name":"에스에치이엔지","code":"10340"},{"name":"에이엠씨글로벌","code":"10622"},{"name":"에이치앤디의령지점","code":"10606"},{"name":"에이치에프에이","code":"10654"},{"name":"에이치엔로지스틱스","code":"50089"},{"name":"에이탑","code":"10537"},{"name":"에이피텍","code":"10763"},{"name":"에코시스","code":"10726"},{"name":"영우상사","code":"50290"},{"name":"우남","code":"10556"},{"name":"우진","code":"10538"},{"name":"우창이엔지","code":"10782"},{"name":"원지","code":"10041"},{"name":"원형레이져","code":"10361"},{"name":"위너스켐텍","code":"10741"},{"name":"위앤씨","code":"10600"},{"name":"유광기계","code":"10302"},{"name":"유성폼테크","code":"10132"},{"name":"유송타일","code":"10773"},{"name":"유진기전","code":"10637"},{"name":"의성개발","code":"10149"},{"name":"이제이피","code":"10503"},{"name":"일광","code":"10815"},{"name":"일등종합물류","code":"50483"},{"name":"일산","code":"10281"},{"name":"장민시스템","code":"10292"},{"name":"제이앤피씨","code":"10674"},{"name":"제이에스택","code":"10591"},{"name":"제이오","code":"10696"},{"name":"조영","code":"10626"},{"name":"조일플랜트","code":"10609"},{"name":"지앤텍","code":"10558"},{"name":"지피엘","code":"10286"},{"name":"천우종합전기","code":"10393"},{"name":"청운","code":"10619"},{"name":"코앤지","code":"10582"},{"name":"코엔지","code":"10573"},{"name":"쿠벤텍","code":"10767"},{"name":"탑트레일러","code":"50498"},{"name":"태광벤딩","code":"10682"},{"name":"태형","code":"50062"},{"name":"테크윈시스템","code":"10598"},{"name":"티삼스","code":"10777"},{"name":"티씨티제3공장","code":"10367"},{"name":"티엔알코퍼레이션","code":"10719"},{"name":"평장산업개발","code":"10649"},{"name":"포스코건설","code":"10491"},{"name":"풍진로지스틱스","code":"50069"},{"name":"퓨처라이팅","code":"10693"},{"name":"퓨처브릿지","code":"10603"},{"name":"하진운수","code":"50499"},{"name":"한국전기상사","code":"10660"},{"name":"한국프리마운트","code":"10057"},{"name":"아코스","code":"11356"},{"name":"한남화약","code":"10768"},{"name":"한별시스템","code":"10779"},{"name":"한양에스앤씨함안지점","code":"10267"},{"name":"한양에프앤이","code":"10738"},{"name":"한양정밀","code":"10191"},{"name":"한임아키텍","code":"10429"},{"name":"해성씨앤에스","code":"10745"},{"name":"현대에너텍","code":"10692"},{"name":"형제","code":"10679"},{"name":"파일란트","code":"11351"},{"name":"화물시장","code":"50489"},{"name":"후세메닉스","code":"10625"},{"name":"대성상운","code":"50296"},{"name":"티플랙스","code":"10584"},{"name":"파워렉스코리아2","code":"10614"},{"name":"하이드로젠파워","code":"10428"},{"name":"한양정밀","code":"10205"},{"name":"2165-이인근","code":"50245"},{"name":"가나고속","code":"50350"},{"name":"가나종합철강","code":"10090"},{"name":"가나환경엔지니어링","code":"10560"},{"name":"강남기계","code":"10168"},{"name":"강남폴리텍","code":"10128"},{"name":"강원공조","code":"10062"},{"name":"거명철강","code":"10343"},{"name":"거산트랜스","code":"50135"},{"name":"경남물류","code":"50303"},{"name":"경남물류(양재)","code":"50047"},{"name":"경상운수(신정)","code":"50254"},{"name":"계성식품","code":"10104"},{"name":"공동화물(부산)","code":"50361"},{"name":"공명식 사장","code":"10044"},{"name":"구일테크","code":"10137"},{"name":"김영근(도비사업자)","code":"10058"},{"name":"김포대형","code":"50195"},{"name":"김학형(지주목도매)","code":"10035"},{"name":"나노샤인텍","code":"10216"},{"name":"녹우건설","code":"10130"},{"name":"누리물류(반월)","code":"50307"},{"name":"늘푸른화물정보","code":"50503"},{"name":"다해건설","code":"10030"},{"name":"대동일렉","code":"10976"},{"name":"대명기초","code":"10096"},{"name":"대성고속(수원)","code":"50329"},{"name":"대성물류(안동)","code":"50352"},{"name":"대성철강","code":"10094"},{"name":"대성화물(전남)","code":"50308"},{"name":"대영기공","code":"10299"},{"name":"대원화학","code":"10040"},{"name":"대일건업","code":"10023"},{"name":"동광ENG","code":"10039"},{"name":"동광화물(동해)","code":"50322"},{"name":"동국상운","code":"50118"},{"name":"동아전기","code":"10009"},{"name":"디와이건설","code":"10020"},{"name":"리버스(반도대구달성2차)","code":"11018"},{"name":"리버스(반도대구달성3차)","code":"11033"},{"name":"리버스(반도동탄)","code":"11030"},{"name":"리버스(반도원주)","code":"11019"},{"name":"리버스(범양개봉)","code":"11020"},{"name":"리버스(비전엔씨)","code":"11023"},{"name":"리버스(상도안산)","code":"11021"},{"name":"리버스(시티당진)","code":"11022"},{"name":"리버스(우평동탄)","code":"11024"},{"name":"리버스(창원지점)","code":"11141"},{"name":"리버스(한국화학)","code":"11025"},{"name":"리버스(한진응암동)","code":"11026"},{"name":"리버스(한진휘경)","code":"11031"},{"name":"리버스(한화부산연지)","code":"11029"},{"name":"리버스(한화신진주)","code":"11027"},{"name":"리버스(한화여수테라스)","code":"11028"},{"name":"리버스(현대고양삼송)","code":"11032"},{"name":"리펠코리아","code":"10153"},{"name":"명도컨테이너","code":"50003"},{"name":"미래물류","code":"50151"},{"name":"박종구","code":"02857"},{"name":"박흥규사장","code":"10053"},{"name":"범천정밀지점","code":"10860"},{"name":"서부물류","code":"50291"},{"name":"서안기공","code":"10126"},{"name":"성공물류","code":"50084"},{"name":"스탠다드엔지니어링","code":"10037"},{"name":"신한종합물류성보지점","code":"50105"},{"name":"아트물류","code":"50325"},{"name":"알택엔지니어링","code":"10802"},{"name":"역전화물","code":"50136"},{"name":"영동운수(시화)","code":"50214"},{"name":"우리종합물류","code":"50154"},{"name":"원일통운(전주)","code":"50349"},{"name":"음성고속화물","code":"50104"},{"name":"이강복","code":"01961"},{"name":"이룸기술","code":"10762"},{"name":"이룸산업개발","code":"10322"},{"name":"전국고속(부산)","code":"50213"},{"name":"전국화물(안산)","code":"50122"},{"name":"전진수지","code":"10056"},{"name":"정원산전","code":"10084"},{"name":"제일컨테이너","code":"50318"},{"name":"중부고속(이천)","code":"50042"},{"name":"중원운수","code":"50143"},{"name":"천양운수","code":"50170"},{"name":"천일공사","code":"50137"},{"name":"충남물류","code":"50314"},{"name":"케이티물류","code":"50191"},{"name":"태양시화","code":"50236"},{"name":"태진스틸(안산)","code":"10820"},{"name":"태형상운(인천)","code":"50218"},{"name":"태흥산업","code":"10320"},{"name":"파워렉스코리아","code":"10581"},{"name":"파워링크","code":"10549"},{"name":"파워코리아티엔씨","code":"10042"},{"name":"파워테크","code":"10441"},{"name":"파워한국금속","code":"10263"},{"name":"한국보훈복지의료공단보훈원","code":"10529"},{"name":"한솔로지스","code":"50395"},{"name":"현민팩","code":"10139"},{"name":"화물닷컴","code":"50408"},{"name":"황성기 기사","code":"50133"},{"name":"1055","code":"50182"},{"name":"1110","code":"50189"},{"name":"1404","code":"50439"},{"name":"1800","code":"50071"},{"name":"24시콜","code":"50416"},{"name":"편도림","code":"50019"},{"name":"박덕현","code":"50075"},{"name":"백승만","code":"50109"},{"name":"이수영","code":"50196"},{"name":"장용남","code":"50162"},{"name":"나경복","code":"50265"},{"name":"이기종","code":"50127"},{"name":"이수호","code":"50188"},{"name":"서인물류","code":"50337"},{"name":"김진환","code":"50095"},{"name":"조정환","code":"50065"},{"name":"윤철호","code":"50452"},{"name":"김환오","code":"50327"},{"name":"강치언","code":"50461"},{"name":"전장진","code":"50169"},{"name":"장건우","code":"50255"},{"name":"김재호","code":"50450"},{"name":"조영훈","code":"50436"},{"name":"윤여도","code":"50142"},{"name":"이성수","code":"50012"},{"name":"이필용","code":"50369"},{"name":"김병규","code":"50298"},{"name":"김경태","code":"50438"},{"name":"조성인","code":"50282"},{"name":"임종길","code":"50202"},{"name":"강성빈","code":"50249"},{"name":"강영호","code":"50256"},{"name":"이효상","code":"50368"},{"name":"남경남","code":"50092"},{"name":"A.N.C종합물류","code":"50344"},{"name":"CIM tech","code":"10177"},{"name":"F.M.C코리아","code":"10066"},{"name":"G-Sports","code":"10313"},{"name":"OK 자동차매매상사","code":"20012"},{"name":"WOOAM E&C","code":"10112"},{"name":"가경스틸쇼트도장","code":"10532"},{"name":"가경종합철강","code":"10032"},{"name":"가구스토리","code":"11098"},{"name":"가나스텐레스","code":"10689"},{"name":"가나스틸","code":"11039"},{"name":"가남고속화물","code":"50010"},{"name":"가담물류","code":"10261"},{"name":"가온기계","code":"10884"},{"name":"간석목재산업","code":"11287"},{"name":"강남지게차","code":"50522"},{"name":"강남화물(울산)","code":"50276"},{"name":"강동운수","code":"50333"},{"name":"강원물류(신정)","code":"50385"},{"name":"대원써큐레이션","code":"11357"},{"name":"강원물류넷","code":"50008"},{"name":"강일금속","code":"10906"},{"name":"강토중공업","code":"10565"},{"name":"강호ENC","code":"10909"},{"name":"강호물류","code":"50264"},{"name":"개미엔지니어링","code":"11097"},{"name":"개별 경기92아7488","code":"07488"},{"name":"개별대형5196","code":"05196"},{"name":"개별대형주경일","code":"06257"},{"name":"개별용달1379","code":"01379"},{"name":"개별용달4210","code":"04210"},{"name":"개별용달4546","code":"04546"},{"name":"개별용달6816","code":"06816"},{"name":"개별통운3576","code":"03576"},{"name":"개별화물/손인규","code":"50485"},{"name":"개별화물1404","code":"01404"},{"name":"개별화물1447","code":"01447"},{"name":"개별화물1546","code":"01546"},{"name":"개별화물1627","code":"01627"},{"name":"개별화물1854","code":"01854"},{"name":"개별화물1916","code":"01916"},{"name":"개별화물1981","code":"01981"},{"name":"개별화물2333","code":"02333"},{"name":"개별화물2470","code":"02470"},{"name":"개별화물2471","code":"02471"},{"name":"개별화물2518","code":"02518"},{"name":"개별화물2652","code":"02652"},{"name":"개별화물2679","code":"02679"},{"name":"개별화물2795","code":"02795"},{"name":"개별화물2923","code":"02923"},{"name":"개별화물3186","code":"03186"},{"name":"개별화물3219","code":"03219"},{"name":"개별화물3239","code":"03239"},{"name":"개별화물3339","code":"03339"},{"name":"개별화물3348","code":"03348"},{"name":"개별화물3372","code":"03372"},{"name":"개별화물3391","code":"03391"},{"name":"개별화물3873","code":"07025"},{"name":"개별화물4277","code":"04277"},{"name":"개별화물4516","code":"04516"},{"name":"개별화물4930","code":"04930"},{"name":"개별화물4997","code":"04997"},{"name":"개별화물5497","code":"05497"},{"name":"개별화물5914","code":"05914"},{"name":"개별화물6391","code":"06391"},{"name":"개별화물7876","code":"07876"},{"name":"7888","code":"07888"},{"name":"개별화물9174","code":"03163"},{"name":"개별화물김도한","code":"50495"},{"name":"개별화물노선일","code":"02185"},{"name":"개별화물오경태","code":"03556"},{"name":"개별화물조정환","code":"02693"},{"name":"개성화물","code":"50016"},{"name":"3667","code":"03667"},{"name":"개인용달4205","code":"04205"},{"name":"개인용달4528","code":"04528"},{"name":"개인용달5640","code":"05640"},{"name":"개인용달7620","code":"07620"},{"name":"지엘물류1504","code":"01504"},{"name":"개인용달민봉규","code":"03894"},{"name":"홍주산업","code":"11341"},{"name":"개인운수5092","code":"06937"},{"name":"거래처","code":"10087"},{"name":"거산물류천안","code":"50423"},{"name":"케멜스","code":"11355"},{"name":"거성기업","code":"10375"},{"name":"거성상사","code":"10391"},{"name":"거성씨앤티","code":"11092"},{"name":"거성운수","code":"50011"},{"name":"거성통운(대구)","code":"50251"},{"name":"거성통운(신한종합물류)","code":"50441"},{"name":"거포산업","code":"10282"},{"name":"거현산업","code":"10475"},{"name":"거화금속공업","code":"10564"},{"name":"건우기공","code":"11294"},{"name":"건우제강","code":"11106"},{"name":"건화물류(아산)","code":"50232"},{"name":"경기85사4794","code":"04794"},{"name":"경기가설재","code":"11280"},{"name":"경기산업","code":"10572"},{"name":"경기산업아산공장","code":"10775"},{"name":"경기운송사3636","code":"03636"},{"name":"경기특송(인천)","code":"50342"},{"name":"경남운수","code":"50086"},{"name":"경도물류","code":"50120"},{"name":"경동기계","code":"11093"},{"name":"경동기업7152","code":"07152"},{"name":"경동퀵특송물류","code":"50335"},{"name":"경림철강","code":"10437"},{"name":"경민특수","code":"50514"},{"name":"경상물류","code":"50217"},{"name":"경선호","code":"07292"},{"name":"경성쏠라","code":"10350"},{"name":"경우정밀","code":"10499"},{"name":"경원산업","code":"10557"},{"name":"경원산업2","code":"10808"},{"name":"경원산업3","code":"11038"},{"name":"경원산업4","code":"11275"},{"name":"경원산업5","code":"11276"},{"name":"경원산업6","code":"11277"},{"name":"경원훼라이트공업","code":"10366"},{"name":"경인우성2","code":"11261"},{"name":"경인정밀기계","code":"10648"},{"name":"경인종합유리","code":"10571"},{"name":"경진기업","code":"10845"},{"name":"경풍개발","code":"10332"},{"name":"계명로지스","code":"50076"},{"name":"계명산업","code":"10604"},{"name":"계산특수강","code":"11133"},{"name":"고동환3828","code":"03828"},{"name":"고려물류넷","code":"50158"},{"name":"고려중기계","code":"10519"},{"name":"고려차량","code":"10818"},{"name":"고려호이스트","code":"10265"},{"name":"골드스틸","code":"11009"},{"name":"공단화물","code":"50422"},{"name":"공차정보","code":"50497"},{"name":"곽준우","code":"B3117"},{"name":"관수후로링","code":"10601"},{"name":"광덕방화문","code":"10968"},{"name":"광덕정밀","code":"10173"},{"name":"광도케이블","code":"11046"},{"name":"광림에스엔시","code":"11044"},{"name":"광민교역","code":"11272"},{"name":"광산물류(광주)","code":"50246"},{"name":"광산스틸산업","code":"10490"},{"name":"광성강관공업","code":"10326"},{"name":"광성산업","code":"10389"},{"name":"광성스틸","code":"10355"},{"name":"광성지엠","code":"10235"},{"name":"광성지엠2","code":"10950"},{"name":"광스틸(아산지점)","code":"10965"},{"name":"에이치테크","code":"11460"},{"name":"광역운수6075","code":"00002"},{"name":"광주특송","code":"50241"},{"name":"광주합동화물","code":"50285"},{"name":"광준운수9648","code":"09648"},{"name":"광진기공","code":"10253"},{"name":"광진철구산업","code":"10443"},{"name":"광진통운","code":"50124"},{"name":"광진티이씨","code":"10515"},{"name":"광진화물","code":"50157"},{"name":"광천에스티","code":"10888"},{"name":"광해합동관세사","code":"10344"},{"name":"광혜원종합물류","code":"50005"},{"name":"구수중전기","code":"10474"},{"name":"구일정공","code":"10832"},{"name":"국도특수상운","code":"50351"},{"name":"국보물류","code":"50459"},{"name":"국비산물류","code":"50513"},{"name":"국일운수(인천)","code":"50009"},{"name":"국제물류","code":"50377"},{"name":"국제철강","code":"10356"},{"name":"국제통운(양재)","code":"50348"},{"name":"군자화학기계주식회사","code":"10183"},{"name":"그린","code":"10321"},{"name":"그린로지스틱","code":"50087"},{"name":"그린물류","code":"50460"},{"name":"그린밸류","code":"10511"},{"name":"그린폴리텍","code":"10989"},{"name":"극동건설","code":"10673"},{"name":"극동고속화물","code":"50006"},{"name":"극동실업","code":"10684"},{"name":"극동에프앤씨","code":"11037"},{"name":"극동정유","code":"10685"},{"name":"극동철강금속","code":"10840"},{"name":"극동호이스트","code":"10245"},{"name":"근우기업","code":"10106"},{"name":"근화물류포장","code":"10091"},{"name":"근화포장","code":"10136"},{"name":"글라스원","code":"11245"},{"name":"글로벌드림스틸","code":"11179"},{"name":"글로벌로드텍9688","code":"09688"},{"name":"글로벌써키트","code":"10381"},{"name":"금강변압기","code":"10831"},{"name":"금강운송2526","code":"02526"},{"name":"금강운수(신정)","code":"50253"},{"name":"금강통상","code":"10889"},{"name":"금강통운","code":"50007"},{"name":"금성글라스텍","code":"10237"},{"name":"금성산업","code":"10231"},{"name":"금성호이스트크레인","code":"10211"},{"name":"금천화물4123","code":"04123"},{"name":"금하기계","code":"10200"},{"name":"금호건설","code":"11201"},{"name":"금호검단","code":"50428"},{"name":"금호기계","code":"10160"},{"name":"금호분체","code":"10583"},{"name":"금호정밀","code":"10323"},{"name":"금호통운","code":"50320"},{"name":"금화산업기계","code":"10250"},{"name":"기가에스엔아이","code":"10232"},{"name":"기린전기","code":"10937"},{"name":"기주철강","code":"10422"},{"name":"기주철강2","code":"11073"},{"name":"길산업(시화)","code":"10817"},{"name":"길산업(화성)","code":"10823"},{"name":"김경태","code":"07337"},{"name":"김기철","code":"04061"},{"name":"김민철","code":"02093"},{"name":"김병규","code":"07005"},{"name":"김석일","code":"01507"},{"name":"김성","code":"03208"},{"name":"김영국","code":"05126"},{"name":"김영옥","code":"02338"},{"name":"김영이","code":"10520"},{"name":"김영환","code":"01557"},{"name":"김왕기","code":"04337"},{"name":"김욱년","code":"50515"},{"name":"김일만","code":"02511"},{"name":"김태원","code":"09330"},{"name":"김현경","code":"50380"},{"name":"김환오","code":"04587"},{"name":"나노전자","code":"10938"},{"name":"나래스틸","code":"10926"},{"name":"나래종합운송","code":"50299"},{"name":"나루해운항공","code":"50406"},{"name":"나온테크","code":"10407"},{"name":"나우로지텍","code":"50252"},{"name":"나정글라스","code":"10774"},{"name":"남광산업기계","code":"10769"},{"name":"남극방열","code":"10383"},{"name":"남도세정","code":"11144"},{"name":"남북통운","code":"50437"},{"name":"남산테크","code":"10374"},{"name":"남선철강공업","code":"10992"},{"name":"남양씨엔에스","code":"10639"},{"name":"남양주산업","code":"10342"},{"name":"남원주화물","code":"50067"},{"name":"남지종합건설","code":"10449"},{"name":"내촌고속화물","code":"50402"},{"name":"노기남","code":"01620"},{"name":"누리수출포장","code":"10667"},{"name":"누리안이앤씨","code":"11247"},{"name":"뉴광스틸","code":"10964"},{"name":"뉴텍알에스아이","code":"10700"},{"name":"다복종합물류","code":"50431"},{"name":"다산이엔지","code":"10206"},{"name":"다산특수","code":"50519"},{"name":"다성이엔지","code":"11040"},{"name":"다온테크","code":"10905"},{"name":"다우리메탈","code":"11130"},{"name":"다운환경","code":"10893"},{"name":"다원산업","code":"10911"},{"name":"다원스틸","code":"10338"},{"name":"다원이엔지","code":"10555"},{"name":"다인상사","code":"10647"},{"name":"단비산업","code":"10748"},{"name":"당진제일물류","code":"50288"},{"name":"당진통운익스프레스","code":"50205"},{"name":"대건산업","code":"10325"},{"name":"대경기계","code":"10939"},{"name":"대경에스티","code":"10870"},{"name":"대경통운(울산)","code":"50144"},{"name":"대광기계공업","code":"10329"},{"name":"대광물류","code":"50294"},{"name":"대광엔지니어링","code":"10846"},{"name":"대광통운(전남)","code":"50145"},{"name":"대길고속화물","code":"50345"},{"name":"대길물산","code":"50181"},{"name":"대길통운(곤지암)","code":"50330"},{"name":"대덕종합운수","code":"50171"},{"name":"대도테크","code":"11115"},{"name":"대동기공","code":"10495"},{"name":"대동일랙","code":"11285"},{"name":"대동화물","code":"50524"},{"name":"대로","code":"10202"},{"name":"대륜특수강","code":"10944"},{"name":"대륭강업","code":"10157"},{"name":"대륭산업","code":"10494"},{"name":"대림운수(부산)","code":"50207"},{"name":"대림이앤씨","code":"11209"},{"name":"대림종합건재","code":"11200"},{"name":"대명평택","code":"50226"},{"name":"대명기업","code":"10178"},{"name":"대명물류(당진)","code":"50152"},{"name":"대명종합건설","code":"10829"},{"name":"대명종합물류(신정동)","code":"50280"},{"name":"대명케미칼","code":"10882"},{"name":"대복물류","code":"50412"},{"name":"대복운수","code":"50222"},{"name":"대부통운","code":"50491"},{"name":"대산물류거산","code":"50347"},{"name":"대산이엔지주식회사","code":"10668"},{"name":"대상하이텍","code":"10971"},{"name":"대성기계공업","code":"10734"},{"name":"대성레이져","code":"10974"},{"name":"대성물류","code":"50262"},{"name":"대성방수시스템","code":"11230"},{"name":"대성복층유리","code":"10918"},{"name":"대성스틸랜드","code":"11241"},{"name":"대성실업","code":"10304"},{"name":"대성엔지니어링","code":"10275"},{"name":"대성운수(전남)","code":"50358"},{"name":"대성유리창호","code":"10477"},{"name":"대성정밀","code":"10776"},{"name":"대성철강","code":"10496"},{"name":"대성테크","code":"10508"},{"name":"대성통운(오성)","code":"50274"},{"name":"대성펫","code":"11256"},{"name":"대승기공","code":"10424"},{"name":"대승환경기계","code":"10420"},{"name":"대신강업","code":"11195"},{"name":"대신로지스틱스","code":"50511"},{"name":"대신종합상사","code":"10337"},{"name":"대양고속(신정)","code":"50233"},{"name":"대양화물","code":"50103"},{"name":"대연물류","code":"50479"},{"name":"대연운수","code":"20002"},{"name":"대연운수","code":"20004"},{"name":"대연운수","code":"20006"},{"name":"대연운수","code":"20007"},{"name":"대연운수","code":"20010"},{"name":"대연운수","code":"20011"},{"name":"천광이멕스","code":"11407"},{"name":"대연운수3111","code":"00010"},{"name":"대영기계공업","code":"10448"},{"name":"대영기업","code":"10986"},{"name":"대영기초","code":"10027"},{"name":"대영이엔지","code":"10143"},{"name":"대영특수","code":"10510"},{"name":"대우볼트","code":"10766"},{"name":"대우엔지니어링","code":"10274"},{"name":"대우통운시화","code":"50362"},{"name":"대우통운신정","code":"50301"},{"name":"대웅물류","code":"50138"},{"name":"에이아이뷰","code":"11439"},{"name":"대원ENG","code":"11196"},{"name":"대원단조","code":"10293"},{"name":"대원로지스틱","code":"50433"},{"name":"대원로지스틱2093","code":"02097"},{"name":"대원물류1533","code":"00027"},{"name":"대원물류1533","code":"01533"},{"name":"일강(김제)","code":"11445"},{"name":"대원물류3029","code":"05419"},{"name":"대원물류3109","code":"00008"},{"name":"다봉산업","code":"11416"},{"name":"동방","code":"11404"},{"name":"대원물류3110","code":"00009"},{"name":"대원물류3114","code":"00011"},{"name":"대원물류3115","code":"03115"},{"name":"대원물류3116","code":"00012"},{"name":"대원물류3117","code":"03117"},{"name":"대원물류3117","code":"A03117"},{"name":"대원물류3118","code":"00013"},{"name":"대원물류3119","code":"00014"},{"name":"대원물류3150","code":"00015"},{"name":"하나복층유리","code":"11388"},{"name":"대원물류3153","code":"00016"},{"name":"대원물류3155","code":"00003"},{"name":"대원물류3156","code":"00018"},{"name":"대원물류3157-직영","code":"03157"},{"name":"대원물류3158","code":"00004"},{"name":"대원물류3159","code":"00019"},{"name":"대원물류3159","code":"03159"},{"name":"대원물류3160","code":"03160"},{"name":"대원물류3166","code":"00020"},{"name":"대원물류3167","code":"00021"},{"name":"대원물류3168","code":"00023"},{"name":"대원물류3168","code":"03168"},{"name":"대원물류3170","code":"00005"},{"name":"대원물류3172","code":"00024"},{"name":"대원물류3176","code":"03176"},{"name":"대원물류3193","code":"00025"},{"name":"3194","code":"03194"},{"name":"범우피씨","code":"11399"},{"name":"대원물류8500","code":"00007"},{"name":"천도글라스","code":"11342"},{"name":"창공에프에이","code":"11397"},{"name":"와이지에이치","code":"11364"},{"name":"대원상사","code":"10425"},{"name":"더블유에스메디칼","code":"11325"},{"name":"곰지컴퍼니","code":"10087"},{"name":"정석이앤지","code":"11317"},{"name":"대원솔루션","code":"50527"},{"name":"대원전선","code":"10163"},{"name":"대원팩키지","code":"11016"},{"name":"대원화물(대전)","code":"50039"},{"name":"이호영4486","code":"04486"},{"name":"모두패키지","code":"11312"},{"name":"향상기업","code":"11386"},{"name":"나우피드","code":"11379"},{"name":"대윤물류","code":"50102"},{"name":"승안테크","code":"11366"},{"name":"코모토모","code":"11449"},{"name":"썬켐","code":"11381"},{"name":"대일로지스틱","code":"50454"},{"name":"대일물류(시화)","code":"50430"},{"name":"자연","code":"11374"},{"name":"대일테크","code":"10588"},{"name":"대일통운9324","code":"09324"},{"name":"대종산업","code":"10002"},{"name":"대종에프에이","code":"10426"},{"name":"대중","code":"10028"},{"name":"대중금속열처리","code":"10661"},{"name":"대중종합물류","code":"50488"},{"name":"대지상공","code":"10264"},{"name":"대지통운(부산)","code":"50396"},{"name":"대지화물(충주)","code":"50266"},{"name":"대진기업(신정)","code":"50381"},{"name":"대진물류","code":"50484"},{"name":"대진에프앤씨","code":"10934"},{"name":"대진오토포밍","code":"11191"},{"name":"대진임산","code":"10026"},{"name":"대청로지스","code":"50453"},{"name":"대청화물(대전)","code":"50013"},{"name":"대평2078","code":"02078"},{"name":"대풍기계공업사","code":"10493"},{"name":"대한금속","code":"10116"},{"name":"대한금속","code":"50435"},{"name":"대한물류","code":"50119"},{"name":"대한솔루텍","code":"11182"},{"name":"대한카고운송","code":"50287"},{"name":"대한특추레라","code":"50360"},{"name":"대현건설","code":"10861"},{"name":"대현종합물류","code":"50512"},{"name":"대호에스텍","code":"10201"},{"name":"대화기전","code":"10454"},{"name":"대화물류","code":"50161"},{"name":"대화이앤씨건설주식회사","code":"10683"},{"name":"대화정밀공업사","code":"10266"},{"name":"대화콘베어체인","code":"10574"},{"name":"대흥피앤피","code":"11244"},{"name":"더강이엔씨","code":"10957"},{"name":"더본엔지니어링","code":"11290"},{"name":"더분","code":"10530"},{"name":"더원물류","code":"50507"},{"name":"더원코리아","code":"11248"},{"name":"더이케이파트너스","code":"11271"},{"name":"더준타일","code":"10809"},{"name":"더준타일","code":"10810"},{"name":"덕경창호","code":"10563"},{"name":"덕경창호2","code":"10621"},{"name":"델코코","code":"10935"},{"name":"도스코","code":"11116"},{"name":"도연특송","code":"50390"},{"name":"도원산업개발","code":"10436"},{"name":"도원아쿠아","code":"10411"},{"name":"도일운수5860","code":"05860"},{"name":"도제티앤테크","code":"10904"},{"name":"돌핀물류","code":"50451"},{"name":"동경인테리어","code":"10807"},{"name":"동광","code":"10165"},{"name":"동광물류","code":"50500"},{"name":"동광운수(양재)","code":"50175"},{"name":"동광이엔지","code":"10001"},{"name":"동광전기","code":"11042"},{"name":"동광케이블","code":"10346"},{"name":"동광통운(신정)","code":"50224"},{"name":"동국패키지","code":"10966"},{"name":"동덕산기","code":"10315"},{"name":"동립철강","code":"10427"},{"name":"동명기업","code":"50017"},{"name":"동방특송","code":"50414"},{"name":"동방화물(양재)","code":"50208"},{"name":"동백물류","code":"50107"},{"name":"동부중전기","code":"11065"},{"name":"동북종합물류","code":"50229"},{"name":"동산테크","code":"10122"},{"name":"동산통운","code":"50021"},{"name":"동서기공","code":"10124"},{"name":"동서로지스틱스","code":"11235"},{"name":"동서산전","code":"10257"},{"name":"동서상사","code":"10377"},{"name":"동성","code":"11014"},{"name":"동성철강","code":"10455"},{"name":"동성코코팬","code":"11017"},{"name":"동신건설","code":"11069"},{"name":"동신화물(신정동)","code":"50111"},{"name":"동아운수4718","code":"04718"},{"name":"동아전기주(지점)","code":"10103"},{"name":"동아통운","code":"50445"},{"name":"동안스틸","code":"10256"},{"name":"동양감속기","code":"10701"},{"name":"동양기계","code":"10172"},{"name":"동양마그네트","code":"10652"},{"name":"동양상운(경부선)","code":"50078"},{"name":"동양스텐레스","code":"10331"},{"name":"동양윈드","code":"10678"},{"name":"동양이엔지","code":"10578"},{"name":"동양정공","code":"10869"},{"name":"동양중량","code":"10384"},{"name":"동양통운(대전)","code":"50146"},{"name":"동우기계공업","code":"10605"},{"name":"동우로지스5737","code":"05737"},{"name":"동우씨엔피","code":"10595"},{"name":"동우용달화물","code":"05715"},{"name":"동우티엘에스2445","code":"02445"},{"name":"동우파이프","code":"10276"},{"name":"동원아이엔지","code":"10357"},{"name":"동원유리","code":"10959"},{"name":"수영페이퍼","code":"11136"},{"name":"동인강재","code":"10486"},{"name":"동인기업","code":"10461"},{"name":"동일페이퍼","code":"11157"},{"name":"동진산기","code":"10451"},{"name":"동진엠아이","code":"11062"},{"name":"동진크로텍","code":"10328"},{"name":"동진화물","code":"50283"},{"name":"동창공영","code":"10541"},{"name":"동호산업","code":"11226"},{"name":"동화인테리어","code":"10505"},{"name":"동흥건설","code":"10305"},{"name":"동희산기","code":"10158"},{"name":"동희산기2","code":"10196"},{"name":"동희산기3","code":"11148"},{"name":"두남건설","code":"11265"},{"name":"두레종합물류","code":"50473"},{"name":"두리산업기계","code":"10022"},{"name":"두림로보틱스","code":"10759"},{"name":"두성","code":"10255"},{"name":"두손정밀","code":"10819"},{"name":"두아실업","code":"10155"},{"name":"두원전선","code":"10291"},{"name":"두원전선2","code":"10585"},{"name":"두일냉열","code":"10629"},{"name":"두일냉열플랜트","code":"10723"},{"name":"두진정공","code":"10052"},{"name":"둔차코리아","code":"11129"},{"name":"듀어코리아(내수)","code":"10108"},{"name":"듀어코리아(수출)","code":"10258"},{"name":"듀어코리아2","code":"10799"},{"name":"드림열처리","code":"10739"},{"name":"득일로공업","code":"10215"},{"name":"디더블유메탈","code":"10659"},{"name":"디디에스엠","code":"10114"},{"name":"디디에스엠자동화","code":"10857"},{"name":"디아이스틸","code":"11049"},{"name":"디아이케이에스씨","code":"11210"},{"name":"디알비파텍","code":"10392"},{"name":"디에스","code":"11264"},{"name":"디에스물류주식회사","code":"50015"},{"name":"디에이치가구","code":"10412"},{"name":"디에이치엠스틸","code":"11153"},{"name":"디에치이앤이","code":"10004"},{"name":"디엔테크","code":"10288"},{"name":"디엘에스","code":"10233"},{"name":"디와이로보틱스","code":"11107"},{"name":"디와이스틸","code":"11095"},{"name":"디와이코스메틱","code":"11090"},{"name":"디와이플랜트","code":"11108"},{"name":"디자인미지트","code":"10952"},{"name":"디케이산업","code":"10843"},{"name":"디케이파워텍","code":"10814"},{"name":"디티엠","code":"10764"},{"name":"라인상운","code":"50108"},{"name":"레이코플러스","code":"10368"},{"name":"로그윈에어앤오션코리아","code":"11077"},{"name":"로뎀이엔지","code":"10638"},{"name":"로비스황성규","code":"50292"},{"name":"로얄제과","code":"10036"},{"name":"로젠버그코리아","code":"10879"},{"name":"롤포밍","code":"10019"},{"name":"롯데글로벌로지스","code":"10921"},{"name":"롯데글로벌로지스2","code":"10923"},{"name":"루산하이텍","code":"10961"},{"name":"루츠엔지니어링","code":"11284"},{"name":"리버스","code":"11013"},{"name":"릭실코리아","code":"10737"},{"name":"릭실코리아2","code":"10816"},{"name":"링크텍","code":"10589"},{"name":"마루식품","code":"10179"},{"name":"마인퍼","code":"11048"},{"name":"마창화물","code":"50273"},{"name":"만리운수","code":"50383"},{"name":"만세물류(음성)","code":"50031"},{"name":"매무시","code":"11047"},{"name":"매일물류","code":"50263"},{"name":"맥스시스템","code":"10219"},{"name":"맥종합물류","code":"50093"},{"name":"메이플케미칼","code":"10847"},{"name":"메탈뱅크","code":"10270"},{"name":"명림통상","code":"50419"},{"name":"명보엔지니어링","code":"10051"},{"name":"명성강업","code":"10146"},{"name":"명성기공","code":"10239"},{"name":"명성물류","code":"50125"},{"name":"명성산업개발","code":"10310"},{"name":"명성전기","code":"10025"},{"name":"명인상사","code":"10284"},{"name":"명일씨앤비","code":"11085"},{"name":"명진고속","code":"50475"},{"name":"명진로지스","code":"50418"},{"name":"명화통운(신정)","code":"50230"},{"name":"모던필테크주식회사","code":"10133"},{"name":"모두철강","code":"10999"},{"name":"모비딕종합물류","code":"50468"},{"name":"모아에스엔씨","code":"10803"},{"name":"목민산업","code":"10152"},{"name":"무림운수5329","code":"05329"},{"name":"무비코","code":"10852"},{"name":"무빙라인","code":"50286"},{"name":"무주운수3119","code":"03119"},{"name":"문경화학공업사","code":"10120"},{"name":"문막통운","code":"50339"},{"name":"문명산업주식회사","code":"10472"},{"name":"문진산기","code":"10244"},{"name":"미경산업","code":"10289"},{"name":"미광인더스트리","code":"10054"},{"name":"미래화물","code":"50123"},{"name":"미산통운","code":"50070"},{"name":"미성열처리","code":"11120"},{"name":"미주로지스","code":"50073"},{"name":"미주파워텍","code":"10826"},{"name":"민성캐미칼테크","code":"11002"},{"name":"민재로지스","code":"50526"},{"name":"바로퀵물류","code":"50221"},{"name":"바스팩토리","code":"11282"},{"name":"박덕현","code":"02772"},{"name":"박영택","code":"01808"},{"name":"박용진","code":"03997"},{"name":"박장하","code":"04686"},{"name":"박정훈","code":"06656"},{"name":"박종호","code":"01034"},{"name":"박종호(포항)","code":"50386"},{"name":"방대화","code":"04162"},{"name":"백광종합철강","code":"10164"},{"name":"백광특수","code":"50424"},{"name":"백두산업","code":"10876"},{"name":"백두종합건설","code":"11063"},{"name":"백마운수대산","code":"50312"},{"name":"백산철강","code":"11128"},{"name":"백상종합철강","code":"10077"},{"name":"백운","code":"10570"},{"name":"백합물류","code":"50517"},{"name":"백호운수","code":"50020"},{"name":"백호화물강원","code":"50025"},{"name":"버크만라보라트리즈주영업소","code":"10119"},{"name":"범동건설","code":"10003"},{"name":"범아글로벌","code":"11295"},{"name":"범유강업","code":"10278"},{"name":"범진물류","code":"50024"},{"name":"범천정밀","code":"10859"},{"name":"범한정수","code":"10470"},{"name":"베스트원","code":"10067"},{"name":"베스틴","code":"10980"},{"name":"보광통운","code":"50268"},{"name":"보광판넬","code":"10924"},{"name":"보령전국화물","code":"50370"},{"name":"보령테크","code":"10127"},{"name":"보성건설","code":"10842"},{"name":"보성파워텍","code":"10073"},{"name":"보원메탈","code":"11131"},{"name":"보형물류","code":"50004"},{"name":"부경물류","code":"50018"},{"name":"부광이테크","code":"10222"},{"name":"부산자동화시스템","code":"11254"},{"name":"부산종합물류","code":"50110"},{"name":"부영통운","code":"50100"},{"name":"부용운수","code":"50187"},{"name":"부일건설산업","code":"10467"},{"name":"부일테크","code":"10098"},{"name":"부창물류","code":"50411"},{"name":"부흥강건","code":"10184"},{"name":"부흥물류","code":"50106"},{"name":"부흥엔지니어링","code":"10698"},{"name":"부흥자원","code":"11286"},{"name":"블루테크","code":"10228"},{"name":"비알금속","code":"11117"},{"name":"비앤지테크","code":"10123"},{"name":"비에치테크니션","code":"11240"},{"name":"비엠비산업","code":"10031"},{"name":"금형산업","code":"11458"},{"name":"비엠비제2공장","code":"10792"},{"name":"비오디자인","code":"11202"},{"name":"비오비글로벌","code":"11228"},{"name":"비전기업","code":"10298"},{"name":"비제이로지스","code":"50476"},{"name":"비츠로씨앤씨","code":"10187"},{"name":"비츠로씨앤씨2","code":"10524"},{"name":"비츠로씨앤씨3","code":"10708"},{"name":"빌드윈","code":"10755"},{"name":"빛나매크로주식회사","code":"10576"},{"name":"사람과물류","code":"50063"},{"name":"사랑종합유리","code":"10947"},{"name":"금비케미칼","code":"11309"},{"name":"사조동아원","code":"11251"},{"name":"사조동아원2","code":"11259"},{"name":"사조동아원3","code":"11269"},{"name":"사회복지법인애국단체원","code":"10176"},{"name":"산성피앤씨","code":"11158"},{"name":"삼강엠앤티","code":"11114"},{"name":"삼거리화물","code":"50027"},{"name":"삼건화물","code":"50375"},{"name":"삼기철강","code":"10072"},{"name":"삼기통상(삼성종합)","code":"50028"},{"name":"삼덕금속","code":"10883"},{"name":"삼덕화물(양재)","code":"50220"},{"name":"삼목운수(시화)","code":"50248"},{"name":"삼미통운3901","code":"03901"},{"name":"삼보물류","code":"50132"},{"name":"삼보유통(전남)","code":"50259"},{"name":"삼보피앤티","code":"10218"},{"name":"삼선건설","code":"10871"},{"name":"삼성에스엠티","code":"10117"},{"name":"삼성종합물류","code":"50365"},{"name":"삼성종합물류2","code":"50250"},{"name":"삼성화물(대구)","code":"50363"},{"name":"삼성화물(신정)","code":"50097"},{"name":"삼신산업","code":"10930"},{"name":"삼안산업","code":"11278"},{"name":"삼양화물(원주)","code":"50277"},{"name":"삼영메탈","code":"10981"},{"name":"삼영운수(천안)","code":"50317"},{"name":"삼영종합기기","code":"10805"},{"name":"삼오산업","code":"10397"},{"name":"삼우기계","code":"10194"},{"name":"삼우지엘에스(신정동)","code":"50279"},{"name":"삼운통운(대산)","code":"50275"},{"name":"삼원물류","code":"50404"},{"name":"삼원플랜트기술","code":"10620"},{"name":"삼육지관공업","code":"10382"},{"name":"삼정산업","code":"10447"},{"name":"삼진산업","code":"10450"},{"name":"삼진운수","code":"50321"},{"name":"삼진종합운수(인천)","code":"50165"},{"name":"삼창운수","code":"50088"},{"name":"삼척산업","code":"10049"},{"name":"삼현산업팩","code":"11283"},{"name":"삼호보링","code":"10795"},{"name":"삼화운수(전북)","code":"50270"},{"name":"삼화철강","code":"10942"},{"name":"삼화테크","code":"10386"},{"name":"삼환강대공업","code":"10185"},{"name":"삼흥전기","code":"10718"},{"name":"삼흥티앤에스","code":"10430"},{"name":"삼흥화물5513","code":"05513"},{"name":"상공기연","code":"10592"},{"name":"상민물류","code":"50504"},{"name":"상신","code":"10330"},{"name":"상우산기","code":"10226"},{"name":"상원정공","code":"11151"},{"name":"상일기업","code":"10400"},{"name":"상일산업","code":"10243"},{"name":"상지수출포장","code":"10618"},{"name":"새롬판넬","code":"10839"},{"name":"새벽철강","code":"10007"},{"name":"새싹물류","code":"50508"},{"name":"새한","code":"10732"},{"name":"새한상사","code":"10308"},{"name":"서도비앤아이","code":"10212"},{"name":"서방건영","code":"10533"},{"name":"서부물류","code":"50359"},{"name":"서안","code":"10209"},{"name":"서울배관","code":"10078"},{"name":"서울산기","code":"10063"},{"name":"서울운수","code":"50399"},{"name":"서울중부염색공업(협)","code":"10229"},{"name":"서울특수운송","code":"50474"},{"name":"서원물류","code":"50472"},{"name":"서인디지탈","code":"11167"},{"name":"서일공영","code":"10517"},{"name":"서일물류(부산)","code":"50080"},{"name":"서일상운","code":"50355"},{"name":"서진시스템","code":"10121"},{"name":"서진철강","code":"10468"},{"name":"서진통운","code":"50197"},{"name":"서창로지스","code":"50026"},{"name":"서평택화물","code":"50258"},{"name":"서해배관","code":"10631"},{"name":"서현컨스텍","code":"10452"},{"name":"서호건설","code":"10421"},{"name":"석광스틸","code":"10849"},{"name":"석정스틸","code":"10360"},{"name":"석종훈","code":"04938"},{"name":"선경피앤피","code":"10729"},{"name":"선일운수6772","code":"06772"},{"name":"선진로지스","code":"50237"},{"name":"선진정공","code":"11135"},{"name":"선진통운","code":"50190"},{"name":"선진통운2164","code":"02164"},{"name":"선진피팅","code":"10948"},{"name":"선진화물(양재)","code":"50260"},{"name":"선호정밀","code":"10758"},{"name":"성강철강","code":"10822"},{"name":"성경엔텍","code":"10752"},{"name":"성광기계","code":"10962"},{"name":"성광기전","code":"10029"},{"name":"성광물류","code":"50305"},{"name":"성광판넬","code":"10867"},{"name":"성남운수","code":"50311"},{"name":"성남운수8489","code":"08489"},{"name":"성도","code":"10169"},{"name":"성도화물","code":"50033"},{"name":"성동통운4362","code":"04362"},{"name":"성민엔지니어링","code":"10542"},{"name":"성보산기","code":"10798"},{"name":"성보스틸","code":"10463"},{"name":"성보잉크","code":"10662"},{"name":"성신물류","code":"50442"},{"name":"성신환경기업","code":"10161"},{"name":"성우산업","code":"10260"},{"name":"성우산업기계","code":"10227"},{"name":"성우스틸","code":"11281"},{"name":"성우지오텍","code":"10473"},{"name":"성일기계공업","code":"10594"},{"name":"성일해운항공","code":"50269"},{"name":"성진기계","code":"10607"},{"name":"성진기업","code":"10272"},{"name":"성진전기","code":"10134"},{"name":"성진종합전기","code":"11056"},{"name":"성창","code":"10552"},{"name":"성현티엘에스","code":"50036"},{"name":"성호보일러","code":"10378"},{"name":"성호산업","code":"10413"},{"name":"성화금속","code":"10347"},{"name":"성화기계","code":"10251"},{"name":"성환건설","code":"10901"},{"name":"성훈경금속","code":"10390"},{"name":"세건엔지니어링","code":"11185"},{"name":"세경로지스틱","code":"50401"},{"name":"세광물류(평택)","code":"50354"},{"name":"세기산업","code":"10793"},{"name":"세린물류","code":"50040"},{"name":"세림T&E","code":"10432"},{"name":"세림강업","code":"10065"},{"name":"세림비앤지","code":"11181"},{"name":"세미콤","code":"11225"},{"name":"세민종합물류","code":"50034"},{"name":"세방물류","code":"50302"},{"name":"세보토건","code":"10210"},{"name":"세븐로직스","code":"50064"},{"name":"세신산업","code":"11232"},{"name":"세안물류","code":"50037"},{"name":"세안이엔지","code":"10214"},{"name":"세영화학","code":"10770"},{"name":"세우산업","code":"10190"},{"name":"세우아이앤에스","code":"10259"},{"name":"세우엔지니어링","code":"10207"},{"name":"세원고속(대전)","code":"50394"},{"name":"세원글로벌","code":"11188"},{"name":"세원물류","code":"50443"},{"name":"세원실업","code":"11216"},{"name":"세인물류시스템","code":"10269"},{"name":"세정","code":"11186"},{"name":"세종86자6324","code":"06324"},{"name":"세종물류(화성)","code":"50415"},{"name":"세종산업","code":"10687"},{"name":"세종에스티","code":"10457"},{"name":"세종화물","code":"50035"},{"name":"세주철강","code":"10442"},{"name":"세진기업","code":"10349"},{"name":"세진산업","code":"10973"},{"name":"세진에프앤디","code":"11101"},{"name":"세진중기","code":"50523"},{"name":"세진크레인(태양건기)","code":"10611"},{"name":"세진하이테크","code":"10497"},{"name":"세창기계","code":"10608"},{"name":"세창물류","code":"50334"},{"name":"세창운수(대전)","code":"50164"},{"name":"세한시스템","code":"11035"},{"name":"세한테크","code":"10873"},{"name":"세현","code":"10471"},{"name":"세호로보트산업","code":"10033"},{"name":"소망물류","code":"50038"},{"name":"소예코스메틱","code":"11223"},{"name":"솔로몬메디텍","code":"10148"},{"name":"송산특수엘리베이터","code":"10984"},{"name":"수공아이엔씨","code":"10561"},{"name":"수덕운수(온양)","code":"50228"},{"name":"수암제일물류","code":"50456"},{"name":"수영판지","code":"10848"},{"name":"수영피앤에스","code":"11136"},{"name":"수테크","code":"11088"},{"name":"순천화물","code":"50257"},{"name":"스타스테크","code":"11005"},{"name":"스타코리아","code":"10933"},{"name":"스탠다드인터내셔널","code":"11083"},{"name":"스털링테크놀로지","code":"11109"},{"name":"스틸밴드주식회사","code":"10509"},{"name":"스틸뱅크","code":"10099"},{"name":"스페셜메탈서비스","code":"11237"},{"name":"스페이스산업","code":"11067"},{"name":"승리종합물류","code":"50077"},{"name":"승인","code":"11061"},{"name":"승진산기","code":"10223"},{"name":"승진화물","code":"50043"},{"name":"시스템서프라이즈","code":"10319"},{"name":"시화크레인","code":"50382"},{"name":"신공칠종합화물","code":"50074"},{"name":"신광애드컴","code":"10522"},{"name":"신광철강","code":"10481"},{"name":"신광통운","code":"50429"},{"name":"신기운수9309","code":"09309"},{"name":"신동서가설","code":"10064"},{"name":"신명산업","code":"10307"},{"name":"신보복합물류","code":"50300"},{"name":"신성기업","code":"50030"},{"name":"신성분체","code":"10498"},{"name":"신성산업2457","code":"03462"},{"name":"신성상운1842","code":"01842"},{"name":"신성스틸","code":"10303"},{"name":"신성씨스템","code":"10709"},{"name":"신성씨앤피","code":"10645"},{"name":"신성종합상사","code":"10439"},{"name":"신성츄레라","code":"50417"},{"name":"신안포장산업","code":"10855"},{"name":"신양에너지","code":"10333"},{"name":"신양화학","code":"11134"},{"name":"신원에스엔제이","code":"11336"},{"name":"신영이엔텍","code":"11119"},{"name":"신영코리아","code":"10092"},{"name":"신우상운(합자)","code":"50098"},{"name":"신우상운2119","code":"02119"},{"name":"신우상운2155","code":"02155"},{"name":"신우화물(창원)","code":"50376"},{"name":"신원스틸","code":"11045"},{"name":"신유림상운","code":"50209"},{"name":"신일강업","code":"10068"},{"name":"신일운수","code":"50261"},{"name":"신정물류(호남","code":"50372"},{"name":"신제주운송","code":"50463"},{"name":"신진스틸","code":"10125"},{"name":"신창특수강","code":"10833"},{"name":"신천기공","code":"10580"},{"name":"신천정밀","code":"11177"},{"name":"신풍종합건설","code":"10863"},{"name":"신풍종합건설","code":"10894"},{"name":"신한개발","code":"11289"},{"name":"신한흥업4651","code":"04651"},{"name":"신화공업","code":"10636"},{"name":"신화산업","code":"10376"},{"name":"신화산업안전","code":"10240"},{"name":"신화철강","code":"10396"},{"name":"신흥금속 반도체사업부","code":"10806"},{"name":"신흥운수","code":"50455"},{"name":"신흥중량물","code":"10208"},{"name":"신흥판금","code":"11204"},{"name":"실용건설","code":"10858"},{"name":"쌍용전력","code":"10811"},{"name":"쌍용전장","code":"10466"},{"name":"쌍용화물","code":"50044"},{"name":"썬앤쉴드","code":"10535"},{"name":"썬앤쉴드2","code":"10801"},{"name":"썬파워일렉트릭","code":"11193"},{"name":"쏠라맥스","code":"10312"},{"name":"씨에스아이엠","code":"11301"},{"name":"씨앤에스","code":"11250"},{"name":"씨에스스틸스","code":"10760"},{"name":"씨제이글로벌","code":"10972"},{"name":"씨제트테크","code":"11004"},{"name":"아남전자서비스","code":"10327"},{"name":"아도르","code":"11012"},{"name":"아리랑패널","code":"10927"},{"name":"아산금속","code":"11152"},{"name":"아산전국화물","code":"50219"},{"name":"아산정공","code":"11140"},{"name":"아산화물","code":"50045"},{"name":"아성산업","code":"10021"},{"name":"아성철강","code":"11118"},{"name":"아세아볼트기업","code":"10877"},{"name":"아세아항공직업전문학교","code":"11172"},{"name":"아세아환경조경","code":"10151"},{"name":"아스텍","code":"10234"},{"name":"아시아물류(충청)","code":"50393"},{"name":"아시아통운","code":"50046"},{"name":"아우딘플랜트","code":"10483"},{"name":"아이비종합건설","code":"10254"},{"name":"아이세로미림화학","code":"10159"},{"name":"아이세상","code":"10543"},{"name":"아이애니컴","code":"10362"},{"name":"아이언팩토리","code":"11058"},{"name":"아이에스브이아이코리아","code":"11060"},{"name":"아이에스피","code":"10899"},{"name":"아이엠에스","code":"11190"},{"name":"아이젠","code":"10872"},{"name":"아이티종합물류","code":"50059"},{"name":"아이피해운항공","code":"50099"},{"name":"아주물류","code":"50420"},{"name":"아주산업기계","code":"10716"},{"name":"아트에프엑스","code":"10655"},{"name":"아트에프엠","code":"10523"},{"name":"안국운수","code":"50090"},{"name":"안동물류","code":"50166"},{"name":"안동화물","code":"50167"},{"name":"안산레이저","code":"10380"},{"name":"안산화물터미널","code":"50281"},{"name":"안성철강","code":"10043"},{"name":"안일운수","code":"50426"},{"name":"안종삼","code":"01138"},{"name":"안흥포장","code":"10047"},{"name":"안흥합성","code":"10110"},{"name":"알미늄프라자","code":"10910"},{"name":"알인코","code":"11149"},{"name":"알택엔지니어링","code":"10853"},{"name":"애플엔지니어링","code":"10296"},{"name":"애플코리아","code":"10780"},{"name":"앤엠에스","code":"10706"},{"name":"양재전국","code":"50156"},{"name":"양지통운","code":"50323"},{"name":"에스비엠","code":"10644"},{"name":"에스시엠아이","code":"11146"},{"name":"에스아이엔지니어링","code":"10476"},{"name":"에스아이주식회사","code":"10488"},{"name":"에스에이치건설","code":"11053"},{"name":"에스에이치인더스트리","code":"10697"},{"name":"에스엠로지스","code":"50492"},{"name":"에스엠산업","code":"11074"},{"name":"에스엠스틸","code":"10316"},{"name":"에스엠제이티","code":"11288"},{"name":"에스엠지앤텍","code":"10531"},{"name":"에스엠패널","code":"11052"},{"name":"에스제이2048","code":"02048"},{"name":"에스제이세일기공","code":"11268"},{"name":"에스제이제어","code":"11249"},{"name":"에스케이물류(천안)","code":"50141"},{"name":"에스케이종합물류3154","code":"03154"},{"name":"에스케이종합물류3746","code":"03746"},{"name":"에스케이종합물류이수광","code":"01508"},{"name":"에스켐","code":"10011"},{"name":"에스켐텍","code":"10731"},{"name":"에스키이비로지스3810","code":"03810"},{"name":"에스텍이앤지","code":"10610"},{"name":"에스티씨네트웍스","code":"10528"},{"name":"에스티에이코리아","code":"10513"},{"name":"에스피기전","code":"11208"},{"name":"에이비씨화스너","code":"11166"},{"name":"에이스기계","code":"11138"},{"name":"에이스물류","code":"50200"},{"name":"에이스쏠라텍","code":"10440"},{"name":"에이스테크","code":"11292"},{"name":"에이스파워","code":"10401"},{"name":"에이엠에프(개인)","code":"50518"},{"name":"에이지코리아","code":"10398"},{"name":"에이지텍","code":"10076"},{"name":"에이치디엠","code":"10373"},{"name":"에이치스퀘어글로벌","code":"50183"},{"name":"에이치시스템","code":"11081"},{"name":"에이치아이엠","code":"10749"},{"name":"에이치앤디건설","code":"11080"},{"name":"에이치앤상민로지스","code":"50509"},{"name":"에이치엠산업","code":"10514"},{"name":"에이치와이코넨","code":"11178"},{"name":"에이치제이로지스","code":"50525"},{"name":"에이치케이로지스","code":"50267"},{"name":"에이치티엠","code":"11126"},{"name":"성덕이엔지","code":"11298"},{"name":"우일운수조능현","code":"07231"},{"name":"에이치플러스에코","code":"10715"},{"name":"일성포장","code":"11434"},{"name":"에이치피엠","code":"11258"},{"name":"에이텍","code":"10111"},{"name":"에이티에스","code":"11086"},{"name":"에코리빙","code":"10982"},{"name":"에프씨아이시스템","code":"10465"},{"name":"한국산업","code":"11390"},{"name":"에프앤아이이엔지","code":"11057"},{"name":"엔비시스템","code":"10006"},{"name":"엔씨공영1","code":"10854"},{"name":"엔씨공영2","code":"10864"},{"name":"엔씨공영3","code":"10874"},{"name":"엔씨공영4","code":"10875"},{"name":"엘디피","code":"10653"},{"name":"엘림금속","code":"11150"},{"name":"엘림메탈","code":"11213"},{"name":"엘스틸","code":"10352"},{"name":"엘에스피","code":"10967"},{"name":"엘텍코리아","code":"10370"},{"name":"엠씨앤제이","code":"11220"},{"name":"엠에스뷰티팜","code":"11091"},{"name":"엠에스철강","code":"10993"},{"name":"엠에스티통상","code":"11008"},{"name":"엠제이실업","code":"10651"},{"name":"엠지해운항공","code":"50405"},{"name":"엠케이넷","code":"50486"},{"name":"여명철강","code":"10502"},{"name":"여천화물","code":"50178"},{"name":"연합","code":"50481"},{"name":"연합종합물류","code":"50091"},{"name":"열원이엔지","code":"10225"},{"name":"영광물류","code":"50113"},{"name":"영광산업","code":"10241"},{"name":"영기산업","code":"10480"},{"name":"영남로지스틱","code":"50477"},{"name":"영남물류","code":"50068"},{"name":"지티에스","code":"11345"},{"name":"영남통운(창원)","code":"50373"},{"name":"페이버","code":"11343"},{"name":"영도","code":"10953"},{"name":"영동내트럭","code":"50048"},{"name":"영림목재","code":"10970"},{"name":"영서화물","code":"50306"},{"name":"영선알미늄","code":"10975"},{"name":"영신기술","code":"11252"},{"name":"영신방재","code":"11293"},{"name":"영신테크","code":"10955"},{"name":"영신테크2","code":"11070"},{"name":"영신특수운송","code":"50023"},{"name":"영우철강","code":"10008"},{"name":"영일운수1097","code":"01097"},{"name":"영주고속(호남)","code":"50131"},{"name":"영진스틸","code":"10958"},{"name":"영진이씨무역","code":"10220"},{"name":"영진티에스","code":"10579"},{"name":"영철강","code":"11066"},{"name":"영풍테크","code":"10162"},{"name":"영화공영","code":"10544"},{"name":"영화물류(부산)","code":"50129"},{"name":"영화아이앤아이","code":"10311"},{"name":"영흠","code":"10977"},{"name":"예산전국화물","code":"50085"},{"name":"예원이엔지","code":"10886"},{"name":"예인레이저","code":"10960"},{"name":"예일해운항공","code":"11273"},{"name":"오대양물류","code":"50055"},{"name":"오대통상","code":"50198"},{"name":"오발코리아","code":"11132"},{"name":"오성","code":"11015"},{"name":"오성이엔지","code":"11076"},{"name":"오성전기","code":"11001"},{"name":"오성종합건설","code":"10892"},{"name":"피엘시스템","code":"11440"},{"name":"오알켐","code":"10404"},{"name":"오유테크코리아","code":"10105"},{"name":"오제이씨","code":"11165"},{"name":"오제이씨2","code":"10881"},{"name":"오제이씨3","code":"10878"},{"name":"오천화물(대전)","code":"50150"},{"name":"오케이물류","code":"50056"},{"name":"온양물류","code":"50210"},{"name":"와동물류(대전)","code":"50338"},{"name":"와이에스지","code":"11059"},{"name":"와이에치비","code":"10097"},{"name":"요한6239","code":"06239"},{"name":"용달 전영화","code":"04632"},{"name":"용달화물4792","code":"04792"},{"name":"용문","code":"10199"},{"name":"용진로","code":"10197"},{"name":"용천산업","code":"10174"},{"name":"용한종합상사","code":"10140"},{"name":"우경기업6804","code":"06804"},{"name":"우리물류","code":"50149"},{"name":"우리방역","code":"50326"},{"name":"우리산업","code":"10059"},{"name":"우리상공","code":"10794"},{"name":"우리스틸테크","code":"10825"},{"name":"우리자원","code":"10317"},{"name":"우리철강","code":"10236"},{"name":"우리콘텍","code":"11010"},{"name":"우리텍","code":"10717"},{"name":"우림하이스틸","code":"10681"},{"name":"우상산업","code":"10416"},{"name":"우성로지스틱","code":"50172"},{"name":"우성전기공업","code":"10081"},{"name":"우세물류","code":"50407"},{"name":"우신","code":"10985"},{"name":"우신이엠시","code":"10363"},{"name":"우신이엠시2","code":"10895"},{"name":"우양이엔지","code":"10388"},{"name":"우일가설","code":"10203"},{"name":"우일티케이","code":"10145"},{"name":"우종로지스틱","code":"50462"},{"name":"우진수조","code":"10050"},{"name":"우진씨앤티","code":"11231"},{"name":"우진에이엠","code":"10142"},{"name":"우진하이테크","code":"10837"},{"name":"우창기계","code":"10410"},{"name":"2830","code":"02830"},{"name":"울산물류","code":"50480"},{"name":"웅진고속화물","code":"50203"},{"name":"웅진에스앤씨","code":"10991"},{"name":"원강금속","code":"11110"},{"name":"원동패널시스템","code":"11170"},{"name":"원동패널시스템","code":"11229"},{"name":"원스틸텍","code":"10956"},{"name":"원신이엔지","code":"10369"},{"name":"원양통운","code":"50297"},{"name":"원영정밀","code":"10118"},{"name":"원일통운","code":"50427"},{"name":"원일티엔아이","code":"10156"},{"name":"원주제일화물","code":"50049"},{"name":"원주현대화물","code":"50216"},{"name":"원창","code":"10865"},{"name":"원창운수(전남)","code":"50238"},{"name":"원콜","code":"50466"},{"name":"원폴","code":"10988"},{"name":"원형테크","code":"10501"},{"name":"월드물류","code":"50243"},{"name":"월드산전","code":"11102"},{"name":"월드텍","code":"11094"},{"name":"월드포장","code":"11206"},{"name":"월앤루프제일","code":"10786"},{"name":"위트","code":"10249"},{"name":"윈플","code":"10987"},{"name":"유건","code":"10917"},{"name":"유니버셜메탈","code":"10940"},{"name":"유니크이엔지","code":"10500"},{"name":"유림기술","code":"10666"},{"name":"유림기술2","code":"10891"},{"name":"유명건축","code":"10900"},{"name":"유비오션3516","code":"03516"},{"name":"유성정밀","code":"10171"},{"name":"유스틸","code":"11162"},{"name":"유원화학","code":"10545"},{"name":"유일로드","code":"50083"},{"name":"유일석재산업","code":"11003"},{"name":"유임로지스틱","code":"50173"},{"name":"유진상운","code":"50343"},{"name":"유진엠씨","code":"11194"},{"name":"유진철강산업","code":"10456"},{"name":"유진테코","code":"11011"},{"name":"유진판지","code":"10405"},{"name":"유찬명","code":"02715"},{"name":"유창","code":"11233"},{"name":"유창강업주식회사","code":"10170"},{"name":"유트라해운항공","code":"50421"},{"name":"유한정공","code":"10379"},{"name":"유한종합건설","code":"10484"},{"name":"유한통운","code":"50239"},{"name":"육천화물","code":"50050"},{"name":"윤광현(광양)","code":"50387"},{"name":"윤석초","code":"06942"},{"name":"윤용운","code":"04161"},{"name":"윤진플라노밀러","code":"10277"},{"name":"은석이엔지","code":"10415"},{"name":"은성 박원교상무","code":"11113"},{"name":"은성산기","code":"10193"},{"name":"은성에이치-티","code":"11124"},{"name":"은성플랜트","code":"10740"},{"name":"은성화물(전남)","code":"50324"},{"name":"은영로지스틱","code":"50309"},{"name":"의성개발","code":"10144"},{"name":"의성개발임대","code":"10512"},{"name":"이가펫코리아","code":"11257"},{"name":"이강복(인천)","code":"50388"},{"name":"이건그린텍","code":"10897"},{"name":"이광일","code":"02667"},{"name":"이규석","code":"03418"},{"name":"이기남","code":"B3112"},{"name":"이노테크","code":"10546"},{"name":"이례기업","code":"10345"},{"name":"이로운건설","code":"10925"},{"name":"이룸디엔피","code":"11176"},{"name":"이병도","code":"01326"},{"name":"이상민","code":"02695"},{"name":"이성","code":"10699"},{"name":"이성2","code":"11222"},{"name":"이수광(부동산","code":"B3119"},{"name":"이수길","code":"09735"},{"name":"이스턴알앤이","code":"10796"},{"name":"이스턴알앤이2","code":"10914"},{"name":"이스틸","code":"10324"},{"name":"이앤티코리아","code":"10714"},{"name":"이엔이테크놀러지","code":"11175"},{"name":"이월물류","code":"50051"},{"name":"이유철","code":"08558"},{"name":"이이에스코리아 주식회사","code":"10785"},{"name":"이인근","code":"02165"},{"name":"이정후","code":"08355"},{"name":"이종곤","code":"07091"},{"name":"이종길","code":"02302"},{"name":"이종민","code":"01838"},{"name":"이지산업","code":"10403"},{"name":"이지피앤피","code":"11255"},{"name":"이진만","code":"08214"},{"name":"이클린드림","code":"11159"},{"name":"이토피아","code":"11147"},{"name":"이트럭스9985","code":"09985"},{"name":"이필용","code":"06506"},{"name":"이한수","code":"04280"},{"name":"이효상","code":"09419"},{"name":"이후종","code":"50379"},{"name":"익성이엔씨","code":"10945"},{"name":"인성","code":"50112"},{"name":"인스산업개발","code":"10485"},{"name":"인진","code":"11214"},{"name":"인천건기","code":"10297"},{"name":"인터펫코리아","code":"11253"},{"name":"인텔캄","code":"10336"},{"name":"인토세라믹","code":"11079"},{"name":"우진피엔피","code":"11334"},{"name":"원일특강","code":"11322"},{"name":"일강","code":"11187"},{"name":"일건산업","code":"10339"},{"name":"일구산업","code":"10862"},{"name":"일등물류","code":"50494"},{"name":"일등정성운수","code":"50231"},{"name":"일반개별1581","code":"01581"},{"name":"일반화물5075","code":"05075"},{"name":"일반화물8039","code":"09429"},{"name":"일반화물이수영","code":"03108"},{"name":"일석정밀","code":"11183"},{"name":"일성운수(울산)","code":"50126"},{"name":"일신밸브","code":"10577"},{"name":"일신에스티","code":"10526"},{"name":"일신이앤엘","code":"10435"},{"name":"일신케미칼","code":"11234"},{"name":"일신화물","code":"50293"},{"name":"일양종합운수6421","code":"10351"},{"name":"일주시스템","code":"10868"},{"name":"일주운수","code":"50341"},{"name":"일진산업","code":"10744"},{"name":"일호통운","code":"50378"},{"name":"임마누엘","code":"50340"},{"name":"임성현","code":"07382"},{"name":"임한천","code":"08895"},{"name":"자영정밀","code":"10147"},{"name":"자재그룹(권이사","code":"10460"},{"name":"자재그룹엠에이","code":"10458"},{"name":"장산물류6722","code":"06722"},{"name":"장상섭","code":"04076"},{"name":"장원화물(장호원)","code":"50130"},{"name":"장은로지스","code":"50501"},{"name":"장인열처리","code":"10453"},{"name":"프린트박스","code":"11338"},{"name":"장현호(흥진기업)","code":"03745"},{"name":"재경스틸","code":"10189"},{"name":"금성열처리","code":"11451"},{"name":"재운특수주식회사","code":"50185"},{"name":"재원인더스트리","code":"11050"},{"name":"재전로지스","code":"50374"},{"name":"전국특송(평택)","code":"50271"},{"name":"전국특송화물","code":"50529"},{"name":"전국화물중부","code":"50400"},{"name":"전낙진","code":"02995"},{"name":"전남화물","code":"50101"},{"name":"거성엠앤지","code":"11361"},{"name":"용달화물6896","code":"06896"},{"name":"전라통운","code":"50094"},{"name":"케이엠제이","code":"11453"},{"name":"전장현","code":"03166"},{"name":"전차연6260","code":"06260"},{"name":"이을이앤씨","code":"11432"},{"name":"전차연물류3133","code":"03133"},{"name":"정도화물","code":"50052"},{"name":"정우계전","code":"11100"},{"name":"정우이엔씨","code":"10691"},{"name":"정우철강","code":"10101"},{"name":"정우플라테크","code":"11137"},{"name":"정원","code":"10887"},{"name":"정원기계","code":"10192"},{"name":"정인철강","code":"10283"},{"name":"정인철강당진공장","code":"10290"},{"name":"정인캠텍","code":"10547"},{"name":"정일공업","code":"10479"},{"name":"정해익 사장","code":"10055"},{"name":"정현이엔지","code":"10348"},{"name":"정현전기물류","code":"10983"},{"name":"정희씨앤씨","code":"10406"},{"name":"정희씨앤씨경광주","code":"10672"},{"name":"정희씨앤씨고양","code":"10669"},{"name":"정희씨앤씨밀양4공구","code":"10788"},{"name":"정희씨앤씨별내선6공구","code":"10789"},{"name":"정희씨앤씨보령","code":"10753"},{"name":"정희씨앤씨보성임성","code":"10727"},{"name":"정희씨앤씨부산울산","code":"10787"},{"name":"정희씨앤씨성남금토","code":"10675"},{"name":"정희씨앤씨세종안성","code":"10712"},{"name":"정희씨앤씨세종용인10공구","code":"10670"},{"name":"정희씨앤씨수서평택6-1","code":"10713"},{"name":"정희씨앤씨안산북수원","code":"10710"},{"name":"정희씨앤씨안성","code":"10754"},{"name":"정희씨앤씨양산","code":"10671"},{"name":"정희씨앤씨영덕","code":"10804"},{"name":"정희씨앤씨영천","code":"10650"},{"name":"정희씨앤씨천안","code":"10612"},{"name":"정희씨앤씨포항","code":"10722"},{"name":"제로원","code":"10568"},{"name":"제유이앤씨","code":"11218"},{"name":"제이디비앤씨","code":"11111"},{"name":"제이디엠 주식회사","code":"10688"},{"name":"제이디피이에스","code":"10643"},{"name":"제이스틸","code":"10217"},{"name":"제이씨엠전기","code":"10990"},{"name":"제이아이금속","code":"11143"},{"name":"제이앤디테크놀러지","code":"11189"},{"name":"에프이원테크","code":"11441"},{"name":"제이에스물류","code":"50177"},{"name":"제이에스중량물","code":"11171"},{"name":"제이에스테크","code":"10885"},{"name":"제이엠텍","code":"10836"},{"name":"제이오물류","code":"50516"},{"name":"제이와이스틸주식회사","code":"10518"},{"name":"제이원테크주식회사","code":"10521"},{"name":"제이케이글라스","code":"11266"},{"name":"제이케이테크닉스","code":"11207"},{"name":"제이피씨오토모티브","code":"10554"},{"name":"제일감속기주식회사","code":"10664"},{"name":"제일공영주식회사","code":"10186"},{"name":"제일기계","code":"10013"},{"name":"제일기업","code":"10166"},{"name":"제일레이저","code":"11068"},{"name":"제일모터체인","code":"10628"},{"name":"제일특수","code":"50053"},{"name":"제일화물","code":"50464"},{"name":"제주물류","code":"50319"},{"name":"제트디퍼니처","code":"10641"},{"name":"조광통운","code":"50278"},{"name":"조선무약(자)","code":"10102"},{"name":"조성인","code":"07397"},{"name":"조양메탈","code":"11139"},{"name":"조영이엔지","code":"11064"},{"name":"조영화물(아산)","code":"50179"},{"name":"조욱","code":"01412"},{"name":"조원철강","code":"10180"},{"name":"조으니","code":"11112"},{"name":"조은물류","code":"50449"},{"name":"조은흥","code":"04728"},{"name":"조인종합건설","code":"10828"},{"name":"조일성업전기","code":"10038"},{"name":"조일인텍","code":"11155"},{"name":"조일조명공업","code":"10372"},{"name":"조일특수보일러","code":"10138"},{"name":"조찬대","code":"02257"},{"name":"조한종","code":"02009"},{"name":"종로애드","code":"10294"},{"name":"종합산전","code":"11103"},{"name":"종합전기","code":"10676"},{"name":"종합화물(전남)","code":"50139"},{"name":"종합화물(포항)","code":"50398"},{"name":"좋은용달4692","code":"04692"},{"name":"금성글라스텍","code":"10248"},{"name":"금영전기","code":"10408"},{"name":"보성파워텍","code":"10358"},{"name":"서현컨스텍","code":"10469"},{"name":"코스모이앤지","code":"10504"},{"name":"특수","code":"10399"},{"name":"하나철강","code":"10462"},{"name":"주선물류","code":"50440"},{"name":"주성정공","code":"10438"},{"name":"주식회사 서인","code":"10181"},{"name":"주식회사 세양메카트로닉스","code":"10630"},{"name":"주식회사 전국화물차매매쎈터","code":"10665"},{"name":"주식회사 케이원물류","code":"10690"},{"name":"주신산업","code":"10418"},{"name":"주신이앤씨","code":"10912"},{"name":"죽변화물","code":"50032"},{"name":"준서전기","code":"10783"},{"name":"준성월드","code":"50225"},{"name":"준완주식회사","code":"10150"},{"name":"중부물류","code":"50184"},{"name":"중산","code":"50153"},{"name":"중앙C&F","code":"10602"},{"name":"중앙냉동기","code":"11123"},{"name":"중앙물류","code":"50215"},{"name":"중앙산업건설","code":"10083"},{"name":"중앙상운(신정)","code":"50234"},{"name":"중앙스틸","code":"10402"},{"name":"중앙안전유리","code":"10295"},{"name":"중앙운수","code":"50313"},{"name":"중원 주식회사(내수)","code":"10100"},{"name":"중원 주식회사(수출)","code":"10135"},{"name":"중원(에칭파트)","code":"11270"},{"name":"지게차","code":"50530"},{"name":"지구물류","code":"50014"},{"name":"지농사업","code":"10445"},{"name":"지산로지스","code":"50121"},{"name":"지성인덕션","code":"10790"},{"name":"지성테크","code":"10963"},{"name":"지승산업","code":"10548"},{"name":"지앤텍","code":"10246"},{"name":"지오텍엔지니어링","code":"10593"},{"name":"지코건설","code":"10997"},{"name":"진명","code":"10082"},{"name":"진성기계","code":"10747"},{"name":"진성쎄미텍","code":"10540"},{"name":"진성코리아","code":"10247"},{"name":"진성플랜트","code":"11215"},{"name":"진아엔지니어링","code":"11054"},{"name":"진양실업2773","code":"02773"},{"name":"진영고속","code":"50316"},{"name":"진영목재포장","code":"10761"},{"name":"진영정기","code":"10141"},{"name":"진영종합물류","code":"50284"},{"name":"진우기업","code":"10109"},{"name":"진우전자","code":"11099"},{"name":"진전자","code":"11082"},{"name":"진주통운/신정","code":"50206"},{"name":"진주특송/양재","code":"50384"},{"name":"진화이엔지","code":"10932"},{"name":"진희계전","code":"10851"},{"name":"차물류","code":"50115"},{"name":"차주물류(음성)","code":"50072"},{"name":"차주연합물류","code":"50289"},{"name":"차주화물(포항)","code":"50397"},{"name":"창대정밀","code":"10686"},{"name":"창덕물류","code":"50410"},{"name":"창덕철강","code":"10113"},{"name":"창덕테크","code":"10271"},{"name":"창비철강","code":"10707"},{"name":"창선테크","code":"10890"},{"name":"창성MK","code":"10444"},{"name":"창성공업","code":"10417"},{"name":"창성스틸","code":"10075"},{"name":"창신산업","code":"10354"},{"name":"창신프레스","code":"10048"},{"name":"창원화물","code":"50332"},{"name":"창조물류1320","code":"01320"},{"name":"천안제일화물","code":"50057"},{"name":"천양통운","code":"50058"},{"name":"천우네오로지스","code":"50521"},{"name":"천일전기공업","code":"10074"},{"name":"천일화물","code":"50457"},{"name":"천지물류(음성)","code":"50328"},{"name":"천지상건설","code":"10213"},{"name":"천지트로닉스","code":"50186"},{"name":"철탑사무실","code":"10034"},{"name":"청록환경엔지니어링","code":"10230"},{"name":"청명종합건설","code":"10834"},{"name":"청산통운","code":"50357"},{"name":"청솔엠테크","code":"10507"},{"name":"청송엔지니어링","code":"10167"},{"name":"청우화물(인천)","code":"50147"},{"name":"청주화물","code":"50176"},{"name":"최경전","code":"08279"},{"name":"최근영","code":"01793"},{"name":"충무운수","code":"50117"},{"name":"충북로지스","code":"50331"},{"name":"충우엔지니어링","code":"10242"},{"name":"충일산업","code":"10012"},{"name":"충주079화물","code":"50148"},{"name":"충청물류","code":"50060"},{"name":"충호건설기계","code":"10069"},{"name":"친절모범화물","code":"50155"},{"name":"친절운수","code":"50061"},{"name":"칠성종합물류","code":"50193"},{"name":"카우스","code":"10017"},{"name":"칼텍에이엘","code":"11227"},{"name":"캘러스","code":"11262"},{"name":"컴텔싸인","code":"11164"},{"name":"케이디물류","code":"50506"},{"name":"케이디씨","code":"11036"},{"name":"케이비오토시스","code":"11173"},{"name":"케이씨모터스","code":"11043"},{"name":"케이씨씨글라스 시화공장","code":"11104"},{"name":"케이씨씨글라스 인천공장","code":"11184"},{"name":"케이씨씨글라스 전의공장","code":"11125"},{"name":"케이씨씨글라스 화성공장","code":"11105"},{"name":"케이씨열기","code":"10154"},{"name":"케이알네트웍","code":"50192"},{"name":"케이엠정밀","code":"10642"},{"name":"케이엠티씨","code":"10046"},{"name":"케이와이글라스텍","code":"11243"},{"name":"케이원물류","code":"50496"},{"name":"케이원이엔지","code":"10915"},{"name":"케이제이티","code":"10273"},{"name":"케이지아이","code":"10841"},{"name":"케이콘시스템","code":"10061"},{"name":"케이탑패널","code":"11007"},{"name":"케이투로지스","code":"50204"},{"name":"케이트론","code":"10080"},{"name":"케이티엘","code":"50079"},{"name":"케이피시","code":"10010"},{"name":"코리아로지스원","code":"50469"},{"name":"코리아로지스틱","code":"50001"},{"name":"코리아오토글라스","code":"10182"},{"name":"코오롱아로마트릭스","code":"10813"},{"name":"코펜산업사","code":"10175"},{"name":"콜로지스","code":"50409"},{"name":"쾌송물류","code":"50310"},{"name":"크라운산업","code":"10913"},{"name":"크라텍","code":"11055"},{"name":"크라텍2","code":"11192"},{"name":"크린손","code":"10880"},{"name":"킹스코","code":"10268"},{"name":"타워물류산업","code":"50116"},{"name":"타코프랜트","code":"10086"},{"name":"탑로지스","code":"50403"},{"name":"태건기업물류","code":"50505"},{"name":"태광(인천)","code":"50391"},{"name":"태광통운","code":"50029"},{"name":"태광특수운송","code":"50054"},{"name":"태극물류","code":"50304"},{"name":"태림기공주식회사","code":"10527"},{"name":"태림이앤씨","code":"11096"},{"name":"태봉안전","code":"10300"},{"name":"태산건축","code":"10920"},{"name":"태산금속","code":"10835"},{"name":"태산기계공업","code":"10559"},{"name":"태상글로벌","code":"50295"},{"name":"태상이엔지","code":"10624"},{"name":"태선물류(울산)","code":"50346"},{"name":"태성물류(신정)","code":"50366"},{"name":"태성스틸","code":"10506"},{"name":"태성에이스","code":"10487"},{"name":"태성운수(포항)","code":"50082"},{"name":"태성운수6957","code":"06957"},{"name":"태양물류시스템","code":"50199"},{"name":"태양이앤지","code":"11156"},{"name":"태양철관공업","code":"10016"},{"name":"태양화물(신정)","code":"50134"},{"name":"태양화물(양재)","code":"50272"},{"name":"태영 SC","code":"10387"},{"name":"태영물류6844","code":"06844"},{"name":"태영일렉트릭(나주)","code":"11217"},{"name":"태영일렉트릭(안산)","code":"11174"},{"name":"태영플랜트","code":"10364"},{"name":"태원산업","code":"11203"},{"name":"태전통운(대전)","code":"50128"},{"name":"태종","code":"10045"},{"name":"태진물류","code":"50502"},{"name":"태진산업","code":"10089"},{"name":"태진스틸","code":"10821"},{"name":"태진중전기","code":"10093"},{"name":"태창","code":"10115"},{"name":"태창금속공업","code":"10615"},{"name":"태현이앤씨","code":"10553"},{"name":"7117","code":"07117"},{"name":"태화","code":"10385"},{"name":"태흥산업","code":"10539"},{"name":"태흥에프엔지","code":"10070"},{"name":"통일운수","code":"50240"},{"name":"통일특수(전남)","code":"50022"},{"name":"통일화물(원주)","code":"50096"},{"name":"트럭정보","code":"50467"},{"name":"특수강패널","code":"10898"},{"name":"특수건설","code":"11267"},{"name":"티브이씨원","code":"10464"},{"name":"티앤디코리아","code":"10838"},{"name":"티에스다성","code":"10946"},{"name":"티에스파워텍","code":"11205"},{"name":"티오피화물","code":"50510"},{"name":"티지엘","code":"11034"},{"name":"티케이","code":"10694"},{"name":"티플랙스","code":"10562"},{"name":"파룩스","code":"10827"},{"name":"파발마특송","code":"50493"},{"name":"파워맥스","code":"10005"},{"name":"파워맥스2","code":"10314"},{"name":"파워맥스3","code":"10943"},{"name":"파워텔","code":"50356"},{"name":"파인","code":"10902"},{"name":"파인 화성공장","code":"10903"},{"name":"파인글라스","code":"10866"},{"name":"팔도고속(부산)","code":"50315"},{"name":"팔팔운수(경부)","code":"50140"},{"name":"팬아월드PANNA WORLD","code":"10285"},{"name":"펠리나 코스메틱","code":"10478"},{"name":"평창스틸주식회사","code":"10489"},{"name":"평창철강","code":"10221"},{"name":"포승운수","code":"50413"},{"name":"포씨엠","code":"10941"},{"name":"포씨엠2","code":"10954"},{"name":"포천화물","code":"50174"},{"name":"포항물류","code":"50371"},{"name":"폴리텍이엔씨","code":"10238"},{"name":"푸른금속","code":"11239"},{"name":"풍년피앤피","code":"11072"},{"name":"풍민철강","code":"10301"},{"name":"풍진육운","code":"50367"},{"name":"퓨리움","code":"11084"},{"name":"프라임건설","code":"10856"},{"name":"프러스유통","code":"11163"},{"name":"프로비","code":"11260"},{"name":"프론텍","code":"11121"},{"name":"프론텍2","code":"11122"},{"name":"플랙스","code":"10409"},{"name":"플레어코리아","code":"11142"},{"name":"피디씨에이","code":"11168"},{"name":"피알티","code":"10525"},{"name":"피앤티월드","code":"10550"},{"name":"피에스디테크","code":"10071"},{"name":"피에스엔","code":"10800"},{"name":"피앤테크","code":"11426"},{"name":"피오씨","code":"10922"},{"name":"피플레이컴퍼니","code":"10928"},{"name":"하나도기타일","code":"11211"},{"name":"하나로물류","code":"50244"},{"name":"하나로샤시","code":"10929"},{"name":"하나로티앤에스","code":"11219"},{"name":"개인용달 4877","code":"04877"},{"name":"하나이앤씨","code":"10395"},{"name":"하나인테리어","code":"50458"},{"name":"하리컨설턴트","code":"10446"},{"name":"하온패널","code":"10907"},{"name":"하이드로코리아","code":"10978"},{"name":"하이드로코리아2","code":"11071"},{"name":"하이브비젼","code":"11087"},{"name":"하이스틸","code":"10335"},{"name":"하이특송","code":"50434"},{"name":"하태성(울산)","code":"50114"},{"name":"한강스틸","code":"10916"},{"name":"한결TC","code":"10359"},{"name":"한결테크","code":"10677"},{"name":"한광정밀","code":"10195"},{"name":"한국강화플라스틱","code":"10341"},{"name":"한국기계","code":"11224"},{"name":"한국농산유통","code":"11263"},{"name":"한국단조공업","code":"10365"},{"name":"한국로젠버그","code":"10720"},{"name":"한국물류넷","code":"50180"},{"name":"한국보훈복지의료공단건재사업단","code":"10632"},{"name":"한국보훈복지의료공단건재사업단","code":"10633"},{"name":"한국보훈복지의료공단건제사업단","code":"10334"},{"name":"한국산전","code":"10949"},{"name":"한국석유공업","code":"11236"},{"name":"한국수력원자력","code":"10995"},{"name":"한국스미낀붓산","code":"10309"},{"name":"한국스틸웨어","code":"11199"},{"name":"한국에이엠에프","code":"10996"},{"name":"한국이알이시","code":"11145"},{"name":"한국이에스테크","code":"10459"},{"name":"한국중기계","code":"10824"},{"name":"한국케미칼","code":"10079"},{"name":"한국통운(대산)","code":"50227"},{"name":"한국프리팩","code":"10085"},{"name":"한국호쿠쇼","code":"10705"},{"name":"한국화공상사","code":"10095"},{"name":"한도운수(강원)","code":"50247"},{"name":"한라상운7606","code":"07606"},{"name":"한라통운(광주)","code":"50159"},{"name":"한맥디엔씨","code":"11242"},{"name":"한미씨앤피","code":"10736"},{"name":"한미중전기","code":"10812"},{"name":"한미칼라팩","code":"10419"},{"name":"한백통운","code":"50425"},{"name":"한빛테크","code":"10896"},{"name":"한샘넥서스","code":"11127"},{"name":"한석운수","code":"50471"},{"name":"한석현","code":"06033"},{"name":"한성아이엠","code":"10129"},{"name":"한성퍼니처","code":"10791"},{"name":"한솔매직패널","code":"10979"},{"name":"한솔물류","code":"50432"},{"name":"한솔패널시스템","code":"10830"},{"name":"지케이씨","code":"11320"},{"name":"한스머신","code":"10772"},{"name":"한신철강","code":"10060"},{"name":"한신티피에스","code":"11041"},{"name":"한양물류6839","code":"06839"},{"name":"한양산업","code":"10318"},{"name":"한양산업(석재)","code":"11006"},{"name":"한양석재산업","code":"10969"},{"name":"한양석재산업군산","code":"10994"},{"name":"한성유엔씨","code":"11389"},{"name":"한양스텐레스","code":"10919"},{"name":"후레쉬메이트","code":"11360"},{"name":"대원물류7114-직영","code":"07114"},{"name":"영성시스템","code":"11382"},{"name":"대영포장","code":"11370"},{"name":"한양사료","code":"11380"},{"name":"한양프라스틱","code":"10730"},{"name":"동호산업2","code":"11367"},{"name":"한영로지텍6555","code":"06555"},{"name":"정희씨앤씨(주)성남금토","code":"10675"},{"name":"한영상운","code":"50364"},{"name":"한영이엔지","code":"10198"},{"name":"한우공영","code":"11160"},{"name":"한우공영2","code":"11212"},{"name":"한우글로벌","code":"11169"},{"name":"도연기업","code":"50532"},{"name":"한우리","code":"10262"},{"name":"한우리산업","code":"11198"},{"name":"한원로지스틱","code":"50520"},{"name":"한유에스앤지","code":"11279"},{"name":"한유에스앤지","code":"50528"},{"name":"한유철강","code":"10018"},{"name":"한은수","code":"01120"},{"name":"한일금속","code":"10936"},{"name":"한일디엔에스","code":"11180"},{"name":"한일운송","code":"50223"},{"name":"한일종합물류","code":"50470"},{"name":"한일통운","code":"50081"},{"name":"한일특수선재","code":"10551"},{"name":"한재현","code":"04671"},{"name":"한주로지스","code":"50211"},{"name":"한진고속운송","code":"50212"},{"name":"한창공영","code":"10908"},{"name":"한창씨엔에스","code":"50163"},{"name":"한청특송","code":"50160"},{"name":"함광호","code":"03112"},{"name":"합동물류넷","code":"50242"},{"name":"합동철강","code":"10746"},{"name":"해동건업","code":"10850"},{"name":"해동운수","code":"50201"},{"name":"해비치테크","code":"10781"},{"name":"해비치테크2","code":"10951"},{"name":"해성마그네트주식회사","code":"10433"},{"name":"헬파티엘에스","code":"11075"},{"name":"현기로직스","code":"50336"},{"name":"현대기연","code":"10088"},{"name":"현대로템 주식회사","code":"10590"},{"name":"현대스틸","code":"10844"},{"name":"현대아이티에스전자","code":"10634"},{"name":"현대안전산업","code":"10287"},{"name":"현대운수(부산)","code":"50168"},{"name":"현대이엔지","code":"10635"},{"name":"현대인더스트리","code":"10516"},{"name":"현대종합물류","code":"50041"},{"name":"현대철강","code":"11000"},{"name":"현대파렛트","code":"10015"},{"name":"현대화물","code":"50066"},{"name":"현대화물","code":"50392"},{"name":"현대후렉시블","code":"10107"},{"name":"현민피앤디","code":"10575"},{"name":"현성에스에이티","code":"10613"},{"name":"현우공업","code":"10024"},{"name":"현진철강","code":"10431"},{"name":"현테크","code":"11051"},{"name":"형제화물","code":"50353"},{"name":"형주이엔씨","code":"10702"},{"name":"혜성아트","code":"11197"},{"name":"호반물류","code":"50389"},{"name":"호성기계공업","code":"10797"},{"name":"휴먼오토메이션","code":"50466"},{"name":"화랑운수","code":"50194"},{"name":"에이치티하이원","code":"11391"},{"name":"화물맨","code":"50465"},{"name":"개별화물신동수","code":"05415"},{"name":"화성고속","code":"50002"},{"name":"화성비텍","code":"11274"},{"name":"화성스틸판넬","code":"10931"},{"name":"화성이엔지","code":"10252"},{"name":"화승","code":"10998"},{"name":"화신창호","code":"10353"},{"name":"화인산업","code":"10778"},{"name":"화인파워","code":"11291"},{"name":"화일플러스","code":"10434"},{"name":"환금라인","code":"10131"},{"name":"효성물류","code":"50235"},{"name":"효성산전","code":"11089"},{"name":"효성전기","code":"11161"},{"name":"효성중전기","code":"11154"},{"name":"효성총판","code":"10306"},{"name":"효성테크","code":"10414"},{"name":"휴맥스해운항공","code":"50448"},{"name":"휴비스","code":"11238"},{"name":"휴코","code":"11221"},{"name":"흥우제작소","code":"11078"},{"name":"흥진기업","code":"10423"},{"name":"흥화","code":"10616"},{"name":"희정아이앤씨","code":"10224"},{"name":"와일드캣코리아","code":"11316"}]'::jsonb, version = version + 1
 where id = 1 and jsonb_array_length(codes) = 0;

select 'DB 설치 완료' as 결과;
