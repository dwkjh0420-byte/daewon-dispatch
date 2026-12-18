-- 2026-12-18 정환: '내일' 하차는 시간 제한 없음(예전엔 오전 9시 전만). 나머지 규칙은 006과 같다.
begin;
alter table dispatch_private.orders drop constraint dispatch_arrival_schedule;
alter table dispatch_private.orders add constraint dispatch_arrival_schedule check (
 ("arrivalMode"='instant' and "arrivalTime"='') or
 ("arrivalMode" in ('same','next') and "arrivalTime" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
  and ("arrivalMode"<>'same' or "arrivalTime">=substring("pickupAt" from 12 for 5))) or
 ("arrivalMode"='date' and "arrivalTime" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
  and extract(isodow from "pickupAt"::timestamp)=5
  and "arrivalDate" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
  and "arrivalDate"::date > "pickupAt"::date and "arrivalDate"::date <= "pickupAt"::date+3)
);
commit;
