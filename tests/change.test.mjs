// 12/19 정환: 고객사 오더 수정은 '수정요청' → 배차관리자 승인·반려, 고객 철회.
import test from 'node:test';import assert from 'node:assert/strict';import {mkdtempSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {randomUUID} from 'node:crypto';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'change-')),'db.sqlite');
const demo=await import('../lib/demo.ts');const {alertText}=await import('../lib/alerts.ts');
const pw='Daewon!2026',tok=l=>demo.demoLogin(l,pw).accessToken;
const day=new Date(Date.now()+9*3600000+86400000).toISOString().slice(0,10);
const draft={pickupAt:day+'T09:30',origin:'수정 상차',destination:'인천 서구',tonnage:'5톤',cargo:'화물',notes:'',pickupMode:'time',arrivalMode:'instant',arrivalTime:''};
const find=(t,id)=>demo.demoRead(t).orders.find(o=>o.id===id);
test('customer edit becomes a request; dispatcher approves',()=>{
 const c=tok('hanbit'),staff=tok('dispatch1'),id=randomUUID();
 demo.demoMutate(c,{type:'orders',rows:[{id,version:0,changes:draft}]});
 assert.throws(()=>demo.demoMutate(c,{type:'orders',rows:[{id,version:1,changes:{arrivalMode:'same',arrivalTime:'07:00'}}]}),e=>e.status===400);
 assert.throws(()=>demo.demoMutate(c,{type:'orders',rows:[{id,version:1,changes:{destination:'인천 서구'}}]}),/바뀐 내용/);
 demo.demoMutate(c,{type:'orders',rows:[{id,version:1,changes:{destination:'부산 강서구',tonnage:'5톤'}}]});
 let o=find(staff,id);assert.equal(o.destination,'인천 서구');assert.deepEqual(o.pendingChange.changes,{destination:'부산 강서구'});assert.equal(o.version,2);
 const ev=demo.demoAlerts(staff,'r0').events.filter(e=>e.orderId===id).at(-1);assert.match(ev.title,/수정요청$/);
 assert.throws(()=>demo.demoMutate(c,{type:'order.change',id,version:2,act:'approve'}),/배차관리자/);
 assert.throws(()=>demo.demoMutate(staff,{type:'order.change',id,version:2,act:'withdraw'}),/고객사/);
 // 고객 접수 건이지만 배차관리자 승인으로는 바뀐다
 demo.demoMutate(staff,{type:'order.change',id,version:2,act:'approve'});
 o=find(c,id);assert.equal(o.destination,'부산 강서구');assert.equal(o.pendingChange,undefined);assert.equal(o.version,3);
});
test('reject and withdraw keep the original',()=>{
 const c=tok('hanbit'),staff=tok('dispatch1'),id=randomUUID();
 demo.demoMutate(c,{type:'orders',rows:[{id,version:0,changes:draft}]});
 demo.demoMutate(c,{type:'orders',rows:[{id,version:1,changes:{cargo:'바꿈1'}}]});
 demo.demoMutate(staff,{type:'order.change',id,version:2,act:'reject'});
 assert.equal(find(c,id).cargo,'화물');assert.equal(find(c,id).pendingChange,undefined);
 demo.demoMutate(c,{type:'orders',rows:[{id,version:3,changes:{cargo:'바꿈2'}}]});
 demo.demoMutate(c,{type:'order.change',id,version:4,act:'withdraw'});
 assert.equal(find(staff,id).cargo,'화물');
 assert.throws(()=>demo.demoMutate(staff,{type:'order.change',id,version:5,act:'reject'}),/요청이 없는/);
 assert.equal(alertText({id:'1',at:'',kind:'edit',orderId:'o',companyId:'한빛산업',actor:'x',actorId:'',byRole:'customer',fields:['pendingChange'],order:{pickupAt:day+'T09:30',origin:'a',destination:'b',tonnage:'5톤',status:'배차전',pendingChange:true}}).title,'한빛산업 수정요청');
});
