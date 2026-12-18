import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'dispatch-schedule-')),'db.sqlite');
const {demoLogin,demoRead,demoMutate}=await import('../lib/demo.ts');
test('Friday allows Saturday, Sunday and Monday dated arrivals but no Tuesday or other pickup weekdays',()=>{
 const token=demoLogin('hanbit','Daewon!2026').accessToken;
 const base={pickupAt:'2026-12-04T18:00',origin:'공장상차',destination:'인천하차',tonnage:'5톤',cargo:'주말예약',notes:'',arrivalMode:'date',arrivalTime:'14:00'};
 for(const arrivalDate of ['2026-12-05','2026-12-06','2026-12-07']){const id=randomUUID();demoMutate(token,{type:'orders',rows:[{id,version:0,changes:{...base,arrivalDate}}]});assert.equal(demoRead(token).orders.find(o=>o.id===id).arrivalDate,arrivalDate);}
 for(const changes of [{...base,arrivalDate:'2026-12-04'},{...base,arrivalDate:'2026-12-08'},{...base,pickupAt:'2026-12-03T18:00',arrivalDate:'2026-12-04'}])assert.throws(()=>demoMutate(token,{type:'orders',rows:[{id:randomUUID(),version:0,changes}]}),e=>e.status===400);
});
test('customer arrival schedules persist and enforce time boundaries atomically',()=>{
 const token=demoLogin('hanbit','Daewon!2026').accessToken;
 const base={pickupAt:'2026-12-10T18:00',origin:'예외공장',destination:'인천',tonnage:'5톤',cargo:'일정 검증',notes:'',pickupMode:'time',arrivalMode:'next',arrivalTime:'08:59'};
 const id=randomUUID();demoMutate(token,{type:'orders',rows:[{id,version:0,changes:base}]});
 assert.equal(demoRead(token).orders.find(o=>o.id===id).arrivalTime,'08:59');
 for(const changes of [{arrivalTime:'25:00'},{arrivalMode:'same',arrivalTime:'17:59'},{arrivalMode:'instant',arrivalTime:'08:00'}])assert.throws(()=>demoMutate(token,{type:'orders',rows:[{id,version:1,changes}]}),e=>e.status===400);
 assert.equal(demoRead(token).orders.find(o=>o.id===id).version,1);
 demoMutate(token,{type:'orders',rows:[{id,version:1,changes:{arrivalMode:'same',arrivalTime:'18:00'}}]});demoMutate(demoLogin('admin','Daewon!2026').accessToken,{type:'order.change',id,version:2,act:'approve'});
 assert.equal(demoRead(token).orders.find(o=>o.id===id).arrivalMode,'same');
});
