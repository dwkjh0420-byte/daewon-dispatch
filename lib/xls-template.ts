/**
 * 12/18: 엑셀(97-2003 .xls) 양식 파일에 값만 써 넣는다.
 *
 * 왜 직접 만드나: SheetJS로 양식을 읽었다가 다시 .xls로 쓰면 엑셀이 열 때
 * "제한된 보기 · 이 파일에 문제가 있습니다"(파일 유효성 검사 실패)를 띄운다
 * (글꼴이 1개뿐, INDEX·DBCELL·EXTSST 없음 등 엑셀이 쓰는 구조와 다름).
 * 여기서는 엑셀이 만든 양식의 레코드를 그대로 두고, 셀 레코드만 바꾼 뒤
 * 엑셀이 쓰는 방식대로 위치 정보(BOUNDSHEET·INDEX·DBCELL·EXTSST)를 다시 계산한다.
 * 컨테이너(OLE 복합 문서)도 새로 만들지 않고 Workbook 스트림만 제자리에서 바꾼다.
 * 값을 하나도 안 넣으면 원본과 바이트까지 같다(테스트로 확인).
 */

export type XlsValue = string | number;
export type XlsCell = { r: number; c: number; v: XlsValue };

// ---------- BIFF 레코드 ----------
const BOF = 0x809, EOF = 0x0a, SST = 0xfc, EXTSST = 0xff, CONTINUE = 0x3c, BOUNDSHEET = 0x85;
const INDEX = 0x20b, DBCELL = 0xd7, ROW = 0x208, DIMENSIONS = 0x200, DEFCOLWIDTH = 0x55;
const BLANK = 0x201, MULBLANK = 0xbe, NUMBER = 0x203, LABELSST = 0xfd, RK = 0x27e, MULRK = 0xbd;
const FORMULA = 0x06, BOOLERR = 0x205, LABEL = 0x204, RSTRING = 0xd6;
const FOLLOW = new Set([0x207 /* STRING */, 0x4bc /* SHRFMLA */, 0x221 /* ARRAY */, 0x236 /* TABLE */]);
const CELL = new Set([BLANK, MULBLANK, NUMBER, LABELSST, RK, MULRK, FORMULA, BOOLERR, LABEL, RSTRING]);
const MAX = 8224;

type Rec = { t: number; d: Uint8Array };

const u16 = (d: Uint8Array, o: number) => d[o] | (d[o + 1] << 8);
const u32 = (d: Uint8Array, o: number) => (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16)) + d[o + 3] * 0x1000000;
const w16 = (d: Uint8Array, o: number, v: number) => { d[o] = v & 0xff; d[o + 1] = (v >>> 8) & 0xff; };
const w32 = (d: Uint8Array, o: number, v: number) => { d[o] = v & 0xff; d[o + 1] = (v >>> 8) & 0xff; d[o + 2] = (v >>> 16) & 0xff; d[o + 3] = (v >>> 24) & 0xff; };

function records(s: Uint8Array): Rec[] {
  const out: Rec[] = [];
  for (let p = 0; p + 4 <= s.length;) {
    const t = u16(s, p), l = u16(s, p + 2);
    if (p + 4 + l > s.length) throw Error('엑셀 양식 파일이 손상되었습니다.');
    out.push({ t, d: s.slice(p + 4, p + 4 + l) }); p += 4 + l;
  }
  return out;
}

// ---------- 공유 문자열(SST) ----------
type Str = { text: string; runs: Uint8Array | null; ext: Uint8Array | null };

/** SST + 뒤따르는 CONTINUE 조각에서 문자열을 읽는다(조각 경계에서 인코딩이 바뀌는 경우 포함). */
function readSst(chunks: Uint8Array[]): { total: number; strs: Str[] } {
  let ci = 0, p = 8;
  const total = u32(chunks[0], 0), count = u32(chunks[0], 4), strs: Str[] = [];
  const need = () => { while (ci < chunks.length && p >= chunks[ci].length) { ci++; p = 0; } if (ci >= chunks.length) throw Error('SST'); };
  const bytes = (n: number) => { const out = new Uint8Array(n); let k = 0; while (k < n) { need(); const take = Math.min(n - k, chunks[ci].length - p); out.set(chunks[ci].subarray(p, p + take), k); k += take; p += take; } return out; };
  for (let i = 0; i < count; i++) {
    need();
    const head = bytes(3), cch = u16(head, 0); let flags = head[2];
    const rich = flags & 8, ext = flags & 4;
    const cRun = rich ? u16(bytes(2), 0) : 0, cbExt = ext ? u32(bytes(4), 0) : 0;
    let text = '', left = cch;
    while (left > 0) {
      if (p >= chunks[ci].length) { ci++; p = 0; flags = (flags & ~1) | (chunks[ci][0] & 1); p = 1; }
      const wide = flags & 1, avail = Math.floor((chunks[ci].length - p) / (wide ? 2 : 1)), n = Math.min(left, avail);
      for (let k = 0; k < n; k++) text += String.fromCharCode(wide ? u16(chunks[ci], p + k * 2) : chunks[ci][p + k]);
      p += n * (wide ? 2 : 1); left -= n;
    }
    strs.push({ text, runs: rich ? bytes(cRun * 4) : null, ext: ext ? bytes(cbExt) : null });
  }
  return { total, strs };
}

/** 문자열 하나를 BIFF8 XLUnicodeRichExtendedString으로. 엑셀처럼 ASCII 범위면 1바이트, 아니면 2바이트. */
function encodeStr(s: Str): Uint8Array {
  const wide = [...s.text].some(ch => ch.charCodeAt(0) > 0xff);
  const n = s.text.length, head = 3 + (s.runs ? 2 : 0) + (s.ext ? 4 : 0);
  const out = new Uint8Array(head + n * (wide ? 2 : 1) + (s.runs?.length || 0) + (s.ext?.length || 0));
  w16(out, 0, n); out[2] = (wide ? 1 : 0) | (s.ext ? 4 : 0) | (s.runs ? 8 : 0);
  let p = 3;
  if (s.runs) { w16(out, p, s.runs.length / 4); p += 2; }
  if (s.ext) { w32(out, p, s.ext.length); p += 4; }
  for (let i = 0; i < n; i++) { if (wide) { w16(out, p, s.text.charCodeAt(i)); p += 2; } else out[p++] = s.text.charCodeAt(i); }
  if (s.runs) { out.set(s.runs, p); p += s.runs.length; }
  if (s.ext) out.set(s.ext, p);
  return out;
}

/** SST를 레코드로 나눈다(문자열은 쪼개지 않고, 안 들어가면 다음 CONTINUE에서 시작). 각 문자열의 (레코드 번호, 데이터 안 위치)도 돌려준다. */
function writeSst(total: number, strs: Str[]): { recs: Rec[]; at: [number, number][] } {
  const parts: number[][] = [], at: [number, number][] = [];
  let cur: number[] = [], head = new Uint8Array(8); w32(head, 0, total); w32(head, 4, strs.length); cur.push(...head);
  for (const s of strs) {
    const b = encodeStr(s);
    if (b.length > MAX - 8) throw Error('엑셀 칸 하나의 글자가 너무 깁니다.');
    if (cur.length + b.length > MAX) { parts.push(cur); cur = []; }
    at.push([parts.length, cur.length]); for (const x of b) cur.push(x);
  }
  parts.push(cur);
  return { recs: parts.map((p, i) => ({ t: i ? CONTINUE : SST, d: Uint8Array.from(p) })), at };
}

// ---------- 시트 셀 표 ----------
type Cell = { c: number; recs: Rec[]; blankXf?: number };

function explode(r: Rec): { row: number; cells: Cell[] } {
  const row = u16(r.d, 0);
  if (r.t === MULBLANK) {
    const first = u16(r.d, 2), last = u16(r.d, r.d.length - 2), cells: Cell[] = [];
    for (let c = first; c <= last; c++) cells.push({ c, recs: [], blankXf: u16(r.d, 4 + (c - first) * 2) });
    return { row, cells };
  }
  if (r.t === MULRK) {
    const first = u16(r.d, 2), last = u16(r.d, r.d.length - 2), cells: Cell[] = [];
    for (let c = first; c <= last; c++) { const d = new Uint8Array(10); w16(d, 0, row); w16(d, 2, c); d.set(r.d.subarray(4 + (c - first) * 6, 10 + (c - first) * 6), 4); cells.push({ c, recs: [{ t: RK, d }] }); }
    return { row, cells };
  }
  if (r.t === BLANK) return { row, cells: [{ c: u16(r.d, 2), recs: [], blankXf: u16(r.d, 4) }] };
  return { row, cells: [{ c: u16(r.d, 2), recs: [r] }] };
}
const xfOf = (cell: Cell) => cell.blankXf ?? u16(cell.recs[0].d, 4);

/** 한 행의 셀을 엑셀처럼 다시 쓴다(연속된 빈 칸은 MULBLANK, 하나면 BLANK). */
function rowRecords(row: number, cells: Cell[]): Rec[] {
  const out: Rec[] = [];
  for (let i = 0; i < cells.length;) {
    if (cells[i].blankXf === undefined) { out.push(...cells[i].recs); i++; continue; }
    let j = i; while (j + 1 < cells.length && cells[j + 1].blankXf !== undefined && cells[j + 1].c === cells[j].c + 1) j++;
    if (j === i) { const d = new Uint8Array(6); w16(d, 0, row); w16(d, 2, cells[i].c); w16(d, 4, cells[i].blankXf!); out.push({ t: BLANK, d }); }
    else { const d = new Uint8Array(6 + (j - i + 1) * 2); w16(d, 0, row); w16(d, 2, cells[i].c); for (let k = i; k <= j; k++) w16(d, 4 + (k - i) * 2, cells[k].blankXf!); w16(d, d.length - 2, cells[j].c); out.push({ t: MULBLANK, d }); }
    i = j + 1;
  }
  return out;
}

type Sheet = { before: Rec[]; rows: Map<number, Rec>; cells: Map<number, Cell[]>; after: Rec[] };

function readSheet(recs: Rec[]): Sheet {
  const first = recs.findIndex(r => r.t === ROW || CELL.has(r.t));
  if (first < 0) return { before: recs, rows: new Map(), cells: new Map(), after: [] };
  let last = first;
  for (let i = first; i < recs.length; i++) if (recs[i].t === ROW || recs[i].t === DBCELL || CELL.has(recs[i].t) || FOLLOW.has(recs[i].t)) last = i; else break;
  const rows = new Map<number, Rec>(), cells = new Map<number, Cell[]>();
  let prev: Cell | null = null;
  for (let i = first; i <= last; i++) {
    const r = recs[i];
    if (r.t === ROW) { rows.set(u16(r.d, 0), { t: ROW, d: r.d.slice() }); continue; }
    if (r.t === DBCELL) continue;
    if (FOLLOW.has(r.t)) { if (!prev) throw Error('엑셀 양식 파일 구조를 읽지 못했습니다.'); prev.recs.push(r); continue; }
    const { row, cells: list } = explode(r);
    const arr = cells.get(row) || []; arr.push(...list); cells.set(row, arr); prev = list[list.length - 1];
  }
  for (const arr of cells.values()) arr.sort((a, b) => a.c - b.c);
  return { before: recs.slice(0, first), rows, cells, after: recs.slice(last + 1) };
}

/** 행 블록(32행) + DBCELL. DBCELL 안의 상대 위치도 여기서 채운다. */
function writeCells(sh: Sheet): { recs: Rec[]; dbcells: number[] } {
  const rowNums = [...new Set([...sh.rows.keys(), ...sh.cells.keys()])].sort((a, b) => a - b);
  const blocks = new Map<number, number[]>();
  for (const r of rowNums) { const b = r >> 5; blocks.set(b, [...(blocks.get(b) || []), r]); }
  const out: Rec[] = [], dbcells: number[] = [];
  const size = (r: Rec) => 4 + r.d.length;
  for (const rs of blocks.values()) {
    const rowRecs = rs.filter(r => sh.rows.has(r)).map(r => sh.rows.get(r)!);
    const cellRecs = rs.map(r => rowRecords(r, sh.cells.get(r) || []));
    const start = out.length; out.push(...rowRecs);
    // DBCELL: 첫 ROW까지 거리, 각 행 첫 셀 위치(첫 값은 두 번째 ROW 시작 기준, 다음부터는 앞 행 첫 셀 기준)
    const offs: number[] = [];
    let pos = rowRecs.reduce((n, r) => n + size(r), 0), ref = rowRecs.length ? size(rowRecs[0]) : 0;
    for (const list of cellRecs) {
      if (list.length) { offs.push(pos - ref); ref = pos; } else offs.push(0);
      for (const r of list) { out.push(r); pos += size(r); }
    }
    const d = new Uint8Array(4 + offs.length * 2); w32(d, 0, pos);
    offs.forEach((o, i) => w16(d, 4 + i * 2, o));
    dbcells.push(out.length); out.push({ t: DBCELL, d });
    void start;
  }
  return { recs: out, dbcells };
}

/** 값 하나를 그 칸의 원래 서식(XF)으로 쓴다. 숫자는 NUMBER, 글자는 LABELSST. */
function putCell(sh: Sheet, cell: XlsCell, sstIndex: (s: string) => number) {
  const arr = sh.cells.get(cell.r) || [];
  const at = arr.findIndex(x => x.c === cell.c), old = at >= 0 ? arr[at] : null;
  const rowRec = sh.rows.get(cell.r);
  const xf = old ? xfOf(old) : rowRec && (u32(rowRec.d, 12) & 0x80) ? (u32(rowRec.d, 12) >>> 16) & 0xfff : 15;
  let rec: Rec;
  if (typeof cell.v === 'number') { const d = new Uint8Array(14); w16(d, 0, cell.r); w16(d, 2, cell.c); w16(d, 4, xf); new DataView(d.buffer).setFloat64(6, cell.v, true); rec = { t: NUMBER, d }; }
  else { const d = new Uint8Array(10); w16(d, 0, cell.r); w16(d, 2, cell.c); w16(d, 4, xf); w32(d, 6, sstIndex(cell.v)); rec = { t: LABELSST, d }; }
  const next: Cell = { c: cell.c, recs: [rec] };
  if (at >= 0) arr[at] = next; else { arr.push(next); arr.sort((a, b) => a.c - b.c); }
  sh.cells.set(cell.r, arr);
  if (!rowRec) {
    // 양식에 없는 행: 바로 위 행의 ROW 레코드를 본떠 만든다.
    const near = [...sh.rows.keys()].filter(r => r < cell.r).sort((a, b) => b - a)[0];
    const base = near !== undefined ? sh.rows.get(near)!.d.slice() : (() => { const d = new Uint8Array(16); w16(d, 6, 0x00ff); w32(d, 12, 0x000f0100); return d; })();
    w16(base, 0, cell.r); sh.rows.set(cell.r, { t: ROW, d: base });
  }
  const row = sh.rows.get(cell.r)!;
  w16(row.d, 2, arr[0].c); w16(row.d, 4, arr[arr.length - 1].c + 1);
}

// ---------- OLE 복합 문서(Workbook 스트림만 제자리에서 바꾸기) ----------
const FREESECT = 0xffffffff, ENDOFCHAIN = 0xfffffffe, FATSECT = 0xfffffffd;

function cfbWorkbook(file: Uint8Array) {
  const sh = 1 << u16(file, 30), msh = 1 << u16(file, 32), cutoff = u32(file, 56);
  const sec = (n: number) => 512 + n * sh;
  const fatSecs: number[] = [];
  for (let i = 0; i < 109; i++) { const s = u32(file, 76 + i * 4); if (s !== FREESECT) fatSecs.push(s); }
  for (let d = u32(file, 68), k = u32(file, 72); k > 0 && d !== ENDOFCHAIN; k--) {
    for (let i = 0; i < sh / 4 - 1; i++) { const s = u32(file, sec(d) + i * 4); if (s !== FREESECT) fatSecs.push(s); }
    d = u32(file, sec(d) + sh - 4);
  }
  const fat: number[] = [];
  for (const s of fatSecs) for (let i = 0; i < sh / 4; i++) fat.push(u32(file, sec(s) + i * 4));
  const chain = (start: number) => { const out: number[] = []; for (let s = start; s !== ENDOFCHAIN && out.length <= fat.length; s = fat[s]) out.push(s); return out; };
  const dirSecs = chain(u32(file, 48));
  let entry = -1;
  for (const [k, s] of dirSecs.entries()) for (let i = 0; i < sh / 128; i++) {
    const o = sec(s) + i * 128, len = u16(file, o + 64);
    let name = ''; for (let j = 0; j + 2 < len; j += 2) name += String.fromCharCode(u16(file, o + j));
    if (file[o + 66] === 2 && name === 'Workbook') entry = o; void k;
  }
  if (entry < 0) throw Error('엑셀 양식에서 Workbook을 찾지 못했습니다.');
  const size = u32(file, entry + 120), start = u32(file, entry + 116);
  if (size < cutoff) throw Error('엑셀 양식이 너무 작습니다.');
  void msh;
  const secs = chain(start);
  const stream = new Uint8Array(size);
  secs.forEach((s, i) => stream.set(file.subarray(sec(s), sec(s) + Math.min(sh, size - i * sh)), i * sh));
  return { sh, sec, fat, fatSecs, secs, entry, stream };
}

function cfbReplace(file: Uint8Array, data: Uint8Array): Uint8Array {
  const c = cfbWorkbook(file), { sh } = c;
  const fat = c.fat.slice(), fatSecs = c.fatSecs.slice();
  const need = Math.ceil(data.length / sh);
  let total = (file.length - 512) / sh;
  const secs = c.secs.slice(0, need);
  for (const s of c.secs.slice(need)) fat[s] = FREESECT;
  const alloc = () => {
    let s = fat.findIndex((v, i) => v === FREESECT && i < total);
    if (s < 0) { s = total++; }
    while (fat.length <= s) fat.push(FREESECT);
    return s;
  };
  while (secs.length < need) { const s = alloc(); fat[s] = ENDOFCHAIN; secs.push(s); }
  // FAT 칸이 모자라면 FAT 섹터를 더한다(헤더 DIFAT 109칸 안에서만).
  while (fat.length > fatSecs.length * (sh / 4) || total > fatSecs.length * (sh / 4)) {
    const s = total++; while (fat.length <= s) fat.push(FREESECT); fat[s] = FATSECT; fatSecs.push(s);
    if (fatSecs.length > 109) throw Error('엑셀 파일이 너무 큽니다.');
  }
  secs.forEach((s, i) => { fat[s] = i + 1 < secs.length ? secs[i + 1] : ENDOFCHAIN; });
  const out = new Uint8Array(512 + total * sh);
  out.set(file.subarray(0, Math.min(file.length, out.length)));
  secs.forEach((s, i) => { const o = 512 + s * sh; out.fill(0, o, o + sh); out.set(data.subarray(i * sh, Math.min(data.length, (i + 1) * sh)), o); });
  const padded = fatSecs.length * (sh / 4); while (fat.length < padded) fat.push(FREESECT);
  fatSecs.forEach((s, k) => { for (let i = 0; i < sh / 4; i++) w32(out, 512 + s * sh + i * 4, fat[k * (sh / 4) + i]); });
  w32(out, 44, fatSecs.length);
  for (let i = 0; i < 109; i++) w32(out, 76 + i * 4, i < fatSecs.length ? fatSecs[i] : FREESECT);
  w32(out, c.entry + 116, secs[0]); w32(out, c.entry + 120, data.length); w32(out, c.entry + 124, 0);
  return out;
}

// ---------- 전체 ----------
/**
 * 양식(.xls 파일 바이트)의 sheet번째 시트에 cells 값을 써서 새 .xls 바이트를 돌려준다.
 * 각 칸은 양식에 있던 서식을 그대로 쓴다(날짜 칸이면 날짜 표시 등).
 */
export function fillXlsTemplate(file: Uint8Array, sheet: number, cells: XlsCell[]): Uint8Array {
  const wb = cfbWorkbook(file), recs = records(wb.stream);
  // 하위 스트림(전역, 시트들)으로 나눈다.
  const subs: Rec[][] = []; let cur: Rec[] = [], depth = 0;
  for (const r of recs) {
    if (r.t === BOF) depth++;
    cur.push(r);
    if (r.t === EOF && --depth === 0) { subs.push(cur); cur = []; }
  }
  if (cur.length) subs.push(cur);
  const [globals, ...sheets] = subs;
  if (sheet < 0 || sheet >= sheets.length) throw Error('엑셀 양식에 시트가 없습니다.');

  // SST
  const si = globals.findIndex(r => r.t === SST);
  if (si < 0) throw Error('엑셀 양식에 SST가 없습니다.');
  let sj = si + 1; while (sj < globals.length && globals[sj].t === CONTINUE) sj++;
  const sst = readSst(globals.slice(si, sj).map(r => r.d));
  const lookup = new Map<string, number>();
  sst.strs.forEach((s, i) => { if (!s.runs && !s.ext && !lookup.has(s.text)) lookup.set(s.text, i); });
  const sstIndex = (text: string) => { let i = lookup.get(text); if (i === undefined) { i = sst.strs.length; sst.strs.push({ text, runs: null, ext: null }); lookup.set(text, i); } return i; };

  const parsed = sheets.map(readSheet);
  for (const cell of cells) {
    if (!Number.isInteger(cell.r) || !Number.isInteger(cell.c) || cell.r < 0 || cell.r > 65535 || cell.c < 0 || cell.c > 255) throw Error('엑셀 칸 위치를 확인하세요.');
    if (typeof cell.v === 'number' && !Number.isFinite(cell.v)) throw Error('숫자를 확인하세요.');
    putCell(parsed[sheet], cell, sstIndex);
  }
  // SST 전체 참조 수
  let refs = 0;
  for (const sh of parsed) for (const arr of sh.cells.values()) for (const c of arr) for (const r of c.recs) if (r.t === LABELSST) refs++;
  const sstOut = writeSst(cells.length ? refs : sst.total, sst.strs);

  // DIMENSIONS(고친 시트만)
  {
    const sh = parsed[sheet], dim = sh.before.find(r => r.t === DIMENSIONS);
    const rowsUsed = [...sh.cells.entries()].filter(([, a]) => a.length).map(([r]) => r);
    if (dim && rowsUsed.length && cells.length) {
      const cols = [...sh.cells.values()].flat().map(c => c.c);
      w32(dim.d, 0, Math.min(u32(dim.d, 0), ...rowsUsed)); w32(dim.d, 4, Math.max(u32(dim.d, 4), Math.max(...rowsUsed) + 1));
      w16(dim.d, 8, Math.min(u16(dim.d, 8), ...cols)); w16(dim.d, 10, Math.max(u16(dim.d, 10), Math.max(...cols) + 1));
    }
  }

  // 전역 레코드 새로 묶기(SST·EXTSST 자리 교체)
  const ei = globals.findIndex(r => r.t === EXTSST);
  const dsst = Math.max(8, Math.ceil(sst.strs.length / 128)), buckets = Math.ceil(sst.strs.length / dsst);
  const ext: Rec = { t: EXTSST, d: new Uint8Array(2 + buckets * 8) }; w16(ext.d, 0, dsst);
  const g: Rec[] = [];
  globals.forEach((r, i) => {
    if (i === si) g.push(...sstOut.recs);
    else if (i > si && i < sj) { /* 옛 CONTINUE */ }
    else if (i === ei) g.push(ext);
    else g.push(r);
  });
  if (ei < 0) g.splice(g.indexOf(sstOut.recs[sstOut.recs.length - 1]) + 1, 0, ext);

  // 시트 다시 묶기
  const sheetRecs = parsed.map(sh => { const cellsOut = writeCells(sh); return { sh, list: [...sh.before, ...cellsOut.recs, ...sh.after], cellsOut, offset: sh.before.length }; });

  // INDEX 크기를 먼저 맞춘다(행 블록 수가 늘면 INDEX도 커짐). 값은 위치 계산 뒤에 채운다.
  for (const s of sheetRecs) { const idx = s.sh.before.find(r => r.t === INDEX); if (idx) { const d = new Uint8Array(16 + s.cellsOut.dbcells.length * 4); d.set(idx.d.subarray(0, 16)); idx.d = d; } }
  // 위치 계산
  const size = (r: Rec) => 4 + r.d.length;
  const pos = new Map<Rec, number>(); let p = 0;
  for (const r of g) { pos.set(r, p); p += size(r); }
  const bofPos: number[] = [];
  for (const s of sheetRecs) { bofPos.push(p); for (const r of s.list) { pos.set(r, p); p += size(r); } }
  // BOUNDSHEET
  let k = 0; for (const r of g) if (r.t === BOUNDSHEET) w32(r.d, 0, bofPos[k++]);
  // EXTSST
  for (let b = 0; b < buckets; b++) {
    const [ri, off] = sstOut.at[b * dsst], rec = sstOut.recs[ri];
    w32(ext.d, 2 + b * 8, pos.get(rec)! + 4 + off); w16(ext.d, 6 + b * 8, 4 + off); w16(ext.d, 8 + b * 8, 0);
  }
  // INDEX: 첫 행·마지막 행+1, DEFCOLWIDTH 위치, DBCELL 위치들
  for (const s of sheetRecs) {
    const idx = s.sh.before.find(r => r.t === INDEX); if (!idx) continue;
    const dbs = s.cellsOut.dbcells.map(i => pos.get(s.cellsOut.recs[i])!);
    const rowNums = [...new Set([...s.sh.rows.keys(), ...s.sh.cells.keys()])];
    const d = idx.d;
    if (rowNums.length) { w32(d, 4, Math.min(...rowNums)); w32(d, 8, Math.max(...rowNums) + 1); }
    const dcw = s.list.find(r => r.t === DEFCOLWIDTH); w32(d, 12, dcw ? pos.get(dcw)! : u32(idx.d, 12));
    dbs.forEach((v, i) => w32(d, 16 + i * 4, v));
  }
  return cfbReplace(file, serialize([...g, ...sheetRecs.flatMap(s => s.list)]));
}

function serialize(recs: Rec[]): Uint8Array {
  const out = new Uint8Array(recs.reduce((n, r) => n + 4 + r.d.length, 0)); let p = 0;
  for (const r of recs) { w16(out, p, r.t); w16(out, p + 2, r.d.length); out.set(r.d, p + 4); p += 4 + r.d.length; }
  return out;
}

/** 테스트용: Workbook 스트림 꺼내기. */
export function xlsWorkbookStream(file: Uint8Array) { return cfbWorkbook(file).stream; }
