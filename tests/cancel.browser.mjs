// 12/18 정환(B안): 고객사 '취소 요청' → 배차관리자 '취소 확정'·'반려'. 취소 건 청구 유지.
import {createRequire} from 'node:module';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'dispatch-cancel-')),'qa.sqlite');
const {serveDemo}=await import('../scripts/demo-app.mjs');
const {demoLogin,demoMutate,demoRead}=await import('../lib/demo.ts');
let chromium;try{({chromium}=createRequire(import.meta.url)('playwright'));}catch{({chromium}=createRequire(join(dirname(process.execPath),'../node_modules/playwright/package.json'))('playwright'));}
const day=new Date(Date.now()+9*3600000).toISOString().slice(0,10),pw='Daewon!2026';
const order=(origin)=>({pickupAt:day+'T23:30',origin,originName:origin,destination:'인천 서구',tonnage:'5톤',cargo:'',notes:'',pickupMode:'time',arrivalMode:'instant',arrivalTime:''});
const a=randomUUID(),b=randomUUID(),cust=demoLogin('hanbit',pw).accessToken,staffTok=demoLogin('dispatch1',pw).accessToken;
demoMutate(cust,{type:'orders',rows:[{id:a,version:0,changes:order('취소검증A')},{id:b,version:0,changes:order('취소검증B')}]});
demoMutate(staffTok,{type:'orders',rows:[{id:a,version:1,changes:{vehicle:'경기00아0000',driver:'기사',phone:'010-1234-5678',bill:150000}}]});
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe'});
const shots=process.env.SHOTS;
const ctxFor=async()=>{const ctx=await browser.newContext({viewport:{width:1440,height:900},timezoneId:'Asia/Seoul'});
 await ctx.route('http://localhost:4177/**',async route=>{const req=route.request();const res=await serveDemo(new Request(req.url(),{method:req.method(),headers:await req.allHeaders(),body:req.postDataBuffer()||undefined}));await route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:Buffer.from(await res.arrayBuffer())});});return ctx;};
const row=(p,name)=>p.locator('#grid tr',{hasText:name});
try{
 { // 고객사: 두 번 눌러 요청
  const ctx=await ctxFor();const p=await ctx.newPage(),errors=[];p.on('pageerror',e=>errors.push(e.message));
  await p.goto('http://localhost:4177/');await p.locator('[data-demo=hanbit]').click();await p.locator('#grid').waitFor();
  for(const name of ['취소검증A','취소검증B']){
   const btn=row(p,name).locator('[data-cancel=request]');await btn.click();
   assert.match(await btn.innerText(),/한 번 더/);await btn.click();await p.getByText('취소를 요청했습니다').waitFor();
   await row(p,name).locator('.cancel-tag').waitFor();
  }
  if(shots)await p.screenshot({path:shots+'/취소요청-고객사.png'});
  assert.deepEqual(errors,[]);await ctx.close();
 }
 { // 배차관리자: A 확정, B 반려
  const ctx=await ctxFor();const p=await ctx.newPage(),errors=[];p.on('pageerror',e=>errors.push(e.message));
  await p.goto('http://localhost:4177/');await p.locator('[data-demo=dispatch1]').click();await p.locator('#grid').waitFor();
  await row(p,'취소검증A').locator('.cancel-tag').waitFor();
  if(shots)await p.screenshot({path:shots+'/취소요청-배차관리자.png'});
  const ok=row(p,'취소검증A').locator('[data-cancel=confirm]');await ok.click();await ok.click();await p.getByText('오더를 취소했습니다').waitFor();
  await row(p,'취소검증B').locator('[data-cancel=reject]').click();await p.getByText('취소 요청을 반려했습니다').waitFor();
  await p.waitForTimeout(300);
  if(shots)await p.screenshot({path:shots+'/취소확정-배차관리자.png'});
  const s=demoRead(staffTok).orders,A=s.find(o=>o.id===a),B=s.find(o=>o.id===b);
  assert.equal(A.status,'취소');assert.equal(A.bill,150000);assert.equal(B.status,'배차전');assert.equal(B.cancelRequested,false);
  assert.equal(await row(p,'취소검증A').getAttribute('class').then(c=>/row-canceled/.test(c||'')),true);
  assert.deepEqual(errors,[]);await ctx.close();
 }
 { // 고객사: 취소된 A를 재요청 → 같은 내용 새 오더 + 수정 칸
  const ctx=await ctxFor();const p=await ctx.newPage(),errors=[];p.on('pageerror',e=>errors.push(e.message));
  await p.goto('http://localhost:4177/');await p.locator('[data-demo=hanbit]').click();await p.locator('#grid').waitFor();
  const before=demoRead(cust).orders.filter(o=>o.originName==='취소검증A').length;
  if(shots)await p.screenshot({path:shots+'/재요청-전.png'});
  await row(p,'취소검증A').locator('[data-act=reorder]').click();await p.getByText('같은 내용으로 다시 요청했습니다').waitFor();
  await p.locator('#quickOrder').waitFor();
  const list=demoRead(cust).orders.filter(o=>o.originName==='취소검증A');assert.equal(list.length,before+1);
  const fresh=list.find(o=>o.status==='배차전');assert.ok(fresh);assert.equal(fresh.destination,'인천 서구');assert.equal(fresh.pickupAt,day+'T23:30');
  if(shots)await p.screenshot({path:shots+'/재요청-후.png'});
  assert.deepEqual(errors,[]);await ctx.close();
 }
 { // 총관리자: 삭제(두 번), 배차관리자에게는 삭제 버튼 없음
  const ctx=await ctxFor();const p=await ctx.newPage(),errors=[];p.on('pageerror',e=>errors.push(e.message));
  await p.goto('http://localhost:4177/');await p.locator('[data-demo=admin]').click();await p.locator('#grid').waitFor();
  const del=row(p,'취소검증B').locator('[data-act=deleteOrder]');await del.click();assert.match(await del.innerText(),/한 번 더/);
  if(shots)await p.screenshot({path:shots+'/오더삭제-총관리자.png'});
  await del.click();await p.getByText('오더를 삭제했습니다').waitFor();
  assert.equal(demoRead(staffTok).orders.some(o=>o.id===b),false);
  assert.ok(demoRead(demoLogin('admin',pw).accessToken).audit.some(x=>x.action==='오더 삭제'&&x.detail.includes('취소검증B')));
  assert.deepEqual(errors,[]);await ctx.close();
  const c2=await ctxFor();const q=await c2.newPage();await q.goto('http://localhost:4177/');await q.locator('[data-demo=dispatch1]').click();await q.locator('#grid').waitFor();
  assert.equal(await q.locator('[data-act=deleteOrder]').count(),0);await c2.close();
 }
 console.log('cancel browser ok');
}finally{await browser.close();}
