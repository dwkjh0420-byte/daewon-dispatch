// 12/17: 차도리 배차일보 업로드 양식(배차일보등록양식.xls)과 거래처 코드표.
// 서버(검사)와 화면(미리보기·내려받기)이 같이 쓴다. 브라우저에서도 돌아가야 하므로 node 모듈을 쓰지 않는다.
import type { Order, PartnerCode } from './types.ts';
import { addressLine } from './dispatch-rules.ts';

export const CODE_LIMIT = 5000;
/** 차도리 코드: 숫자·영문으로 시작, 20자까지(예: 10394, 09999, B3117, A03117). */
export const codePattern = /^[0-9A-Za-z][0-9A-Za-z-]{0,19}$/;
export const codeKey = (s: string) => String(s ?? '').replace(/\s/g, '').toLowerCase();
const bad = (message: string): never => { throw Object.assign(new Error(message), { status: 400 }); };

export function validateCodes(list: unknown): asserts list is PartnerCode[] {
  if (!Array.isArray(list) || list.length > CODE_LIMIT) bad('거래처 코드는 ' + CODE_LIMIT + '개까지 저장할 수 있습니다.');
  const pairs = new Set<string>(), mains = new Set<string>();
  for (const x of list as PartnerCode[]) {
    if (!x || typeof x.name !== 'string' || !x.name.trim() || x.name.length > 100 || x.name !== x.name.trim() ||
        typeof x.code !== 'string' || !codePattern.test(x.code) || (x.main !== undefined && typeof x.main !== 'boolean'))
      bad('거래처 이름(100자까지)과 코드(숫자·영문 20자까지)를 확인하세요.' + (x && typeof x.name === 'string' ? ' (' + x.name.slice(0, 30) + ')' : ''));
    const pair = codeKey(x.name) + '|' + x.code;
    if (pairs.has(pair)) bad('같은 이름·코드가 두 번 있습니다: ' + x.name + ' ' + x.code);
    pairs.add(pair);
    if (x.main) { if (mains.has(codeKey(x.name))) bad(x.name + '의 대표 코드는 하나만 고를 수 있습니다.'); mains.add(codeKey(x.name)); }
  }
}

export function codeIndex(codes: PartnerCode[]) {
  const index = new Map<string, PartnerCode[]>();
  for (const c of codes) { const k = codeKey(c.name); const list = index.get(k) || []; list.push(c); index.set(k, list); }
  return index;
}
export type Resolved = { code: string; status: 'ok' | 'none' | 'dup'; options: string[] };
/** 이름으로 코드를 찾는다. 같은 이름이 여럿이면 대표(main) 코드, 없으면 dup(한 번 골라야 함). */
export function resolveCode(index: Map<string, PartnerCode[]>, name: string, choices: Record<string, string> = {}): Resolved {
  const list = index.get(codeKey(name)) || [];
  const options = [...new Set(list.map(c => c.code))];
  if (!name.trim() || !options.length) return { code: '', status: 'none', options };
  const chosen = choices[codeKey(name)];
  if (chosen && options.includes(chosen)) return { code: chosen, status: 'ok', options };
  if (options.length === 1) return { code: options[0], status: 'ok', options };
  const main = list.find(c => c.main);
  return main ? { code: main.code, status: 'ok', options } : { code: '', status: 'dup', options };
}

/** 붙여넣은 "이름<Tab>코드" 줄을 읽는다. Tab이 없으면 마지막 띄어쓰기 뒤를 코드로 본다. */
export function parseCodeText(text: string) {
  const items: PartnerCode[] = [], rejected: string[] = [];
  const seen = new Set<string>();
  String(text || '').split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/\u00a0/g, ' ').trim();
    if (!line) return;
    let name = '', code = '';
    if (line.includes('\t')) { const cells = line.split('\t').map(v => v.trim()).filter(Boolean); name = cells[0] || ''; code = cells[1] || ''; }
    else { const m = line.match(/^(.+?)[\s,]+([0-9A-Za-z][0-9A-Za-z-]{0,19})$/); if (m) { name = m[1].trim(); code = m[2]; } }
    if (!name || !codePattern.test(code) || name.length > 100) {
      // 첫 줄 제목행(거래처명 / 코드)은 조용히 건너뛴다.
      if (!(i === 0 && /코드|code/i.test(line))) rejected.push(line);
      return;
    }
    const pair = codeKey(name) + '|' + code;
    if (seen.has(pair)) return;
    seen.add(pair); items.push({ name, code });
  });
  return { items, rejected };
}

export type CodeChange = { name: string; before: string[]; after: string[] };
/**
 * 붙여넣은 목록을 지금 코드표에 합친다. 붙여넣은 이름은 그 이름의 코드를 붙여넣은 코드로 맞추고(추가·변경),
 * 붙여넣지 않은 이름은 그대로 둔다. replaceAll이면 붙여넣지 않은 이름은 지운다.
 */
export function mergeCodes(current: PartnerCode[], pasted: PartnerCode[], replaceAll = false) {
  const incoming = new Map<string, PartnerCode[]>();
  for (const p of pasted) { const k = codeKey(p.name); const list = incoming.get(k) || []; if (!list.some(x => x.code === p.code)) list.push(p); incoming.set(k, list); }
  const existing = codeIndex(current);
  const added: PartnerCode[] = [], changed: CodeChange[] = [], removed: PartnerCode[] = [];
  let same = 0;
  const next: PartnerCode[] = [], done = new Set<string>();
  for (const c of current) {
    const k = codeKey(c.name);
    if (done.has(k)) continue;
    done.add(k);
    const before = existing.get(k)!, after = incoming.get(k);
    if (!after) { if (replaceAll) removed.push(...before); else next.push(...before); continue; }
    const a = before.map(x => x.code).sort().join(','), b = after.map(x => x.code).sort().join(',');
    if (a === b) { same++; next.push(...before); continue; }
    const main = before.find(x => x.main)?.code;
    next.push(...after.map(x => ({ name: x.name, code: x.code, ...(after.length > 1 && x.code === main ? { main: true } : {}) })));
    changed.push({ name: after[0].name, before: before.map(x => x.code), after: after.map(x => x.code) });
  }
  for (const [k, list] of incoming) if (!done.has(k)) { added.push(...list); next.push(...list.map(x => ({ name: x.name, code: x.code }))); }
  return { next, added, changed, removed, same };
}

// ── 차도리 배차일보등록 업로드 양식 ─────────────────────────────────────────
// Sheet1: 1행 제목, 2~5행 안내, 6행 묶음 제목, 7행 항목명(60열), 8행부터 데이터.
export const CHADORI_TITLE = '차도리 배차일보등록 업로드 양식';
export const CHADORI_NOTE1 = "▶아래 '항목설명' 시트를 참고하여 작성하시기 바랍니다.\n▶실제 업로드할 DATA는 8행부터 입력하여야 합니다.";
export const CHADORI_NOTE2 = '▶임의로 행을 추가하거나 삭제하는 경우 파일을 제대로 읽지 못하는 경우가 있으므로, 주어진 양식안에 반드시 작성을 하시기 바랍니다.\n▶차도리 프로그램에 저장 되있는 매출코드 ,매입코드는 동일하게 입력하여야합니다.(코드번호 없는 경우 자동으로 거래처 등록이 됩니다.)\n▶회색으로  표시된 부분은 필수입력항목으로 반드시 입력하셔야 합니다.\n▶배차일보 내용을 다른 파일에서 붙여넣기 하실 경우 반드시 표시형식을 텍스트로 변경해주시기 바랍니다.\n\n';
export const CHADORI_GROUPS: Record<number, string> = { 17: '매출', 23: '지불', 31: '오더', 32: '비고', 33: '메모', 41: '이름', 42: '전번', 58: '★산재공제 계산시 1 입력' };
export const CHADORI_HEAD = ['날짜', '매출코드', '매출처', '매입코드', '매입처', '발지', '착지', '차량번호', '품목', '중량', '수량', '규격', '부피', '길이', '인수증', '세금', '인터넷',
  '매출후불', '매출선불', '수수료', '매출부가세', '청구월', '입금일', '매입후불', '매입선불', '보관료', '매입부가세', '지급월', '출금일', '매출단가', '매입단가', '기타', '비고', '메모', '착불금', '계근비',
  '상차일', '하차일', '상차지', '하차지', '고객', '고객전화', '차량전화', '희망차종', '실적신고\n(운송)', '실적신고\n(위탁)', '화물정보', '배차\n건수', '메모1', '메모2', '메모3',
  '기사상호', '사업자번호', '대표자명', '운송비지급\n코드번호(1~2)', '기사명', '은행명', '계좌번호', '예금주', '산재공제여부'];
/** 양식의 열 너비(엑셀 문자 수). */
export const CHADORI_WIDTHS = [10, 9, 15, 9, 15, 12, 12, 10, 9, 9, 9, 9, 9, 9, 11, 11, 11, 10, 10, 10, 10, 9, 9, 10, 10, 10, 10, 9, 9, 9, 9, 9, 9, 9, 9, 9,
  11, 11, 30, 30, 9, 9, 14, 9, 9, 9, 9, 9, 20, 9, 9, 12, 12, 12, 19, 12, 12, 12, 12, 10];
export const C = Object.fromEntries(CHADORI_HEAD.map((h, i) => [h.replace(/\n.*/s, ''), i])) as Record<string, number>;

export const isDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
export function shiftDay(day: string, n: number) { return new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10); }
/** 차도리 거래처명에는 . 을 넣지 않는다(양식 안내). */
const metro: Record<string, string> = { 서울: '서울', 부산: '부산', 대구: '대구', 인천: '인천', 광주: '광주', 대전: '대전', 울산: '울산', 세종: '세종' };
const provinces = new Set(['경기', '강원', '충북', '충남', '전북', '전남', '경북', '경남', '제주', '충청북', '충청남', '전라북', '전라남', '경상북', '경상남', '전북특별자치', '강원특별자치', '제주특별자치']);
/** 발지·착지: 주소 첫 줄에서 시·군 이름만(예: 경기 평택시 청북읍 → 평택, 인천 남동구 → 인천 남동). 주소가 아니면 첫 단어. */
export function placeShort(address: string) {
  const words = addressLine(address).replace(/[(),]/g, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return '';
  const first = words[0].replace(/(특별자치시|특별자치도|특별시|광역시|도|시)$/, '');
  if (metro[first]) { const gu = words[1] && /[구군]$/.test(words[1]) ? ' ' + words[1].replace(/[구군]$/, '') : ''; return metro[first] + gu; }
  const rest = provinces.has(first) || provinces.has(words[0].replace(/도$/, '')) ? words.slice(1) : words;
  const city = rest.find(w => /[시군]$/.test(w) && w.length > 1) || rest[0] || words[0];
  return city.length > 2 ? city.replace(/[시군]$/, '') : city;
}
export function arrivalDay(o: Pick<Order, 'pickupAt' | 'arrivalMode' | 'arrivalDate'>) {
  const day = o.pickupAt.slice(0, 10);
  if (o.arrivalMode === 'date' && o.arrivalDate) return o.arrivalDate;
  if (o.arrivalMode === 'next') return shiftDay(day, 1);
  return day;
}

export interface ChadoriOptions {
  /** 날짜 칸 = 기준일 + days일. */ days: number;
  /** pickup: 상차일 기준, today: 내려받는 날 기준. */ base: 'pickup' | 'today';
  today: string; codes: PartnerCode[];
  /** 이름이 같은 코드가 여럿일 때 고른 코드(codeKey(이름) → 코드). */ choices?: Record<string, string>;
}
export type Cell = string | number | null;
export interface ChadoriProblems { missingSales: string[]; missingBuyers: string[]; noBuyer: number; dupNames: { name: string; options: string[] }[] }

/** 열 문자(A, AF…) → 0부터 번호. */
export const colIndex = (letters: string) => letters.toUpperCase().split('').reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
/**
 * 12/17 정환 배차일보 매크로(MAP_LIST)와 같은 열 매핑. T=텍스트, N=숫자(#,##0), ''=일반.
 * 날짜(A)는 기준일 + N일을 날짜값(yyyy-mm-dd)으로 넣는다. 여기만 고치면 매핑이 바뀐다.
 */
export const CHADORI_MAP: { col: string; label: string; fmt: 'T' | 'N' | ''; value: (o: Order, code: (name: string) => string) => string | number | null }[] = [
  { col: 'B', label: '매출코드', fmt: 'T', value: (o, code) => code(o.companyId) || null },
  { col: 'D', label: '매입코드', fmt: 'T', value: (o, code) => (o.buyer ? code(o.buyer) : '') || null },
  { col: 'F', label: '발지(상차지)', fmt: '', value: o => (o.originName || '').trim() || addressLine(o.origin) || null },
  { col: 'G', label: '착지(하차지)', fmt: '', value: o => (o.destinationName || '').trim() || addressLine(o.destination) || null },
  { col: 'H', label: '차량번호', fmt: 'T', value: o => o.vehicle || null },
  { col: 'J', label: '중량', fmt: '', value: o => o.tonnage === '차종 확인' ? (o.palletCount ? '파레트 ' + o.palletCount + '개' : null) : o.tonnage || null },
  { col: 'R', label: '매출후불(청구)', fmt: 'N', value: o => o.bill || null },
  { col: 'X', label: '매입후불(지불)', fmt: 'N', value: o => o.pay || null },
  { col: 'AF', label: '오더(기타)', fmt: 'T', value: o => o.orderNo || null },
  { col: 'AG', label: '비고', fmt: '', value: o => o.remark || null },
  { col: 'AH', label: '메모', fmt: '', value: o => o.notes || null },
  { col: 'AP', label: '이름(기사성명)', fmt: '', value: o => o.driver || null },
  { col: 'AQ', label: '전번(기사 전화번호)', fmt: 'T', value: o => o.phone || null },
];
/** 차도리 날짜 칸(A) = 상차일(또는 오늘) + N일. */
export function chadoriDate(o: Pick<Order, 'pickupAt'>, opt: Pick<ChadoriOptions, 'days' | 'base' | 'today'>) {
  return shiftDay(opt.base === 'today' ? opt.today : o.pickupAt.slice(0, 10), opt.days);
}
export function chadoriRow(o: Order, opt: ChadoriOptions, index = codeIndex(opt.codes)): Cell[] {
  const row: Cell[] = Array(CHADORI_HEAD.length).fill(null);
  const code = (name: string) => resolveCode(index, name, opt.choices).code;
  row[0] = chadoriDate(o, opt);
  for (const m of CHADORI_MAP) { const v = m.value(o, code); row[colIndex(m.col)] = typeof v === 'string' ? v.trim() || null : v; }
  return row;
}

/** 내려받기 전에 확인할 것: 코드 없는 매출처·매입처, 매입처 미지정, 아직 코드를 고르지 않은 같은 이름. */
export function chadoriProblems(orders: Order[], codes: PartnerCode[], choices: Record<string, string> = {}): ChadoriProblems {
  const index = codeIndex(codes), missingSales = new Set<string>(), missingBuyers = new Set<string>(), dup = new Map<string, { name: string; options: string[] }>();
  let noBuyer = 0;
  for (const o of orders) {
    for (const [name, missing] of [[o.companyId, missingSales], [o.buyer || '', missingBuyers]] as const) {
      if (!name) continue;
      const r = resolveCode(index, name, choices);
      if (r.status === 'none') missing.add(name);
      if (r.status === 'dup') dup.set(codeKey(name), { name, options: r.options });
    }
    if (!o.buyer) noBuyer++;
  }
  return { missingSales: [...missingSales], missingBuyers: [...missingBuyers], noBuyer, dupNames: [...dup.values()] };
}

/** 양식 그대로의 시트(1~7행 머리 + 8행부터 데이터). */
export function chadoriSheet(orders: Order[], opt: ChadoriOptions) {
  const index = codeIndex(opt.codes), width = CHADORI_HEAD.length;
  const blank = () => Array<Cell>(width).fill(null);
  const top = [blank(), blank(), blank(), blank(), blank(), blank(), [...CHADORI_HEAD]];
  top[0][0] = CHADORI_TITLE; top[1][0] = CHADORI_NOTE1; top[3][0] = CHADORI_NOTE2;
  for (const [i, v] of Object.entries(CHADORI_GROUPS)) top[5][Number(i)] = v;
  const rows = [...orders].sort((a, b) => a.pickupAt.localeCompare(b.pickupAt) || a.companyId.localeCompare(b.companyId)).map(o => chadoriRow(o, opt, index));
  // 엑셀 0부터: (시작행, 시작열, 끝행, 끝열)
  const merges = [[0, 0, 0, 7], [1, 0, 2, 16], [3, 0, 4, 16], [5, 58, 5, 59]];
  return { aoa: [...top, ...rows], merges, dataStart: 7 };
}
