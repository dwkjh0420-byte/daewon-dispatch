-- 2026-12-18 정환: 담당자 이름 수정.
-- * 총관리자·배차관리자는 계정 관리에서 고객사 계정 이름을 고친다(배차관리자 계정 이름은 총관리자만).
-- * 모든 계정은 본인 이름을 고친다(자물쇠 버튼 '내 정보').
-- 015의 계정 명령 트리거에 name을 더한다. 권한 규칙은 015와 같다.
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
  renamed boolean := false;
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
      -- 본인: 비밀번호·이름만 바꾼다.
      if cmd ? 'active' or not (coalesce((cmd->>'resetPassword')::boolean,false) or cmd ? 'name') then
        raise exception using errcode='PT403', message='본인 계정은 비밀번호와 이름만 바꿀 수 있습니다.'; end if;
    elsif manager.role<>'admin' then
      raise exception using errcode='PT403', message='관리자 권한이 필요합니다.';
    elsif target.role='admin' and not manager.master then
      raise exception using errcode='PT403', message='배차관리자 계정은 총관리자만 관리할 수 있습니다.';
    end if;
    if cmd ? 'name' then
      if length(btrim(cmd->>'name')) not between 1 and 100 then
        raise exception using errcode='PT400', message='이름은 1~100자로 입력하세요.'; end if;
      renamed := target.name is distinct from btrim(cmd->>'name');
      update dispatch_private.profiles set name=btrim(cmd->>'name') where id=target.id returning * into target;
    end if;
    if cmd ? 'active' then update dispatch_private.profiles set active=(cmd->>'active')::boolean
      where id=target.id returning * into target; end if;
    record_action := concat_ws(' · ',case when renamed then
      case when target.id=manager.id then '이름 변경(본인)' else '이름 변경' end end,case when cmd ? 'active' then
      case when target.active then '계정 활성화' else '계정 비활성화' end end,
      case when (cmd->>'resetPassword')::boolean then
        case when target.id=manager.id then '비밀번호 변경(본인)' else '비밀번호 변경' end end);
  else
    raise exception 'Invalid dispatch account operation';
  end if;
  insert into dispatch_private.audit(actor,actor_id,subject_id,action,detail) values
    (manager.name || ' (' || manager."loginId" || ')',manager.id,target.id,coalesce(nullif(record_action,''),'계정 변경'),
      target."companyId" || ' / ' || target."loginId");
  perform dispatch_private.signal_company(target."companyId");
  return new;
end $$;
revoke all on function dispatch_private.apply_account_command() from public, anon, authenticated;
commit;
