// 12/17: 배차일보(차도리 양식) 화면: 매입처 고르기 → 팝업에서 N일 후 → .xls 내려받기, 거래처 코드 붙여넣기 미리보기.
import {createRequire} from 'node:module';
import {mkdtempSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'dispatch-report-ui-')),'qa.sqlite');
const {serveDemo}=await import('../scripts/demo-app.mjs');
const {demoLogin,demoRead}=await import('../lib/demo.ts');
let chromium;try{({chromium}=createRequire(import.meta.url)('playwright'));}catch{({chromium}=createRequire(join(dirname(process.execPath),'../node_modules/playwright/package.json'))('playwright'));}
const sandbox={};vm.runInNewContext(readFileSync(new URL('../public/vendor/xlsx.core.min.js',import.meta.url),'utf8')+';this.XLSX=XLSX;',sandbox);
const shots=process.env.SHOTS||'';
const today=new Date(Date.now()+9*3600000).toISOString().slice(0,10);
const browser=await chromium.launch({headless:true,env:{...process.env,LANG:process.env.LANG?.toUpperCase().includes('UTF')?process.env.LANG:'C.UTF-8'},executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe'});
try{
 const ctx=await browser.newContext({viewport:{width:1440,height:900},timezoneId:'Asia/Seoul',acceptDownloads:true});
 await ctx.route('http://localhost:4177/**',async route=>{const req=route.request();const res=await serveDemo(new Request(req.url(),{method:req.method(),headers:await req.allHeaders(),body:req.postDataBuffer()||undefined}));await route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:Buffer.from(await res.arrayBuffer())});});
 const p=await ctx.newPage(),errors=[];p.on('pageerror',e=>errors.push(e.message));
 await p.goto('http://localhost:4177/');await p.locator('[data-demo=admin]').click();
 await p.locator('[data-page=report]').click();
 await p.locator('.report-table').waitFor();
 const done=demoRead(demoLogin('admin','Daewon!2026').accessToken).orders.filter(o=>o.pickupAt.slice(0,10)===today&&o.status==='배차완료');
 assert.equal(await p.locator('.report-table tbody tr').count(),done.length);
 // 두 건 체크 → 24시콜
 await p.locator('[data-rep-pick]').nth(0).check();await p.locator('[data-rep-pick]').nth(1).check();
 assert.equal(await p.locator('[data-rep=quick][data-buyer="파워텔"]').count(),1);
 await p.locator('[data-rep=quick][data-buyer="24시콜"]').click();
 await p.getByText('매입처 24시콜 · 2건 저장했습니다',{exact:false}).waitFor();
 // 한 건은 칸에 직접 입력(코드가 둘인 이름)
 const third=p.locator('.buyer-input').nth(2);await third.fill('한양정밀');await third.press('Enter');
 await p.getByText('매입처 한양정밀',{exact:false}).waitFor();
 assert.equal(await p.locator('.report-table tbody tr').nth(0).locator('.code-chip').last().textContent(),'50416');
 if(shots)await p.screenshot({path:join(shots,'배차일보-화면.png'),fullPage:true});
 // 팝업: 기본 3일 후, 같은 이름 코드 선택
 await p.locator('[data-rep=download]').click();
 const dlg=p.locator('#reportDialog');await dlg.waitFor();
 assert.equal(await dlg.locator('[name=repDays]').inputValue(),'3');
 await dlg.locator('[name=repDays]').fill('2');
 assert.match(await dlg.locator('.rep-example').textContent(),/→ 날짜 칸 \d{4}-\d{2}-\d{2}/);
 await dlg.locator('select[name^="dup:"]').selectOption('10191');
 if(shots)await dlg.screenshot({path:join(shots,'배차일보-팝업.png')});
 const [file]=await Promise.all([p.waitForEvent('download'),dlg.locator('button[type=submit]').click()]);
 assert.match(file.suggestedFilename(),/^배차일보_차도리_\d{8}\.xls$/);
 const path=await file.path();
 if(shots){const {copyFileSync}=await import('node:fs');copyFileSync(path,join(shots,file.suggestedFilename()));}
 const book=sandbox.XLSX.read(new Uint8Array(readFileSync(path)),{type:'array'}),s=book.Sheets.Sheet1;
 assert.equal(s.A7.v,'날짜');
 const plus2=new Date(Date.parse(today+'T00:00:00Z')+2*86400000).toISOString().slice(0,10);
 // 올린 양식 그대로(항목설명 시트 유지), 날짜는 날짜값
 assert.equal(book.SheetNames.join(','),'Sheet1,항목설명');
 assert.equal(s.A8.t,'n');assert.equal(sandbox.XLSX.SSF.format('yyyy-mm-dd',s.A8.v),plus2);
 const codesOut=[8,9,10].map(r=>s['D'+r]?.v).filter(Boolean);
 assert.ok(codesOut.includes('50416'));assert.ok(codesOut.includes('10191'));assert.equal(s.E8,undefined);
 // 고른 코드는 대표로 저장 → 다음에는 묻지 않는다. N일 값도 기억
 await p.locator('[data-rep=download]').click();await dlg.waitFor();
 assert.equal(await dlg.locator('select[name^="dup:"]').count(),0);assert.equal(await dlg.locator('[name=repDays]').inputValue(),'2');
 await dlg.locator('[data-act=dismiss]').first().click();
 // 배차 현황 수정 칸에서도 매입처 직접 입력
 await p.locator('[data-page=orders]').click();
 await p.evaluate(id=>window.__dwOpen(id),done[3].id);await p.locator('#quickOrder [name=buyer]').waitFor();
 await p.locator('#quickOrder [name=buyer]').fill('파워텔');await p.locator('#quickOrder button[type=submit]').click();
 await p.locator('#quickOrder').waitFor({state:'detached'});await p.waitForTimeout(500);
 const edited=demoRead(demoLogin('admin','Daewon!2026').accessToken).orders.find(o=>o.id===done[3].id);
assert.equal(edited.buyer,'파워텔');assert.equal(edited.bill,done[3].bill);assert.equal(edited.version,done[3].version);
 if(shots)await p.screenshot({path:join(shots,'배차현황-매입처칸.png')});
 // 12/18: 배차 현황 목록의 청구·지급 아래 매입처 칸에 바로 입력(Enter 저장), 고객사에는 안 보임
 await p.locator('.grid-wrap').waitFor();
 const cellInput=p.locator('.buyer-inline[data-buyer-order="'+done[2].id+'"]');
 await cellInput.waitFor();await cellInput.fill('원콜');await cellInput.press('Enter');await p.waitForTimeout(700);
 const listed=demoRead(demoLogin('admin','Daewon!2026').accessToken).orders.find(o=>o.id===done[2].id);
 assert.equal(listed.buyer,'원콜');assert.equal(listed.version,done[2].version);
 await p.waitForTimeout(3500);assert.equal(await p.locator('.buyer-inline[data-buyer-order="'+done[2].id+'"]').inputValue(),'원콜');
 assert.equal(await p.locator('.buyer-inline[data-buyer-order="'+done[3].id+'"]').inputValue(),'파워텔');
 // 12/18: 매입처 옆 비고칸(오더 버전 그대로, 차도리 AG 비고로 나감)
 const remark=p.locator('.remark-inline[data-remark-order="'+done[2].id+'"]');await remark.fill('왕복 대기 1시간');await remark.press('Enter');await p.waitForTimeout(700);
 const rm=demoRead(demoLogin('admin','Daewon!2026').accessToken).orders.find(o=>o.id===done[2].id);assert.equal(rm.remark,'왕복 대기 1시간');assert.equal(rm.buyer,'원콜');assert.equal(rm.version,done[2].version);
 const ono=p.locator('.orderno-inline[data-orderno-order="'+done[2].id+'"]');await ono.fill('D-7781');await ono.press('Enter');await p.waitForTimeout(700);
 assert.equal(demoRead(demoLogin('admin','Daewon!2026').accessToken).orders.find(o=>o.id===done[2].id).orderNo,'D-7781');
 const wide=await p.evaluate(()=>{const g=document.querySelector('.grid-wrap');return g.scrollWidth-g.clientWidth;});assert.ok(wide<=1,'가로 스크롤 '+wide);
 if(shots)await p.locator('.grid-wrap').screenshot({path:join(shots,'배차현황-목록-매입처.png')});
 // 12/18: 배차 현황 '더보기 → 배차일보(차도리)'는 파일 선택 없이 내장 양식으로 바로 만든다
 await p.locator('.list-tools summary').click();await p.locator('[data-act=ledger]').click();
 await dlg.waitFor();assert.equal(await p.locator('dialog input[type=file]').count(),0);
 assert.match(await dlg.textContent(),/배차 현황에 보이는 배차완료 \d+건/);
 const [ledger]=await Promise.all([p.waitForEvent('download'),dlg.locator('button[type=submit]').click()]);
 assert.match(ledger.suggestedFilename(),/^배차일보_차도리_\d{8}\.xls$/);
 const lwb=sandbox.XLSX.read(readFileSync(await ledger.path()),{type:'buffer'});
 assert.equal(lwb.SheetNames.join(','),'Sheet1,항목설명');assert.equal(typeof lwb.Sheets.Sheet1.A8?.v,'number');
 assert.ok(Object.keys(lwb.Sheets.Sheet1).some(k=>/^AG\d+$/.test(k)&&lwb.Sheets.Sheet1[k].v==='왕복 대기 1시간'),'AG 비고');
 assert.ok(Object.keys(lwb.Sheets.Sheet1).some(k=>/^AF\d+$/.test(k)&&lwb.Sheets.Sheet1[k].v==='D-7781'),'AF 오더');
 const listedDone=demoRead(demoLogin('admin','Daewon!2026').accessToken).orders.filter(o=>o.pickupAt.slice(0,10)===today&&o.status==='배차완료').length;
 assert.equal(Object.keys(lwb.Sheets.Sheet1).filter(k=>/^A\d+$/.test(k)&&Number(k.slice(1))>=8&&lwb.Sheets.Sheet1[k].v!==undefined&&lwb.Sheets.Sheet1[k].v!=='').length,listedDone);
 // 거래처 코드: 검색·붙여넣기 미리보기·적용
 await p.locator('[data-page=codes]').click();await p.locator('.code-table').waitFor();
 await p.locator('[name=codeSearch]').fill('24시콜');assert.equal(await p.locator('.code-table tbody tr').count(),1);
 await p.locator('.code-paste summary').click();
 await p.locator('[name=codeText]').fill('한빛산업\t19001\n24시콜\t50416\n원콜\t50499\n잘못된 줄');
 await p.locator('#codePaste button[type=submit]').click();
 await p.locator('.code-draft').waitFor();
 const counts=await p.locator('.draft-counts').textContent();
 assert.match(counts,/새로 추가 1/);assert.match(counts,/코드 변경 1/);assert.match(counts,/그대로 1/);assert.match(counts,/읽지 못한 줄 1/);
 if(shots)await p.screenshot({path:join(shots,'거래처코드-미리보기.png'),fullPage:false});
 await p.locator('[data-rep=applyDraft]').click();await p.getByText('거래처 코드 반영: 추가 1 · 변경 1',{exact:false}).waitFor();
 const st=demoRead(demoLogin('admin','Daewon!2026').accessToken);
 assert.ok(st.codes.some(c=>c.name==='한빛산업'&&c.code==='19001'));assert.ok(st.codes.some(c=>c.name==='원콜'&&c.code==='50499'));
 // 고객사 화면에는 메뉴가 없다
 const c2=await browser.newContext();await c2.route('http://localhost:4177/**',async route=>{const req=route.request();const res=await serveDemo(new Request(req.url(),{method:req.method(),headers:await req.allHeaders(),body:req.postDataBuffer()||undefined}));await route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:Buffer.from(await res.arrayBuffer())});});
 const q=await c2.newPage();await q.goto('http://localhost:4177/');await q.locator('[data-demo=hanbit]').click();await q.locator('.navitem').first().waitFor();
 assert.equal(await q.locator('[data-page=report],[data-page=codes]').count(),0);await q.locator('.grid-wrap').waitFor();assert.equal(await q.locator('.buyer-inline,.remark-inline').count(),0);
 assert.deepEqual(errors,[]);
 console.log('report browser test ok');
}finally{await browser.close();}
