// 12/17: 배차관리자 '배차일보'(차도리 업로드 양식 내려받기)와 '거래처 코드' 화면.
// 배차일보: 담당 업체 오더를 한 화면에서 보고 오더마다 매입처를 고른 뒤, 팝업에서 "N일 후로 저장"을 정해 .xls로 내려받는다.
import type { Command, Order, PartnerCode, State } from '../lib/types.ts';
import { CHADORI_MAP, chadoriDate, chadoriProblems, colIndex, codeIndex, codeKey, codePattern, isDay, mergeCodes, parseCodeText, resolveCode, shiftDay, type CodeChange } from '../lib/report.ts';
import { esc, icon, kstToday, money } from './view.ts';
import { fillXlsTemplate, type XlsCell } from '../lib/xls-template.ts';

export interface ReportHost {
  root: HTMLElement;
  state(): State;
  /** 담당 범위(배차관리자 담당업체·총관리자 담당자 필터)의 오더. */
  orders(): Order[];
  save(cmd: Command, done: string): Promise<boolean>;
  message(text: string, bad?: boolean): void;
  loadScript(src: string): Promise<void>;
  /** 팝업이 열려 있는 동안 화면을 다시 그리지 않게 한다. */
  hold(on: boolean): void;
}
type Draft = { added: PartnerCode[]; changed: CodeChange[]; removed: PartnerCode[]; same: number; rejected: string[]; next: PartnerCode[]; version: number };
/** 자주 쓰는 매입처(빠른 버튼). 코드는 코드표에서 찾는다. */
export const QUICK_BUYERS = ['24시콜', '원콜', '파워텔', '화물맨'];
const SHOW_LIMIT = 300;

export function createReport(host: ReportHost) {
  let from = kstToday(), to = kstToday(), company = '', withPending = false;
  let codeQuery = '', draft: Draft | null = null, editKey = '', removeKey = '';
  const selected = new Set<string>();
  // 12/18: 배차 현황 '배차일보' 버튼에서 연 경우 그 화면에 보이는 오더(배차완료)만 내려받는다.
  let forced: { ids: string[]; label: string } | null = null;
  function target() { if (!forced) return rows(); const ids = new Set(forced.ids); return host.state().orders.filter(o => ids.has(o.id)).sort((a, b) => a.pickupAt.localeCompare(b.pickupAt) || a.companyId.localeCompare(b.companyId)); }
  const one = <T extends Element = HTMLElement>(s: string) => host.root.querySelector<T>(s);
  const codes = () => host.state().codes || [];
  const keyOf = (c: PartnerCode) => codeKey(c.name) + '|' + c.code;
  const prefsKey = () => 'dw.chadori.' + host.state().actor.id;
  function prefs(): { days: number; base: 'pickup' | 'today' } {
    try { const p = JSON.parse(localStorage.getItem(prefsKey()) || '{}'); return { days: Number.isInteger(p.days) && p.days >= 0 && p.days <= 60 ? p.days : 3, base: p.base === 'today' ? 'today' : 'pickup' }; }
    catch { return { days: 3, base: 'pickup' }; }
  }

  function scoped() { return host.orders(); }
  function rows() {
    return scoped().filter(o => { const d = o.pickupAt.slice(0, 10); return d >= from && d <= to && (!company || o.companyId === company) && (withPending || o.status === '배차완료' || (o.status === '취소' && ((o.bill || 0) > 0 || (o.pay || 0) > 0))); })
      .sort((a, b) => a.pickupAt.localeCompare(b.pickupAt) || a.companyId.localeCompare(b.companyId));
  }
  function codeCell(name: string, index = codeIndex(codes())) {
    if (!name) return '<span class="muted">—</span>';
    const r = resolveCode(index, name);
    if (r.status === 'ok') return '<span class="code-chip">' + esc(r.code) + '</span>';
    if (r.status === 'dup') return '<span class="code-warn" title="' + esc(r.options.join(', ')) + '">코드 ' + r.options.length + '개 · 내려받을 때 선택</span>';
    return '<span class="code-warn bad">코드 없음</span>';
  }
  function buyerList() {
    const names = new Map<string, string[]>();
    for (const c of codes()) { const list = names.get(c.name) || []; list.push(c.code); names.set(c.name, list); }
    return '<datalist id="buyerNames">' + [...names].map(([n, cs]) => '<option value="' + esc(n) + '" label="' + esc(cs.join(', ')) + '"></option>').join('') + '</datalist>';
  }

  function reportView(body: HTMLElement) {
    const list = rows(), index = codeIndex(codes()), problems = chadoriProblems(list, codes());
    const companies = [...new Set(scoped().map(o => o.companyId))].sort((a, b) => a.localeCompare(b, 'ko'));
    for (const id of [...selected]) if (!list.some(o => o.id === id)) selected.delete(id);
    const warn = [
      problems.noBuyer ? '<span class="rep-warn">매입처 미지정 <b>' + problems.noBuyer + '</b>건</span>' : '',
      problems.missingSales.length ? '<span class="rep-warn bad" title="' + esc(problems.missingSales.join(', ')) + '">코드 없는 매출처 <b>' + problems.missingSales.length + '</b>곳</span>' : '',
      problems.missingBuyers.length ? '<span class="rep-warn bad" title="' + esc(problems.missingBuyers.join(', ')) + '">코드 없는 매입처 <b>' + problems.missingBuyers.length + '</b>곳</span>' : '',
      problems.dupNames.length ? '<span class="rep-warn">코드 선택 필요 <b>' + problems.dupNames.length + '</b>곳</span>' : '',
    ].join('');
    const head = ['<input type="checkbox" data-rep-all aria-label="모두 선택"' + (list.length && selected.size === list.length ? ' checked' : '') + '>', '상차일', '매출처', '상차 → 하차', '차량 · 기사', '청구', '지급', '매입처', '매입코드', '오더NO', '비고'];
    const tr = list.map(o => '<tr class="' + (selected.has(o.id) ? 'picked' : '') + (o.status !== '배차완료' ? ' pending' : '') + '">' +
      '<td><input type="checkbox" data-rep-pick="' + esc(o.id) + '" aria-label="선택"' + (selected.has(o.id) ? ' checked' : '') + '></td>' +
      '<td class="nowrap">' + esc(o.pickupAt.slice(5, 10).replace('-', '/') + ' ' + o.pickupAt.slice(11, 16)) + (o.status !== '배차완료' ? ' <small class="role-tag">' + esc(o.status) + '</small>' : '') + '</td>' +
      '<td><b>' + esc(o.companyId) + '</b><br>' + codeCell(o.companyId, index) + '</td>' +
      '<td class="rep-route">' + esc((o.originName || o.origin.split('\n')[0]).trim()) + ' → ' + esc((o.destinationName || o.destination.split('\n')[0]).trim()) + '<br><small class="muted">' + esc(o.tonnage === '차종 확인' ? '파레트 ' + (o.palletCount || 0) + '개' : o.tonnage) + (o.cargo ? ' · ' + esc(o.cargo) : '') + '</small></td>' +
      '<td>' + (o.vehicle ? esc(o.vehicle) + '<br><small class="muted">' + esc(o.driver) + '</small>' : '<span class="muted">—</span>') + '</td>' +
      '<td class="num">' + (o.bill ? money(o.bill) : '<span class="muted">0</span>') + '</td>' +
      '<td class="num">' + (o.pay ? money(o.pay) : '<span class="muted">0</span>') + '</td>' +
      '<td><input class="buyer-input" data-buyer-order="' + esc(o.id) + '" list="buyerNames" maxlength="100" autocomplete="off" aria-label="매입처" value="' + esc(o.buyer || '') + '" placeholder="직접 입력"></td>' +
      '<td>' + codeCell(o.buyer || '', index) + '</td>' +
      '<td><input class="orderno-input" data-orderno-order="' + esc(o.id) + '" maxlength="50" autocomplete="off" aria-label="오더NO" value="' + esc(o.orderNo || '') + '" placeholder="오더NO"></td>' +
      '<td><input class="remark-input" data-remark-order="' + esc(o.id) + '" maxlength="200" autocomplete="off" aria-label="비고" value="' + esc(o.remark || '') + '" placeholder="비고"></td></tr>').join('');
    body.innerHTML = '<div class="panel report-panel"><div class="panel-head"><h2>' + icon('dl') + '배차일보 <small>차도리 업로드 양식</small></h2></div>' +
      '<form id="reportFilters" class="filters report-filters"><label class="field">상차일<div class="date-pair"><input type="date" name="repFrom" value="' + from + '" aria-label="시작일" required><span>~</span><input type="date" name="repTo" value="' + to + '" aria-label="종료일" required></div></label>' +
      '<label class="field">업체<select name="repCompany"><option value="">담당 업체 전체 (' + companies.length + ')</option>' + companies.map(c => '<option value="' + esc(c) + '"' + (c === company ? ' selected' : '') + '>' + esc(c) + '</option>').join('') + '</select></label>' +
      '<label class="rep-check"><input type="checkbox" name="repPending"' + (withPending ? ' checked' : '') + '> 배차전 건도 포함</label>' +
      '<div class="rep-days"><button type="button" class="linkbtn" data-rep="today">오늘</button><button type="button" class="linkbtn" data-rep="yesterday">어제</button><button type="button" class="linkbtn" data-rep="month">이번 달</button></div></form>' +
      '<div class="report-summary"><span class="rep-count"><b>' + list.length + '</b>건</span>' + warn + '<button type="button" class="primary rep-download" data-rep="download"' + (list.length ? '' : ' disabled') + '>' + icon('dl') + '차도리 양식 내려받기</button></div>' +
      '<div class="buyer-bar"><span>선택한 <b class="rep-picked">' + selected.size + '</b>건 매입처</span>' + QUICK_BUYERS.map(b => '<button type="button" class="buyer-quick" data-rep="quick" data-buyer="' + esc(b) + '">' + esc(b) + '</button>').join('') +
      '<input name="repBulkBuyer" list="buyerNames" maxlength="100" autocomplete="off" aria-label="매입처 직접 입력" placeholder="매입처 직접 입력"><button type="button" data-rep="bulk">적용</button><button type="button" class="linkbtn" data-rep="bulkClear">비우기</button></div>' +
      '<div class="table-scroll"><table class="data report-table"><thead><tr>' + head.map(h => '<th>' + h + '</th>').join('') + '</tr></thead><tbody>' + tr + '</tbody></table>' +
      (!list.length ? '<div class="empty">' + (withPending ? '조회된 오더가 없습니다.' : '배차완료된 오더가 없습니다. 배차전 건도 보려면 위에서 체크하세요.') + '</div>' : '') + '</div>' + buyerList() +
      '<p class="guide">매입처 칸에 이름을 직접 입력하고 Enter(또는 다른 칸 클릭)하면 저장됩니다(코드는 거래처 코드표에서 자동으로 찾습니다). 여러 건은 왼쪽에서 체크하고 위 버튼으로 한 번에 정하세요.</p></div>';
  }

  /** 12/18: 비고·오더NO 한 건 저장(매입처처럼 오더 버전은 그대로). */
  async function saveExtra(id: string, key: 'remark' | 'orderNo', value: string) {
    const o = host.state().orders.find(x => x.id === id), v = value.trim(), label = key === 'remark' ? '비고' : '오더NO';
    if (!o || (o[key] || '') === v) return;
    await host.save({ type: 'buyers.save', rows: [{ id, [key]: v }] }, v ? label + ' 저장했습니다.' : label + '를 비웠습니다.');
  }
  async function saveBuyers(ids: string[], buyer: string) {
    const list = ids.map(id => host.state().orders.find(o => o.id === id)).filter((o): o is Order => !!o && (o.buyer || '') !== buyer.trim());
    if (!list.length) { host.message('바뀐 내용이 없습니다.'); return; }
    for (let i = 0; i < list.length; i += 500)
      if (!await host.save({ type: 'buyers.save', rows: list.slice(i, i + 500).map(o => ({ id: o.id, buyer: buyer.trim() })) }, (buyer.trim() ? '매입처 ' + buyer.trim() : '매입처 비움') + ' · ' + list.length + '건 저장했습니다.')) return;
  }

  // ── 내려받기 팝업 ─────────────────────────────────────────
  function openFor(list: Order[], label: string) { forced = { ids: list.map(o => o.id), label }; openDownload(true); }
  function openDownload(keep = false) {
    if (!keep) forced = null;
    const list = target();
    if (!list.length) { host.message('내려받을 오더가 없습니다.', true); return; }
    const p = prefs(), problems = chadoriProblems(list, codes());
    const sample = list[0].pickupAt.slice(0, 10);
    const dups = problems.dupNames.map(d => '<label class="field dup-pick">' + esc(d.name) + '<select name="dup:' + esc(codeKey(d.name)) + '" required><option value="">코드 선택</option>' + d.options.map(c => '<option value="' + esc(c) + '">' + esc(c) + '</option>').join('') + '</select></label>').join('');
    const lines = [
      problems.missingSales.length ? '<li><b>코드 없는 매출처</b> ' + esc(problems.missingSales.join(', ')) + '</li>' : '',
      problems.missingBuyers.length ? '<li><b>코드 없는 매입처</b> ' + esc(problems.missingBuyers.join(', ')) + '</li>' : '',
      problems.noBuyer ? '<li><b>매입처 미지정</b> ' + problems.noBuyer + '건 (매입처·매입코드 빈칸)</li>' : '',
    ].join('');
    const d = document.createElement('dialog'); d.id = 'reportDialog';
    d.innerHTML = '<form id="reportForm"><div class="dialog-head"><h2>차도리 배차일보 내려받기</h2><button type="button" class="square" data-act="dismiss" aria-label="닫기">' + icon('close') + '</button></div><div class="dialog-body">' +
      '<div class="rep-date-set"><label class="field">날짜 칸 기준<select name="repBase"><option value="pickup"' + (p.base === 'pickup' ? ' selected' : '') + '>상차일</option><option value="today"' + (p.base === 'today' ? ' selected' : '') + '>오늘(내려받는 날)</option></select></label>' +
      '<label class="field">며칠 후로 저장<div class="days-input"><input type="number" name="repDays" min="0" max="60" step="1" required value="' + p.days + '"><span>일 후</span></div></label></div>' +
      '<p class="guide rep-example" data-sample="' + sample + '"></p>' +
      '<p class="guide">올려주신 차도리 <b>배차일보등록양식.xls</b>에 8행부터 채웁니다. 날짜(A)·매출코드(B)·매입코드(D)·발지(F)·착지(G)·차량번호(H)·중량(J)·매출후불(R)·매입후불(X)·메모(AH)·기사성명(AP)·전화번호(AQ), 배차일보 매크로와 같은 열입니다.</p>' + '<p class="guide">대상 <b>' + list.length + '</b>건 · ' + (forced ? esc(forced.label) : esc(from === to ? from : from + ' ~ ' + to) + (company ? ' · ' + esc(company) : '')) + '. 날짜 설정은 담당자마다 따로 기억합니다.</p>' +
      (dups ? '<h3>코드가 여러 개인 거래처</h3><p class="guide">처음 한 번만 고르면 다음부터는 고른 코드로 저장합니다(거래처 코드 화면에서 바꿀 수 있음).</p><div class="form-grid">' + dups + '</div>' : '') +
      (lines ? '<div class="rep-problems"><h3>확인하세요</h3><ul>' + lines + '</ul><p class="guide">코드가 없으면 코드 칸을 비워 내려받습니다. 차도리는 코드 없는 거래처를 새로 등록하니, 먼저 거래처 코드에 추가하는 것을 권합니다.</p></div>' : '') +
      '<p role="alert" class="modal-error"></p></div><div class="dialog-foot"><button type="button" data-act="dismiss">닫기</button><button class="primary" type="submit">' + icon('dl') + '.xls 내려받기</button></div></form>';
    host.hold(true); host.root.append(d); d.showModal(); updateExample(d);
  }
  function updateExample(d: Element) {
    const box = d.querySelector<HTMLElement>('.rep-example'); if (!box) return;
    const days = Number((d.querySelector('[name=repDays]') as HTMLInputElement).value), base = (d.querySelector('[name=repBase]') as HTMLSelectElement).value;
    if (!Number.isInteger(days) || days < 0 || days > 60) { box.textContent = '0~60일 사이로 입력하세요.'; return; }
    const from0 = base === 'today' ? kstToday() : box.dataset.sample!, label = (s: string) => Number(s.slice(5, 7)) + '/' + Number(s.slice(8, 10));
    box.innerHTML = '예: ' + (base === 'today' ? '오늘 ' : '') + label(from0) + (base === 'today' ? '' : ' 상차') + ' → 날짜 칸 <b>' + shiftDay(from0, days) + '</b>';
  }
  async function download(form: HTMLFormElement, data: FormData) {
    const days = Number(data.get('repDays')), base = data.get('repBase') === 'today' ? 'today' : 'pickup';
    if (!Number.isInteger(days) || days < 0 || days > 60) throw Error('며칠 후는 0~60일 사이로 입력하세요.');
    const choices: Record<string, string> = {};
    for (const [k, v] of data.entries()) if (k.startsWith('dup:')) { if (!v) throw Error('코드가 여러 개인 거래처의 코드를 고르세요.'); choices[k.slice(4)] = String(v); }
    try { localStorage.setItem(prefsKey(), JSON.stringify({ days, base })); } catch { /* 저장 못 해도 내려받기는 계속 */ }
    const list = target();
    // 고른 코드는 대표(main)로 저장해 다음부터 묻지 않는다.
    if (Object.keys(choices).length) {
      const next = codes().map(c => { const pick = choices[codeKey(c.name)]; return pick === undefined ? c : { name: c.name, code: c.code, ...(c.code === pick ? { main: true } : {}) }; });
      host.hold(false);
      if (!await host.save({ type: 'codes.save', version: host.state().codesVersion || 0, codes: next }, '고른 코드를 대표 코드로 저장했습니다.')) return;
    }
    // 12/17: 정환이 준 차도리 '배차일보등록양식.xls'에 8행부터 채운다.
    // 12/18: SheetJS로 다시 저장하면 엑셀이 "이 파일에 문제가 있습니다"(제한된 보기)를 띄워서,
    //        양식 파일 바이트를 그대로 두고 값만 넣는다(lib/xls-template.ts). 칸 서식(날짜·금액·텍스트)은 양식 것을 쓴다.
    const res = await fetch('/templates/chadori-form.xls', { cache: 'no-store' });
    if (!res.ok) throw Error('차도리 양식 파일(templates/chadori-form.xls)을 찾을 수 없습니다.');
    const index = codeIndex(codes()), code = (name: string) => resolveCode(index, name, choices).code;
    const sorted = [...list].sort((a, b) => a.pickupAt.localeCompare(b.pickupAt) || a.companyId.localeCompare(b.companyId));
    const serial = (day: string) => Date.parse(day + 'T00:00:00Z') / 86400000 + 25569;
    const cells: XlsCell[] = [];
    sorted.forEach((o, i) => {
      const r = 7 + i;
      cells.push({ r, c: 0, v: serial(chadoriDate(o, { days, base, today: kstToday() })) });
      for (const m of CHADORI_MAP) {
        let v = m.value(o, code); if (typeof v === 'string') v = v.trim(); if (v === null || v === '') continue;
        cells.push({ r, c: colIndex(m.col), v: m.fmt === 'T' ? String(v) : v });
      }
    });
    const bytes = fillXlsTemplate(new Uint8Array(await res.arrayBuffer()), 0, cells);
    const days0 = sorted.map(o => o.pickupAt.slice(0, 10)), first = days0[0], last = days0[days0.length - 1];
    const name = '배차일보_차도리_' + (first === last ? first : first + '_' + last).replaceAll('-', '') + '.xls';
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/vnd.ms-excel' }));
    const a = document.createElement('a'); a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    host.hold(false); form.closest('dialog')?.close(); form.closest('dialog')?.remove();
    host.message(list.length + '건을 ' + name + '로 내려받았습니다. 날짜는 ' + (base === 'today' ? '오늘' : '상차일') + ' +' + days + '일입니다.');
  }

  // ── 거래처 코드 ─────────────────────────────────────────
  function codeRows() {
    const q = codeKey(codeQuery), all = codes(), counts = new Map<string, number>();
    for (const c of all) counts.set(codeKey(c.name), (counts.get(codeKey(c.name)) || 0) + 1);
    const hit = all.filter(c => !q || codeKey(c.name).includes(q) || c.code.toLowerCase().includes(q));
    const trs = hit.slice(0, SHOW_LIMIT).map(c => {
      const k = keyOf(c), dup = (counts.get(codeKey(c.name)) || 0) > 1;
      if (k === editKey) return '<tr class="editing"><td><input name="editName" form="codeEdit" value="' + esc(c.name) + '" maxlength="100" required aria-label="이름"></td><td><input name="editCode" form="codeEdit" value="' + esc(c.code) + '" maxlength="20" required aria-label="코드"></td><td></td><td class="row-actions"><button type="submit" form="codeEdit" class="primary">저장</button><button type="button" data-rep="editCancel">취소</button></td></tr>';
      return '<tr><td>' + esc(c.name) + '</td><td><span class="code-chip">' + esc(c.code) + '</span></td><td>' + (dup ? (c.main ? '<span class="role-tag master">대표</span>' : '<button type="button" class="linkbtn" data-rep="main" data-key="' + esc(k) + '">대표로</button>') : '') + '</td>' +
        '<td class="row-actions"><button type="button" data-rep="edit" data-key="' + esc(k) + '">수정</button><button type="button" class="' + (removeKey === k ? 'danger' : '') + '" data-rep="remove" data-key="' + esc(k) + '">' + (removeKey === k ? '삭제 확인' : '삭제') + '</button></td></tr>';
    }).join('');
    return '<table class="data code-table"><thead><tr><th>이름</th><th>코드</th><th>같은 이름</th><th>관리</th></tr></thead><tbody>' + trs + '</tbody></table>' +
      (!hit.length ? '<div class="empty">' + (all.length ? '찾는 거래처가 없습니다.' : '등록된 코드가 없습니다. 아래 붙여넣기로 한꺼번에 넣으세요.') + '</div>' : hit.length > SHOW_LIMIT ? '<p class="guide">' + hit.length + '개 중 ' + SHOW_LIMIT + '개만 보입니다. 검색해서 찾으세요.</p>' : '');
  }
  function draftView() {
    if (!draft) return '';
    const sample = <T,>(list: T[], f: (x: T) => string) => list.slice(0, 40).map(f).join(', ') + (list.length > 40 ? ' 외 ' + (list.length - 40) + '개' : '');
    return '<div class="code-draft"><h3>적용 전 미리보기</h3><div class="draft-counts"><span>새로 추가 <b>' + draft.added.length + '</b></span><span>코드 변경 <b>' + draft.changed.length + '</b></span><span>그대로 <b>' + draft.same + '</b></span>' + (draft.removed.length ? '<span class="bad">삭제 <b>' + draft.removed.length + '</b></span>' : '') + (draft.rejected.length ? '<span class="bad">읽지 못한 줄 <b>' + draft.rejected.length + '</b></span>' : '') + '</div>' +
      (draft.added.length ? '<p><b>추가</b> ' + esc(sample(draft.added, x => x.name + ' ' + x.code)) + '</p>' : '') +
      (draft.changed.length ? '<p><b>변경</b> ' + esc(sample(draft.changed, x => x.name + ' ' + x.before.join('/') + '→' + x.after.join('/'))) + '</p>' : '') +
      (draft.removed.length ? '<p class="bad"><b>삭제</b> ' + esc(sample(draft.removed, x => x.name + ' ' + x.code)) + '</p>' : '') +
      (draft.rejected.length ? '<p class="bad"><b>읽지 못한 줄</b> ' + esc(sample(draft.rejected, x => x)) + ' — 이름과 코드를 Tab(엑셀 두 열)이나 띄어쓰기로 나눠 주세요.</p>' : '') +
      '<div class="draft-actions"><button type="button" class="primary" data-rep="applyDraft"' + (draft.added.length || draft.changed.length || draft.removed.length ? '' : ' disabled') + '>적용</button><button type="button" data-rep="cancelDraft">취소</button></div></div>';
  }
  function codesView(body: HTMLElement) {
    const all = codes();
    body.innerHTML = '<div class="panel code-panel"><div class="panel-head"><h2>' + icon('sheet') + '거래처 코드 <small>' + all.length + '개</small></h2></div>' +
      '<p class="guide">차도리에 등록된 매출처(고객사)·매입처(24시콜·원콜·화물맨 등) 코드입니다. 배차일보를 내려받을 때 이름으로 코드를 찾습니다. 같은 이름에 코드가 여러 개면 <b>대표</b> 코드를 씁니다.</p>' +
      '<form id="codeAdd" class="code-add"><label class="field">이름<input name="codeName" maxlength="100" required autocomplete="off"></label><label class="field">코드<input name="codeCode" maxlength="20" required autocomplete="off" pattern="[0-9A-Za-z][0-9A-Za-z\\-]{0,19}" title="숫자·영문 20자까지"></label><button class="primary" type="submit">' + icon('plus') + '한 건 추가</button></form>' +
      '<details class="code-paste"' + (draft ? ' open' : '') + '><summary>엑셀에서 붙여넣어 한꺼번에 추가·갱신</summary><form id="codePaste"><p class="guide">엑셀에서 <b>이름 · 코드</b> 두 열을 복사해 붙여넣으세요. 이미 있는 이름은 붙여넣은 코드로 맞추고, 새 이름은 추가합니다. 적용 전에 미리보기로 확인합니다.</p><textarea name="codeText" rows="7" aria-label="붙여넣을 거래처 코드"></textarea><label class="rep-check"><input type="checkbox" name="codeReplace"> 붙여넣은 목록에 없는 거래처는 지우기(전체 교체)</label><button type="submit">미리보기</button></form>' + draftView() + '</details>' +
      '<form id="codeEdit"></form><div class="code-tools"><label class="search">' + icon('search') + '<input name="codeSearch" aria-label="거래처 검색" placeholder="이름 또는 코드 검색" autocomplete="off" value="' + esc(codeQuery) + '"></label></div><div class="table-scroll code-list">' + codeRows() + '</div></div>';
  }
  async function saveCodes(next: PartnerCode[], done: string) {
    return host.save({ type: 'codes.save', version: host.state().codesVersion || 0, codes: next }, done);
  }

  async function click(t: HTMLElement): Promise<boolean> {
    const d = t.dataset;
    if (d.rep === undefined) return false;
    switch (d.rep) {
      case 'today': from = to = kstToday(); break;
      case 'yesterday': from = to = shiftDay(kstToday(), -1); break;
      case 'month': from = kstToday().slice(0, 8) + '01'; to = kstToday(); break;
      case 'download': openDownload(); return true;
      case 'quick': case 'bulk': case 'bulkClear': {
        if (!selected.size) { host.message('매입처를 정할 오더를 왼쪽에서 체크하세요.', true); return true; }
        const buyer = d.rep === 'quick' ? d.buyer || '' : d.rep === 'bulk' ? (one<HTMLInputElement>('[name=repBulkBuyer]')?.value || '').trim() : '';
        if (d.rep === 'bulk' && !buyer) { host.message('적용할 매입처를 입력하세요.', true); return true; }
        await saveBuyers([...selected], buyer); selected.clear(); return true;
      }
      case 'edit': editKey = d.key || ''; removeKey = ''; break;
      case 'editCancel': editKey = ''; break;
      case 'remove': {
        if (removeKey !== d.key) { removeKey = d.key || ''; break; }
        removeKey = ''; const gone = codes().find(c => keyOf(c) === d.key);
        await saveCodes(codes().filter(c => keyOf(c) !== d.key), (gone ? gone.name + ' ' + gone.code : '거래처') + ' 코드를 지웠습니다.'); return true;
      }
      case 'main': {
        const pick = codes().find(c => keyOf(c) === d.key); if (!pick) return true;
        await saveCodes(codes().map(c => codeKey(c.name) !== codeKey(pick.name) ? c : { name: c.name, code: c.code, ...(c.code === pick.code ? { main: true } : {}) }), pick.name + ' 대표 코드를 ' + pick.code + '로 정했습니다.'); return true;
      }
      case 'applyDraft': {
        if (!draft) return true; const dr = draft;
        if ((host.state().codesVersion || 0) !== dr.version) { draft = null; host.message('그 사이 코드표가 바뀌었습니다. 다시 미리보기하세요.', true); break; }
        if (await saveCodes(dr.next, '거래처 코드 반영: 추가 ' + dr.added.length + ' · 변경 ' + dr.changed.length + (dr.removed.length ? ' · 삭제 ' + dr.removed.length : '') + '.')) draft = null;
        return true;
      }
      case 'cancelDraft': draft = null; break;
      default: return false;
    }
    rerender(); return true;
  }
  let rerender = () => {};
  function change(target: HTMLInputElement): boolean {
    if (target.matches('.remark-input')) { void saveExtra(target.dataset.remarkOrder || '', 'remark', target.value); return true; }
    if (target.matches('.orderno-input')) { void saveExtra(target.dataset.ordernoOrder || '', 'orderNo', target.value); return true; }
    if (target.matches('.buyer-input')) { void saveBuyers([target.dataset.buyerOrder || ''], target.value); return true; }
    if (target.dataset.repPick !== undefined) { if (target.checked) selected.add(target.dataset.repPick); else selected.delete(target.dataset.repPick); target.closest('tr')?.classList.toggle('picked', target.checked); const b = one('.rep-picked'); if (b) b.textContent = String(selected.size); return true; }
    if (target.dataset.repAll !== undefined) { const list = rows(); selected.clear(); if (target.checked) list.forEach(o => selected.add(o.id)); rerender(); return true; }
    if (target.name === 'repFrom' || target.name === 'repTo') {
      const v = target.value; if (!isDay(v)) return true;
      if (target.name === 'repFrom') { from = v; if (to < from) to = from; } else { to = v; if (from > to) from = to; }
      rerender(); return true;
    }
    if (target.name === 'repCompany') { company = target.value; selected.clear(); rerender(); return true; }
    if (target.name === 'repPending') { withPending = target.checked; rerender(); return true; }
    if (target.name === 'repDays' || target.name === 'repBase') { updateExample(target.closest('dialog')!); return true; }
    return false;
  }
  function input(target: HTMLInputElement): boolean {
    if (target.name === 'codeSearch') { codeQuery = target.value; const box = one('.code-list'); if (box) box.innerHTML = codeRows(); return true; }
    if (target.name === 'repDays') { updateExample(target.closest('dialog')!); return true; }
    return false;
  }
  async function submit(form: HTMLFormElement, data: FormData): Promise<boolean> {
    const val = (k: string) => String(data.get(k) || '').trim();
    if (form.id === 'reportForm') { await download(form, data); return true; }
    if (form.id === 'reportFilters') return true;
    if (form.id === 'codeAdd') {
      const name = val('codeName'), code = val('codeCode');
      if (!name || !codePattern.test(code)) throw Error('이름과 코드(숫자·영문)를 확인하세요.');
      if (codes().some(c => codeKey(c.name) === codeKey(name) && c.code === code)) { host.message('이미 등록된 이름·코드입니다.'); return true; }
      const same = codes().filter(c => codeKey(c.name) === codeKey(name));
      if (await saveCodes([...codes(), { name, code }], name + ' ' + code + ' 추가했습니다.' + (same.length ? ' 같은 이름이 ' + (same.length + 1) + '개라 대표 코드를 정하세요.' : ''))) codeQuery = name;
      return true;
    }
    if (form.id === 'codeEdit') {
      const name = val('editName'), code = val('editCode'), old = codes().find(c => keyOf(c) === editKey);
      if (!old) { editKey = ''; rerender(); return true; }
      if (!name || !codePattern.test(code)) throw Error('이름과 코드(숫자·영문)를 확인하세요.');
      const next = codes().map(c => keyOf(c) === editKey ? { name, code, ...(c.main && codeKey(name) === codeKey(c.name) ? { main: true } : {}) } : c);
      if (await saveCodes(next, name + ' ' + code + '로 고쳤습니다.')) editKey = '';
      return true;
    }
    if (form.id === 'codePaste') {
      const parsed = parseCodeText(String(data.get('codeText') || ''));
      if (!parsed.items.length) throw Error('읽을 수 있는 이름·코드가 없습니다. 엑셀에서 이름과 코드 두 열을 복사해 붙여넣으세요.');
      const merged = mergeCodes(codes(), parsed.items, data.get('codeReplace') === 'on');
      draft = { ...merged, rejected: parsed.rejected, version: host.state().codesVersion || 0 };
      rerender(); return true;
    }
    return false;
  }
  return {
    reportView, codesView, click, change, input, submit, openFor,
    setRender(fn: () => void) { rerender = fn; },
  };
}
