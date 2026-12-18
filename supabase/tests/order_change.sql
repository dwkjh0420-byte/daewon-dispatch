-- 2026-12-19 migration 021 검증: 고객사 수정요청 → 승인·반려·철회, 직접 수정 차단. rollback.
begin;
insert into auth.users(id,email,role,aud) values
 ('f9000000-0000-4000-8000-000000000002','ctest-staff9@dispatch.internal.example','authenticated','authenticated'),
 ('f9000000-0000-4000-8000-000000000003','ctest-cust9@dispatch.internal.example','authenticated','authenticated');
insert into dispatch_private.profiles(id,"loginId",name,"companyId",role,master) values
 ('f9000000-0000-4000-8000-000000000002','ctest-staff9','검증배차','대원물류','admin',false),
 ('f9000000-0000-4000-8000-000000000003','ctest-cust9','검증고객','검증수정','customer',false);
set local role authenticated;
select set_config('request.jwt.claim.sub','f9000000-0000-4000-8000-000000000003',true);
select public.dispatch_save_orders('[{"id":"fa000000-0000-4000-8000-000000000001","version":0,
  "changes":{"pickupAt":"2026-12-20T08:30","origin":"상차 C","destination":"하차 C","tonnage":"5톤","cargo":"화물"}}]');
do $$ begin
  -- 직접 수정은 막힘
  begin perform public.dispatch_save_orders('[{"id":"fa000000-0000-4000-8000-000000000001","version":1,"changes":{"destination":"하차 바꿈"}}]'); raise exception 'Direct edit allowed';
  exception when sqlstate 'PT403' then null; end;
  -- 규칙 위반은 요청 단계에서 거부
  begin perform public.dispatch_order_change_request('fa000000-0000-4000-8000-000000000001',1,'{"arrivalMode":"same","arrivalTime":"07:00"}'); raise exception 'Invalid request accepted';
  exception when sqlstate 'PT400' then null; end;
  begin perform public.dispatch_order_change_request('fa000000-0000-4000-8000-000000000001',1,'{"destination":"하차 C"}'); raise exception 'Empty diff accepted';
  exception when sqlstate 'PT400' then null; end;
  perform public.dispatch_order_change_request('fa000000-0000-4000-8000-000000000001',1,'{"destination":"하차 부산","tonnage":"5톤"}');
end $$;
reset role;
do $$ begin
  if (select destination from dispatch_private.orders where id='fa000000-0000-4000-8000-000000000001')<>'하차 C' then raise exception 'Applied too early'; end if;
  if (select "pendingChange"->'changes' from dispatch_private.orders where id='fa000000-0000-4000-8000-000000000001')<>'{"destination":"하차 부산"}'::jsonb then raise exception 'Pending wrong %', (select "pendingChange" from dispatch_private.orders where id='fa000000-0000-4000-8000-000000000001'); end if;
end $$;
set local role authenticated;
select set_config('request.jwt.claim.sub','f9000000-0000-4000-8000-000000000002',true);
do $$ declare a jsonb; begin
  a := public.dispatch_alerts(now() - interval '1 hour');
  if not exists(select from jsonb_array_elements(a->'events') e where (e#>>'{order,pendingChange}')::boolean) then raise exception 'Alert missing %', a; end if;
  begin perform public.dispatch_order_change_decide('fa000000-0000-4000-8000-000000000001',2,'withdraw'); raise exception 'Staff withdrew';
  exception when sqlstate 'PT403' then null; end;
  -- 배차관리자(총관리자 아님)가 승인해도 고객 접수 내용이 바뀐다
  perform public.dispatch_order_change_decide('fa000000-0000-4000-8000-000000000001',2,'approve');
end $$;
reset role;
do $$ begin
  if (select destination from dispatch_private.orders where id='fa000000-0000-4000-8000-000000000001')<>'하차 부산'
    or (select "pendingChange" from dispatch_private.orders where id='fa000000-0000-4000-8000-000000000001') is not null
    or (select version from dispatch_private.orders where id='fa000000-0000-4000-8000-000000000001')<>3 then raise exception 'Approve failed'; end if;
end $$;
-- 반려와 철회
set local role authenticated;
select set_config('request.jwt.claim.sub','f9000000-0000-4000-8000-000000000003',true);
select public.dispatch_order_change_request('fa000000-0000-4000-8000-000000000001',3,'{"cargo":"바꿈1"}');
select set_config('request.jwt.claim.sub','f9000000-0000-4000-8000-000000000002',true);
select public.dispatch_order_change_decide('fa000000-0000-4000-8000-000000000001',4,'reject');
select set_config('request.jwt.claim.sub','f9000000-0000-4000-8000-000000000003',true);
select public.dispatch_order_change_request('fa000000-0000-4000-8000-000000000001',5,'{"cargo":"바꿈2"}');
select public.dispatch_order_change_decide('fa000000-0000-4000-8000-000000000001',6,'withdraw');
reset role;
do $$ begin
  if (select cargo from dispatch_private.orders where id='fa000000-0000-4000-8000-000000000001')<>'화물'
    or (select "pendingChange" from dispatch_private.orders where id='fa000000-0000-4000-8000-000000000001') is not null then raise exception 'Reject/withdraw failed'; end if;
end $$;
rollback;
