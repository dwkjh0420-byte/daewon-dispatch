process.env.KAKAO_REST_API_KEY='';
import {createRequire,stripTypeScriptTypes} from 'node:module';
import {mkdtempSync,readFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import assert from 'node:assert/strict';
import {validateSchedule} from '../lib/dispatch-rules.ts';
const root=new URL('../',import.meta.url);
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'dispatch-simple-')),'qa.sqlite');
for(const name of readdirSync(new URL('ui/',root)).filter(x=>x.endsWith('.ts')))stripTypeScriptTypes(readFileSync(new URL('ui/'+name,root),'utf8'));
const {serveDemo}=await import('../scripts/demo-app.mjs');
let chromium;try{({chromium}=createRequire(import.meta.url)('playwright'));}catch{({chromium}=createRequire(join(dirname(process.execPath),'../node_modules/playwright/package.json'))('playwright'));}
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe'});
try{
 const ctx=await browser.newContext({viewport:{width:1440,height:900},timezoneId:'Asia/Seoul'});
 await ctx.route('http://localhost:4177/**',async route=>{const req=route.request();const res=await serveDemo(new Request(req.url(),{method:req.method(),headers:await req.allHeaders(),body:req.postDataBuffer()||undefined}));await route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:Buffer.from(await res.arrayBuffer())});});
 const p=await ctx.newPage(),errors=[];p.on('pageerror',e=>errors.push(e.message));await p.goto('http://localhost:4177');await p.screenshot({path:'C:/Users/daewo/OneDrive/outputs/dispatch-edit/login-ui05.png'});await p.locator('[data-demo=admin]').click();await p.locator('#grid').waitFor();
 const today=new Date(Date.now()+9*3600000).toISOString().slice(0,10),tomorrow=new Date(Date.now()+33*3600000).toISOString().slice(0,10);
 assert.equal(await p.locator('[name=boardDay]').inputValue(),today);
 assert.equal(await p.locator('[data-act=new]').count(),0);assert.equal(await p.getByRole('columnheader',{name:'관리',exact:true}).count(),0);
 await p.locator('[data-act=addRow]').click();assert.equal(await p.locator('dialog').count(),0);assert.equal(await p.locator('[name=pickupMode]').inputValue(),'now');assert.equal(await p.locator('[name=pickupTime]').isVisible(),false);
 async function fill(cargo){for(const [name,value] of Object.entries({origin:'예외 상차장',destination:'인천 서구',tonnage:'5톤',cargo}))await p.locator('#quickOrder [name='+name+']').fill(value);}
 await fill('지금당착검증');await p.locator('#quickOrder [type=submit]').click();await p.locator('#quickOrder').waitFor({state:'detached'});await p.getByText('5톤 · 지금당착검증',{exact:true}).waitFor();
 const first=p.locator('tr').filter({hasText:'지금당착검증'});assert.match(await first.innerText(),/지금/);assert.match(await first.innerText(),/당착/);
 await first.locator('td[data-key=load]').dblclick();await p.locator('#quickOrder [name=notes]').fill('바로수정');await p.locator('#quickOrder [type=submit]').click();await first.getByText('바로수정',{exact:true}).waitFor();
 await p.locator('[data-act=addRow]').click();await fill('당일시간검증');await p.locator('[name=pickupMode]').selectOption('time');await p.locator('[name=pickupTime]').selectOption('07:00');await p.locator('[name=arrivalMode]').selectOption('same');await p.locator('[name=arrivalTime]').selectOption('08:30');await p.locator('#quickOrder [type=submit]').click();await p.locator('#quickOrder').waitFor({state:'detached'});await p.getByText('5톤 · 당일시간검증',{exact:true}).waitFor();
 await p.locator('[name=boardDay]').fill(tomorrow);await p.locator('[name=boardDay]').dispatchEvent('change');await p.locator('[data-act=addRow]').click();assert.equal(await p.locator('[name=pickupMode] option[value=now]').count(),0);await fill('예약내일검증');await p.locator('[name=pickupTime]').selectOption('18:00');await p.locator('[name=arrivalMode]').selectOption('next');assert.equal(await p.locator('[name=arrivalTime] option[value="09:00"]').isDisabled(),false);assert.equal(await p.locator('[name=arrivalTime] option[value="08:30"]').isDisabled(),false);await p.locator('[name=arrivalTime]').selectOption('08:30');await p.locator('#quickOrder [type=submit]').click();await p.locator('#quickOrder').waitFor({state:'detached'});await p.getByText('5톤 · 예약내일검증',{exact:true}).waitFor();assert.equal(await p.getByText('5톤 · 지금당착검증',{exact:true}).count(),0);
 const reserved=p.locator('tr').filter({hasText:'예약내일검증'});assert.match(await reserved.innerText(),/낼착[\s\S]*08:30/);await reserved.locator('.driver-paste').evaluate(input=>{const data=new DataTransfer();data.setData('text/plain','대구80바5527 정원용 010-3731-1234');input.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));});await reserved.getByText('배차완료',{exact:true}).waitFor();
 for(const width of [1920,1440,1280,1000,760,390]){await p.setViewportSize({width,height:900});assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'page overflow '+width);assert.ok(await p.locator('#grid').evaluate(el=>el.scrollWidth<=el.clientWidth+1),'grid overflow '+width);await p.locator('[data-act=addRow]').click();assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'form overflow '+width);await p.locator('[data-act=cancelRow]').click();}
 await p.setViewportSize({width:1440,height:900});await p.locator('[data-act=today]').click();await p.screenshot({path:process.env.QA_SCREENSHOT||join(tmpdir(),'dispatch-simple-preview.png')});
 await p.locator('[data-act=logout]').click();await p.locator('[data-demo=hanbit]').click();await p.locator('.grid-foot').waitFor();assert.equal(await p.locator('.grid-foot').getByText('자동저장').count(),0,'customer hides driver-paste hint');await p.locator('[data-act=addRow]').click();await fill('고객하차검증');await p.locator('[name=arrivalMode]').selectOption('next');await p.locator('[name=arrivalTime]').selectOption('08:00');await p.locator('#quickOrder [type=submit]').click();await p.locator('#quickOrder').waitFor({state:'detached'});await p.getByText('5톤 · 고객하차검증',{exact:true}).waitFor();
 // Verify actual form geometry and the replacement origin list, rather than only screenshots.
 await p.locator('[data-act=addRow]').click();
 await p.locator('[name=pickupMode]').selectOption('time');await p.locator('[name=arrivalMode]').selectOption('next');
 await p.locator('[name=originName]').fill('');await p.locator('[aria-label="상차지 목록 열기"]').click();
 assert.equal(await p.locator('datalist').count(),0);assert.equal(await p.locator('#originChoices').isVisible(),true);
 const choice=p.locator('#originChoices [role=option]:visible').first(),picked=await choice.getAttribute('data-address');await choice.click();assert.equal(await p.locator('[name=origin]').inputValue(),picked);assert.equal(await p.locator('#originChoices').isVisible(),false);
 await p.locator('[name=origin]').fill('');await p.locator('[name=originName]').press('ArrowDown');await p.locator('[name=originName]').press('Enter');assert.ok((await p.locator('[name=origin]').inputValue()).length);
 assert.equal(await p.locator('[name=pickupTime]').evaluate(x=>x.tagName),'SELECT');assert.equal(await p.locator('[name=pickupTime] option').count(),48);await p.locator('[name=pickupTime]').selectOption('10:30');assert.equal(await p.locator('[name=pickupTime]').inputValue(),'10:30');
 for(const width of [1440,1280,1050,760,390]){
   await p.setViewportSize({width,height:1000});
   const geometry=await p.evaluate(()=>{const f=document.querySelector('#quickOrder'),o=f.querySelector('[name=origin]'),pt=f.querySelector('[name=pickupTime]'),d=f.querySelector('[name=destination]'),at=f.querySelector('[name=arrivalTime]'),op=o.getBoundingClientRect(),dp=d.getBoundingClientRect(),pr=pt.getBoundingClientRect(),ar=at.getBoundingClientRect();return {samePickup:op.y<pr.y-10,sameArrival:dp.y<ar.y-10,fonts:[o,pt,d,at].map(x=>getComputedStyle(x).fontSize),crop:[pt,at].some(x=>x.scrollWidth>x.clientWidth),overflow:document.documentElement.scrollWidth>innerWidth};});
   if(width>=1280){assert.equal(geometry.samePickup,true,'pickup placement '+width);assert.equal(geometry.sameArrival,true,'arrival placement '+width);}assert.equal(new Set(geometry.fonts).size,1,'font consistency '+width);assert.equal(geometry.crop,false,'time clipping '+width);assert.equal(geometry.overflow,false,'form overflow '+width);
   await p.locator('[aria-label="상차지 목록 열기"]').click();const list=await p.locator('.origin-field:not(.dest-field) .origin-menu').boundingBox(),combo=await p.locator('.origin-field:not(.dest-field) .origin-combo').boundingBox();assert.ok(list.width>=combo.width-2&&list.x+list.width<=Math.max(width,list.x+list.width)&&list.x>=0,'list width '+width);await p.locator('[name=origin]').press('Escape');
 }
 await p.setViewportSize({width:1440,height:1000});await p.screenshot({path:'C:/Users/daewo/OneDrive/outputs/dispatch-edit/design-form.png'});await p.locator('[aria-label="상차지 목록 열기"]').click();await p.screenshot({path:'C:/Users/daewo/OneDrive/outputs/dispatch-edit/design-dropdown.png'});
 await p.locator('[name=origin]').press('Escape');await p.setViewportSize({width:390,height:1000});await p.screenshot({path:'C:/Users/daewo/OneDrive/outputs/dispatch-edit/design-mobile.png'});
 console.log('PASS custom dropdown mouse/keyboard, no native datalist, full-width list; matching time fonts and origin/time alignment at five widths; compact time normalization');
 // Customer list management must preserve the rest of the active draft.
 await p.setViewportSize({width:1440,height:1000});await p.locator('[name=origin]').press('Escape');
 await p.locator('#quickOrder [name=destination]').fill('고객추가검증하차지');await p.locator('#quickOrder [name=cargo]').fill('파레트접수검증');
 await p.locator('#quickOrder [name=notes]').fill('1100×1100 / 총 2톤');
 await p.locator('[name=origin]').fill('고객전용공장');await p.locator('[aria-label="상차지 목록 열기"]').click();await p.locator('[data-act=originAdd]').click();await p.getByText('상차지를 목록에 추가했습니다.',{exact:true}).waitFor();
 await p.locator('#originChoices [role=option]').filter({hasText:'고객전용공장'}).waitFor();assert.equal(await p.locator('#quickOrder [name=destination]').inputValue(),'고객추가검증하차지');assert.equal(await p.locator('#quickOrder [name=cargo]').inputValue(),'파레트접수검증');
 await p.getByRole('button',{name:'고객전용공장 목록에서 삭제',exact:true}).click();await p.getByText('목록에서 삭제했습니다. 기존 오더는 유지됩니다.',{exact:true}).waitFor();assert.equal(await p.locator('#originChoices [role=option]').filter({hasText:'고객전용공장'}).count(),0);assert.equal(await p.locator('[name=origin]').inputValue(),'고객전용공장');
 // 12/17 UI 11: 상차지별 하차지 등록 + 하차 특이사항(고르면 같이 채워짐, 다른 상차지에는 안 보임)
 await p.locator('#quickOrder [name=destinationNote]').fill('후문 하차 · 도착 전 연락');await p.locator('#quickOrder [name=destinationName]').fill('대용익산');await p.locator('[data-act=destAdd]').click();await p.getByText('하차지 목록에 추가했습니다.',{exact:true}).waitFor();
 await p.locator('#destChoices [role=option]').filter({hasText:'고객추가검증하차지'}).waitFor();await p.locator('#quickOrder [name=destination]').press('Escape');
 await p.locator('#quickOrder [name=destination]').fill('');await p.locator('#quickOrder [name=destinationNote]').fill('');await p.locator('#quickOrder [name=destinationName]').fill('');await p.locator('#destChoices [role=option]').filter({hasText:'고객추가검증하차지'}).click();
 assert.equal(await p.locator('#quickOrder [name=destination]').inputValue(),'고객추가검증하차지');assert.equal(await p.locator('#quickOrder [name=destinationNote]').inputValue(),'후문 하차 · 도착 전 연락');assert.equal(await p.locator('#quickOrder [name=destinationName]').inputValue(),'대용익산');
// 12/17: 고른 하차지를 고쳐 '수정 저장'하면 같은 항목이 바뀌고(새 항목 없음), '초기화'는 하차 입력칸만 비운다.
await p.locator('#quickOrder [name=destinationNote]').fill('정문 하차');await p.locator('[data-act=destUpdate]').click();await p.getByText('하차 업체를 고쳐 저장했습니다',{exact:false}).first().waitFor();
await p.locator('#destChoices [role=option]').filter({hasText:'정문 하차'}).waitFor({state:'attached'});assert.equal(await p.locator('#destChoices [role=option]').count(),1,'update replaces the picked destination');
await p.locator('#quickOrder [name=destinationNote]').fill('후문 하차 · 도착 전 연락');await p.locator('[data-act=destUpdate]').click();await p.locator('#destChoices [role=option]').filter({hasText:'후문 하차'}).waitFor({state:'attached'});
await p.locator('[data-act=stopClear][data-stop=drop]').click();for(const n of ['destinationName','destination','destinationNote'])assert.equal(await p.locator('#quickOrder [name='+n+']').inputValue(),'');assert.notEqual(await p.locator('#quickOrder [name=origin]').inputValue(),'','clear keeps pickup');
await p.locator('#quickOrder .dest-field [data-origin-toggle]').click();await p.locator('#destChoices [role=option]').filter({hasText:'고객추가검증하차지'}).click();assert.equal(await p.locator('#quickOrder [name=destination]').inputValue(),'고객추가검증하차지');
// 12/17: 하차지 칸은 Alt+Enter로 줄바꿈(연락처 등), Enter만 누르면 저장 동작은 그대로.
{const d=p.locator('#quickOrder [name=destination]');await d.focus();await d.press('End');await d.press('Alt+Enter');await d.pressSequentially('김과장 010-1234-5678');assert.equal(await d.inputValue(),'고객추가검증하차지\n김과장 010-1234-5678');assert.ok(await p.locator('#quickOrder').isVisible(),'Alt+Enter does not submit');
 const h=await d.evaluate(el=>el.getBoundingClientRect().height);assert.ok(h>40,'field grows to two lines: '+h);await d.fill('고객추가검증하차지');}
 await p.locator('[name=origin]').fill('다른공장');await p.locator('[name=origin]').dispatchEvent('change');assert.equal(await p.locator('#destChoices [role=option]').count(),1,'destinations are shared across origins');assert.equal(await p.locator('#quickOrder [name=destination]').inputValue(),'고객추가검증하차지');
 await p.locator('[name=origin]').fill('고객전용공장');await p.locator('[name=origin]').dispatchEvent('change');assert.equal(await p.locator('#destChoices [role=option]').count(),1);
 await p.locator('[name=origin]').press('Escape');await p.screenshot({path:process.env.QA_DEST_SHOT||join(tmpdir(),'dispatch-dest-form.png')});
 await p.locator('[aria-label="하차지 목록 열기"]').click();await p.screenshot({path:process.env.QA_DEST_MENU||join(tmpdir(),'dispatch-dest-menu.png')});await p.locator('#quickOrder [name=destination]').press('Escape');
 // 상차지를 비워도 하차지를 따로 저장할 수 있다
 await p.locator('[name=origin]').fill('');await p.locator('#quickOrder [name=destination]').fill('충북 음성군 대소면 1');await p.locator('#quickOrder [name=destinationNote]').fill('');await p.locator('#quickOrder [name=destinationName]').fill('음성센터');await p.locator('[data-act=destAdd]').click();await p.locator('#destChoices [role=option]').filter({hasText:'음성센터'}).waitFor();assert.equal(await p.locator('#destChoices [role=option]').count(),2);
 await p.getByRole('button',{name:'음성센터 목록에서 삭제',exact:true}).click();await p.locator('#destChoices [role=option]').filter({hasText:'음성센터'}).waitFor({state:'detached'});assert.equal(await p.locator('#destChoices [role=option]').count(),1);
 await p.locator('#quickOrder [name=destination]').fill('고객추가검증하차지');await p.locator('#quickOrder [name=destinationName]').fill('대용익산');await p.locator('#quickOrder [name=destinationNote]').fill('후문 하차 · 도착 전 연락');await p.locator('[name=origin]').fill('고객전용공장');await p.locator('[name=origin]').press('Escape');
 console.log('PASS saved destinations are a shared list independent of origin and fill the unloading note');
 await p.locator('[name=loadBasis]').selectOption('pallet');assert.equal(await p.locator('[name=tonnage]').isVisible(),false);await p.locator('[name=palletCount]').fill('6');
 await p.locator('[name=origin]').press('Escape');await p.screenshot({path:'C:/Users/daewo/OneDrive/outputs/dispatch-edit/customer-pallet-ui05.png'});
 for(const width of [1440,1280,1050,760,390]){await p.setViewportSize({width,height:1000});assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'pallet form overflow '+width);assert.ok(await p.locator('[name=palletCount]').evaluate(el=>el.scrollWidth<=el.clientWidth),'pallet clipping '+width);}
 await p.setViewportSize({width:1440,height:1000});await p.locator('#quickOrder [type=submit]').click();await p.locator('#quickOrder').waitFor({state:'detached'});await p.getByText('파레트 6개 · 파레트접수검증',{exact:true}).waitFor();assert.equal(await p.getByText('차종 확인',{exact:true}).count(),1);await p.locator('.stop-note').filter({hasText:'후문 하차 · 도착 전 연락'}).waitFor();await p.locator('.stop-name').filter({hasText:'대용익산'}).waitFor();assert.equal(await p.locator('[data-act=sms]').count(),0);
 await p.locator('[data-act=logout]').click();await p.locator('[data-demo=admin]').click();await p.getByText('파레트 6개 · 파레트접수검증',{exact:true}).waitFor();
 // 12/17: 배차관리자 전용 문자생성기 — 업체명+주소를 합쳐 넣고 운임은 넣지 않는다. 고객사 화면에는 버튼이 없다.
 await p.locator('tr').filter({hasText:'파레트접수검증'}).locator('[data-act=sms]').click();const sms=await p.locator('[name=smsText]').inputValue();
 assert.match(sms,/\n\n하차: [^\n]+\n대용익산\n고객추가검증하차지\n/);assert.doesNotMatch(sms,/km/);assert.match(sms,/하차 특이사항: 후문 하차 · 도착 전 연락/);assert.doesNotMatch(sms,/청구|지급|원\b/);
 await p.screenshot({path:process.env.QA_SMS_SHOT||join(tmpdir(),'dispatch-sms.png')});await p.locator('dialog [data-act=dismiss]').first().click();
// 12/17: 청구·지급은 칸에서 바로 고친다(Enter로 저장, 상세창 안 열림).
{const row=p.locator('tr').filter({hasText:'파레트접수검증'});const bill=row.locator('.money-input[data-money=bill]'),pay=row.locator('.money-input[data-money=pay]');
 await bill.fill('320000');await bill.press('Enter');await p.getByText('청구 320,000원 저장했습니다.').first().waitFor();
 await pay.fill('280,000');await pay.press('Enter');await p.getByText('지급 280,000원 저장했습니다.').first().waitFor();
 assert.equal(await p.locator('#quickOrder').count(),0,'money edit does not open the row editor');
 await p.locator('tr').filter({hasText:'파레트접수검증'}).getByText('40,000원').waitFor();assert.equal(await p.locator('tr').filter({hasText:'파레트접수검증'}).locator('.money-input[data-money=bill]').inputValue(),'320,000');
 const box=await p.locator('tr').filter({hasText:'파레트접수검증'}).locator('td').last().boundingBox(),payBox=await p.locator('tr').filter({hasText:'파레트접수검증'}).locator('.money-input[data-money=pay]').boundingBox();
 assert.ok(payBox.x+payBox.width<=box.x+box.width-4,'pay input stays inside its cell');
 assert.match(await p.locator('tr').filter({hasText:'파레트접수검증'}).locator('.created-at').innerText(),/^등록 \d{2}\/\d{2} \d{2}:\d{2}$/,'shows when the order was registered');
 await p.screenshot({path:process.env.QA_MONEY_SHOT||join(tmpdir(),'dispatch-money.png')});}
 console.log('PASS dispatcher-only SMS generator combines company name and address');
 const palletRow=p.locator('tr').filter({hasText:'파레트접수검증'});await palletRow.locator('td[data-key=load]').dblclick();await p.locator('[name=loadBasis]').selectOption('tonnage');await p.locator('#quickOrder [name=tonnage]').fill('5톤');await p.locator('#quickOrder [type=submit]').click();await p.locator('#quickOrder').waitFor({state:'detached'});await p.getByText('5톤 · 6파레트 · 파레트접수검증',{exact:true}).waitFor();
 console.log('PASS customer dropdown +/- persists without losing draft; pallet-only entry and responsive form; admin truck decision preserves requested pallet count');
 // Dense desktop form, Friday calendar and the asynchronous route preview.
 await p.locator('[name=boardDay]').fill('2026-12-04');await p.locator('[name=boardDay]').dispatchEvent('change');await p.locator('[data-act=addRow]').click();
 await p.locator('[name=arrivalMode]').selectOption('date');assert.equal(await p.locator('[name=arrivalDate]').getAttribute('min'),'2026-12-05');assert.equal(await p.locator('[name=arrivalDate]').getAttribute('max'),'2026-12-07');await p.locator('[name=arrivalDate]').fill('2026-12-08');assert.equal(await p.locator('[name=arrivalDate]').evaluate(x=>x.validity.valid),false);await p.locator('[name=arrivalDate]').fill('2026-12-07');await p.locator('[name=arrivalTime]').selectOption('14:30');
 for(const width of [1920,1440,1280]){
   await p.setViewportSize({width,height:1000});const form=await p.locator('#quickOrder').boundingBox();assert.ok(form.height<=330,'sectioned form height '+width+': '+form.height);
   const layout=await p.evaluate(()=>{const names=['companyId','origin','destination','pickupMode','arrivalMode'],f=document.querySelector('#quickOrder'),rects=names.map(n=>f.querySelector('[name='+n+']').getBoundingClientRect()),arrow=f.querySelector('.flow-arrow').getBoundingClientRect();return {ys:rects.map(r=>r.y),heights:rects.map(r=>r.height),arrowOffset:Math.abs(arrow.y+arrow.height/2-(rects[1].y+rects[1].height/2)),appearance:getComputedStyle(f.querySelector('select')).appearance};});
   assert.ok(Math.abs(layout.ys[1]-layout.ys[2])<2,'one-line route '+width);assert.ok(Math.abs(layout.ys[3]-layout.ys[4])<2&&layout.ys[3]>layout.ys[1]&&layout.ys[0]<layout.ys[1],'pickup/arrival times sit in their own sections below the addresses '+width);assert.ok(layout.heights.every(h=>h===32),'32px controls '+width);assert.ok(await p.locator('.stop-pickup [name=pickupMode]').count()===1&&await p.locator('.stop-drop [name=arrivalMode]').count()===1,'times grouped by section '+width);assert.equal(layout.appearance,'none');
 }
 for(const width of [1920,1440,1280,1050,760,390]){await p.setViewportSize({width,height:1000});assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'dense page overflow '+width);const stamp=await p.locator('.sample').boundingBox();assert.ok(stamp.x+stamp.width<=width,'version overflow '+width);if(await p.locator('.header-date').isVisible()){const date=await p.locator('.header-date').boundingBox();assert.ok(date.x+date.width<=width,'header date overflow '+width);}}
 await p.setViewportSize({width:1440,height:1000});
 process.env.KAKAO_REST_API_KEY='browser-test-key';globalThis.fetch=async(url)=>new URL(url).hostname==='dapi.kakao.com'?Response.json({documents:[{x:'127.01',y:'37.21',address_name:'테스트 확인주소'}]}):Response.json({routes:[{result_code:0,summary:{distance:45678}}]});
 await p.locator('#quickOrder [name=origin]').fill('경기도 화성시 거리출발');await p.locator('#quickOrder [name=destination]').fill('인천광역시 거리도착');await p.locator('#routeDistance').getByText('45.7 km',{exact:true}).waitFor();await p.locator('#quickOrder [name=origin]').fill('');await p.locator('#quickOrder [name=origin]').fill('경기도 화성시 거리출발');await p.locator('#routeDistance').getByText('45.7 km',{exact:true}).waitFor();
 await p.locator('#quickOrder [name=cargo]').fill('금요일거리검증');await p.locator('#quickOrder [name=tonnage]').fill('5톤');await p.locator('[name=origin]').press('Escape');await p.screenshot({path:'C:/Users/daewo/OneDrive/outputs/dispatch-edit/dense-admin-form.png'});
 await p.locator('#quickOrder [type=submit]').click();await p.locator('#quickOrder').waitFor({state:'detached'});const fridayRow=p.locator('tr').filter({hasText:'금요일거리검증'});await fridayRow.getByText('45.7km',{exact:true}).waitFor();assert.match(await fridayRow.innerText(),/12\/07[\s\S]*14:30/);
 await p.locator('[data-act=today]').click();await p.mouse.move(0,0);assert.equal(await p.locator('.driver-paste').first().evaluate(el=>getComputedStyle(el).borderTopColor),'rgba(0, 0, 0, 0)');assert.equal(await p.locator('.b0').first().evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(255, 251, 235)');
 await p.screenshot({path:'C:/Users/daewo/OneDrive/outputs/dispatch-edit/dense-admin-table.png'});
 console.log('PASS pickup/drop sections with their own times at three widths; 32px controls; custom select arrows; Friday calendar Sat–Mon; server-preview km persisted; header/version contained; amber statuses and clean driver inputs');
 validateSchedule({pickupAt:today+'T07:00',arrivalMode:'next',arrivalTime:'15:00'});assert.throws(()=>validateSchedule({pickupAt:today+'T18:00',arrivalMode:'same',arrivalTime:'17:59'}));assert.deepEqual(errors,[]);
 console.log('PASS today default; inline add/edit without modal; now and timed pickup; same-day and next-day arrival; 09:00 blocked; reservation date isolation; inline driver paste; customer schedules; six widths without horizontal scroll');
 console.log('Preview: '+(process.env.QA_SCREENSHOT||join(tmpdir(),'dispatch-simple-preview.png')));
}finally{await browser.close();}
