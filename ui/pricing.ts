import type { CompanySettings, DistanceRate } from '../lib/types.ts';
import { pricedBill } from '../lib/dispatch-rules.ts';
import { esc, money } from './view.ts';

// 업체별 거리 구간 단가표: 행은 거리(km 이하), 열은 차종(톤수). 화면 상태는 DOM 입력값이 원본이다.
type Matrix = { tons: string[]; kms: number[]; cell: Map<string, number> };
const key = (ton: string, km: number) => ton + '\u0000' + km;
const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

function toMatrix(bands: DistanceRate[]): Matrix {
  const tons: string[] = [], kms = new Set<number>(), cell = new Map<string, number>();
  for (const b of bands) { if (!tons.includes(b.tonnage)) tons.push(b.tonnage); kms.add(b.maxKm); cell.set(key(b.tonnage, b.maxKm), b.bill); }
  return { tons, kms: [...kms].sort((a, b) => a - b), cell };
}

const tonHead = (t = '') => '<th><div class="ton-head"><input name="colTon" aria-label="차종" title="' + esc(t) + '" value="' + esc(t) + '"><button type="button" class="square" data-act="bandColRemove" aria-label="이 차종 열 삭제">−</button></div></th>';
const amount = (v?: number) => '<td><input name="bandBill" aria-label="청구금액" inputmode="numeric" value="' + (v === undefined ? '' : esc(money(v))) + '"></td>';
export function bandRow(cols: number, km?: number, values: (number | undefined)[] = []) {
  return '<tr><th scope="row"><input name="bandKm" aria-label="거리(km 이하)" type="number" min="1" max="3000" step="0.1" value="' + esc(km ?? '') + '"></th>'
    + Array.from({ length: cols }, (_, i) => amount(values[i])).join('')
    + '<td class="band-del"><button type="button" class="square" data-act="bandRemove" aria-label="이 거리 행 삭제">−</button></td></tr>';
}

function matrixHtml(m: Matrix) {
  const tons = m.tons.length ? m.tons : [''];
  const kms = m.kms.length ? m.kms : [undefined];
  return '<table class="data band-table"><thead><tr><th class="km-head">거리<br><small>km 이하</small></th>' + tons.map(tonHead).join('') + '<th><span class="sr-only">삭제</span></th></tr></thead><tbody id="bandRows">'
    + kms.map(km => bandRow(tons.length, km, tons.map(t => km === undefined ? undefined : m.cell.get(key(t, km))))).join('') + '</tbody></table>';
}

export function distanceSection(c: CompanySettings) {
  const count = c.distanceRates?.length || 0;
  return '<section class="quote-settings" id="distanceRates"><h3>거리 구간별 단가</h3>'
    + '<p class="guide">지역별 단가가 없는 요청은 상·하차지 도로거리로 계산합니다. 거리가 그 행의 km 이하인 가장 짧은 구간의 금액을 적용합니다. 엑셀 단가표(제목행의 차종 + 각 행의 5km·10km…)를 통째로 복사해 표 안에 붙여넣으면 그대로 채워집니다.</p>'
    + '<p class="band-count">' + (count ? '저장된 단가 ' + count + '개' : '저장된 거리 단가가 없습니다.') + '</p>'
    + '<div class="band-scroll" id="bandMatrix">' + matrixHtml(toMatrix(c.distanceRates || [])) + '</div>'
    + '<div class="actions"><button type="button" data-act="bandAdd">거리 행 추가</button><button type="button" data-act="bandColAdd">차종 열 추가</button><button type="button" class="primary" data-act="bandSave">거리 단가 저장</button></div></section>';
}

export function addColumn(root: ParentNode) {
  const head = root.querySelector('#bandMatrix thead tr')!;
  head.lastElementChild!.insertAdjacentHTML('beforebegin', tonHead());
  root.querySelectorAll('#bandRows tr').forEach(tr => tr.lastElementChild!.insertAdjacentHTML('beforebegin', amount()));
  (head.querySelectorAll<HTMLInputElement>('[name=colTon]')).item(head.querySelectorAll('[name=colTon]').length - 1).focus();
}
export function addRow(root: ParentNode) {
  const cols = root.querySelectorAll('#bandMatrix [name=colTon]').length;
  const body = root.querySelector('#bandRows')!;
  body.insertAdjacentHTML('beforeend', bandRow(cols));
  body.querySelector<HTMLInputElement>('tr:last-child [name=bandKm]')?.focus();
}
export function removeColumn(root: ParentNode, button: Element) {
  const th = button.closest('th')!, row = th.parentElement!, index = [...row.children].indexOf(th);
  if (row.querySelectorAll('[name=colTon]').length <= 1) { th.querySelector('input')!.value = ''; root.querySelectorAll('#bandRows tr').forEach(tr => (tr.children[index].querySelector('input') as HTMLInputElement).value = ''); return; }
  th.remove(); root.querySelectorAll('#bandRows tr').forEach(tr => tr.children[index].remove());
}
export function removeRow(root: ParentNode, button: Element) {
  const tr = button.closest('tr')!;
  if (root.querySelectorAll('#bandRows tr').length > 1) tr.remove(); else tr.querySelectorAll('input').forEach(i => i.value = '');
}

export function readBands(root: ParentNode): DistanceRate[] {
  const tons = [...root.querySelectorAll<HTMLInputElement>('#bandMatrix [name=colTon]')].map(i => clean(i.value));
  const out: DistanceRate[] = [];
  root.querySelectorAll<HTMLTableRowElement>('#bandRows tr').forEach((tr, r) => {
    const kmText = tr.querySelector<HTMLInputElement>('[name=bandKm]')!.value.trim();
    const bills = [...tr.querySelectorAll<HTMLInputElement>('[name=bandBill]')].map(i => i.value.replace(/[,\s원]/g, ''));
    if (!kmText && bills.every(b => !b)) return;
    if (!kmText) throw Error((r + 1) + '번째 행의 거리(km)를 입력하세요.');
    bills.forEach((b, i) => {
      if (!b) return;
      if (!tons[i]) throw Error((i + 1) + '번째 열의 차종을 입력하세요.');
      if (!/^\d+$/.test(b)) throw Error(kmText + 'km · ' + tons[i] + ' 금액을 숫자로 입력하세요.');
      out.push({ tonnage: tons[i], maxKm: Number(kmText), bill: Number(b) });
    });
  });
  return out;
}

// 엑셀 복사본(TSV). 큰따옴표로 감싼 셀 안의 줄바꿈("5축\n(7.5~8.5m)")을 유지한다.
export function parseCells(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], cell = '', quoted = false;
  const src = text.replace(/\r\n?/g, '\n');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) { if (ch === '"' && src[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false; else cell += ch; continue; }
    if (ch === '"' && cell.trim() === '') { quoted = true; cell = ''; }
    else if (ch === '\t') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.map(r => r.map(clean)).filter(r => r.some(Boolean));
}

const kmOf = (s: string) => { const m = s.match(/^(\d+(?:\.\d+)?)\s*(?:km|키로|㎞)$/i); return m ? Number(m[1]) : undefined; };
const money2 = (s: string) => { const v = s.replace(/[,\s원]/g, ''); return /^\d+$/.test(v) ? Number(v) : undefined; };
const looksTon = (s: string) => /\d\s*(?:톤|t\b|축)/i.test(s) && kmOf(s) === undefined;

/** 붙여넣은 표를 거리 단가로 바꾼다. 가로형(차종 열 × 거리 행)과 세로형(차종 · km · 금액) 모두 받는다. */
export function bandsFromText(text: string): DistanceRate[] {
  const rows = parseCells(text), out: DistanceRate[] = [];
  const headerAt = rows.findIndex(r => r.filter(looksTon).length >= 2);
  if (headerAt >= 0) {
    const header = rows[headerAt], cols = header.map((c, i) => looksTon(c) ? i : -1).filter(i => i >= 0);
    for (const r of rows.slice(headerAt + 1)) {
      const km = r.map(kmOf).find(v => v !== undefined) ?? (r.length && /^\d+(?:\.\d+)?$/.test(r[0]) ? Number(r[0]) : undefined);
      if (km === undefined) continue;
      for (const i of cols) { const bill = money2(r[i] ?? ''); if (bill !== undefined) out.push({ tonnage: header[i], maxKm: km, bill }); }
    }
    return out;
  }
  for (const r of rows) {
    if (r.length < 3) continue;
    const km = kmOf(r[1]) ?? (/^\d+(?:\.\d+)?$/.test(r[1]) ? Number(r[1]) : undefined), bill = money2(r[2]);
    if (r[0] && km !== undefined && bill !== undefined) out.push({ tonnage: r[0], maxKm: km, bill });
  }
  return out;
}

export function pasteBands(root: ParentNode, text: string) {
  const bands = bandsFromText(text);
  if (!bands.length) return 0;
  root.querySelector('#bandMatrix')!.innerHTML = matrixHtml(toMatrix(bands));
  return bands.length;
}

export function checkSection(c: CompanySettings) {
  return '<section class="quote-settings" id="priceCheck"><h3>단가 확인</h3><p class="guide">구간을 입력하면 어떤 단가가 적용되는지 미리 확인합니다. 지역별 단가가 우선합니다.</p>'
    + '<div class="check-grid"><label class="field">상차지<input name="checkOrigin"></label><label class="field">하차지<input name="checkDestination"></label>'
    + '<label class="field">톤수<input name="checkTon" placeholder="5톤"></label><label class="field">도로거리 (km)<input name="checkKm" type="number" min="0" step="0.1"></label>'
    + '<button type="button" data-act="priceCheck">확인</button></div><p class="check-result" id="checkResult" role="status">' + (c.rates.length || c.distanceRates?.length ? '' : '등록된 단가가 없습니다.') + '</p></section>';
}

export function runCheck(root: ParentNode, c: CompanySettings) {
  const v = (n: string) => root.querySelector<HTMLInputElement>('[name=' + n + ']')!.value.trim();
  const km = v('checkKm');
  const hit = pricedBill({ origin: v('checkOrigin'), destination: v('checkDestination'), tonnage: v('checkTon'), distanceKm: km === '' ? null : Number(km) }, c);
  const out = root.querySelector('#checkResult')!;
  out.classList.toggle('miss', !hit);
  out.textContent = hit ? (hit.rule === 'region' ? '지역별 단가 적용 · ' : '거리 구간별 단가 적용 · ') + money(hit.bill) + '원'
    : '일치하는 단가가 없습니다. 접수되면 관리자 표에 견적 확인으로 표시됩니다.';
}
