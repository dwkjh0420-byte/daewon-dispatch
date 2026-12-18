-- 2026-12-18 migration 020 검증: 내일 하차 15:00 저장 가능. rollback.
begin;
insert into auth.users(id,email,role,aud) values ('f7000000-0000-4000-8000-000000000003','ntest-cust2@dispatch.internal.example','authenticated','authenticated');
insert into dispatch_private.profiles(id,"loginId",name,"companyId",role,master) values ('f7000000-0000-4000-8000-000000000003','ntest-cust2','검증고객','검증내일','customer',false);
set local role authenticated;
select set_config('request.jwt.claim.sub','f7000000-0000-4000-8000-000000000003',true);
select public.dispatch_save_orders('[{"id":"f8000000-0000-4000-8000-000000000001","version":0,
  "changes":{"pickupAt":"2026-12-20T18:00","origin":"상차 N","destination":"하차 N","tonnage":"5톤","cargo":"","arrivalMode":"next","arrivalTime":"15:00"}}]');
reset role;
do $$ begin if (select "arrivalTime" from dispatch_private.orders where id='f8000000-0000-4000-8000-000000000001')<>'15:00' then raise exception 'next 15:00 failed'; end if; end $$;
rollback;
