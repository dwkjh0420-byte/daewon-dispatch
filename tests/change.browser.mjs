// 12/18 정환(B안): 고객사 '취소 요청' → 배차관리자 '취소 확정'·'반려'. 취소 건 청구 유지.
import {createRequire} from 'node:module';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'dispatch-change-')),'qa.sqlite');
const {serveDemo}=await import('../scripts/demo-app.mjs');
const {demoLogin,demoMutate,demoRead}=await import('../lib/demo.ts');
let chromium;try{({chromium}=createRequire(import.meta.url)('playwright'));}catch{({chromium}=createRequire(join(dirname(process.execPath),'../node_modules/playwright/package.json'))('playwright'));}
const day=new Date(Date.now()+9*3600000).toISOString().slice(0,10),pw='Daewon!2026';
const order=(origin)=>({pickupAt:day+'T23:30',origin,originName:origin,destination:'인천 서구',tonnage:'5톤',cargo:'',notes:'',pickupMode:'time',arrivalMode:'instant',arrivalTime:''});
const a=randomUUID(),b=randomUUID(),cust=demoLogin('hanbit',pw).accessToken,staffTok=demoLogin('dispatch1',pw).accessToken;
demoMutate(cust,{type:'orders',rows:[{id:a,version:0,changes:order('수정검증A')},{id:b,version:0,changes:order('수정검증B')}]});
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe'});
const shots=process.env.SHOTS;
const ctxFor=async()=>{const ctx=await browser.newContext({viewport:{width:1440,height:900},timezoneId:'Asia/Seoul'});
 await ctx.route('http://localhost:4177/**',async route=>{const req=route.request();const res=await serveDemo(new Request(req.url(),{method:req.method(),headers:await req.allHeaders(),body:req.postDataBuffer()||undefined}));await route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:Buffer.from(await res.arrayBuffer())});});return ctx;};
const row=(p,name)=>p.locator('#grid tr',{hasText:name});
const edit=async(p,name,cargo)=>{await row(p,name).locator('td').nth(1).dblclick();const f=p.locator('#quickOrder');await f.waitFor();await f.locator('[name=cargo]').fill(cargo);await f.locator('button[type=submit]').click();await p.locator('#toast',{hasText:'수정 요청을 보냈습니다'}).waitFor();await row(p,name).locator('.change-tag').waitFor();await p.evaluate(()=>{const t=document.querySelector('#toast');if(t)t.hidden=true;});};
try{
 { // 고객사: 화면에서 수정 → 바로 반영 안 되고 수정요청
  const ctx=await ctxFor();const p=await ctx.newPage(),errors=[];p.on('pageerror',e=>errors.push(e.message));
  await p.goto('http://localhost:4177/');await p.locator('[data-demo=hanbit]').click();await p.locator('#grid').waitFor();
  await edit(p,'수정검증A','파렛트 10개');await edit(p,'수정검증B','박스 20개');
  await row(p,'수정검증A').locator('.change-tag').waitFor();
  assert.match(await row(p,'수정검증A').locator('.change-diff').innerText(),/파렛트 10개/);
  const s=demoRead(cust).orders.find(o=>o.id===a);assert.equal(s.cargo,'');assert.equal(s.pendingChange.changes.cargo,'파렛트 10개');
  if(shots)await p.screenshot({path:shots+'/수정요청-고객사.png'});
  assert.deepEqual(errors,[]);await ctx.close();
 }
 { // 배차관리자: A 승인, B 반려
  const ctx=await ctxFor();const p=await ctx.newPage(),errors=[];p.on('pageerror',e=>errors.push(e.message));
  await p.goto('http://localhost:4177/');await p.locator('[data-demo=dispatch1]').click();await p.locator('#grid').waitFor();
  await row(p,'수정검증A').locator('[data-change=approve]').waitFor();
  if(shots)await p.screenshot({path:shots+'/수정요청-배차관리자.png'});
  await row(p,'수정검증A').locator('[data-change=approve]').click();await p.getByText(/승인/).first().waitFor();
  await row(p,'수정검증B').locator('[data-change=reject]').click();await p.getByText(/반려/).first().waitFor();
  await p.waitForTimeout(300);
  const s=demoRead(staffTok).orders,A=s.find(o=>o.id===a),B=s.find(o=>o.id===b);
  assert.equal(A.cargo,'파렛트 10개');assert.ok(!A.pendingChange);assert.equal(B.cargo,'');assert.ok(!B.pendingChange);
  assert.equal(await row(p,'수정검증A').locator('.change-tag').count(),0);
  if(shots)await p.screenshot({path:shots+'/수정승인-배차관리자.png'});
  assert.deepEqual(errors,[]);await ctx.close();
 }
 { // 고객사: 다시 요청 후 철회
  const ctx=await ctxFor();const p=await ctx.newPage(),errors=[];p.on('pageerror',e=>errors.push(e.message));
  await p.goto('http://localhost:4177/');await p.locator('[data-demo=hanbit]').click();await p.locator('#grid').waitFor();
  await edit(p,'수정검증B','박스 30개');
  await row(p,'수정검증B').locator('[data-change=withdraw]').click();await p.getByText(/철회/).first().waitFor();
  await p.waitForTimeout(300);
  const B=demoRead(cust).orders.find(o=>o.id===b);assert.ok(!B.pendingChange);assert.equal(B.cargo,'');
  assert.deepEqual(errors,[]);await ctx.close();
 }
 console.log('change browser ok');
}finally{await browser.close();}
