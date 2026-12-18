-- 2026-12-18 migration 015 검증: 고객사 담당자 추가·본인 비밀번호 변경·담당자 목록. 끝에서 모두 rollback.
begin;
insert into auth.users(id,email,role,aud,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
 values ('e0000000-0000-4000-8000-000000000001','ctest-admin@dispatch.internal.example','authenticated','authenticated','{}','{}',now(),now());
insert into dispatch_private.profiles(id,"loginId",name,"companyId",role,master)
 values ('e0000000-0000-4000-8000-000000000001','ctest-admin','검증 총관리자','대원물류','admin',true);
insert into auth.users(id,email,role,aud,raw_app_meta_data,raw_user_meta_data,created_at,updated_at) values
 ('e0000000-0000-4000-8000-000000000002','ctprint01@dispatch.internal.example','authenticated','authenticated',
  jsonb_build_object('dispatch_command',jsonb_build_object('nonce',gen_random_uuid(),'action','create','by','e0000000-0000-4000-8000-000000000001','loginId','ctprint01','name','담당1','companyId','검증프린트','role','customer')),'{}',now(),now()),
 ('e0000000-0000-4000-8000-000000000003','ctother01@dispatch.internal.example','authenticated','authenticated',
  jsonb_build_object('dispatch_command',jsonb_build_object('nonce',gen_random_uuid(),'action','create','by','e0000000-0000-4000-8000-000000000001','loginId','ctother01','name','다른1','companyId','검증다른','role','customer')),'{}',now(),now());
-- 고객사가 자기 회사 담당자 추가
insert into auth.users(id,email,role,aud,raw_app_meta_data,raw_user_meta_data,created_at,updated_at) values
 ('e0000000-0000-4000-8000-000000000004','ctprint02@dispatch.internal.example','authenticated','authenticated',
  jsonb_build_object('dispatch_command',jsonb_build_object('nonce',gen_random_uuid(),'action','create','by','e0000000-0000-4000-8000-000000000002','loginId','ctprint02','name','담당2','companyId','검증프린트','role','customer')),'{}',now(),now());
do $$ begin
  if not exists(select from dispatch_private.profiles where "loginId"='ctprint02' and "companyId"='검증프린트' and role='customer') then raise exception 'Contact not created'; end if;
  if not exists(select from dispatch_private.audit where action='담당자 추가' and detail='검증프린트 / ctprint02') then raise exception 'Contact audit missing'; end if;
  begin
    insert into auth.users(id,email,role,aud,raw_app_meta_data) values ('e0000000-0000-4000-8000-000000000005','ctx@dispatch.internal.example','authenticated','authenticated',
      jsonb_build_object('dispatch_command',jsonb_build_object('nonce',gen_random_uuid(),'action','create','by','e0000000-0000-4000-8000-000000000002','loginId','ctx','name','x','companyId','검증다른','role','customer')));
    raise exception 'Customer created other company contact';
  exception when sqlstate 'PT403' then null; end;
  begin
    insert into auth.users(id,email,role,aud,raw_app_meta_data) values ('e0000000-0000-4000-8000-000000000006','cty@dispatch.internal.example','authenticated','authenticated',
      jsonb_build_object('dispatch_command',jsonb_build_object('nonce',gen_random_uuid(),'action','create','by','e0000000-0000-4000-8000-000000000002','loginId','cty','name','y','companyId','검증프린트','role','admin')));
    raise exception 'Customer created staff account';
  exception when sqlstate 'PT403' then null; end;
  -- 본인 비밀번호 변경은 허용, 남의 것·이용 중지는 거부
  update auth.users set raw_app_meta_data=jsonb_build_object('dispatch_command',jsonb_build_object('nonce',gen_random_uuid(),'action','update','by','e0000000-0000-4000-8000-000000000002','resetPassword',true)) where id='e0000000-0000-4000-8000-000000000002';
  if not exists(select from dispatch_private.audit where action='비밀번호 변경(본인)' and detail='검증프린트 / ctprint01') then raise exception 'Self password audit missing'; end if;
  begin
    update auth.users set raw_app_meta_data=jsonb_build_object('dispatch_command',jsonb_build_object('nonce',gen_random_uuid(),'action','update','by','e0000000-0000-4000-8000-000000000002','resetPassword',true)) where id='e0000000-0000-4000-8000-000000000004';
    raise exception 'Customer reset other password';
  exception when sqlstate 'PT403' then null; end;
  begin
    update auth.users set raw_app_meta_data=jsonb_build_object('dispatch_command',jsonb_build_object('nonce',gen_random_uuid(),'action','update','by','e0000000-0000-4000-8000-000000000002','active',false)) where id='e0000000-0000-4000-8000-000000000002';
    raise exception 'Self deactivation accepted';
  exception when sqlstate 'PT403' then null; end;
  -- 총관리자 본인 비밀번호 변경도 허용
  update auth.users set raw_app_meta_data=jsonb_build_object('dispatch_command',jsonb_build_object('nonce',gen_random_uuid(),'action','update','by','e0000000-0000-4000-8000-000000000001','resetPassword',true)) where id='e0000000-0000-4000-8000-000000000001';
  -- 관리자가 고객사 비밀번호 재설정은 그대로
  update auth.users set raw_app_meta_data=jsonb_build_object('dispatch_command',jsonb_build_object('nonce',gen_random_uuid(),'action','update','by','e0000000-0000-4000-8000-000000000001','resetPassword',true,'active',false)) where id='e0000000-0000-4000-8000-000000000004';
  if (select active from dispatch_private.profiles where "loginId"='ctprint02') then raise exception 'Admin deactivate failed'; end if;
end $$;
set local role authenticated;
select set_config('request.jwt.claim.sub','e0000000-0000-4000-8000-000000000002',true);
do $$ declare list jsonb := public.dispatch_company_contacts(); begin
  if jsonb_array_length(list)<>2 or list::text like '%ctother01%' then raise exception 'Contact list scope %', list; end if;
end $$;
select set_config('request.jwt.claim.sub','e0000000-0000-4000-8000-000000000001',true);
do $$ begin if jsonb_array_length(public.dispatch_company_contacts())<>0 then raise exception 'Admin got contact list'; end if; end $$;
reset role;
rollback;
