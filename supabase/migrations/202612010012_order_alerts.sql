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
