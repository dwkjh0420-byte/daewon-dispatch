// 12/18 정환: 알림 누르면 그 업체·날짜만, 신규·수정 뱃지, 고객 접수 내용 잠금(배차관리자), 최종 수정자, 총관리자 고객사 계정 삭제.
import {createRequire} from 'node:module';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'dispatch-badge-')),'qa.sqlite');
const {serveDemo}=await import('../scripts/demo-app.mjs');
const {demoLogin,demoMutate,demoRead}=await import('../lib/demo.ts');
let chromium;try{({chromium}=createRequire(import.meta.url)('playwright'));}catch{({chromium}=createRequire(join(dirname(process.execPath),'../node_modules/playwright/package.json'))('playwright'));}
const day=new Date(Date.now()+9*3600000).toISOString().slice(0,10),pw='Daewon!2026';
const order=(origin)=>({pickupAt:day+'T23:30',origin,originName:origin,destination:'인천 서구',tonnage:'5톤',cargo:'',notes:'',pickupMode:'time',arrivalMode:'instant',arrivalTime:''});
const first=randomUUID();demoMutate(demoLogin('hanbit',pw).accessToken,{type:'orders',rows:[{id:first,version:0,changes:order('뱃지기존')}]});
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe'});
const shots=process.env.SHOTS;
const ctxFor=async()=>{const ctx=await browser.newContext({viewport:{width:1440,height:900},timezoneId:'Asia/Seoul'});
 await ctx.route('http://localhost:4177/**',async route=>{const req=route.request();const res=await serveDemo(new Request(req.url(),{method:req.method(),headers:await req.allHeaders(),body:req.postDataBuffer()||undefined}));await route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:Buffer.from(await res.arrayBuffer())});});return ctx;};
try{
 const ctx=await ctxFor();const p=await ctx.newPage(),errors=[];p.on('pageerror',e=>errors.push(e.message));
 await p.goto('http://localhost:4177/');await p.locator('[data-demo=dispatch1]').click();await p.locator('#grid').waitFor();
 await p.getByText('뱃지기존').first().waitFor();
 assert.equal(await p.locator('.seen-badge').count(),0,'처음 쓰는 PC는 지금 오더를 본 것으로 시작');
 // 고객사가 새 오더를 넣고, 기존 오더 하차지를 바꾼다
 const fresh=randomUUID(),cust=demoLogin('hanbit',pw).accessToken;
 demoMutate(cust,{type:'orders',rows:[{id:fresh,version:0,changes:order('뱃지신규')}]});
 demoMutate(cust,{type:'orders',rows:[{id:first,version:1,changes:{destination:'인천 중구'}}]});
 await p.evaluate(()=>window.__dwRefresh());await p.locator('.seen-badge.new').first().waitFor();
 await p.locator('.seen-badge.edit').first().waitFor();
 assert.match(await p.locator('.nav-badge').innerText(),/2/);
 if(shots)await p.screenshot({path:shots+'/뱃지.png'});
 // 알림 누르기: 수정 칸 없이 그 업체만
 await p.evaluate(id=>window.__dwOpen(id),fresh);await p.waitForTimeout(400);
 assert.equal(await p.locator('#quickOrder').count(),0,'알림은 수정 칸을 열지 않는다');
 // 행 열기: 잠금 안내, 상·하차 칸 읽기 전용, 뱃지 사라짐
 await p.locator('#grid').getByText('뱃지기존').first().click();await p.locator('#quickOrder').waitFor({timeout:3000}).catch(()=>{});
 if(await p.locator('#quickOrder').count()===0){await p.locator('#grid').getByText('뱃지기존').first().dblclick();await p.locator('#quickOrder').waitFor();}
 await p.locator('.lock-note').waitFor();
 assert.equal(await p.locator('#quickOrder [name=destination]').evaluate(el=>el.readOnly),true);
 assert.equal(await p.locator('#quickOrder [name=tonnage]').evaluate(el=>el.disabled||el.readOnly),true);
 if(shots)await p.screenshot({path:shots+'/잠금.png'});
 await p.locator('[data-act=cancelRow]').first().click().catch(()=>{});
 await p.waitForTimeout(300);
 assert.match(await p.locator('.nav-badge').innerText(),/^1$/);
 // 12/18 정환: 뱃지를 한 번 누르면 사라진다(수정 칸은 안 열림)
 await p.locator('button.seen-badge.new').first().click();await p.waitForTimeout(300);assert.equal(await p.locator('#quickOrder').count(),0);
 assert.equal(await p.locator('.seen-badge').count(),0);assert.equal(await p.locator('.nav-badge').count(),0);
 // 최종 수정자
 assert.ok((await p.locator('#grid').innerText()).includes('수정'));
 assert.deepEqual(errors,[]);await ctx.close();
 // 총관리자 고객사 계정 삭제(두 번 눌러야 삭제)
 demoMutate(demoLogin('admin',pw).accessToken,{type:'account.create',companyId:'삭제업체',name:'삭제',loginId:'delui01',password:'Delete!2026'});
 const c2=await ctxFor();const q=await c2.newPage();await q.goto('http://localhost:4177/');await q.locator('[data-demo=admin]').click();
 await q.locator('button[data-page=accounts]').click();await q.locator('[data-folder="삭제업체"]').click();
 const id=demoRead(demoLogin('admin',pw).accessToken).accounts.find(a=>a.loginId==='delui01').id;
 await q.locator('[data-manage="'+id+'"]').click();await q.locator('[data-act=deleteAccount]').click();
 assert.match(await q.locator('[data-act=deleteAccount]').innerText(),/한 번 더/);
 if(shots)await q.screenshot({path:shots+'/계정삭제.png'});
 await q.locator('[data-act=deleteAccount]').click();await q.getByText('delui01 계정을 삭제했습니다').waitFor();
 assert.ok(!demoRead(demoLogin('admin',pw).accessToken).accounts.some(a=>a.loginId==='delui01'));
 await c2.close();
 console.log('badge browser ok');
}finally{await browser.close();}
