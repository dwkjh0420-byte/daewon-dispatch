// 12/18 정환: 고객사가 비밀번호를 직접 바꾸고, '담당자 관리'에서 담당자를 추가한다(아이디 자동 print01 → print02).
import {createRequire} from 'node:module';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import assert from 'node:assert/strict';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'dispatch-contacts-')),'qa.sqlite');
const {serveDemo}=await import('../scripts/demo-app.mjs');
const {demoLogin,demoMutate}=await import('../lib/demo.ts');
let chromium;try{({chromium}=createRequire(import.meta.url)('playwright'));}catch{({chromium}=createRequire(join(dirname(process.execPath),'../node_modules/playwright/package.json'))('playwright'));}
demoMutate(demoLogin('admin','Daewon!2026').accessToken,{type:'account.create',companyId:'프린트박스',name:'김담당',loginId:'print01',password:'Print!2026'});
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe'});
const shots=process.env.SHOTS;
try{
 for(const width of [1440,390]){
  const ctx=await browser.newContext({viewport:{width,height:900},timezoneId:'Asia/Seoul'});
  await ctx.route('http://localhost:4177/**',async route=>{const req=route.request();const res=await serveDemo(new Request(req.url(),{method:req.method(),headers:await req.allHeaders(),body:req.postDataBuffer()||undefined}));await route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:Buffer.from(await res.arrayBuffer())});});
  const p=await ctx.newPage(),errors=[];p.on('pageerror',e=>errors.push(e.message));
  const pw=width===1440?'Print!2026':'Newpass!2026',next=width===1440?'Newpass!2026':'Again!20261';
  await p.goto('http://localhost:4177/');
  await p.fill('#loginForm [name=loginId]','print01');await p.fill('#loginForm [name=password]',pw);await p.locator('#loginForm button.primary').click();
  if(width===390)await p.locator('[data-act=menu]').click();
  await p.locator('button[data-page=accounts]').click();
  await p.getByRole('heading',{name:'담당자 관리'}).waitFor();
  await p.locator('[data-act=contact]').click();await p.fill('dialog [name=name]',width===1440?'이담당':'박담당');await p.fill('dialog [name=password]','Second!2026');
  if(shots)await p.screenshot({path:shots+'/담당자추가-'+width+'.png'});
  await p.locator('dialog button[type=submit]').click();
  const id=width===1440?'print02':'print03';
  await p.getByText('새 아이디는 '+id).waitFor();
  assert.ok((await p.locator('#body').innerText()).includes(id));
  if(shots)await p.screenshot({path:shots+'/담당자목록-'+width+'.png'});
  if(width===390)await p.locator('[data-act=menu]').click();
  await p.locator('[data-act=myPassword]').click();
  await p.fill('dialog [name=current]','wrong-password');await p.fill('dialog [name=password]',next);await p.fill('dialog [name=confirm]',next);
  await p.locator('dialog button[type=submit]').click();await p.getByText('현재 비밀번호가 맞지 않습니다').waitFor();
  await p.fill('dialog [name=current]',pw);
  if(shots)await p.screenshot({path:shots+'/비밀번호변경-'+width+'.png'});
  await p.locator('dialog button[type=submit]').click();await p.getByText('비밀번호를 바꿨습니다').waitFor();
  assert.ok(demoLogin('print01',next).accessToken);
  assert.deepEqual(errors,[]);await ctx.close();
 }
 console.log('contacts browser ok');
}finally{await browser.close();}
