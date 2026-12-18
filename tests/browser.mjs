import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const {chromium}=createRequire(import.meta.url)('playwright');
const temp=mkdtempSync(join(tmpdir(),'daewon-browser-'));
process.env.DEMO_DB_PATH=join(temp,'ui.sqlite');
const {serveDemo}=await import('../scripts/demo-app.mjs');
const browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
const base='http://localhost:4177',errors=[];
async function session(w=1400){
 const ctx=await browser.newContext({viewport:{width:w,height:900},locale:'ko-KR'});
 // Replace only the socket transport. Both page assets and API use the real application handler.
 await ctx.route(base+'/**',async route=>{
   const req=route.request();const r=await serveDemo(new Request(req.url(),{method:req.method(),headers:await req.allHeaders(),body:req.postDataBuffer()||undefined}));
   await route.fulfill({status:r.status,headers:Object.fromEntries(r.headers),body:Buffer.from(await r.arrayBuffer())});
 });
 const p=await ctx.newPage();p.setDefaultTimeout(7000);p.on('pageerror',e=>errors.push(e.message));await p.goto(base);return p;
}
try{
 const customer=await session(),admin=await session(),other=await session(390);
 await customer.locator('[data-demo=hanbit]').click();await admin.locator('[data-demo=admin]').click();await other.locator('[data-demo=mirae]').click();
 await Promise.all([customer,admin,other].map(p=>p.locator('#grid').waitFor()));
 if(process.env.QA_SCREENSHOT)await admin.screenshot({path:process.env.QA_SCREENSHOT});
 console.log('PASS three independent browser logins');
 await customer.locator('[data-act=new]').click();
 for(const [k,v] of Object.entries({pickupAt:'2026-12-03T14:00',origin:'브라우저 상차',destination:'시흥 정왕동',tonnage:'5톤',cargo:'QA-PALLET',notes:'연락 후 상차'}))if(k==='origin')await customer.locator('[name=origin]').selectOption({index:1});else await customer.locator('[name='+k+']').fill(v);
 await customer.locator('#modalForm [type=submit]').click();await customer.locator('dialog').waitFor({state:'detached'});
 const cr=customer.locator('tbody tr').filter({hasText:'QA-PALLET'});await cr.waitFor();
 await cr.locator('td[data-key=notes]').dblclick();await cr.locator('input').fill('셀 자동저장');await cr.locator('input').press('Enter');await cr.getByText('셀 자동저장').waitFor();
 await customer.locator('[data-act=paste]').click();await customer.locator('[name=tsv]').fill('2026-12-03 13:00\t화성\t인천\t1톤\tBULK-1\n2026-12-03 13:30\t안산\t천안\t5톤\tBULK-2');
 await customer.locator('#modalForm [type=submit]').click();await customer.getByText('BULK-2',{exact:true}).waitFor();
 const bulk=customer.locator('tbody tr').filter({hasText:'BULK-2'});await bulk.locator('td[data-key=origin]').evaluate(td=>{const d=new DataTransfer();d.setData('text/plain','셀붙여넣기상차\t셀붙여넣기하차');td.dispatchEvent(new ClipboardEvent('paste',{clipboardData:d,bubbles:true,cancelable:true}))});await bulk.getByText('셀붙여넣기하차').waitFor();
 await customer.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:base});await customer.bringToFront();await customer.locator('[data-act=copy]').click();await customer.locator('[name=last]').fill('2');await customer.locator('#modalForm [type=submit]').click();await customer.locator('dialog').waitFor({state:'detached'});assert.equal((await customer.evaluate(()=>navigator.clipboard.readText())).split('\n').length,2);
 console.log('PASS request form, inline autosave, multi-row copy, Excel paste into cells and new orders');
 const ar=admin.locator('tbody tr').filter({hasText:'QA-PALLET'});await ar.locator('button').click();await admin.locator('[name=vehicle]').fill('경기00가1234');await admin.locator('[name=driver]').fill('가상 배차기사');await admin.locator('[name=phone]').fill('010-0000-1234');await admin.locator('[name=bill]').fill('300000');await admin.locator('[name=pay]').fill('250000');await admin.locator('[name=status]').selectOption('배차완료');await admin.locator('#modalForm [type=submit]').click();await admin.locator('dialog').waitFor({state:'detached'});
 await cr.getByText('가상 배차기사').waitFor({timeout:9000});assert.equal(await cr.getByText('010-0000-1234').count(),1);assert.equal(await other.getByText('QA-PALLET',{exact:true}).count(),0);
 assert.equal(await customer.getByRole('columnheader',{name:'지급운임'}).count(),0);console.log('PASS dispatch and automatic cross-session refresh; tenant/finance isolation');
 const download=customer.waitForEvent('download');await customer.locator('[data-act=export]').click();assert.match((await download).suggestedFilename(),/\.xlsx$/);
 await admin.locator('[data-page=stats]').click();for(const g of ['일별','월별','고객사별']){await admin.locator('[data-group="'+g+'"]').click();assert.ok(await admin.locator('.data tbody tr').count()>0)}
 await admin.locator('[data-page=audit]').click();await admin.getByText(/차량번호.*경기00가1234/).first().waitFor();console.log('PASS workbook download, daily/monthly/client statistics, audit');
 await admin.locator('[data-page=orders]').click();await admin.locator('[data-company="한빛산업"]').click();
 assert.equal(await admin.locator('tbody tr').filter({hasText:'미래정공'}).count(),0);
 await admin.locator('[data-page=settings]').click();
 await admin.locator('[name=origins]').fill('대원1공장\n대원2공장');await admin.locator('[name=origins]').blur();
 await admin.locator('[name=defaultOrigin]').selectOption('대원1공장');await admin.locator('[name=lockedOrigin]').check();
 await admin.locator('#companySettings [type=submit]').click();await admin.getByText('상차지 설정을 저장했습니다.',{exact:true}).waitFor();
 const JSZip=createRequire(import.meta.url)('jszip'),zip=new JSZip();
 zip.file('xl/workbook.xml','<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="견적" r:id="rId1"/></sheets></workbook>');
 zip.file('xl/_rels/workbook.xml.rels','<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>');
 const data=[['상차지','하차지','톤수','청구금액'],['','요금검증착지','5톤','280000']];
 zip.file('xl/worksheets/sheet1.xml','<worksheet><sheetData>'+data.map((r,i)=>'<row r="'+(i+1)+'">'+r.map((v,j)=>'<c r="'+String.fromCharCode(65+j)+(i+1)+'" t="inlineStr"><is><t>'+v+'</t></is></c>').join('')+'</row>').join('')+'</sheetData></worksheet>');
 await admin.locator('[data-act=quoteUpload]').click();
 await admin.locator('#quoteFile').setInputFiles({name:'가상업체견적.xlsx',mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',buffer:await zip.generateAsync({type:'nodebuffer'})});
 await admin.locator('#quoteSave').click();await admin.getByText('업체 견적표를 저장했습니다.',{exact:true}).waitFor();
 await customer.locator('[data-act=new]').click();await customer.locator('dialog').waitFor();assert.equal(await customer.locator('[name=origin]').isDisabled(),true);assert.equal(await customer.locator('[name=origin]').inputValue(),'대원1공장');
 for(const [k,v] of Object.entries({pickupAt:'2026-12-04T10:00',destination:'요금검증착지',tonnage:'5톤',cargo:'QUOTED-ORDER'}))await customer.locator('[name='+k+']').fill(v);
 await customer.locator('#modalForm [type=submit]').click();await customer.locator('dialog').waitFor({state:'detached'});
 await admin.locator('[data-page=orders]').click();const qr=admin.locator('tbody tr').filter({hasText:'QUOTED-ORDER'});await qr.waitFor();assert.equal(await qr.locator('[data-key=bill]').textContent(),'280,000');
 await qr.locator('td[data-key=vehicle]').evaluate(td=>{const data=new DataTransfer();data.setData('text/plain','대전00아0000 가상기사 010-0000-0000');td.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}))});
 await qr.getByText('배차완료',{exact:true}).waitFor();await qr.getByText('가상기사',{exact:true}).waitFor();
 assert.equal(await customer.getByRole('option',{name:'배차완료'}).count(),0);
 console.log('PASS company tabs, fixed origin dropdown, XLSX quote upload, automatic 280000 KRW bill, one-line driver paste and dispatch completion');
 await admin.locator('[data-page=settings]').click();await admin.locator('[data-act=quoteUpload]').click();
 const wide=[['하차지','1톤','5톤'],['요금검증착지','90000','300000']];
 zip.file('xl/worksheets/sheet1.xml','<worksheet><sheetData>'+wide.map((r,i)=>'<row r="'+(i+1)+'">'+r.map((v,j)=>'<c r="'+String.fromCharCode(65+j)+(i+1)+'" t="inlineStr"><is><t>'+v+'</t></is></c>').join('')+'</row>').join('')+'</sheetData></worksheet>');
 await admin.locator('#quoteFile').setInputFiles({name:'가로형견적.xlsx',mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',buffer:await zip.generateAsync({type:'nodebuffer'})});
 await admin.locator('#quoteSave').click();await admin.getByText('가로형견적.xlsx · 2개 단가',{exact:true}).waitFor();
 console.log('PASS wide quote sheet with per-tonnage columns');

 assert.ok(await other.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));await other.locator('[data-act=menu]').click();await other.locator('[data-act=logout]').click();await other.locator('#loginForm').waitFor();
 assert.deepEqual(errors,[]);console.log('PASS mobile layout, mobile logout and zero browser errors');
}finally{await browser.close()}
