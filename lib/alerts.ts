// 12/17: 배차관리자 PC 알림 프로그램(notifier/)이 읽는 오더 알림.
// 서버는 변경이력(접수·수정)을 커서 이후부터 순서대로 돌려준다. 프로그램은 커서를 기억해
// 연결이 끊겼다 이어져도 그 사이 건을 빠짐없이 받는다.
import type { Actor } from './types.ts';

export interface AlertOrder {
  pickupAt: string; origin: string; originName?: string; destination: string; destinationName?: string;
  tonnage: string; palletCount?: number; urgent?: boolean; status: string; cancelRequested?: boolean; pendingChange?: unknown;
}
/** 저장소(데모 sqlite·Supabase)에서 읽은 변경이력 한 건. */
export interface RawAlert {
  id: string; at: string; kind: 'new' | 'edit'; orderId: string; companyId: string;
  actor: string; actorId: string; byRole: string; fields: string[]; order: AlertOrder | null;
}
export interface AlertEvent {
  id: string; at: string; kind: 'new' | 'edit'; orderId: string; companyId: string; actor: string;
  byMe: boolean; byRole: string; urgent: boolean; title: string; body: string; url: string;
}
export interface AlertFeed { cursor: string; more: boolean; events: AlertEvent[] }

const labels: Record<string, string> = {
  urgent: '긴급', destinationNote: '하차 특이사항', destinationName: '하차 업체명', originName: '상차 업체명',
  arrivalDate: '하차일', palletCount: '파레트 수', pickupMode: '상차시간', arrivalMode: '하차시간', arrivalTime: '하차시간',
  pickupAt: '상차시간', origin: '상차지', destination: '하차지', tonnage: '톤수', cargo: '화물정보', notes: '메모',
  status: '배차상태', cancelRequested: '취소요청', pendingChange: '수정요청', vehicle: '차량번호', driver: '기사명', phone: '연락처', bill: '청구운임', pay: '지급운임',
};
/** 알림 문구에 쓰지 않는 자동 계산 항목. */
const quiet = new Set(['pendingChange', 'billSource', 'distanceKm', 'version', 'updatedAt', 'id', 'companyId']);
const days = ['일', '월', '화', '수', '목', '금', '토'];
const firstLine = (s = '') => s.split('\n')[0].trim();
function when(pickupAt: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2})/.exec(pickupAt || '');
  if (!m) return '';
  const day = days[new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay()];
  return Number(m[2]) + '/' + Number(m[3]) + '(' + day + ') ' + m[4] + ' 상차';
}
const place = (name?: string, address?: string) => (name || '').trim() || firstLine(address) || '-';

export function alertText(e: RawAlert) {
  const o = e.order;
  // 12/18: 고객사 취소요청·취소 확정은 제목으로 바로 알 수 있게.
  const kindText = e.kind === 'new' ? ' 신규오더'
    : e.fields.includes('pendingChange') && o?.pendingChange ? ' 수정요청'
    : e.fields.includes('cancelRequested') && o?.cancelRequested ? ' 취소요청'
    : e.fields.includes('status') && o?.status === '취소' ? ' 오더취소' : ' 오더수정';
  const title = (o?.urgent ? '[긴급] ' : '') + (e.companyId || '고객사') + kindText;
  const lines: string[] = [];
  if (o) {
    const load = o.palletCount ? '파레트 ' + o.palletCount + '개' : (o.tonnage || '');
    lines.push([when(o.pickupAt), load].filter(Boolean).join(' · '));
    lines.push(place(o.originName, o.origin) + ' → ' + place(o.destinationName, o.destination));
  } else lines.push('삭제되었거나 볼 수 없는 오더입니다.');
  if (e.kind === 'edit') {
    const changed = [...new Set(e.fields.filter(f => !quiet.has(f)).map(f => labels[f] || f))];
    if (changed.length) lines.push('변경: ' + changed.join(', '));
  }
  lines.push('입력: ' + e.actor);
  return { title, body: lines.join('\n') };
}

/** 담당업체를 고른 배차관리자는 그 업체 건만 받는다(비어 있으면 전체). */
export function shapeAlerts(actor: Actor, raw: RawAlert[]): AlertEvent[] {
  const mine = actor.companies?.length ? new Set(actor.companies) : null;
  return raw.filter(e => (!mine || mine.has(e.companyId)) && (e.kind === 'new' || !e.fields.length || e.fields.some(f => !quiet.has(f)))).map(e => ({
    id: e.id, at: e.at, kind: e.kind, orderId: e.orderId, companyId: e.companyId, actor: e.actor,
    byMe: e.actorId === actor.id, byRole: e.byRole, urgent: !!e.order?.urgent,
    ...alertText(e), url: '/?order=' + encodeURIComponent(e.orderId),
  }));
}
