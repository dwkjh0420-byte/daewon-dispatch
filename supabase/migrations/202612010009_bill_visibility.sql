-- 2026-12-17 업체별 청구금액 공개/비공개
-- * company_settings."showBill": true면 그 고객사 화면에 청구금액을 보여준다.
--   기본값 false(비공개, 월말 일괄 청구). 지급운임·운임 적용방식은 계속 관리자만 본다.
-- * dispatch_billing_save: 관리자가 업체별로 공개 여부를 바꾼다. 단가 설정 version은 올리지 않는다.
begin;
alter table dispatch_private.company_settings add column "showBill" boolean not null default false;

-- 고객사 본인 업체가 공개 설정일 때만 청구금액을 돌려준다(rates 표는 관리자 전용 RLS라 정의자 권한으로 읽는다).
create function dispatch_private.customer_bills() returns jsonb language sql stable security definer
set search_path = '' as $$
  select coalesce(jsonb_object_agg(f.id::text, f.bill), '{}'::jsonb)
  from dispatch_private.rates f
  join dispatch_private.orders o on o.id = f.id
  join dispatch_private.company_settings c on c."companyId" = o."companyId" and c."showBill"
  join dispatch_private.profiles p on p.id = auth.uid() and p.active and p.role = 'customer' and p."companyId" = o."companyId"
$$;
revoke all on function dispatch_private.customer_bills() from public, anon, authenticated;
grant execute on function dispatch_private.customer_bills() to authenticated;

create or replace function public.dispatch_state() returns jsonb language plpgsql stable security invoker
set search_path = '' as $$
declare actor jsonb := public.dispatch_actor(); is_admin boolean := actor->>'role' = 'admin';
  shown boolean := false; bills jsonb := '{}'::jsonb;
begin
  if not is_admin then
    shown := exists(select from dispatch_private.company_settings c where c."companyId" = actor->>'companyId' and c."showBill");
    if shown then bills := dispatch_private.customer_bills(); end if;
  end if;
  return jsonb_build_object('actor', actor,
    'orders', coalesce((select jsonb_agg(
      to_jsonb(o) || case when is_admin then jsonb_build_object('bill',coalesce(f.bill,0),'pay',coalesce(f.pay,0),'billSource',f."billSource")
        else (case when o.status = '배차전' then jsonb_build_object('vehicle','','driver','','phone','') else '{}'::jsonb end)
          || (case when shown then jsonb_build_object('bill', coalesce((bills->>(o.id::text))::bigint, 0)) else '{}'::jsonb end) end
      order by o."pickupAt" desc, o.id) from dispatch_private.orders o
        left join dispatch_private.rates f on f.id = o.id), '[]'::jsonb),
    'accounts', case when is_admin then coalesce((select jsonb_agg(to_jsonb(p) order by p.role desc, p."companyId", p."loginId")
      from dispatch_private.profiles p), '[]'::jsonb) else '[]'::jsonb end,
    'audit', case when is_admin then coalesce((select jsonb_agg(to_jsonb(h) - array['actor_id','subject_id','transaction_id'] order by h.at desc)
      from dispatch_private.audit h), '[]'::jsonb) else '[]'::jsonb end);
end $$;

create function public.dispatch_billing_save(tenant text, visible boolean) returns void language plpgsql security definer
set search_path = '' as $$
declare who dispatch_private.profiles%rowtype;
begin
  select * into who from dispatch_private.profiles where id = auth.uid() and active and role = 'admin' for share;
  if not found then raise exception using errcode='PT403', message='관리자 권한이 필요합니다.'; end if;
  if tenant is null or visible is null or length(tenant) not between 1 and 100
     or not exists(select from dispatch_private.profiles where "companyId" = tenant and role = 'customer') then
    raise exception using errcode='PT400', message='등록된 고객사를 선택하세요.'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(tenant, 87));
  insert into dispatch_private.company_settings("companyId", version, "showBill") values(tenant, 1, visible)
    on conflict("companyId") do update set "showBill" = excluded."showBill";
  insert into dispatch_private.audit(actor, actor_id, action, detail) values
    (who.name, who.id, '청구금액 공개', tenant || ' · ' || case when visible then '공개' else '비공개(월말 청구)' end);
  perform dispatch_private.signal_company(tenant);
end $$;

revoke all on function public.dispatch_billing_save(text, boolean) from public, anon, authenticated;
grant execute on function public.dispatch_billing_save(text, boolean) to authenticated;
commit;
