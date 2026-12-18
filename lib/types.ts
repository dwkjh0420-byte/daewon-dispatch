export type Status = '배차전' | '배차완료' | '취소';
export interface Actor {
  id: string; loginId: string; name: string; companyId: string;
  role: 'admin' | 'customer'; active: boolean;
  /** 총관리자 여부. role이 admin인 계정 중 master가 아니면 배차관리자. */
  master?: boolean;
  /** 배차관리자가 직접 고른 담당업체(고객사명). 비어 있으면 모든 업체를 본다. */
  companies?: string[];
}
export interface Order {
  id: string; companyId: string; pickupAt: string; origin: string; destination: string;
  tonnage: string; cargo: string; notes: string; status: Status; vehicle: string;
  driver: string; phone: string; updatedAt: string; version: number; /** 12/17: 오더 등록(접수) 시각, ISO. */ createdAt?: string; bill?: number; pay?: number;
  arrivalDate?: string; distanceKm?: number | null;
  palletCount?: number;
  pickupMode?: 'now' | 'time'; arrivalMode?: 'instant' | 'same' | 'next' | 'date'; arrivalTime?: string;
  billSource?: 'quote' | 'manual' | 'unmatched';
  urgent?: boolean;
  /** 12/18: 고객사가 취소를 요청했고 배차관리자가 아직 처리하지 않음. */
  cancelRequested?: boolean;
  /** 12/19 정환: 고객사 수정 요청(배차관리자가 승인해야 반영). changes는 바꾸려는 항목만. */
  pendingChange?: { changes: Partial<Order>; by: string; at: string } | null;
  /** 하차 특이사항(선택). 등록 하차지를 고르면 저장해 둔 내용이 채워진다. */
  destinationNote?: string;
  /** 하차 업체명(선택). destination은 주소만 담아 거리 계산·단가에 쓴다. */
  destinationName?: string;
  /** 상차 업체명(선택). origin은 주소만 담는다. */
  originName?: string;
  /** 12/18: 접수한 계정 종류(customer면 배차관리자는 접수 내용을 못 고침), 마지막으로 고친 사람 이름·종류. */
  createdRole?: string; updatedBy?: string; updatedRole?: string;
  /** 12/17: 매입처(24시콜·원콜·화물맨 등, 거래처 코드표의 이름). 관리자만 보고 고친다. 차도리 배차일보 매입처·매입코드로 내려간다. */
  buyer?: string;
  /** 12/18 배차관리자 비고(관리자만, 차도리 AG 비고 칸). */
  remark?: string;
  /** 12/18 오더NO(관리자만, 차도리 AF 오더/기타 칸). */
  orderNo?: string;
}
export interface Audit { id: string; orderId: string; actor: string; action: string; at: string; detail: string }
export interface Rate { origin: string; destination: string; tonnage: string; bill: number }
/** 거리 구간별 단가: 도로거리가 maxKm 이하인 가장 짧은 구간의 금액을 적용한다. */
export interface DistanceRate { tonnage: string; maxKm: number; bill: number }
export interface CompanySettings {
  companyId: string; version: number; origins: string[]; defaultOrigin: string; lockedOrigin: boolean;
  rates: Rate[]; quoteFile: string; distanceRates?: DistanceRate[];
  /** 고객사 화면에 청구금액을 보여줄지(공개). false면 월말 일괄 청구 업체로 보고 숨긴다. */
  showBill?: boolean;
  /** 자주 쓰는 하차지(업체 공통 목록, 상차지와 따로 쓴다). */
  destinations?: SavedDestination[];
  /** 등록 상차지(주소)별 업체명. */
  originNames?: OriginName[];
}
export interface OriginName { origin: string; name: string }
/** 등록 하차지(고객사·관리자가 접수 화면의 +/−로 관리). */
/** origin은 예전 저장분 호환용(지금은 상차지와 상관없는 업체 공통 목록). */
export interface SavedDestination { origin?: string; name?: string; destination: string; note?: string }
/** 12/17: 차도리 거래처 코드표(매출처·매입처 공통). 같은 이름에 코드가 여럿이면 main으로 한 번 고른 코드를 쓴다. */
export interface PartnerCode { name: string; code: string; main?: boolean }
export interface State { actor: Actor; orders: Order[]; accounts: Actor[]; audit: Audit[]; settings: CompanySettings[];
  /** 관리자만: 거래처 코드표와 그 버전. */
  codes?: PartnerCode[]; codesVersion?: number }
export type RowChange = { id: string; version: number; companyId?: string; changes: Partial<Order> };
export type Command = { type: 'orders'; rows: RowChange[] }
  | { type: 'account.create'; loginId: string; password: string; name: string; companyId: string; role?: 'customer' | 'admin' }
  | { type: 'account.update'; id: string; active?: boolean; password?: string; name?: string }
  | { type: 'name.change'; name: string }
  | { type: 'order.delete'; id: string }
  | { type: 'order.change'; id: string; version: number; act: 'approve' | 'reject' | 'withdraw' }
  | { type: 'order.cancel'; id: string; version: number; act: 'request' | 'confirm' | 'reject' }
  // 12/18: 본인 비밀번호 변경(모든 계정), 고객사 담당자 추가(아이디 자동)
  | { type: 'password.change'; current: string; password: string }
  | { type: 'contact.create'; name: string; password: string }
  // 12/18: 총관리자만 고객사 계정 삭제
  | { type: 'account.delete'; id: string }
  | { type: 'companies.save'; id: string; companies: string[] }
  | { type: 'origins.save'; companyId: string; version: number; origins: string[]; originNames?: OriginName[] }
  | { type: 'destinations.save'; companyId: string; version: number; destinations: SavedDestination[] }
  | { type: 'settings.save'; settings: CompanySettings }
  | { type: 'rates.apply'; companyId: string; version: number }
  | { type: 'billing.save'; companyId: string; showBill: boolean }
  | { type: 'codes.save'; version: number; codes: PartnerCode[] }
  | { type: 'buyers.save'; rows: { id: string; buyer?: string; remark?: string; orderNo?: string }[] };
