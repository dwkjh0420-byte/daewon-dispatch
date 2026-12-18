// 12/18 정환(B안): 고객사는 오더 '취소 요청'만, 배차관리자가 확정·반려. 취소 건도 청구·지급은 남긴다(회차비).
import test from 'node:test';import assert from 'node:assert/strict';import {mkdtempSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {randomUUID} from 'node:crypto';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'cancel-')),'db.sqlite');
const demo=await import('../lib/demo.ts');const {alertText}=await import('../lib/alerts.ts');
const pw='Daewon!2026',tok=l=>demo.demoLogin(l,pw).accessToken;
const day=new Date(Date.now()+9*3600000+86400000).toISOString().slice(0,10);
const draft={pickupAt:day+'T09:30',origin:'취소 상차',destination:'인천 서구',tonnage:'5톤',cargo:'',notes:'',pickupMode:'time',arrivalMode:'instant',arrivalTime:''};
const find=(t,id)=>demo.demoRead(t).orders.find(o=>o.id===id);
test('customer requests, dispatcher confirms; bill stays',()=>{
 const c=tok('hanbit'),staff=tok('dispatch1'),id=randomUUID();
 demo.demoMutate(c,{type:'orders',rows:[{id,version:0,changes:draft}]});
 let o=find(staff,id);
 demo.demoMutate(staff,{type:'orders',rows:[{id,version:o.version,changes:{vehicle:'경기00아0000',driver:'기사',phone:'010-1234-5678',bill:150000,pay:120000}}]});
 o=find(c,id);assert.equal(o.status,'배차완료');
 assert.throws(()=>demo.demoMutate(c,{type:'order.cancel',id,version:o.version,act:'confirm'}),/배차관리자/);
 assert.throws(()=>demo.demoMutate(staff,{type:'order.cancel',id,version:o.version,act:'request'}),/고객사/);
 assert.throws(()=>demo.demoMutate(tok('mirae'),{type:'order.cancel',id,version:o.version,act:'request'}),/찾을 수 없/);
 demo.demoMutate(c,{type:'order.cancel',id,version:o.version,act:'request'});
 o=find(staff,id);assert.equal(o.cancelRequested,true);assert.equal(o.status,'배차완료');
 assert.throws(()=>demo.demoMutate(c,{type:'order.cancel',id,version:o.version,act:'request'}),/이미 취소를 요청/);
 const feed=demo.demoAlerts(staff,'r0').events.filter(e=>e.orderId===id);
 assert.match(feed.at(-1).title,/취소요청$/);
 demo.demoMutate(staff,{type:'order.cancel',id,version:o.version,act:'confirm'});
 o=find(staff,id);assert.equal(o.status,'취소');assert.equal(o.cancelRequested,false);assert.equal(o.bill,150000);assert.equal(o.pay,120000);
 assert.match(demo.demoAlerts(staff,'r0').events.filter(e=>e.orderId===id).at(-1).title,/오더취소$/);
 // 취소 건도 청구 금액(회차비)은 고칠 수 있다
 demo.demoMutate(staff,{type:'orders',rows:[{id,version:o.version,changes:{bill:50000}}]});
 o=find(staff,id);assert.equal(o.bill,50000);assert.equal(o.status,'취소');
 assert.throws(()=>demo.demoMutate(c,{type:'order.cancel',id,version:o.version,act:'request'}),/이미 취소된/);
});
test('dispatcher rejects a request on a pending order',()=>{
 const c=tok('hanbit'),staff=tok('dispatch1'),id=randomUUID();
 demo.demoMutate(c,{type:'orders',rows:[{id,version:0,changes:draft}]});
 demo.demoMutate(c,{type:'order.cancel',id,version:1,act:'request'});
 let o=find(staff,id);assert.equal(o.status,'배차전');assert.equal(o.cancelRequested,true);
 demo.demoMutate(staff,{type:'order.cancel',id,version:o.version,act:'reject'});
 o=find(c,id);assert.equal(o.cancelRequested,false);assert.equal(o.status,'배차전');
 assert.throws(()=>demo.demoMutate(staff,{type:'order.cancel',id,version:o.version,act:'reject'}),/요청이 없는/);
 // 관리자가 배차상태에서 바로 취소해도 된다(배차전 취소는 기사정보 없어도 됨)
 demo.demoMutate(staff,{type:'orders',rows:[{id,version:o.version,changes:{status:'취소'}}]});
 assert.equal(find(staff,id).status,'취소');
});
test('alert text names cancel events',()=>{
 const base={id:'1',at:'',kind:'edit',orderId:'o',companyId:'한빛산업',actor:'x',actorId:'',byRole:'customer'};
 const order={pickupAt:'2026-12-19T09:30',origin:'a',destination:'b',tonnage:'5톤',status:'배차전'};
 assert.equal(alertText({...base,fields:['cancelRequested'],order:{...order,cancelRequested:true}}).title,'한빛산업 취소요청');
 assert.equal(alertText({...base,fields:['status'],order:{...order,status:'취소'}}).title,'한빛산업 오더취소');
 assert.equal(alertText({...base,fields:['notes'],order}).title,'한빛산업 오더수정');
});
