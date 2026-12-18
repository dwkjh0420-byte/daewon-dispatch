// 12/18: 배차관리자는 내 업체가 기본, '전체 업체'로 다른 업체 오더도 본다. 담당업체는 본인만 고른다.
import {createRequire} from 'node:module';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'dispatch-scope-')),'qa.sqlite');
const {serveDemo}=await import('../scripts/demo-app.mjs');
const {demoLogin,demoMutate}=await import('../lib/demo.ts');
let chromium;try{({chromium}=createRequire(import.meta.url)('playwright'));}catch{({chromium}=createRequire(join(dirname(process.execPath),'../node_modules/playwright/package.json'))('playwright'));}
const day=new Date(Date.now()+9*3600000).toISOString().slice(0,10),pw='Daewon!2026';
const add=(login,origin)=>demoMutate(demoLogin(login,pw).accessToken,{type:'orders',rows:[{id:randomUUID(),version:0,changes:{pickupAt:day+'T23:30',origin,originName:origin,destination:'인천 서구',tonnage:'5톤',cargo:'',notes:'',pickupMode:'time',arrivalMode:'instant',arrivalTime:''}}]});
add('hanbit','한빛범위확인');add('mirae','미래범위확인');
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe'});
const shots=process.env.SHOTS;
try{
 for(const width of [1440,390]){
  const ctx=await browser.newContext({viewport:{width,height:900},timezoneId:'Asia/Seoul'});
  await ctx.route('http://localhost:4177/**',async route=>{const req=route.request();const res=await serveDemo(new Request(req.url(),{method:req.method(),headers:await req.allHeaders(),body:req.postDataBuffer()||undefined}));await route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:Buffer.from(await res.arrayBuffer())});});
  const p=await ctx.newPage(),errors=[];p.on('pageerror',e=>errors.push(e.message));
  await p.goto('http://localhost:4177/');await p.locator('[data-demo=dispatch1]').click();
  await p.locator('[data-act=scopeMine]').waitFor();
  const text=()=>p.locator('#grid').innerText();
  // 기본: 내 업체(한빛산업)만
  assert.match(await p.locator('[data-act=scopeMine]').innerText(),/내 업체 1곳/);
  assert.ok((await text()).includes('한빛범위확인'));assert.ok(!(await text()).includes('미래범위확인'));
  if(shots)await p.screenshot({path:shots+'/내업체-'+width+'.png'});
  // 전체 업체: 휴무자 업체도 보인다
  await p.locator('[data-act=scopeAll]').click();await p.getByText('미래범위확인').first().waitFor();
  assert.ok((await text()).includes('한빛범위확인'));
  await p.getByText('알림은 계속 내 업체 것만',{exact:false}).waitFor();
  if(shots)await p.screenshot({path:shots+'/전체업체-'+width+'.png'});
  await p.locator('[data-act=scopeMine]').click();await p.waitForTimeout(200);
  assert.ok(!(await text()).includes('미래범위확인'));
  // 내 업체 고르기: 미래정공 추가 → 저장 뒤 내 업체 2곳
  await p.locator('[data-act=myCompanies]').click();await p.locator('.company-picker').waitFor();
  if(shots)await p.screenshot({path:shots+'/업체고르기-'+width+'.png'});
  await p.locator('.pick:has-text("미래정공") input').check();await p.locator('dialog button[type=submit]').click();
  await p.getByText('내 업체 2곳').waitFor();assert.ok((await text()).includes('미래범위확인'));
  await p.locator('[data-act=myCompanies]').click();await p.locator('.pick:has-text("미래정공") input').uncheck();await p.locator('dialog button[type=submit]').click();
  await p.getByText('내 업체 1곳').waitFor();
  assert.deepEqual(errors,[]);await ctx.close();
 }
 // 총관리자: 배차관리자 목록에 남의 담당업체 버튼이 없다
 const ctx=await browser.newContext({viewport:{width:1440,height:900},timezoneId:'Asia/Seoul'});
 await ctx.route('http://localhost:4177/**',async route=>{const req=route.request();const res=await serveDemo(new Request(req.url(),{method:req.method(),headers:await req.allHeaders(),body:req.postDataBuffer()||undefined}));await route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:Buffer.from(await res.arrayBuffer())});});
 const p=await ctx.newPage();await p.goto('http://localhost:4177/');await p.locator('[data-demo=admin]').click();await p.locator('select[name=ownerFilter]').waitFor();
 assert.equal(await p.locator('[data-act=scopeAll]').count(),0);
 console.log('scope browser ok');
}finally{await browser.close();}
