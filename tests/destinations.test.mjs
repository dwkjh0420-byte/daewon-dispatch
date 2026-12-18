import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'dispatch-destinations-')),'db.sqlite');
const {demoLogin,demoRead,demoMutate}=await import('../lib/demo.ts');
const pw='Daewon!2026';
test('customers save a shared destination list with an unloading note; other settings stay intact',()=>{
 const admin=demoLogin('admin',pw).accessToken,customer=demoLogin('hanbit',pw).accessToken;
 const settings={companyId:'한빛산업',version:0,origins:['1공장','2공장'],defaultOrigin:'1공장',lockedOrigin:false,rates:[{origin:'',destination:'인천',tonnage:'5톤',bill:250000}],quoteFile:'견적.xlsx'};
 demoMutate(admin,{type:'settings.save',settings});
 const list=[{origin:'1공장',name:'대용익산',destination:'평택 물류센터',note:'후문 하차 · 도착 전 연락'},{origin:'2공장',name:'',destination:'평택 물류센터',note:''}];
 demoMutate(customer,{type:'destinations.save',companyId:'한빛산업',version:1,destinations:list});
 const saved=demoRead(customer).settings.find(s=>s.companyId==='한빛산업');
 assert.equal(saved.version,2);assert.deepEqual(saved.destinations,list);assert.deepEqual(saved.origins,['1공장','2공장']);
 // 다른 회사·오래된 버전·중복·긴 특이사항은 거부
 assert.throws(()=>demoMutate(customer,{type:'destinations.save',companyId:'미래정공',version:0,destinations:[]}),e=>e.status===403);
 assert.throws(()=>demoMutate(customer,{type:'destinations.save',companyId:'한빛산업',version:1,destinations:[]}),e=>e.status===409);
 assert.throws(()=>demoMutate(customer,{type:'destinations.save',companyId:'한빛산업',version:2,destinations:[list[0],{origin:'1 공장',name:'대용 익산',destination:'평택물류센터'}]}),e=>e.status===400);
 assert.throws(()=>demoMutate(customer,{type:'destinations.save',companyId:'한빛산업',version:2,destinations:[{...list[0],note:'가'.repeat(501)}]}),e=>e.status===400);
 // 상차지 없이도 저장(업체 공통 목록)
 demoMutate(customer,{type:'destinations.save',companyId:'한빛산업',version:2,destinations:[...list,{name:'음성센터',destination:'충북 음성군 대소면 1',note:''}]});
 demoMutate(customer,{type:'destinations.save',companyId:'한빛산업',version:3,destinations:list});
 // 상차지 목록 저장·관리자 업체 설정 저장 뒤에도 등록 하차지는 남는다
 demoMutate(customer,{type:'origins.save',companyId:'한빛산업',version:4,origins:['1공장','2공장','3공장'],originNames:[{origin:'1공장',name:'대원 1공장'}]});
 assert.throws(()=>demoMutate(customer,{type:'origins.save',companyId:'한빛산업',version:5,origins:['1공장'],originNames:[{origin:'없는주소',name:'x'}]}),e=>e.status===400);
 const after=demoRead(admin).settings.find(s=>s.companyId==='한빛산업');
 assert.deepEqual(after.destinations,list);assert.deepEqual(after.originNames,[{origin:'1공장',name:'대원 1공장'}]);
 demoMutate(admin,{type:'settings.save',settings:{...after,destinations:[]}});
 const kept=demoRead(admin).settings.find(s=>s.companyId==='한빛산업');assert.deepEqual(kept.destinations,list);assert.deepEqual(kept.originNames,[{origin:'1공장',name:'대원 1공장'}]);
});
test('orders keep an optional unloading note that customers can edit before dispatch',()=>{
 const customer=demoLogin('hanbit',pw).accessToken,id=randomUUID();
 demoMutate(customer,{type:'orders',rows:[{id,version:0,companyId:'한빛산업',changes:{pickupAt:'2026-12-18T09:00',origin:'1공장',destination:'평택 물류센터',tonnage:'5톤',cargo:'',notes:'',destinationNote:'후문 하차',originName:'대원 1공장',destinationName:'대용익산'}}]});
 let o=demoRead(customer).orders.find(x=>x.id===id);assert.equal(o.destinationNote,'후문 하차');assert.equal(o.originName,'대원 1공장');assert.equal(o.destinationName,'대용익산');
 demoMutate(customer,{type:'orders',rows:[{id,version:o.version,changes:{destinationNote:'정문 하차'}}]});demoMutate(demoLogin('admin',pw).accessToken,{type:'order.change',id,version:o.version+1,act:'approve'});
 o=demoRead(customer).orders.find(x=>x.id===id);assert.equal(o.destinationNote,'정문 하차');
 assert.throws(()=>demoMutate(customer,{type:'orders',rows:[{id,version:o.version,changes:{destinationNote:'가'.repeat(501)}}]}),e=>e.status===400);
 const plain=randomUUID();
 demoMutate(customer,{type:'orders',rows:[{id:plain,version:0,companyId:'한빛산업',changes:{pickupAt:'2026-12-18T10:00',origin:'1공장',destination:'인천',tonnage:'5톤',cargo:'',notes:''}}]});
 assert.equal(demoRead(customer).orders.find(x=>x.id===plain).destinationNote,'');
});
test('sms text combines company name and address and leaves out money',async()=>{
 const {smsText}=await import('../ui/sms.ts');
 const t=smsText({id:'x',companyId:'한빛산업',pickupAt:'2026-12-17T15:00',pickupMode:'time',origin:'경기 화성시 송산면 1',originName:'대원 1공장',destination:'전북 익산시 팔봉동 839',destinationName:'대용익산',destinationNote:'후문 하차',arrivalMode:'next',arrivalTime:'08:30',tonnage:'5톤',cargo:'부품',notes:'',status:'배차전',vehicle:'',driver:'',phone:'',updatedAt:'',version:1,bill:300000,pay:250000,distanceKm:210.4,urgent:true});
 assert.equal(t,'[긴급]\n상차: 12/17(목) 15:00\n한빛산업\n대원 1공장\n경기 화성시 송산면 1\n\n하차: 내일 08:30 도착\n대용익산\n전북 익산시 팔봉동 839\n하차 특이사항: 후문 하차\n\n차량: 5톤 / 화물: 부품');assert.doesNotMatch(t,/300,000|250,000|km/);
 const n=smsText({id:'y',companyId:'프린트박스',pickupAt:'2026-12-18T08:30',pickupMode:'time',origin:'경기 화성시 마도면 금해로 9',destination:'경기도 화성시 마도면 청원산단3길 61-7\n010-2061-9880',destinationName:'다해산업',arrivalMode:'instant',arrivalTime:'',tonnage:'1톤',cargo:'',notes:'윙가능',status:'배차전',vehicle:'',driver:'',phone:'',updatedAt:'',version:1,distanceKm:12});
 assert.equal(n,'상차: 12/18(금) 08:30\n프린트박스\n경기 화성시 마도면 금해로 9\n\n하차: 당착\n다해산업\n경기도 화성시 마도면 청원산단3길 61-7\n010-2061-9880\n\n차량: 1톤\n메모: 윙가능');
});
test('multi-line stop fields: quotes and distance use the first line; SMS keeps the contact line',async()=>{
 const {quotedBill,addressLine}=await import('../lib/dispatch-rules.ts');const {place}=await import('../ui/sms.ts');
 assert.equal(addressLine('전북 익산시 팔봉동 839번지\n황용수 과장 010-6325-4869'),'전북 익산시 팔봉동 839번지');
 assert.equal(quotedBill({origin:'1공장\n담당 010-0000-0000',destination:'인천 \n김과장 010-1111-1111',tonnage:'5톤'},[{origin:'1공장',destination:'인천',tonnage:'5톤',bill:250000}]),250000);
 assert.equal(place('대용익산','전북 익산시 팔봉동 839번지\n황용수 과장 010-6325-4869'),'대용익산 (전북 익산시 팔봉동 839번지)\n황용수 과장 010-6325-4869');
});
