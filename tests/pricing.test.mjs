import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {pricedBill,distanceBill,validateSettings} from '../lib/dispatch-rules.ts';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'dispatch-pricing-')),'db.sqlite');
const {demoLogin,demoRead,demoMutate}=await import('../lib/demo.ts');
const bands=[{tonnage:'5톤',maxKm:30,bill:150000},{tonnage:'5톤',maxKm:60,bill:210000},{tonnage:'1톤',maxKm:30,bill:70000}];
const base={companyId:'한빛산업',version:0,origins:['1공장'],defaultOrigin:'',lockedOrigin:false,quoteFile:'견적.xlsx',rates:[{origin:'',destination:'인천',tonnage:'5톤',bill:250000}],distanceRates:bands};

test('region rate wins, then the shortest distance band that covers the road distance',()=>{
 assert.deepEqual(pricedBill({origin:'1공장',destination:'인천',tonnage:'5톤',distanceKm:20},base),{bill:250000,rule:'region'});
 assert.deepEqual(pricedBill({origin:'1공장',destination:'평택',tonnage:'5t',distanceKm:20},base),{bill:150000,rule:'distance'});
 assert.equal(distanceBill({tonnage:'5톤',distanceKm:30},bands),150000);
 assert.equal(distanceBill({tonnage:'5톤',distanceKm:30.1},bands),210000);
 assert.equal(distanceBill({tonnage:'5톤',distanceKm:61},bands),undefined);
 assert.equal(distanceBill({tonnage:'5톤',distanceKm:null},bands),undefined);
 assert.equal(distanceBill({tonnage:'차종 확인',distanceKm:10},bands),undefined);
 assert.equal(pricedBill({origin:'',destination:'평택',tonnage:'11톤',distanceKm:10},base),undefined);
});

test('distance bands are validated and kept per company',()=>{
 for(const bad of [[{tonnage:'',maxKm:10,bill:1}],[{tonnage:'5톤',maxKm:0,bill:1}],[{tonnage:'5톤',maxKm:10,bill:-1}],[{tonnage:'5톤',maxKm:10,bill:1},{tonnage:'5t',maxKm:10,bill:2}]])
  assert.throws(()=>validateSettings({...base,distanceRates:bad}),e=>e.status===400);
 validateSettings({...base,distanceRates:undefined});
 const admin=demoLogin('admin','Daewon!2026').accessToken,customer=demoLogin('hanbit','Daewon!2026').accessToken;
 demoMutate(admin,{type:'settings.save',settings:base});
 demoMutate(customer,{type:'origins.save',companyId:'한빛산업',version:1,origins:['1공장','2공장']});
 assert.deepEqual(demoRead(admin).settings.find(s=>s.companyId==='한빛산업').distanceRates,bands);
 assert.deepEqual(demoRead(customer).settings[0].distanceRates,[]);
 assert.equal(demoRead(admin).settings.find(s=>s.companyId==='미래정공')?.distanceRates?.length??0,0);
 const id=randomUUID();
 demoMutate(customer,{type:'orders',rows:[{id,version:0,changes:{pickupAt:'2026-12-03T10:00',origin:'1공장',destination:'평택',tonnage:'5톤',cargo:'부품',notes:'',distanceKm:45}}]});
 let row=demoRead(admin).orders.find(o=>o.id===id);assert.equal(row.bill,210000);assert.equal(row.billSource,'quote');
 demoMutate(admin,{type:'settings.save',settings:{...base,version:2,distanceRates:[{tonnage:'5톤',maxKm:50,bill:190000}]}});
 demoMutate(admin,{type:'rates.apply',companyId:'한빛산업',version:3});
 row=demoRead(admin).orders.find(o=>o.id===id);assert.equal(row.bill,190000);
});

test('a wide Excel rate sheet (distance rows × vehicle columns) pastes into 189 distance bands',async()=>{
 const {readFileSync}=await import('node:fs');
 const {bandsFromText}=await import('../ui/pricing.ts');
 const bandsIn=bandsFromText(readFileSync(new URL('./fixtures/distance-rates.tsv',import.meta.url),'utf8'));
 assert.equal(bandsIn.length,21*9);
 assert.deepEqual([...new Set(bandsIn.map(b=>b.tonnage))],['1톤','1.4톤','2.5톤','3.5톤','3.5톤 광폭','5톤','5축 (7.5~8.5m)','11톤(~9m)','11톤(10.2m)']);
 validateSettings({...base,distanceRates:bandsIn});
 const s={rates:[],distanceRates:bandsIn},at=(tonnage,distanceKm)=>pricedBill({origin:'',destination:'',tonnage,distanceKm},s)?.bill;
 assert.equal(at('1톤',3),35000);assert.equal(at('1톤',5),35000);assert.equal(at('1톤',5.1),40000);
 assert.equal(at('5톤',45),150000);assert.equal(at('3.5톤 광폭',200),250000);assert.equal(at('3.5톤',200),260000);
 assert.equal(at('5축',100),230000);assert.equal(at('11톤(10.2m)',400),570000);
 assert.equal(at('11톤',50),undefined,'two 11톤 columns: needs the exact vehicle');
 assert.equal(at('1톤',401),undefined);
});
