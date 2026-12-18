import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'dispatch-bill-')),'db.sqlite');
const {demoLogin,demoRead,demoMutate}=await import('../lib/demo.ts');
const {columns,gridMarkup}=await import('../ui/grid-contract.ts');
const pw='Daewon!2026';
test('admins choose per company whether customers see the bill; pay stays hidden',()=>{
 const admin=demoLogin('admin',pw).accessToken,d1=demoLogin('dispatch1',pw).accessToken,hanbit=demoLogin('hanbit',pw).accessToken,mirae=demoLogin('mirae',pw).accessToken;
 const priced=o=>typeof o.bill==='number';
 assert.ok(!demoRead(hanbit).orders.some(priced),'기본은 비공개');
 assert.throws(()=>demoMutate(hanbit,{type:'billing.save',companyId:'한빛산업',showBill:true}),e=>e.status===403);
 assert.throws(()=>demoMutate(admin,{type:'billing.save',companyId:'없는업체',showBill:true}),e=>e.status===400);
 assert.throws(()=>demoMutate(admin,{type:'billing.save',companyId:'한빛산업',showBill:'yes'}),e=>e.status===400);
 demoMutate(d1,{type:'billing.save',companyId:'한빛산업',showBill:true});
 const seen=demoRead(hanbit);assert.ok(seen.orders.length&&seen.orders.every(priced));
 assert.ok(seen.orders.every(o=>o.pay===undefined&&o.billSource===undefined));
 assert.equal(seen.settings.find(s=>s.companyId==='한빛산업').showBill,true);
 assert.ok(!demoRead(mirae).orders.some(priced),'다른 업체는 그대로 비공개');
 // 단가 설정 저장이 공개 여부를 덮어쓰지 않는다.
 const cfg=demoRead(admin).settings.find(s=>s.companyId==='한빛산업');
 demoMutate(admin,{type:'settings.save',settings:{...cfg,showBill:false,rates:[{origin:'',destination:'인천',tonnage:'5톤',bill:150000}]}});
 assert.equal(demoRead(admin).settings.find(s=>s.companyId==='한빛산업').showBill,true);
 const id=randomUUID();demoMutate(hanbit,{type:'orders',rows:[{id,version:0,changes:{pickupAt:'2026-12-20T09:00',origin:'공장',destination:'인천',tonnage:'5톤',cargo:'부품',notes:'',pickupMode:'time',arrivalMode:'instant',arrivalTime:''}}]});
 assert.equal(demoRead(hanbit).orders.find(o=>o.id===id).bill,150000);
 demoMutate(admin,{type:'billing.save',companyId:'한빛산업',showBill:false});
 assert.ok(!demoRead(hanbit).orders.some(priced));
 assert.ok(demoRead(admin).audit.some(a=>a.action==='청구금액 공개'));
});
test('customer grid shows a bill column only when the company is public',()=>{
 assert.ok(!columns(false).some(c=>c.key==='bill'));
 assert.ok(columns(false,true).some(c=>c.key==='bill'));
 assert.ok(!columns(true,true).some(c=>c.key==='bill'));
 assert.match(gridMarkup({bill:210000},'bill',false),/210,000/);
 assert.match(gridMarkup({bill:0},'bill',false),/확인 중/);
});
test('cargo is optional; origin, destination and tonnage stay required',()=>{
 const customer=demoLogin('mirae',pw).accessToken,id=randomUUID();
 const base={pickupAt:'2026-12-21T09:00',origin:'공장',destination:'인천',tonnage:'5톤',notes:'',pickupMode:'time',arrivalMode:'instant',arrivalTime:''};
 demoMutate(customer,{type:'orders',rows:[{id,version:0,changes:base}]});
 assert.equal(demoRead(customer).orders.find(o=>o.id===id).cargo,'');
 assert.throws(()=>demoMutate(customer,{type:'orders',rows:[{id:randomUUID(),version:0,changes:{...base,tonnage:''}}]}),e=>e.status===400);
 assert.equal(gridMarkup({tonnage:'5톤',cargo:'',palletCount:0},'load',false).includes(' · '),false);
 assert.match(gridMarkup({pickupAt:'2026-12-21T09:00',origin:'공장',pickupMode:'time'},'pickupStop',false,undefined,true),/12\/21/);
});
