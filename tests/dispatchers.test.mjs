import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'dispatch-staff-')),'db.sqlite');
const {demoLogin,demoRead,demoMutate}=await import('../lib/demo.ts');
const pw='Daewon!2026';
test('master creates dispatchers; only master manages staff; dispatchers pick their own companies (master cannot)',()=>{
 const master=demoLogin('admin',pw).accessToken,d1=demoLogin('dispatch1',pw).accessToken;
 const me=demoRead(master);assert.equal(me.actor.master,true);
 assert.equal(demoRead(d1).actor.master,false);assert.deepEqual(demoRead(d1).actor.companies,['한빛산업']);
 assert.throws(()=>demoMutate(d1,{type:'account.create',role:'admin',loginId:'dispatch9',name:'몰래',companyId:'',password:pw}),e=>e.status===403);
 demoMutate(master,{type:'account.create',role:'admin',loginId:'dispatch2',name:'배차관리자2',companyId:'',password:pw});
 const d2=demoLogin('dispatch2',pw).accessToken,d2id=demoRead(d2).actor.id,d1id=demoRead(d1).actor.id;
 assert.equal(demoRead(d2).actor.role,'admin');assert.deepEqual(demoRead(d2).actor.companies,[]);
 demoMutate(d2,{type:'companies.save',id:d2id,companies:['미래정공','한빛산업']});
 assert.deepEqual(demoRead(d2).actor.companies,['미래정공','한빛산업']);
 assert.throws(()=>demoMutate(d2,{type:'companies.save',id:d1id,companies:[]}),e=>e.status===403);
 assert.throws(()=>demoMutate(d2,{type:'companies.save',id:d2id,companies:['a','a']}),e=>e.status===400);
 // 담당업체는 본인만 고른다: 총관리자도 남의 담당업체를 못 바꾼다.
 assert.throws(()=>demoMutate(master,{type:'companies.save',id:d1id,companies:['미래정공']}),e=>e.status===403);
 assert.throws(()=>demoMutate(master,{type:'companies.save',id:me.actor.id,companies:['미래정공']}),e=>e.status===403);
 assert.deepEqual(demoRead(d1).actor.companies,['한빛산업']);
 // 담당업체와 상관없이 배차관리자는 모든 업체 오더를 본다.
 assert.deepEqual([...new Set(demoRead(d1).orders.map(o=>o.companyId))].sort(),[...new Set(demoRead(master).orders.map(o=>o.companyId))].sort());
 assert.throws(()=>demoMutate(d1,{type:'account.update',id:d2id,active:false}),e=>e.status===403);
 assert.throws(()=>demoMutate(master,{type:'account.update',id:me.actor.id,active:false}),e=>e.status===403);
 demoMutate(master,{type:'account.update',id:d2id,active:false});
 assert.throws(()=>demoRead(d2),e=>e.status===401);
 // 배차관리자도 고객사 계정은 만들 수 있다.
 demoMutate(d1,{type:'account.create',loginId:'newco',name:'신규 담당',companyId:'신규상사',password:pw});
 assert.ok(demoRead(master).accounts.some(a=>a.loginId==='newco'&&a.role==='customer'));
});
test('urgent flag is saved by customers and dispatchers and must be boolean',()=>{
 const customer=demoLogin('hanbit',pw).accessToken,d1=demoLogin('dispatch1',pw).accessToken,id=randomUUID();
 const base={pickupAt:'2026-12-10T18:00',origin:'공장',destination:'인천',tonnage:'5톤',cargo:'긴급',notes:'',pickupMode:'time',arrivalMode:'instant',arrivalTime:''};
 assert.throws(()=>demoMutate(customer,{type:'orders',rows:[{id,version:0,changes:{...base,urgent:'yes'}}]}),e=>e.status===400);
 demoMutate(customer,{type:'orders',rows:[{id,version:0,changes:{...base,urgent:true}}]});
 assert.equal(demoRead(customer).orders.find(o=>o.id===id).urgent,true);
 demoMutate(d1,{type:'orders',rows:[{id,version:1,changes:{urgent:false}}]});
 assert.equal(demoRead(customer).orders.find(o=>o.id===id).urgent,false);
 const plain=randomUUID();demoMutate(customer,{type:'orders',rows:[{id:plain,version:0,changes:base}]});
 assert.equal(demoRead(customer).orders.find(o=>o.id===plain).urgent,false);
});
test('pickup timing marks overdue and imminent unassigned orders and sorts them first',async()=>{
 const {stripTypeScriptTypes}=await import('node:module');const {readFileSync,writeFileSync}=await import('node:fs');
 const dir=mkdtempSync(join(tmpdir(),'grid-'));
 writeFileSync(join(dir,'view.mjs'),stripTypeScriptTypes(readFileSync(new URL('../ui/view.ts',import.meta.url),'utf8')));
 writeFileSync(join(dir,'grid.mjs'),stripTypeScriptTypes(readFileSync(new URL('../ui/grid-contract.ts',import.meta.url),'utf8')).replace("from './view.ts'","from './view.mjs'"));
 const g=await import(join(dir,'grid.mjs'));
 const now=Date.parse('2026-12-10T05:00:00Z'); // 14:00 KST
 const o=(pickupAt,status='배차전',urgent=false)=>({id:pickupAt+status,pickupAt,status,urgent});
 assert.equal(g.minutesToPickup(o('2026-12-10T15:30'),now),90);
 assert.equal(g.timing(o('2026-12-10T13:00'),now),'overdue');
 assert.equal(g.timing(o('2026-12-10T15:30'),now),'soon');
 assert.equal(g.timing(o('2026-12-10T17:00'),now),'');
 assert.equal(g.timing(o('2026-12-10T13:00','배차완료'),now),'past');
 assert.equal(g.span(-105),'1시간 45분');
});
test('row colours: only same-day (instant) unassigned orders, orange after 1h and red after 3h late',async()=>{
 const {stripTypeScriptTypes}=await import('node:module');const {readFileSync,writeFileSync,mkdtempSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const dir=mkdtempSync(join(tmpdir(),'late-'));writeFileSync(join(dir,'view.mjs'),'export const cols=[];export const deskCols=[];export const esc=s=>String(s);export const badge=s=>s;');
 writeFileSync(join(dir,'grid.mjs'),stripTypeScriptTypes(readFileSync(new URL('../ui/grid-contract.ts',import.meta.url),'utf8')).replace("from './view.ts'","from './view.mjs'"));
 const g=await import(join(dir,'grid.mjs'));const now=Date.parse('2026-12-10T05:00:00Z');// = KST 14:00
 const o=(pickupAt,arrivalMode='instant',status='배차전')=>({pickupAt,arrivalMode,status});
 assert.equal(g.lateLevel(o('2026-12-10T13:30'),now),'');assert.equal(g.lateLevel(o('2026-12-10T13:00'),now),'orange');
 assert.equal(g.lateLevel(o('2026-12-10T11:00'),now),'red');assert.equal(g.lateLevel(o('2026-12-10T08:00','next'),now),'');
 assert.equal(g.lateLevel(o('2026-12-10T08:00','instant','배차완료'),now),'');
});
test('orders saved before arrival modes existed count as same-day (instant)',async()=>{
 const {stripTypeScriptTypes}=await import('node:module');const {readFileSync,writeFileSync,mkdtempSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const dir=mkdtempSync(join(tmpdir(),'late2-'));writeFileSync(join(dir,'view.mjs'),'export const cols=[];export const deskCols=[];export const esc=s=>String(s);export const badge=s=>s;');
 writeFileSync(join(dir,'grid.mjs'),stripTypeScriptTypes(readFileSync(new URL('../ui/grid-contract.ts',import.meta.url),'utf8')).replace("from './view.ts'","from './view.mjs'"));
 const g=await import(join(dir,'grid.mjs'));assert.equal(g.lateLevel({pickupAt:'2026-12-10T08:00',status:'배차전'},Date.parse('2026-12-10T05:00:00Z')),'red');
 assert.equal(g.createdLabel('2026-12-17T08:22:00.000Z'),'12/17 17:22');
});
