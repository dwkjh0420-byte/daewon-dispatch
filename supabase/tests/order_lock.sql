-- 2026-12-18 migration 016 검증: 고객 접수 오더 잠금(배차관리자), 총관리자 수정 가능, 최종 수정자. 끝에서 rollback.
begin;
insert into auth.users(id,email,role,aud) values
 ('f0000000-0000-4000-8000-000000000001','ltest-master@dispatch.internal.example','authenticated','authenticated'),
 ('f0000000-0000-4000-8000-000000000002','ltest-staff@dispatch.internal.example','authenticated','authenticated'),
 ('f0000000-0000-4000-8000-000000000003','ltest-cust@dispatch.internal.example','authenticated','authenticated');
insert into dispatch_private.profiles(id,"loginId",name,"companyId",role,master) values
 ('f0000000-0000-4000-8000-000000000001','ltest-master','검증총관리자','대원물류','admin',true),
 ('f0000000-0000-4000-8000-000000000002','ltest-staff','검증배차','대원물류','admin',false),
 ('f0000000-0000-4000-8000-000000000003','ltest-cust','검증고객','검증잠금','customer',false);
set local role authenticated;
select set_config('request.jwt.claim.sub','f0000000-0000-4000-8000-000000000003',true);
select public.dispatch_save_orders('[{"id":"f1000000-0000-4000-8000-000000000001","version":0,
  "changes":{"pickupAt":"2026-12-20T08:30","origin":"상차 L","destination":"하차 L","tonnage":"5톤","cargo":"화물"}}]');
select set_config('request.jwt.claim.sub','f0000000-0000-4000-8000-000000000002',true);
do $$ begin
  if public.dispatch_state()#>>'{orders,0,createdRole}' <> 'customer' or public.dispatch_state()#>>'{orders,0,updatedBy}' <> '검증고객' then
    raise exception 'Creator not recorded %', public.dispatch_state()#>'{orders,0}'; end if;
  begin
    perform public.dispatch_save_orders('[{"id":"f1000000-0000-4000-8000-000000000001","version":1,"changes":{"destination":"하차 바꿈"}}]');
    raise exception 'Staff changed customer request';
  exception when sqlstate 'PT403' then null; end;
  perform public.dispatch_save_orders('[{"id":"f1000000-0000-4000-8000-000000000001","version":1,"changes":{"status":"배차완료","vehicle":"차1","driver":"기사","phone":"010-1111-2222","bill":1000}}]');
  if public.dispatch_state()#>>'{orders,0,updatedBy}' <> '검증배차' then raise exception 'Editor not recorded'; end if;
end $$;
select set_config('request.jwt.claim.sub','f0000000-0000-4000-8000-000000000001',true);
do $$ begin
  perform public.dispatch_save_orders('[{"id":"f1000000-0000-4000-8000-000000000001","version":2,"changes":{"destination":"하차 총관리자"}}]');
  if public.dispatch_state()#>>'{orders,0,updatedBy}' <> '검증총관리자' or public.dispatch_state()#>>'{orders,0,createdRole}' <> 'customer' then raise exception 'Master edit not recorded'; end if;
end $$;
-- 배차관리자가 직접 넣은 오더는 배차관리자가 고칠 수 있다
select set_config('request.jwt.claim.sub','f0000000-0000-4000-8000-000000000002',true);
select public.dispatch_save_orders('[{"id":"f1000000-0000-4000-8000-000000000002","version":0,"companyId":"검증잠금",
  "changes":{"pickupAt":"2026-12-20T09:30","origin":"상차 M","destination":"하차 M","tonnage":"5톤","cargo":"화물"}}]');
select public.dispatch_save_orders('[{"id":"f1000000-0000-4000-8000-000000000002","version":1,"changes":{"destination":"하차 M2"}}]');
reset role;
rollback;

-- 고객사 계정 삭제: 총관리자만, 고객사 계정만
begin;
insert into auth.users(id,email,role,aud) values
 ('f0000000-0000-4000-8000-000000000011','dtest-master@dispatch.internal.example','authenticated','authenticated'),
 ('f0000000-0000-4000-8000-000000000012','dtest-staff@dispatch.internal.example','authenticated','authenticated'),
 ('f0000000-0000-4000-8000-000000000013','dtest-cust@dispatch.internal.example','authenticated','authenticated');
insert into dispatch_private.profiles(id,"loginId",name,"companyId",role,master) values
 ('f0000000-0000-4000-8000-000000000011','dtest-master','삭제총관리자','대원물류','admin',true),
 ('f0000000-0000-4000-8000-000000000012','dtest-staff','삭제배차','대원물류','admin',false),
 ('f0000000-0000-4000-8000-000000000013','dtest-cust','삭제고객','검증삭제','customer',false);
set local role authenticated;
select set_config('request.jwt.claim.sub','f0000000-0000-4000-8000-000000000012',true);
do $$ begin
  begin perform public.dispatch_account_delete('f0000000-0000-4000-8000-000000000013'); raise exception 'Staff deleted account';
  exception when sqlstate 'PT403' then null; end;
end $$;
select set_config('request.jwt.claim.sub','f0000000-0000-4000-8000-000000000011',true);
do $$ begin
  begin perform public.dispatch_account_delete('f0000000-0000-4000-8000-000000000012'); raise exception 'Master deleted staff';
  exception when sqlstate 'PT403' then null; end;
  perform public.dispatch_account_delete('f0000000-0000-4000-8000-000000000013');
end $$;
reset role;
do $$ begin
  if exists(select from dispatch_private.profiles where id='f0000000-0000-4000-8000-000000000013') then raise exception 'Profile not deleted'; end if;
  if not exists(select from dispatch_private.audit where action='고객사 계정 삭제' and detail like '검증삭제 / dtest-cust%') then raise exception 'Delete audit missing'; end if;
end $$;
delete from auth.users where id='f0000000-0000-4000-8000-000000000013';
rollback;
