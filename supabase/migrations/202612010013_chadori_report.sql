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
