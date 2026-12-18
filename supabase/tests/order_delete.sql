-- 2026-12-18 migration 019 검증: 총관리자만 오더 삭제. 끝에서 rollback.
begin;
insert into auth.users(id,email,role,aud) values
 ('f5000000-0000-4000-8000-000000000001','dtest-master@dispatch.internal.example','authenticated','authenticated'),
 ('f5000000-0000-4000-8000-000000000002','dtest-staff@dispatch.internal.example','authenticated','authenticated'),
 ('f5000000-0000-4000-8000-000000000003','dtest-cust@dispatch.internal.example','authenticated','authenticated');
insert into dispatch_private.profiles(id,"loginId",name,"companyId",role,master) values
 ('f5000000-0000-4000-8000-000000000001','dtest-master','검증총관리자','대원물류','admin',true),
 ('f5000000-0000-4000-8000-000000000002','dtest-staff','검증배차','대원물류','admin',false),
 ('f5000000-0000-4000-8000-000000000003','dtest-cust','검증고객','검증삭제','customer',false);
set local role authenticated;
select set_config('request.jwt.claim.sub','f5000000-0000-4000-8000-000000000003',true);
select public.dispatch_save_orders('[{"id":"f6000000-0000-4000-8000-000000000001","version":0,
  "changes":{"pickupAt":"2026-12-20T08:30","origin":"상차 D","destination":"하차 D","tonnage":"5톤","cargo":"화물"}}]');
do $$ begin
  begin perform public.dispatch_order_delete('f6000000-0000-4000-8000-000000000001'); raise exception 'Customer deleted';
  exception when sqlstate 'PT403' then null; end;
end $$;
select set_config('request.jwt.claim.sub','f5000000-0000-4000-8000-000000000002',true);
do $$ begin
  begin perform public.dispatch_order_delete('f6000000-0000-4000-8000-000000000001'); raise exception 'Staff deleted';
  exception when sqlstate 'PT403' then null; end;
end $$;
select set_config('request.jwt.claim.sub','f5000000-0000-4000-8000-000000000001',true);
select public.dispatch_order_delete('f6000000-0000-4000-8000-000000000001');
reset role;
do $$ begin
  if exists(select from dispatch_private.orders where id='f6000000-0000-4000-8000-000000000001')
    or exists(select from dispatch_private.rates where id='f6000000-0000-4000-8000-000000000001') then raise exception 'Not deleted'; end if;
  if not exists(select from dispatch_private.audit where action='오더 삭제' and "orderId"='f6000000-0000-4000-8000-000000000001') then raise exception 'Delete audit missing'; end if;
end $$;
rollback;
