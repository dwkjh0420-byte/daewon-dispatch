-- Run as postgres on a test Supabase project after applying the migration.
-- All records, including Auth identities and audit entries, roll back at the end.
begin;
insert into auth.users(id,email,role,aud,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
 values ('d0000000-0000-4000-8000-000000000001','dbtest-admin@dispatch.internal.example','authenticated','authenticated','{}','{}',now(),now());
insert into dispatch_private.profiles(id,"loginId",name,"companyId",role)
 values ('d0000000-0000-4000-8000-000000000001','dbtest-admin','검증 관리자','검증 본사','admin');
insert into auth.users(id,email,role,aud,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
 select id::uuid, login || '@dispatch.internal.example','authenticated','authenticated','{}','{}',now(),now()
 from (values ('d0000000-0000-4000-8000-000000000002','dbtest-a'),
              ('d0000000-0000-4000-8000-000000000003','dbtest-b')) accounts(id,login);
update auth.users u set raw_app_meta_data = jsonb_build_object('dispatch_command',jsonb_build_object(
  'nonce',gen_random_uuid(),'action','create','by','d0000000-0000-4000-8000-000000000001',
  'loginId',login,'name',tenant,'companyId',tenant))
 from (values ('dbtest-a','검증 A'),('dbtest-b','검증 B')) accounts(login,tenant)
 where u.email=(login || '@dispatch.internal.example');

set local role authenticated;
select set_config('request.jwt.claim.sub','d0000000-0000-4000-8000-000000000002',true);
select public.dispatch_save_orders('[{"id":"d1000000-0000-4000-8000-000000000001","version":0,
  "changes":{"pickupAt":"2026-12-01T08:30","origin":"상차 A","destination":"하차 A","tonnage":"5톤","cargo":"검증 화물"}}]');
do $$ begin
  if public.dispatch_state()#>>'{orders,0,companyId}' is distinct from '검증 A'
     or (public.dispatch_state()#>'{orders,0}') ?| array['bill','pay'] then raise exception 'Client state projection'; end if;
  if exists (select from dispatch_private.rates) or exists (select from dispatch_private.audit) then
    raise exception 'Restricted tables accessible'; end if;
  begin
    update dispatch_private.profiles set role='admin' where id=auth.uid();
    raise exception 'Profile grant allows direct edits';
  exception when insufficient_privilege then null; end;
  begin
    insert into dispatch_private.audit(actor,actor_id,action,detail) values ('A',auth.uid(),'x','x');
    raise exception 'Audit grant allows direct insertion';
  exception when insufficient_privilege then null; end;
  begin
    perform public.dispatch_save_orders('[{"id":"d1000000-0000-4000-8000-000000000001","version":1,"changes":{"bill":1}}]');
    raise exception 'Rate edit accepted for customer';
  exception when sqlstate 'PT403' then null; end;
  begin
    perform public.dispatch_save_orders('[{"id":"d1000000-0000-4000-8000-000000000001","version":2,"changes":{"notes":"충돌"}}]');
    raise exception 'Stale write accepted';
  exception when sqlstate 'PT409' then null; end;
  begin
    -- 12/19(021): 고객사의 기존 오더 수정은 수정요청으로만 가능하므로, 정상 새 오더 + 잘못된 새 오더 묶음으로 롤백을 확인한다.
    perform public.dispatch_save_orders('[{"id":"d1000000-0000-4000-8000-000000000003","version":0,"changes":{"pickupAt":"2026-12-20T08:30","origin":"롤백 상차","destination":"롤백 하차","tonnage":"5톤","cargo":"롤백"}},
      {"id":"d1000000-0000-4000-8000-000000000002","version":0,"changes":{"origin":"필수 누락"}}]');
    raise exception 'Invalid batch accepted';
  exception when sqlstate 'PT400' then null; end;
  if (public.dispatch_state()#>>'{orders,0,version}')::int <> 1 or jsonb_array_length(public.dispatch_state()->'orders')<>1 then raise exception 'Batch partial commit'; end if;
end $$;

select set_config('request.jwt.claim.sub','d0000000-0000-4000-8000-000000000003',true);
do $$ begin
  if jsonb_array_length(public.dispatch_state()->'orders') <> 0
    or exists(select from public.dispatch_signals where "companyId"<>'검증 B') then raise exception 'Cross-tenant read'; end if;
  begin
    perform public.dispatch_save_orders('[{"id":"d1000000-0000-4000-8000-000000000001","version":1,"changes":{"cargo":"B 수정"}}]');
    raise exception 'Cross-tenant write';
  exception when sqlstate 'PT404' then null; end;
end $$;

select set_config('request.jwt.claim.sub','d0000000-0000-4000-8000-000000000001',true);
select public.dispatch_save_orders('[{"id":"d1000000-0000-4000-8000-000000000001","version":1,
  "changes":{"status":"배차완료","driver":"검증 기사","vehicle":"가상차량","phone":"010-0000-0000","bill":150000,"pay":120000}}]');
do $$ begin
  if not exists(select from dispatch_private.audit where "orderId"='d1000000-0000-4000-8000-000000000001'
    and actor_id=auth.uid() and detail like '%150000%') then raise exception 'Operator audit missing'; end if;
end $$;
select set_config('request.jwt.claim.sub','d0000000-0000-4000-8000-000000000002',true);
do $$ begin
  if public.dispatch_state()#>>'{orders,0,driver}' is distinct from '검증 기사' then raise exception 'Driver not synchronized'; end if;
  begin
    perform public.dispatch_save_orders('[{"id":"d1000000-0000-4000-8000-000000000001","version":2,"changes":{"cargo":"확정 후 수정"}}]');
    raise exception 'Assigned order modified by customer';
  exception when sqlstate 'PT403' then null; end;
end $$;

reset role;
update auth.users set raw_app_meta_data = jsonb_build_object('dispatch_command',jsonb_build_object(
  'nonce',gen_random_uuid(),'action','update','by','d0000000-0000-4000-8000-000000000001','active',false))
 where id='d0000000-0000-4000-8000-000000000002';
set local role authenticated;
do $$ begin
  begin perform public.dispatch_state(); raise exception 'Inactive session can read';
  exception when sqlstate 'PT401' then null; end;
  if exists(select from dispatch_private.orders) or exists(select from public.dispatch_signals) then
    raise exception 'Inactive session retains RLS read rights'; end if;
end $$;
reset role;
set local role anon;
do $$ begin
  begin perform public.dispatch_state(); raise exception 'Anonymous execute grant';
  exception when insufficient_privilege then null; end;
end $$;
rollback;
