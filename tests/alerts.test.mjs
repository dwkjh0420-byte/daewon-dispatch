import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'dispatch-alerts-')),'db.sqlite');
process.env.DISPATCH_MODE='demo';
const {demoLogin,demoMutate,demoAlerts}=await import('../lib/demo.ts');
const {handlePortal}=await import('../lib/api.ts');
const {alertText}=await import('../lib/alerts.ts');
const pw='Daewon!2026';
const base={pickupAt:'2026-12-18T09:00',origin:'경기 화성시 1\n010-1111-2222',originName:'1공장',destination:'인천 서구 2',destinationName:'프린트박스',tonnage:'5톤',cargo:'부품',notes:'',pickupMode:'time',arrivalMode:'instant',arrivalTime:''};

test('dispatchers get new and edited orders after their cursor, nothing before it, nothing twice',()=>{
 const admin=demoLogin('admin',pw).accessToken,hanbit=demoLogin('hanbit',pw).accessToken,mirae=demoLogin('mirae',pw).accessToken;
 const first=demoAlerts(admin,null);assert.deepEqual(first.events,[]);assert.match(first.cursor,/^r\d+$/);
 const id=randomUUID();demoMutate(hanbit,{type:'orders',rows:[{id,version:0,changes:{...base,urgent:true}}]});
 const a=demoAlerts(admin,first.cursor);
 assert.equal(a.events.length,1);const e=a.events[0];
 assert.equal(e.kind,'new');assert.equal(e.title,'[긴급] 한빛산업 신규오더');assert.equal(e.byRole,'customer');assert.equal(e.byMe,false);
 assert.match(e.body,/12\/18\(금\) 09:00 상차 · 5톤/);assert.match(e.body,/1공장 → 프린트박스/);assert.equal(e.url,'/?order='+id);
 // 같은 커서로 다시 읽으면 같은 건, 새 커서로 읽으면 없음
 assert.equal(demoAlerts(admin,first.cursor).events.length,1);assert.equal(demoAlerts(admin,a.cursor).events.length,0);
 demoMutate(hanbit,{type:'orders',rows:[{id,version:1,changes:{...base,urgent:true,pickupAt:'2026-12-18T10:30',destination:'인천 서구 3'}}]});
 const b=demoAlerts(admin,a.cursor);assert.equal(b.events.length,1);
 assert.equal(b.events[0].title,'[긴급] 한빛산업 오더수정');assert.match(b.events[0].body,/변경: 상차시간, 하차지/);assert.doesNotMatch(b.events[0].body,/상차 업체명|긴급/);
 // 관리자가 직접 바꾼 건은 byMe로 표시(프로그램이 거른다), 설정 변경 같은 다른 이력은 오지 않는다
 demoMutate(admin,{type:'orders',rows:[{id,version:2,changes:{vehicle:'경기00아0000',driver:'가상기사',phone:'010-0000-0000'}}]});
 demoMutate(admin,{type:'billing.save',companyId:'한빛산업',showBill:true});
 const c=demoAlerts(admin,b.cursor);assert.equal(c.events.length,1);assert.equal(c.events[0].byMe,true);assert.equal(c.events[0].byRole,'admin');
 // 담당업체가 한빛산업인 배차관리자1은 미래정공 건을 받지 않는다
 const d1=demoLogin('dispatch1',pw).accessToken,start=demoAlerts(d1,null).cursor;
 demoMutate(mirae,{type:'orders',rows:[{id:randomUUID(),version:0,changes:base}]});
 demoMutate(hanbit,{type:'orders',rows:[{id:randomUUID(),version:0,changes:base}]});
 assert.deepEqual(demoAlerts(d1,start).events.map(x=>x.companyId),['한빛산업']);
 assert.deepEqual(demoAlerts(admin,c.cursor).events.map(x=>x.companyId),['미래정공','한빛산업']);
 // 고객사 계정과 잘못된 커서는 거부
 assert.throws(()=>demoAlerts(hanbit,null),e=>e.status===403);
 assert.throws(()=>demoAlerts(admin,'1 or 1=1'),e=>e.status===400);
});

test('a bulk paste of 200 rows arrives in full across pages',()=>{
 const admin=demoLogin('admin',pw).accessToken,hanbit=demoLogin('hanbit',pw).accessToken;
 let cursor=demoAlerts(admin,null).cursor;
 for(let k=0;k<3;k++)demoMutate(hanbit,{type:'orders',rows:Array.from({length:200},()=>({id:randomUUID(),version:0,changes:base}))});
 const seen=new Set();let pages=0;
 for(;;){const f=demoAlerts(admin,cursor);pages++;f.events.forEach(e=>seen.add(e.id));cursor=f.cursor;if(!f.more)break;}
 assert.equal(seen.size,600);assert.equal(pages,2);
});

test('the API serves alerts only to signed-in dispatchers',async()=>{
 const call=async(path,cookie='')=>handlePortal(new Request('http://127.0.0.1:4188/api/portal?'+path,{headers:cookie?{cookie}:{}}));
 assert.equal((await call('action=alerts')).status,401);
 const login=await handlePortal(new Request('http://127.0.0.1:4188/api/portal?action=login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({loginId:'dispatch1',password:pw})}));
 const cookie=login.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');
 const res=await call('action=alerts',cookie);assert.equal(res.status,200);const feed=await res.json();assert.match(feed.cursor,/^r\d+$/);
 assert.equal((await call('action=alerts&after='+'r'.repeat(90),cookie)).status,400);
});

test('alert text falls back to the address first line and pallet count',()=>{
 const t=alertText({id:'1',at:'',kind:'edit',orderId:'x',companyId:'프린트박스',actor:'담당',actorId:'',byRole:'customer',fields:['billSource','distanceKm'],order:{...base,originName:'',palletCount:4,status:'배차전'}});
 assert.equal(t.title,'프린트박스 오더수정');assert.match(t.body,/파레트 4개/);assert.match(t.body,/경기 화성시 1 → 프린트박스/);assert.doesNotMatch(t.body,/010/);
});
