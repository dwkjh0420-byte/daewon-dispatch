-- 2026-12-18 migration 017 검증: 이름 변경(본인·총관리자·배차관리자). 끝에서 모두 rollback.
begin;
insert into auth.users(id,email,role,aud,raw_app_meta_data,raw_user_meta_data,created_at,updated_at) values
 ('f0000000-0000-4000-8000-000000000001','ntest-admin@dispatch.internal.example','authenticated','authenticated','{}','{}',now(),now()),
 ('f0000000-0000-4000-8000-000000000005','ntest-staff@dispatch.internal.example','authenticated','authenticated','{}','{}',now(),now()),
 ('f0000000-0000-4000-8000-000000000006','ntest-staff2@dispatch.internal.example','authenticated','authenticated','{}','{}',now(),now());
insert into dispatch_private.profiles(id,"loginId",name,"companyId",role,master) values
 ('f0000000-0000-4000-8000-000000000001','ntest-admin','검증 총관리자','대원물류','admin',true),
 ('f0000000-0000-4000-8000-000000000005','ntest-staff','검증 배차','대원물류','admin',false),
 ('f0000000-0000-4000-8000-000000000006','ntest-staff2','검증 배차2','대원물류','admin',false);
insert into auth.users(id,email,role,aud,raw_app_meta_data,raw_user_meta_data,created_at,updated_at) values
 ('f0000000-0000-4000-8000-000000000002','ntprint01@dispatch.internal.example','authenticated','authenticated',
  jsonb_build_object('dispatch_command',jsonb_build_object('nonce',gen_random_uuid(),'action','create','by','f0000000-0000-4000-8000-000000000001','loginId','ntprint01','name','담당1','companyId','검증프린트','role','customer')),'{}',now(),now()),
 ('f0000000-0000-4000-8000-000000000003','ntprint02@dispatch.internal.example','authenticated','authenticated',
  jsonb_build_object('dispatch_command',jsonb_build_object('nonce',gen_random_uuid(),'action','create','by','f0000000-0000-4000-8000-000000000001','loginId','ntprint02','name','담당2','companyId','검증프린트','role','customer')),'{}',now(),now());
do $$ begin
  -- 고객사 본인 이름 변경
  update auth.users set raw_app_meta_data=jsonb_build_object('dispatch_command',jsonb_build_object('nonce',gen_random_uuid(),'action','update','by','f0000000-0000-4000-8000-000000000002','name','  김담당 ')) where id='f0000000-0000-4000-8000-000000000002';
  if (select name from dispatch_private.profiles where "loginId"='ntprint01')<>'김담당' then raise exception 'Self rename failed'; end if;
  if not exists(select from dispatch_private.audit where action='이름 변경(본인)' and detail='검증프린트 / ntprint01') then raise exception 'Self rename audit missing'; end if;
  -- 고객사가 같은 회사 다른 담당자 이름은 못 바꿈
  begin
    update auth.users set raw_app_meta_data=jsonb_build_object('dispatch_command',jsonb_build_object('nonce',gen_random_uuid(),'action','update','by','f0000000-0000-4000-8000-000000000002','name','x')) where id='f0000000-0000-4000-8000-000000000003';
    raise exception 'Customer renamed other';
  exception when sqlstate 'PT403' then null; end;
  -- 빈 이름 거부
  begin
    update auth.users set raw_app_meta_data=jsonb_build_object('dispatch_command',jsonb_build_object('nonce',gen_random_uuid(),'action','update','by','f0000000-0000-4000-8000-000000000002','name','  ')) where id='f0000000-0000-4000-8000-000000000002';
    raise exception 'Blank name accepted';
  exception when sqlstate 'PT400' then null; end;
  -- 총관리자가 고객사 이름 변경
  update auth.users set raw_app_meta_data=jsonb_build_object('dispatch_command',jsonb_build_object('nonce',gen_random_uuid(),'action','update','by','f0000000-0000-4000-8000-000000000001','name','박담당')) where id='f0000000-0000-4000-8000-000000000003';
  if (select name from dispatch_private.profiles where "loginId"='ntprint02')<>'박담당' then raise exception 'Admin rename failed'; end if;
  if not exists(select from dispatch_private.audit where action='이름 변경' and detail='검증프린트 / ntprint02') then raise exception 'Admin rename audit missing'; end if;
  -- 배차관리자가 다른 배차관리자 이름은 못 바꿈, 본인은 가능
  begin
    update auth.users set raw_app_meta_data=jsonb_build_object('dispatch_command',jsonb_build_object('nonce',gen_random_uuid(),'action','update','by','f0000000-0000-4000-8000-000000000005','name','x')) where id='f0000000-0000-4000-8000-000000000006';
    raise exception 'Staff renamed other staff';
  exception when sqlstate 'PT403' then null; end;
  update auth.users set raw_app_meta_data=jsonb_build_object('dispatch_command',jsonb_build_object('nonce',gen_random_uuid(),'action','update','by','f0000000-0000-4000-8000-000000000005','name','이배차')) where id='f0000000-0000-4000-8000-000000000005';
  if (select name from dispatch_private.profiles where "loginId"='ntest-staff')<>'이배차' then raise exception 'Staff self rename failed'; end if;
end $$;
rollback;
