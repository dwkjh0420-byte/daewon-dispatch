-- 2026-12-17 화물정보 선택 입력
-- 화물은 배차팀이 이미 아는 경우가 많아 필수에서 뺀다. 빈 값('')을 허용하고, 값이 오지 않으면 ''로 저장한다.
begin;
alter table dispatch_private.orders drop constraint if exists orders_cargo_check;
alter table dispatch_private.orders alter column cargo set default '';
alter table dispatch_private.orders add constraint orders_cargo_check check (length(cargo) <= 2000);

create function dispatch_private.blank_cargo() returns trigger language plpgsql
set search_path = '' as $$
begin
  new.cargo := btrim(coalesce(new.cargo, ''));
  return new;
end $$;
revoke all on function dispatch_private.blank_cargo() from public, anon, authenticated;
create trigger dispatch_blank_cargo before insert or update of cargo on dispatch_private.orders
  for each row execute function dispatch_private.blank_cargo();
commit;
