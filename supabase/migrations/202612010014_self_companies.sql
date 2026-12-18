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
