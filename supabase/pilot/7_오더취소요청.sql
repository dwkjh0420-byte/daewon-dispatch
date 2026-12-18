-- 2026-12-18 정환: 고객사 오더 취소요청(B안: 고객은 항상 요청만, 배차관리자가 확정·반려).
-- * orders.status에 '취소' 추가. 취소 건은 청구·지급을 그대로 남긴다(회차비 청구).
-- * orders."cancelRequested": 고객사가 취소를 요청했고 아직 처리 전.
-- * public.dispatch_order_cancel(target, expected, act): act = 'request'(고객사) | 'confirm' | 'reject'(관리자).
--   이력은 '배차 수정'으로 남겨 PC 알림 프로그램이 그대로 받는다.
begin;
alter table dispatch_private.orders drop constraint if exists orders_status_check;
alter table dispatch_private.orders add constraint orders_status_check check(status in ('배차전','배차완료','취소'));
alter table dispatch_private.orders drop constraint if exists orders_check;
alter table dispatch_private.orders add constraint orders_check check(status<>'배차완료' or (btrim(vehicle)<>'' and btrim(driver)<>'' and btrim(phone)<>''));
alter table dispatch_private.orders add column if not exists "cancelRequested" boolean not null default false;

-- 관리자가 배차상태를 '취소'로 바꾸면 남은 요청 표시는 지운다.
create or replace function dispatch_private.order_cancel_flag() returns trigger language plpgsql set search_path = '' as $$
begin
  if new.status='취소' then new."cancelRequested" := false; end if;
  return new;
end $$;
drop trigger if exists order_cancel_flag on dispatch_private.orders;
create trigger order_cancel_flag before insert or update on dispatch_private.orders
  for each row execute function dispatch_private.order_cancel_flag();

create or replace function public.dispatch_order_cancel(target uuid, expected integer, act text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  who dispatch_private.profiles%rowtype;
  o dispatch_private.orders%rowtype;
  changes jsonb;
begin
  select * into who from dispatch_private.profiles where id=auth.uid() and active for share;
  if not found then raise exception using errcode='PT401', message='로그인이 필요합니다.'; end if;
  if act not in ('request','confirm','reject') then raise exception using errcode='PT400', message='취소 요청 종류를 확인하세요.'; end if;
  if (act='request') <> (who.role='customer') then
    raise exception using errcode='PT403', message=case when act='request' then '취소 요청은 고객사 계정에서 합니다.' else '취소 확정·반려는 배차관리자가 합니다.' end; end if;
  select * into o from dispatch_private.orders where id=target
    and (who.role='admin' or "companyId"=who."companyId") for update;
  if not found then raise exception using errcode='PT404', message='접수 내역을 찾을 수 없습니다.'; end if;
  if o.version<>expected then raise exception using errcode='PT409', message='다른 사용자가 수정했습니다. 최신 내역을 확인해 주세요.'; end if;
  if o.status='취소' then raise exception using errcode='PT400', message='이미 취소된 오더입니다.'; end if;
  if act='request' then
    if o."cancelRequested" then raise exception using errcode='PT400', message='이미 취소를 요청했습니다.'; end if;
    update dispatch_private.orders set "cancelRequested"=true, version=version+1, "updatedAt"=clock_timestamp() where id=target;
    changes := jsonb_build_object('cancelRequested', jsonb_build_object('이전',false,'이후',true));
  elsif act='reject' then
    if not o."cancelRequested" then raise exception using errcode='PT400', message='취소 요청이 없는 오더입니다.'; end if;
    update dispatch_private.orders set "cancelRequested"=false, version=version+1, "updatedAt"=clock_timestamp() where id=target;
    changes := jsonb_build_object('cancelRequested', jsonb_build_object('이전',true,'이후',false));
  else
    update dispatch_private.orders set status='취소', "cancelRequested"=false, version=version+1, "updatedAt"=clock_timestamp() where id=target;
    changes := jsonb_build_object('status', jsonb_build_object('이전',o.status,'이후','취소'));
  end if;
  insert into dispatch_private.audit("orderId",actor,actor_id,action,detail)
    values (target::text, who.name || ' (' || who."loginId" || ')', who.id, '배차 수정', changes::text);
  perform dispatch_private.signal_company(o."companyId");
end $$;
revoke all on function public.dispatch_order_cancel(uuid,integer,text) from public, anon, authenticated;
grant execute on function public.dispatch_order_cancel(uuid,integer,text) to authenticated;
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
        'palletCount', o."palletCount", 'urgent', o.urgent, 'status', o.status, 'cancelRequested', o."cancelRequested") end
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

-- (위) 알림에 cancelRequested를 더해 '취소요청'·'오더취소' 제목을 만든다.
commit;
