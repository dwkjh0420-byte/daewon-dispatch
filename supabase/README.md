# Supabase 운영 연결

운영 연결은 전용 Supabase 프로젝트에서 진행한다. 고객사가 입력하는 로그인 ID는 서버에서 `아이디@dispatch.internal.example` 형식으로 변환한다. 비밀번호 재설정은 대원물류 관리자가 계정 관리 화면에서 처리한다.

## DB와 인증 설정

1. Supabase 프로젝트의 Authentication 설정에서 Email/Password 로그인을 켜고 신규 사용자 공개 가입을 끈다. Data API에 노출할 스키마 목록에 `public`을 포함한다. 내부 테이블을 둔 `dispatch_private` 스키마는 기본 비공개 설정을 유지한다.
2. SQL Editor에서 [초기 마이그레이션](migrations/202612010001_dispatch.sql)을 새 프로젝트에 한 번 실행한다. Supabase CLI를 쓰는 경우 `web` 디렉터리에서 해당 프로젝트를 연결한 뒤 `supabase db push`로 적용할 수 있다.
3. Authentication의 Users에서 **Create new user**로 최초 관리자 이메일 `admin@dispatch.internal.example`과 운영용 비밀번호를 등록하고, 이메일 인증 완료 옵션을 선택한다. 테스트 계정과 테스트 비밀번호는 운영 DB에 자동 생성되지 않는다.
4. SQL Editor에서 아래 구문을 실행한다. 최초 관리자 ID를 다르게 정했다면 이메일과 로그인 ID도 함께 바꾼다.

```sql
insert into dispatch_private.profiles (id,"loginId",name,"companyId",role)
select id,'admin','배차 관리자','대원물류','admin'
from auth.users where email='admin@dispatch.internal.example'
returning id, "loginId", role;
```

결과에 관리자 한 행이 있는지 확인한다. 이후 고객사 계정은 앱 관리자가 생성한다. 같은 회사의 직원이 여러 명이면 같은 고객사명을 정확히 입력한다. 이 버전은 고객사명 전체 문자열을 회사 식별자로 사용한다. 거래처명이 같은 별도 법인은 지점·사업장명 등을 포함하는 고유한 이름으로 구분한다.

## 업체별 견적표 기능 추가 적용

신규 DB에는 migrations/202612010001_dispatch.sql 적용 후 migrations/202612010002_company_quotes.sql을 순서대로 실행합니다. 기존 DB에는 두 번째 마이그레이션만 적용합니다. 두 번째 파일은 기존 상태를 배차전·배차완료로 변환하고, 업체별 상차지와 관리자 전용 견적표 저장소 및 자동 운임 계산 함수를 추가합니다. 기존 0원이 아닌 청구운임은 수동 입력으로 보존합니다.

migrations/202612010007_distance_rates.sql은 업체별 거리 구간 단가(company_quotes.distanceRates)를 추가합니다. 지역별 단가가 없으면 도로거리(km)가 구간 이하인 가장 짧은 구간의 금액을 적용합니다. 001~007을 PGlite(PostgreSQL 16)에 순서대로 적용하고 저장·중복 거부·접수 시 자동 계산·재계산을 확인했습니다. Supabase Auth·RLS는 실제 프로젝트에서 다시 확인해야 합니다.

company_settings는 고객사에게 자기 회사 상차지 정보만 공개하며, company_quotes의 금액 행은 관리자만 접근합니다. 서버와 SQL 모두 설정 저장 권한과 버전을 확인합니다. 실제 프로젝트에서 두 마이그레이션과 권한 테스트를 실행해야 하며, 이번 검증은 가상 DB 환경에서 수행했습니다.

## 배차관리자 여러 명 · 담당업체 · 긴급건 (2026-12-10)

migrations/202612010008_dispatchers_urgent.sql을 007 다음에 적용합니다. 관리자(role=admin)를 총관리자(master=true)와 배차관리자(master=false)로 나누고, 배차관리자가 고른 담당업체(profiles.companies)와 주문의 긴급 여부(orders.urgent)를 추가합니다. 적용 시점에 있던 관리자 계정은 모두 총관리자가 됩니다. 008까지 적용한 뒤 최초 관리자를 만들었다면 아래 구문으로 총관리자로 지정하세요.

```sql
update dispatch_private.profiles set master=true where "loginId"='admin';
```

배차관리자 계정은 앱의 계정 관리에서 총관리자만 만들고 정지할 수 있습니다. 고객사 계정은 배차관리자도 만들 수 있습니다. 담당업체는 화면에서 보이는 업체를 거르는 용도이며, 배차관리자는 필요하면 담당업체를 바꿔 다른 업체 건도 처리할 수 있습니다.

## 담당업체는 본인만 고르기 (2026-12-18)

migrations/202612010014_self_companies.sql을 013 다음에 적용합니다. dispatch_staff_companies를 바꿔 배차관리자 본인만 자기 담당업체를 저장하게 합니다(총관리자는 다른 사람 것을 못 바꿉니다). 담당업체는 화면 기본 보기와 PC 알림 범위일 뿐이고, 배차관리자는 화면의 ‘전체 업체’로 모든 업체 오더를 보고 수정할 수 있습니다. 001~014를 PGlite에 적용해 본인 저장·남의 것 거부·총관리자 거부를 확인했습니다. 실제 Supabase에서는 다시 확인해야 합니다. 001~008을 PGlite에 순서대로 적용해 계정 생성 권한, 담당업체 저장, 긴급 여부 저장·형식 검사를 확인했습니다. 실제 Supabase에서는 다시 확인해야 합니다.

migrations/202612010009_bill_visibility.sql을 008 다음에 적용합니다(2026-12-17). company_settings에 "showBill"(기본 false=비공개, 월말 청구)을 추가하고, 관리자가 업체별로 바꾸는 dispatch_billing_save(tenant, visible) 함수를 만듭니다. 공개 업체의 고객사 계정은 dispatch_state에서 자기 주문의 청구금액(bill)만 받고, 지급운임(pay)·적용방식(billSource)은 계속 관리자만 봅니다. 001~009를 PGlite에 적용해 고객사의 설정 변경 차단, 공개 업체만 청구금액 노출, 다른 업체 비노출, 비공개 전환을 확인했습니다. 실제 Supabase에서는 다시 확인해야 합니다.

migrations/202612010010_optional_cargo.sql을 009 다음에 적용합니다(2026-12-17). orders.cargo(화물정보)를 선택 입력으로 바꿉니다(빈 값 허용, 값이 없으면 ''로 저장). PGlite에서 화물 없이 접수·공백 화물 저장과 톤수 필수 유지를 확인했습니다.

migrations/202612010011_saved_destinations.sql을 010 다음에 적용합니다(2026-12-17). 상·하차지를 업체명과 주소로 나눕니다. company_settings에 destinations(업체 공통 등록 하차지 [{name, destination, note}], 상차지와 상관없음, 최대 1000개)와 "originNames"(등록 상차지 주소별 업체명), orders에 "originName"·"destinationName"(업체명, 100자)·"destinationNote"(하차 특이사항, 500자)를 추가합니다. origin·destination은 주소만 담아 거리 조회·단가에 씁니다. dispatch_save_orders를 새 열 포함으로 교체하고, dispatch_destinations_save(tenant, expected, items)와 dispatch_origins_names_save(tenant, expected, items, names)를 만듭니다(고객사는 자기 회사만, 상차지 목록과 같은 version을 씀). 001~011을 PGlite에 적용해 저장·다른 업체 거부·버전 충돌·중복·글자 수 제한, 업체 설정/상차지 저장 뒤 보존, 접수·수정 시 업체명·특이사항 저장을 확인했습니다. 실제 Supabase에서는 다시 확인해야 합니다.

## Vercel 환경

Vercel에서 소스 루트를 `web` 폴더에 맞추고 Next.js 프리셋을 선택한다. 프로젝트 루트 자체가 `web` 내용이면 Root Directory에 기본값을 사용한다. 앱의 실행 모드를 Supabase로 지정하는 설정은 프로젝트 루트의 실행 안내를 따른다.

| 서버 환경변수 | 입력값 |
| --- | --- |
| `DISPATCH_MODE` | `supabase` |
| `SUPABASE_URL` | 프로젝트 API URL |
| `SUPABASE_ANON_KEY` | 프로젝트 publishable key 또는 legacy anon key |
| `SUPABASE_SERVICE_ROLE_KEY` | 서버 secret key 또는 legacy service_role key |

운영키는 Production 환경에만 등록하고 Preview에는 별도 테스트 프로젝트의 키를 지정한다. 관리자 키는 사용자 계정을 생성하거나 변경하는 서버 함수에서만 사용한다. 서버 코드가 이 키를 브라우저에 전달하지 않도록 `NEXT_PUBLIC_` 접두사를 붙이지 않는다. 배포가 완료되면 회사 홈페이지의 ‘고객사 배차 접수’ 메뉴에 배포 URL이나 등록한 전용 도메인을 연결한다.

## 권한과 동기화 검증

배포 전 별도 테스트 프로젝트에서 마이그레이션을 적용하고 SQL Editor에서 [DB 권한 회귀 테스트](tests/access.sql)를 전체 실행한다. 성공하면 마지막 `rollback`까지 실행된다. 이 테스트는 가상 관리자와 고객사 두 곳을 같은 트랜잭션에서 만든다. 고객사 간 읽기·쓰기 차단, 운임 숨김, 계정 권한 변경 차단, 동시 수정 충돌, 여러 행 저장의 원자성, 배차 완료 후 기사정보 조회, 비활성 세션 차단과 변경이력을 확인한다.

다음으로 운영과 동일한 Preview 주소에서 브라우저 두 개로 로그인한다. 고객사가 요청을 접수하고, 관리자가 배차완료와 기사정보·운임을 한 번에 저장한 뒤, 고객사 화면에 기사정보가 표시되는지 확인한다. 다른 고객사로 접속해 같은 요청이 조회되지 않는지 확인한다.

주문 저장은 사용자 JWT 권한으로 DB 함수를 실행한다. 고객사 계정과 주문 열람은 RLS로 제한되며, 주문 쓰기는 필드 검증 및 버전 검사를 통과한 트랜잭션으로 처리된다. 청구·지급운임은 관리자 전용 테이블에 저장한다. Supabase Realtime에 공개되는 `dispatch_signals`에는 고객사 식별자와 변경 번호만 기록되며, 데이터는 권한을 다시 확인한 서버 API에서 읽는다. RLS 정책과 서비스 키는 서버의 역할 검사를 보완한다.

[Supabase RLS](https://supabase.com/docs/guides/database/postgres/row-level-security) · [Postgres Changes](https://supabase.com/docs/guides/realtime/postgres-changes) · [사용자 생성 API](https://supabase.com/docs/reference/javascript/auth-admin-createuser)

migrations/202612010012_order_alerts.sql을 011 다음에 적용합니다(2026-12-17). 배차관리자 PC 알림 프로그램(notifier/)용 dispatch_alerts(since, overlap) 함수를 만듭니다. 관리자만 호출할 수 있고, audit에서 since 이후의 '배차 접수'·'배차 수정'을 시간순으로 오더 요약(업체·상차일시·상·하차지·톤수·긴급)과 함께 돌려줍니다. 늦게 커밋된 기록을 놓치지 않도록 2분을 겹쳐 읽고(프로그램이 이력 id로 중복 제거), 1000건이 넘으면 more=true로 이어 읽습니다. 001~012를 PGlite에 적용해 접수·수정 반환, 고객사 호출 거부를 확인했습니다. 실제 Supabase에서는 다시 확인해야 합니다.

migrations/202612010013_chadori_report.sql을 012 다음에 적용합니다(2026-12-17, 차도리 배차일보 내려받기). 거래처 코드표 한 벌(dispatch_private.partner_codes)과 오더별 매입처·비고·오더NO(dispatch_private.order_buyers의 buyer·remark·order_no, 12/18 추가)를 만들고, 관리자만 쓰는 dispatch_report()·dispatch_codes_save(expected, items)·dispatch_buyers_save(items)를 둡니다. 매입처는 오더 version을 올리지 않아 고치던 오더와 충돌하지 않고 PC 알림도 나가지 않습니다(변경 이력에는 '매입처'로 남음). 적용 뒤 supabase/seed/chadori_codes.sql을 한 번 실행하면 정환이 준 차도리 코드 2,117개가 들어갑니다(코드표가 비어 있을 때만 넣으므로 다시 실행해도 안전). 001~013과 seed를 PGlite에 적용해 코드 저장·버전 충돌·대표 코드 중복 거부·매입처 저장(오더 version 유지)·고객사 호출 거부를 확인했습니다. 실제 Supabase에서는 다시 확인해야 합니다.

migrations/202612010015_contacts_password.sql을 014 다음에 적용합니다(2026-12-18). 모든 계정이 본인 비밀번호를 바꿀 수 있고(현재 비밀번호 확인은 서버가 로그인으로 검사), 고객사 계정이 같은 고객사명의 담당자 계정을 추가할 수 있습니다(아이디는 서버가 정함: print01 → print02). 고객사는 dispatch_company_contacts()로 자기 회사 담당자(아이디·이름·상태)만 봅니다. 001~015를 PGlite에 적용하고 [담당자·비밀번호 검증](tests/contacts.sql)을 통과했습니다. 실제 Supabase에서는 다시 확인해야 합니다.

migrations/202612010016_order_lock_editor.sql을 015 다음에 적용합니다(2026-12-18). orders에 "createdRole"·"updatedBy"·"updatedRole"을 더하고 BEFORE INSERT/UPDATE 트리거(dispatch_private.order_editor)가 로그인한 사람으로 채웁니다. 고객사가 접수한 오더의 접수 내용(상·하차·시간·톤수·화물·메모·업체명·특이사항)은 배차관리자가 못 바꾸고(PT403) 총관리자만 바꿉니다. 긴급 표시·기사정보·운임·상태는 배차관리자도 바꿉니다. public.dispatch_account_delete(target_id)는 총관리자만 고객사 계정 프로필을 지우고 이력을 남기며, 서버가 이어서 Auth 사용자를 지웁니다. 001~016을 PGlite에 적용하고 [잠금·수정자·삭제 검증](tests/order_lock.sql)을 통과했습니다. 실제 Supabase에서는 다시 확인해야 합니다.

### 017 담당자 이름 수정 (2026-12-18)
- `202612010017_account_name.sql`: 계정 명령 트리거에 `name`을 더한다. 모든 계정은 본인 이름을, 관리자는 계정 관리에서 고객사(총관리자는 배차관리자도) 이름을 고친다. 검증: `supabase/tests/account_name.sql`.

### 018 오더 취소요청 (2026-12-18)
- `202612010018_order_cancel.sql`: 배차상태 '취소', `cancelRequested`, `public.dispatch_order_cancel(target, expected, act)`. 고객사는 요청만(request), 배차관리자는 확정(confirm)·반려(reject). 취소 건 청구·지급은 남는다(회차비). 알림에 '취소요청'·'오더취소'. 검증: `supabase/tests/order_cancel.sql`.

### 019 총관리자 오더 삭제 (2026-12-18)
- `202612010019_order_delete.sql`: `public.dispatch_order_delete(target)` 총관리자만. 청구·지급·매입처까지 지우고 변경이력에 '오더 삭제'. 검증: `supabase/tests/order_delete.sql`. 화면: 총관리자 배차상태 칸 '삭제'(두 번 클릭). 취소 건 '재요청'은 같은 내용으로 새 오더를 만든다(서버 변경 없음).

### 021 고객사 수정요청·승인 (2026-12-19)
- `202612010021_order_change_request.sql`: `orders."pendingChange"`. 고객사는 기존 오더를 바로 못 고치고 `public.dispatch_order_change_request(target, expected, patch)`로 수정요청만 한다(배차전만, 저장 규칙은 미리 검사). 배차관리자는 `public.dispatch_order_change_decide(target, expected, act)`로 승인(approve, 이때 반영)·반려(reject), 고객사는 철회(withdraw). 새 오더 접수는 그대로. 알림에 '수정요청'. 검증: `supabase/tests/order_change.sql`.
