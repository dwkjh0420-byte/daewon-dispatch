/* Browser-only XLSX export shared by the Next.js portal and the local prototype. */
(() => {
"use strict";
// Excel stores local wall time as a floating-point number of days since 1899-12-30.
function pickupSerial(row) {
  const raw = row.pickupAt.trim();
  if (!raw) return null;
  const instant = /(?:Z|[+-]\d\d:?\d\d)$/i.test(raw) ? raw : raw.replace(" ", "T") + (raw.length === 10 ? "T00:00:00" : "") + "+09:00";
  const stamp = Date.parse(instant);
  return Number.isFinite(stamp) ? (stamp + 9 * 3600000) / 86400000 + 25569 : null;
}

function profit(row) {
  return typeof row.bill === "number" && typeof row.pay === "number" ? row.bill - row.pay : null;
}

const fields = [
  { name: "상차일시", aliases: ["상차예정일시", "상차일자및시간"], value: pickupSerial, format: "yyyy-mm-dd hh:mm", width: 20 },
  { name: "상차지", aliases: ["상차주소", "상차지주소", "출발지", "상차장소"], value: r => r.origin, width: 28 },
  { name: "하차지", aliases: ["하차주소", "하차지주소", "도착지", "착지", "하차장소"], value: r => r.destination, width: 28 },
  { name: "톤수", aliases: ["차량톤수", "요청톤수", "톤급", "중량"], value: r => r.tonnage },
  { name: "화물정보", aliases: ["화물명", "품목", "품명", "화물내용", "화물"], value: r => r.cargo, width: 26 },
  { name: "특이사항", aliases: ["특기사항", "비고", "요청사항", "메모", "전달사항"], value: r => r.notes, width: 30 },
  { name: "배차상태", aliases: ["상태", "진행상태"], value: r => r.status },
  { name: "차량번호", aliases: ["차번", "차량넘버", "차량번호판"], value: r => r.vehicle, width: 17 },
  { name: "기사명", aliases: ["기사이름", "기사", "차주명", "차주", "성명"], value: r => r.driver },
  { name: "기사연락처", aliases: ["연락처", "핸드폰", "휴대폰", "전화번호", "기사전화번호", "차주연락처"], value: r => r.phone, width: 18 },
  { name: "고객사", aliases: ["고객사명", "거래처", "거래처명", "화주명", "화주", "업체명"], value: r => r.companyName || r.companyId, width: 20 },
  { name: "청구운임", aliases: ["화주운임", "청구금액", "청구액", "매출", "매출액"], value: r => r.bill ?? null, format: "#,##0" },
  { name: "지급운임", aliases: ["기사운임", "차주운임", "지급금액", "지급액", "매입", "매입액"], value: r => r.pay ?? null, format: "#,##0" },
  { name: "수익금", aliases: ["수익", "이익", "이익금", "마진"], value: profit, format: "#,##0" },
  { name: "수익률", aliases: ["이익률", "마진율"], value: r => { const amount = profit(r); return amount !== null && r.bill ? amount / r.bill : null; }, format: "0.0%" },
  { name: "상차일자", aliases: ["일자", "상차일", "운송일", "운송일자", "배차일자", "날짜", "배차일"], value: r => { const n = pickupSerial(r); return n === null ? null : Math.floor(n); }, format: "yyyy-mm-dd", width: 14 },
  { name: "상차시간", aliases: ["입차시간", "상차시각"], value: r => { const n = pickupSerial(r); return n === null ? null : n % 1; }, format: "hh:mm" },
  { name: "파레트 수", aliases: ["파렛트수", "파레트수", "파렛트갯수", "파레트갯수"], value: r => r.palletCount || null, width: 13 },
  { name: "하차시간", aliases: ["도착시간", "하차예정시간"], value: r => r.arrivalMode === "date" ? r.arrivalDate + " " + r.arrivalTime + "착" : r.arrivalMode === "next" ? "내일 " + r.arrivalTime + "착" : r.arrivalMode === "same" ? "당일 " + r.arrivalTime + "착" : "당착", width: 20 },
  { name: "상차업체명", aliases: ["상차업체", "상차처", "상차처명", "출발지업체"], value: r => r.originName || "", width: 20 },
  { name: "하차업체명", aliases: ["하차업체", "하차처", "하차처명", "착지업체", "도착지업체"], value: r => r.destinationName || "", width: 20 },
  { name: "하차특이사항", aliases: ["하차특기사항", "하차메모", "하차요청사항", "하차비고"], value: r => r.destinationNote || "", width: 30 },
  { name: "접수번호", aliases: ["오더번호", "운송번호", "배차번호"], value: r => r.id, width: 38 },
];

const normalize = s => s.replace(/[\s()\[\]·_\-/:]/g, "").toLowerCase();
const matching = header => fields.find(f => [f.name, ...f.aliases].some(alias => normalize(alias) === normalize(header)));
const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const relNS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const pkgNS = "http://schemas.openxmlformats.org/package/2006/relationships";
const xmlHeader = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const xml = value => String(value ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&apos;"}[c]));
const formatIds = {"yyyy-mm-dd hh:mm":1,"yyyy-mm-dd":2,"hh:mm":3,"#,##0":4,"0.0%":5};
function colName(index) {
  let s = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s;
  return s;
}
function excelCell(value, address, format) {
  if (value == null || value === "") return "";
  if (typeof value === "number" && Number.isFinite(value)) return '<c r="' + address + '" s="' + (formatIds[format] || 0) + '"><v>' + value + '</v></c>';
  // Explicit inline strings keep phone prefixes and leading =, + or @ as literal text.
  return '<c r="' + address + '" t="inlineStr"><is><t xml:space="preserve">' + xml(value) + '</t></is></c>';
}
function makeFile(rows, cols, name) {
  const zip = new window.JSZip();
  zip.file("[Content_Types].xml", xmlHeader + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>');
  const relationships = (parts) => xmlHeader + '<Relationships xmlns="' + pkgNS + '">' + parts.map(([type, target], i) => '<Relationship Id="rId' + (i + 1) + '" Type="' + relNS + '/' + type + '" Target="' + target + '"/>').join("") + '</Relationships>';
  zip.file("_rels/.rels", relationships([["officeDocument","xl/workbook.xml"]]));
  zip.file("xl/workbook.xml", xmlHeader + '<workbook xmlns="' + ns + '" xmlns:r="' + relNS + '"><sheets><sheet name="' + xml(name) + '" sheetId="1" r:id="rId1"/></sheets></workbook>');
  zip.file("xl/_rels/workbook.xml.rels", relationships([["worksheet","worksheets/sheet1.xml"],["styles","styles.xml"]]));
  const formats = Object.keys(formatIds);
  const numFmt = formats.map((v, i) => '<numFmt numFmtId="' + (164 + i) + '" formatCode="' + xml(v) + '"/>').join("");
  const xf = [0, ...formats.map((_, i) => 164 + i)].map(id => '<xf numFmtId="' + id + '" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>').join("");
  zip.file("xl/styles.xml", xmlHeader + '<styleSheet xmlns="' + ns + '"><numFmts count="' + formats.length + '">' + numFmt + '</numFmts><fonts count="1"><font><sz val="11"/><name val="맑은 고딕"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="6">' + xf + '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>');
  const range = "A1:" + colName(cols.length - 1) + (rows.length + 1);
  const widths = cols.map((c, i) => '<col min="' + (i+1) + '" max="' + (i+1) + '" width="' + (c.field?.width || 15) + '" customWidth="1"/>').join("");
  const letters = cols.map((_,i) => colName(i));
  const rowXml = (row, i) => '<row r="' + (i+1) + '">' + cols.map((c, j) => excelCell(i === 0 ? c.header : c.field?.value(row), letters[j] + (i + 1), c.field?.format)).join("") + '</row>';
  zip.file("xl/worksheets/sheet1.xml", xmlHeader + '<worksheet xmlns="' + ns + '"><dimension ref="' + range + '"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>' + widths + '</cols><sheetData>' + rowXml(null, 0) + rows.map((row,i) => rowXml(row, i+1)).join("") + '</sheetData><autoFilter ref="' + range + '"/></worksheet>');
  return zip;
}
const localTags = (node, tag) => [...node.getElementsByTagNameNS("*", tag)];
async function readHeaders(buffer, maxRows=50) {
  const zip = await window.JSZip.loadAsync(buffer);
  async function readXml(path, optional = false) {
    const entry = zip.file(path);
    if (!entry && optional) return null;
    if (!entry) throw Error("엑셀 구성 파일을 확인할 수 없습니다.");
    const doc = new DOMParser().parseFromString(await entry.async("string"), "application/xml");
    if (doc.getElementsByTagName("parsererror").length) throw Error("시트 형식을 읽을 수 없습니다.");
    return doc;
  }
  const [workbook, rels, stringsXml] = await Promise.all([readXml("xl/workbook.xml"), readXml("xl/_rels/workbook.xml.rels"), readXml("xl/sharedStrings.xml", true)]);
  const shared = stringsXml ? localTags(stringsXml, "si").map(si => localTags(si, "t").map(t => t.textContent).join("")) : [];
  const paths = new Map(localTags(rels, "Relationship").filter(r => r.getAttribute("Type")?.endsWith("/worksheet") && r.getAttribute("TargetMode") !== "External").map(r => [r.getAttribute("Id"), r.getAttribute("Target")]));
  const result = new Map();
  for (const sheet of localTags(workbook, "sheet")) {
    const target = paths.get(sheet.getAttributeNS(relNS, "id") || sheet.getAttribute("r:id"));
    if (!target) continue;
    const parts = (target.startsWith("/") ? target.slice(1) : "xl/" + target).split("/");
    const resolved = [];
    for (const part of parts) { if (part === "..") resolved.pop(); else if (part && part !== ".") resolved.push(part); }
    const doc = await readXml(resolved.join("/"));
    const rows = [];
    for (const [idx, r] of localTags(doc, "row").entries()) {
      const rnum = Number(r.getAttribute("r") || idx + 1);
      if (rnum > maxRows) { if(maxRows>50)throw Error('견적표는 4,000행 이내로 업로드하세요.');break; }
      if (rnum < 1) continue;
      const values = [];
      for (const [j, c] of localTags(r, "c").entries()) {
        const letters = (c.getAttribute("r") || "").match(/^[A-Z]+/i)?.[0]?.toUpperCase();
        const col = letters ? [...letters].reduce((n,l) => n*26 + l.charCodeAt(0)-64, 0)-1 : j;
        if (col < 0 || col >= 256) continue;
        const raw = localTags(c, "v")[0]?.textContent || "";
        const type = c.getAttribute("t");
        const str = type === "s" ? shared[Number(raw)] : type === "inlineStr" ? localTags(c,"t").map(t => t.textContent).join("") : raw;
        if (str?.trim()) values[col] = str.trim();
      }
      while (rows.length < rnum - 1) rows.push([]);
      rows[rnum - 1] = Array.from(values, v => v || "");
    }
    result.set(sheet.getAttribute("name"), rows);
  }
  if (!result.size) throw Error("사용할 시트를 찾을 수 없습니다.");
  return result;
}
function element(tag, label) {
  const e = document.createElement(tag);
  if (label !== undefined) e.textContent = label;
  return e;
}

// Read headers in the user's browser. The exported workbook only contains portal data.
function selectLedgerColumns() {
  return new Promise((resolve) => {
    const dialog = element("dialog");
    dialog.setAttribute("aria-label", "배차일보 열 연결");
    dialog.style.cssText = "margin:auto;padding:24px;border:1px solid #c9d5df;border-radius:14px;width:min(620px,94vw);max-height:85dvh;color:#152c40;background:white;box-shadow:0 24px 78px #1233;";
    const heading = element("h2", "배차일보 열 연결");
    heading.style.cssText = "font-size:22px;font-weight:750;margin:0 0 8px";
    const info = element("p", "기존 배차일보를 선택하면 제목과 열 순서를 읽어 새 엑셀 파일에 적용합니다.");
    const file = element("input");
    file.type = "file";
    file.accept = ".xlsx,.xlsm";
    file.setAttribute("aria-label", "기존 배차일보 파일");
    file.style.cssText = "display:block;margin:16px 0;max-width:100%";
    const settings = element("div");
    const message = element("p");
    message.setAttribute("role", "status");
    const actions = element("div");
    actions.style.cssText = "display:flex;justify-content:flex-end;gap:8px;margin-top:16px";
    const cancel = element("button", "취소"), save = element("button", "엑셀 다운로드");
    for (const b of [cancel, save]) b.style.cssText = "border:1px solid #cbd5e1;padding:8px 15px;border-radius:6px;cursor:pointer";
    save.style.background = "#143a57"; save.style.color = "white"; save.disabled = true;
    let columns = [];
    const close = result => { dialog.close(); dialog.remove(); resolve(result); };
    cancel.onclick = () => close(null);
    dialog.oncancel = e => { e.preventDefault(); close(null); };
    save.onclick = () => { if (columns.some(c => c.field)) close(columns); };
    function render(book) {
      settings.replaceChildren();
      const sheets = element("select"), row = element("input");
      row.type = "number"; row.min = "1"; row.max = "50";
      sheets.setAttribute("aria-label", "시트"); row.setAttribute("aria-label", "제목행");
      row.style.width = "70px";
      for (const s of book.keys()) sheets.add(new Option(s, s));
      const grid = element("div"); grid.style.cssText = "overflow:auto;max-height:38dvh;margin:12px 0;border-top:1px solid #cbd5e1";
      settings.append("시트 ", sheets, "　제목행 ", row, grid);
      let headerRows = [];
      function update() {
        const valid = columns.some(c => c.field);
        save.disabled = !valid; save.style.opacity = valid ? "1" : ".55";
        message.textContent = valid ? "사용할 열을 확인하고 다운로드하세요." : "연결할 열을 한 개 이상 선택하세요.";
      }
      function showRow() {
        columns = (headerRows[Number(row.value) - 1] || []).map(header => ({ header, field: matching(header) }));
        grid.replaceChildren();
        columns.forEach((col, index) => {
          const item = element("label"); item.style.cssText = "display:grid;grid-template-columns:1fr 1fr;align-items:center;gap:6px;padding:5px;border-bottom:1px solid #e2e8f0";
          const picker = element("select");
          picker.style.cssText = "border:1px solid #cbd5e1;background:white;border-radius:4px;padding:4px;color:#142e44";
          picker.add(new Option("비워두기", ""));
          fields.forEach(f => picker.add(new Option(f.name, f.name)));
          picker.value = col.field?.name || "";
          picker.onchange = () => { col.field = fields.find(f => f.name === picker.value); update(); };
          item.append(element("span", colName(index) + " · " + (col.header || "(제목 없음)")), picker); grid.append(item);
        });
        update();
      }
      const score = h => h.reduce((sum, title) => sum + Number(!!matching(title)), 0);
      let best = -1;
      const bySheet = new Map();
      for (const sheet of book.keys()) {
        const rows = book.get(sheet);
        const bestRow = rows.length ? rows.reduce((at, h, i) => score(h) > score(rows[at]) ? i : at, 0) : 0;
        bySheet.set(sheet, { rows, bestRow });
        const value = score(rows[bestRow] || []); if (value > best) { best = value; sheets.value = sheet; }
      }
      function showSheet() {
        const current = bySheet.get(sheets.value);
        headerRows = current?.rows || []; row.value = String((current?.bestRow ?? 0) + 1); row.max = String(headerRows.length);
        showRow();
      }
      sheets.onchange = showSheet; row.oninput = showRow; showSheet();
    }
    file.onchange = async () => {
      const selected = file.files?.[0]; columns = []; settings.replaceChildren(); save.disabled = true;
      if (!selected) return;
      try {
        message.textContent = "시트와 제목행을 확인하는 중입니다.";
        const bytes = await selected.arrayBuffer();
        if (file.files?.[0] !== selected) return;
        const book = await readHeaders(bytes);
        if (file.files?.[0] === selected && dialog.isConnected) render(book);
      } catch { message.textContent = "파일을 열 수 없습니다. 암호를 해제한 엑셀 파일을 선택하세요."; }
    };
    actions.append(cancel, save); dialog.append(heading, info, file, settings, message, actions);
    document.body.append(dialog); dialog.showModal();
  });
}

async function exportOrders(rows, mode, label) {
  if (!window.JSZip) throw Error("엑셀 모듈을 불러오지 못했습니다.");
  if (!["customer","admin","ledger"].includes(mode)) throw Error("내보내기 유형을 확인하세요.");
  const columns = mode === "ledger" ? await selectLedgerColumns() : (mode === "customer" ? fields.slice(0, 10).concat(rows.some(r => typeof r.bill === "number") ? fields.filter(f => f.name === "청구운임") : []) : fields.slice(0, 15)).concat(fields.filter(f => ["상차업체명","하차업체명","하차시간","하차특이사항","파레트 수"].includes(f.name))).map(field => ({header: field.name,field}));
  if (!columns) return;
  const sheet = mode === "ledger" ? "배차일보연동" : "운송내역";
  const blob = await makeFile(rows, columns, sheet).generateAsync({type:"blob",compression:"DEFLATE",mimeType:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"});
  const date = new Date(Date.now() + 9*3600000).toISOString().slice(0,10);
  const a = document.createElement("a");
  const url = URL.createObjectURL(blob);
  a.href = url; a.download = "대원물류_" + sheet + "_" + (typeof label === "string" && /^[0-9가-힣_.-]{1,40}$/.test(label) ? label : date) + ".xlsx"; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
window.exportOrders = exportOrders;
window.readQuoteWorkbook = async file => {
  if(file.size>5*1024*1024)throw Error('견적표는 5MB 이하로 업로드하세요.');
  return readHeaders(await file.arrayBuffer(),4000);
};
})();

