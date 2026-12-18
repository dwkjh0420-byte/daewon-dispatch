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
