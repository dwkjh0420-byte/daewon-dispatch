-- 2026-12-18 정환: 총관리자가 오더를 지운다(정식 출시 전 테스트 오더 정리 등). 되돌릴 수 없다.
-- 청구·지급(rates)과 매입처(order_buyers, cascade)도 함께 지우고, 변경이력에 '오더 삭제'를 남긴다.
begin;
create or replace function public.dispatch_order_delete(target uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  who dispatch_private.profiles%rowtype;
  o dispatch_private.orders%rowtype;
begin
  select * into who from dispatch_private.profiles where id=auth.uid() and active and role='admin' and master for share;
  if not found then raise exception using errcode='PT403', message='오더 삭제는 총관리자만 할 수 있습니다.'; end if;
  select * into o from dispatch_private.orders where id=target for update;
  if not found then raise exception using errcode='PT404', message='접수 내역을 찾을 수 없습니다.'; end if;
  delete from dispatch_private.rates where id=target;
  delete from dispatch_private.orders where id=target;
  insert into dispatch_private.audit("orderId",actor,actor_id,action,detail)
    values (target::text, who.name || ' (' || who."loginId" || ')', who.id, '오더 삭제',
      o."companyId" || ' · ' || replace(o."pickupAt",'T',' ') || ' · ' ||
      coalesce(nullif(o."originName",''),split_part(o.origin,E'\n',1)) || ' → ' ||
      coalesce(nullif(o."destinationName",''),split_part(o.destination,E'\n',1)));
  perform dispatch_private.signal_company(o."companyId");
end $$;
revoke all on function public.dispatch_order_delete(uuid) from public, anon, authenticated;
grant execute on function public.dispatch_order_delete(uuid) to authenticated;
commit;
