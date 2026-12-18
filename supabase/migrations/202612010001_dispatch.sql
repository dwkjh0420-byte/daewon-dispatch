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
