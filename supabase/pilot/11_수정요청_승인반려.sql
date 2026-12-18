-- 가출시 11번: 고객사 오더 수정요청 → 배차관리자 승인·반려 (12/19). Supabase SQL Editor에 통째로 붙여넣고 Run. 4→5→6→7→8→10 다음에 실행.
-- 2026-12-19 정환: 고객사 오더 수정은 '수정요청'으로 남기고 배차관리자가 승인해야 반영한다(반려·고객 철회 가능).
-- * orders."pendingChange" jsonb: {changes, by, at}. 바꾸려는 항목만 담는다.
-- * public.dispatch_order_change_request(target, expected, patch): 고객사. 저장 규칙은 dispatch_save_orders로 미리 검사(되돌림)한다.
-- * public.dispatch_order_change_decide(target, expected, act): approve·reject(관리자), withdraw(고객사).
-- * 고객사가 dispatch_save_orders로 기존 오더 접수 내용을 바로 바꾸는 길은 막는다(새 오더 접수는 그대로).
begin;
alter table dispatch_private.orders add column if not exists "pendingChange" jsonb;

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
    if coalesce(current_setting('dispatch.approving',true),'')<>'1' and
       (who.role='customer' or (who.role='admin' and not who.master and old."createdRole"='customer')) and
       row(new."pickupAt",new.origin,new.destination,new.tonnage,new.cargo,new.notes,new."pickupMode",new."arrivalMode",new."arrivalTime",
           new."palletCount",new."arrivalDate",new."destinationNote",new."destinationName",new."originName")
       is distinct from
       row(old."pickupAt",old.origin,old.destination,old.tonnage,old.cargo,old.notes,old."pickupMode",old."arrivalMode",old."arrivalTime",
           old."palletCount",old."arrivalDate",old."destinationNote",old."destinationName",old."originName") then
      if who.role='customer' then
        raise exception using errcode='PT403', message='고객사 수정은 배차팀 승인 요청으로 보내야 합니다. 새로고침 후 다시 저장하세요.'; end if;
      raise exception using errcode='PT403', message='고객사가 접수한 내용(상·하차·시간·톤수·화물)은 총관리자만 고칠 수 있습니다. 기사정보·운임·상태만 입력하세요.';
    end if;
    if new.version is not distinct from old.version then return new; end if;  -- 버전이 안 바뀐 내부 갱신은 수정자 그대로
    -- 수정요청 등록·반려·철회는 오더 내용이 그대로라 최종 수정자도 그대로 둔다(승인으로 반영될 때 바뀜).
    if new."pendingChange" is distinct from old."pendingChange" and coalesce(current_setting('dispatch.approving',true),'')<>'1' then return new; end if;
  end if;
  new."updatedBy" := who.name; new."updatedRole" := who.role;
  return new;
end $$;

create or replace function public.dispatch_order_change_request(target uuid, expected integer, patch jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  who dispatch_private.profiles%rowtype;
  o dispatch_private.orders%rowtype;
  cur jsonb; diff jsonb := '{}'::jsonb; k text;
  allowed text[] := array['pickupAt','origin','destination','tonnage','cargo','notes','pickupMode','arrivalMode','arrivalTime','palletCount','arrivalDate','distanceKm','urgent','destinationNote','destinationName','originName'];
begin
  select * into who from dispatch_private.profiles where id=auth.uid() and active and role='customer' for share;
  if not found then raise exception using errcode='PT403', message='수정 요청은 고객사 계정에서 합니다.'; end if;
  select * into o from dispatch_private.orders where id=target and "companyId"=who."companyId" for update;
  if not found then raise exception using errcode='PT404', message='접수 내역을 찾을 수 없습니다.'; end if;
  if o.version<>expected then raise exception using errcode='PT409', message='다른 사용자가 수정했습니다. 최신 내역을 확인해 주세요.'; end if;
  if o.status<>'배차전' then raise exception using errcode='PT403', message='배차가 확정된 건은 담당자에게 문의해 주세요.'; end if;
  if jsonb_typeof(patch) is distinct from 'object' then raise exception using errcode='PT400', message='수정할 내용을 확인해 주세요.'; end if;
  cur := to_jsonb(o);
  for k in select jsonb_object_keys(patch) loop
    if not k = any(allowed) then raise exception using errcode='PT403', message='수정 권한이 없는 항목입니다.'; end if;
    if cur->k is distinct from patch->k then diff := diff || jsonb_build_object(k, patch->k); end if;
  end loop;
  if diff='{}'::jsonb then raise exception using errcode='PT400', message='바뀐 내용이 없습니다.'; end if;
  -- 저장 규칙(시간·톤수·글자 수 등)을 미리 검사한다. 실제 반영은 되돌린다.
  begin
    perform set_config('dispatch.approving','1',true);
    perform public.dispatch_save_orders(jsonb_build_array(jsonb_build_object('id',target,'version',expected,'changes',diff)));
    raise exception using errcode='PT299', message='dry run';
  exception when sqlstate 'PT299' then null;
  end;
  update dispatch_private.orders set "pendingChange"=jsonb_build_object('changes',diff,'by',who.name,'at',clock_timestamp()),
    version=version+1, "updatedAt"=clock_timestamp() where id=target;
  insert into dispatch_private.audit("orderId",actor,actor_id,action,detail)
    values (target::text, who.name || ' (' || who."loginId" || ')', who.id, '배차 수정',
      jsonb_build_object('pendingChange', jsonb_build_object('이전', o."pendingChange"->'changes', '이후', diff))::text);
  perform dispatch_private.signal_company(o."companyId");
end $$;
revoke all on function public.dispatch_order_change_request(uuid,integer,jsonb) from public, anon, authenticated;
grant execute on function public.dispatch_order_change_request(uuid,integer,jsonb) to authenticated;

create or replace function public.dispatch_order_change_decide(target uuid, expected integer, act text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  who dispatch_private.profiles%rowtype;
  o dispatch_private.orders%rowtype;
begin
  select * into who from dispatch_private.profiles where id=auth.uid() and active for share;
  if not found then raise exception using errcode='PT401', message='로그인이 필요합니다.'; end if;
  if act not in ('approve','reject','withdraw') then raise exception using errcode='PT400', message='수정 요청 처리 종류를 확인하세요.'; end if;
  if (act='withdraw') <> (who.role='customer') then
    raise exception using errcode='PT403', message=case when act='withdraw' then '요청 철회는 고객사 계정에서 합니다.' else '승인·반려는 배차관리자가 합니다.' end; end if;
  select * into o from dispatch_private.orders where id=target and (who.role='admin' or "companyId"=who."companyId") for update;
  if not found then raise exception using errcode='PT404', message='접수 내역을 찾을 수 없습니다.'; end if;
  if o.version<>expected then raise exception using errcode='PT409', message='다른 사용자가 수정했습니다. 최신 내역을 확인해 주세요.'; end if;
  if o."pendingChange" is null then raise exception using errcode='PT400', message='수정 요청이 없는 오더입니다.'; end if;
  if act='approve' then
    update dispatch_private.orders set "pendingChange"=null where id=target;  -- 버전 그대로(아래 저장이 버전을 올린다)
    perform set_config('dispatch.approving','1',true);
    perform public.dispatch_save_orders(jsonb_build_array(jsonb_build_object('id',target,'version',expected,'changes',o."pendingChange"->'changes')));
    perform set_config('dispatch.approving','',true);
  else
    update dispatch_private.orders set "pendingChange"=null, version=version+1, "updatedAt"=clock_timestamp() where id=target;
    insert into dispatch_private.audit("orderId",actor,actor_id,action,detail)
      values (target::text, who.name || ' (' || who."loginId" || ')', who.id, '배차 수정',
        jsonb_build_object('pendingChange', jsonb_build_object('이전', o."pendingChange"->'changes', '이후', null))::text);
    perform dispatch_private.signal_company(o."companyId");
  end if;
end $$;
revoke all on function public.dispatch_order_change_decide(uuid,integer,text) from public, anon, authenticated;
grant execute on function public.dispatch_order_change_decide(uuid,integer,text) to authenticated;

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
        'palletCount', o."palletCount", 'urgent', o.urgent, 'status', o.status, 'cancelRequested', o."cancelRequested", 'pendingChange', o."pendingChange" is not null) end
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
commit;
