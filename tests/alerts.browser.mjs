// 12/17: PC 알림 팝업을 누르면 /?order=접수번호 로 열린다. 로그인 뒤 그 오더 날짜·수정 칸이 열리는지 확인.
import {createRequire} from 'node:module';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'dispatch-alert-link-')),'qa.sqlite');
const {serveDemo}=await import('../scripts/demo-app.mjs');
const {demoLogin,demoMutate}=await import('../lib/demo.ts');
let chromium;try{({chromium}=createRequire(import.meta.url)('playwright'));}catch{({chromium}=createRequire(join(dirname(process.execPath),'../node_modules/playwright/package.json'))('playwright'));}
const id=randomUUID(),day=new Date(Date.now()+9*3600000+3*86400000).toISOString().slice(0,10);
demoMutate(demoLogin('hanbit','Daewon!2026').accessToken,{type:'orders',rows:[{id,version:0,changes:{pickupAt:day+'T09:00',origin:'알림링크 상차지',originName:'알림공장',destination:'인천 서구',tonnage:'5톤',cargo:'부품',notes:'',pickupMode:'time',arrivalMode:'instant',arrivalTime:''}}]});
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe'});
try{
 const ctx=await browser.newContext({viewport:{width:1440,height:900},timezoneId:'Asia/Seoul'});
 await ctx.route('http://localhost:4177/**',async route=>{const req=route.request();const res=await serveDemo(new Request(req.url(),{method:req.method(),headers:await req.allHeaders(),body:req.postDataBuffer()||undefined}));await route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:Buffer.from(await res.arrayBuffer())});});
 const p=await ctx.newPage(),errors=[];p.on('pageerror',e=>errors.push(e.message));
 await p.goto('http://localhost:4177/?order='+id);await p.locator('[data-demo=admin]').click();
 // 12/18 정환: 알림은 수정 칸을 열지 않고 그 날짜·그 업체 목록만 보여 준다.
 await p.locator('#grid').getByText('알림링크 상차지').first().waitFor();
 assert.equal(await p.locator('#quickOrder').count(),0);
 assert.equal(await p.locator('[name=boardDay]').inputValue(),day);
 assert.equal(new URL(p.url()).search,'');
 // PC 프로그램이 부르는 __dwOpen: 새로 불러오지 않고 그 자리에서 연다
 await p.locator('[data-act=cancelRow]').click().catch(()=>{});await p.locator('[name=boardDay]').fill('2026-01-01');await p.locator('[name=boardDay]').dispatchEvent('change');
 await p.evaluate(id=>{window.__marker=1;window.__dwOpen(id);},id);await p.locator('#grid').getByText('알림링크 상차지').first().waitFor();
 assert.equal(await p.evaluate(()=>window.__marker),1);assert.equal(await p.locator('[name=boardDay]').inputValue(),day);
 // 없는 오더 번호는 안내만 하고 평소 화면
 await p.goto('http://localhost:4177/?order='+randomUUID());await p.getByText('알림의 오더를 찾을 수 없습니다',{exact:false}).waitFor();
 assert.equal(await p.locator('#quickOrder').count(),0);
 assert.deepEqual(errors,[]);
 // PC 프로그램 안: 머리줄 새로고침 버튼, 수정 칸이 열려 있어도(아직 안 고침) 새 오더가 목록에 바로 보임
 const app=await ctx.newPage();await app.addInitScript(()=>{window.chrome={webview:{addEventListener(){},postMessage(){}}};});
 await app.goto('http://localhost:4177/?order='+id);await app.locator('#grid').getByText('알림링크 상차지').first().waitFor();await app.locator('[data-act=addRow]').click();await app.locator('#quickOrder').waitFor();
 assert.equal(await app.locator('[data-act=appRefresh]').count(),1);assert.equal(await p.locator('[data-act=appRefresh]').count(),0);
 const hanbit=demoLogin('hanbit','Daewon!2026').accessToken;
 demoMutate(hanbit,{type:'orders',rows:[{id:randomUUID(),version:0,changes:{pickupAt:day+'T11:00',origin:'자동갱신 상차지',destination:'인천',tonnage:'1톤',cargo:'',notes:'',pickupMode:'time',arrivalMode:'instant',arrivalTime:''}}]});
 await app.evaluate(()=>window.__dwRefresh());await app.locator('#grid').getByText('자동갱신 상차지').first().waitFor({timeout:8000});
 assert.equal(await app.locator('#quickOrder').count(),1);
 // 고치던 중이면 목록을 다시 그리지 않아 입력이 지워지지 않음
 await app.locator('#quickOrder [name=notes]').fill('고치는 중');
 demoMutate(hanbit,{type:'orders',rows:[{id:randomUUID(),version:0,changes:{pickupAt:day+'T12:00',origin:'대기 상차지',destination:'인천',tonnage:'1톤',cargo:'',notes:'',pickupMode:'time',arrivalMode:'instant',arrivalTime:''}}]});
 await app.evaluate(()=>window.__dwRefresh());await app.waitForTimeout(1500);
 assert.equal(await app.locator('#quickOrder [name=notes]').inputValue(),'고치는 중');assert.equal(await app.locator('#grid').getByText('대기 상차지').count(),0);
 await app.locator('[data-act=appRefresh]').click();await app.locator('#grid').getByText('대기 상차지').first().waitFor();await app.getByText('최신 내용으로 새로고침했습니다.').waitFor();
 await app.screenshot({path:join(tmpdir(),'dispatch-app-refresh.png')});
 console.log('PASS alert link opens the order; in-app refresh button and live list refresh while an untouched form is open');
}finally{await browser.close();}
