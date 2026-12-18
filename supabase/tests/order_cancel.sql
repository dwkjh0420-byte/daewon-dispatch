-- 2026-12-18 migration 018 검증: 고객사 취소요청 → 배차관리자 확정·반려, 취소 건 청구 유지. 끝에서 rollback.
begin;
insert into auth.users(id,email,role,aud) values
 ('f2000000-0000-4000-8000-000000000002','xtest-staff@dispatch.internal.example','authenticated','authenticated'),
 ('f2000000-0000-4000-8000-000000000003','xtest-cust@dispatch.internal.example','authenticated','authenticated'),
 ('f2000000-0000-4000-8000-000000000004','xtest-other@dispatch.internal.example','authenticated','authenticated');
insert into dispatch_private.profiles(id,"loginId",name,"companyId",role,master) values
 ('f2000000-0000-4000-8000-000000000002','xtest-staff','검증배차','대원물류','admin',false),
 ('f2000000-0000-4000-8000-000000000003','xtest-cust','검증고객','검증취소','customer',false),
 ('f2000000-0000-4000-8000-000000000004','xtest-other','다른고객','검증다른','customer',false);
set local role authenticated;
select set_config('request.jwt.claim.sub','f2000000-0000-4000-8000-000000000003',true);
select public.dispatch_save_orders('[{"id":"f3000000-0000-4000-8000-000000000001","version":0,
  "changes":{"pickupAt":"2026-12-20T08:30","origin":"상차 X","destination":"하차 X","tonnage":"5톤","cargo":"화물"}},
  {"id":"f3000000-0000-4000-8000-000000000002","version":0,
  "changes":{"pickupAt":"2026-12-20T09:30","origin":"상차 Y","destination":"하차 Y","tonnage":"5톤","cargo":"화물"}}]');
select set_config('request.jwt.claim.sub','f2000000-0000-4000-8000-000000000002',true);
select public.dispatch_save_orders('[{"id":"f3000000-0000-4000-8000-000000000001","version":1,"changes":{"vehicle":"차1","driver":"기사","phone":"010-1111-2222","bill":150000,"pay":120000}}]');
do $$ begin
  begin perform public.dispatch_order_cancel('f3000000-0000-4000-8000-000000000001',2,'request'); raise exception 'Staff requested';
  exception when sqlstate 'PT403' then null; end;
end $$;
select set_config('request.jwt.claim.sub','f2000000-0000-4000-8000-000000000004',true);
do $$ begin
  begin perform public.dispatch_order_cancel('f3000000-0000-4000-8000-000000000001',2,'request'); raise exception 'Other company requested';
  exception when sqlstate 'PT404' then null; end;
end $$;
select set_config('request.jwt.claim.sub','f2000000-0000-4000-8000-000000000003',true);
do $$ begin
  begin perform public.dispatch_order_cancel('f3000000-0000-4000-8000-000000000001',2,'confirm'); raise exception 'Customer confirmed';
  exception when sqlstate 'PT403' then null; end;
  perform public.dispatch_order_cancel('f3000000-0000-4000-8000-000000000001',2,'request');
  perform public.dispatch_order_cancel('f3000000-0000-4000-8000-000000000002',1,'request');
  begin perform public.dispatch_order_cancel('f3000000-0000-4000-8000-000000000002',2,'request'); raise exception 'Double request';
  exception when sqlstate 'PT400' then null; end;
end $$;
select set_config('request.jwt.claim.sub','f2000000-0000-4000-8000-000000000002',true);
do $$ declare a jsonb; begin
  a := public.dispatch_alerts(now() - interval '1 hour');
  if not exists(select from jsonb_array_elements(a->'events') e where e->>'detail' like '%cancelRequested%' and (e#>>'{order,cancelRequested}')::boolean) then
    raise exception 'Cancel request alert missing %', a; end if;
  perform public.dispatch_order_cancel('f3000000-0000-4000-8000-000000000001',3,'confirm');
  perform public.dispatch_order_cancel('f3000000-0000-4000-8000-000000000002',2,'reject');
end $$;
reset role;
do $$ begin
  if (select status from dispatch_private.orders where id='f3000000-0000-4000-8000-000000000001')<>'취소'
    or (select "cancelRequested" from dispatch_private.orders where id='f3000000-0000-4000-8000-000000000001')
    or (select bill from dispatch_private.rates where id='f3000000-0000-4000-8000-000000000001')<>150000 then raise exception 'Confirm failed'; end if;
  if (select status from dispatch_private.orders where id='f3000000-0000-4000-8000-000000000002')<>'배차전'
    or (select "cancelRequested" from dispatch_private.orders where id='f3000000-0000-4000-8000-000000000002') then raise exception 'Reject failed'; end if;
  if (select "updatedBy" from dispatch_private.orders where id='f3000000-0000-4000-8000-000000000001')<>'검증배차' then raise exception 'Editor not recorded'; end if;
end $$;
-- 관리자가 배차전 건을 배차상태로 바로 취소(기사정보 없이)
set local role authenticated;
select set_config('request.jwt.claim.sub','f2000000-0000-4000-8000-000000000002',true);
select public.dispatch_save_orders('[{"id":"f3000000-0000-4000-8000-000000000002","version":3,"changes":{"status":"취소","bill":30000}}]');
reset role;
do $$ begin
  if (select status from dispatch_private.orders where id='f3000000-0000-4000-8000-000000000002')<>'취소' then raise exception 'Direct cancel failed'; end if;
end $$;
rollback;
