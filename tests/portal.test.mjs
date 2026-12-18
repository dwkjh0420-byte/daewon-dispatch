process.env.KAKAO_REST_API_KEY='';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { handlePortal } from '../lib/api.ts';
process.env.DISPATCH_MODE='demo';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'daewon-test-')),'sample.sqlite');
const origin='http://127.0.0.1:4177';
const call=(action,body,cookie='',extra={})=>handlePortal(new Request(origin+'/api/portal?action='+action,{method:body===undefined?'GET':'POST',headers:{cookie,origin,'Content-Type':'application/json',...extra},body:body===undefined?undefined:JSON.stringify(body)}));
async function login(loginId,password='Daewon!2026'){const r=await call('login',{loginId,password});assert.equal(r.status,200);return r.headers.getSetCookie()[0].split(';')[0]}
const state=async c=>(await call('state',undefined,c)).json();
const save=(c,rows)=>call('save',{type:'orders',rows},c);
test('tenant lifecycle, access controls, atomic batch and audit',async t=>{
 const customer=await login('hanbit'),other=await login('mirae'),admin=await login('admin');
 const id=randomUUID(),draft={id,version:0,changes:{pickupAt:'2026-12-02T07:30',origin:'화성 송산면',destination:'평택 청북읍',tonnage:'5톤',cargo:'테스트 파렛트',notes:''}};
 await t.test('anonymous, invalid password and foreign origin rejected',async()=>{
  assert.equal((await call('state')).status,401);assert.equal((await call('login',{loginId:'admin',password:'nope'})).status,401);assert.equal((await call('save',{type:'orders',rows:[draft]},customer,{origin:'https://unrelated.example'})).status,403);
 });
 await t.test('customer creates and edits own order; version conflict preserves change',async()=>{
  assert.equal((await save(customer,[draft])).status,200);assert.equal((await save(customer,[{id,version:1,changes:{notes:'전화 후 입차'}}])).status,200);
  assert.equal((await save(customer,[{id,version:1,changes:{notes:'오래된 값'}}])).status,409);
 });
 await t.test('tenant boundaries and private fields',async()=>{
  assert.equal((await state(other)).orders.some(o=>o.id===id),false);
  assert.equal((await save(other,[{id,version:2,changes:{cargo:'수정'}}])).status,403);
  assert.equal((await save(other,[{...draft,id:randomUUID(),companyId:'한빛산업'}])).status,403);
  assert.equal((await save(customer,[{id,version:2,changes:{pay:100}}])).status,403);
  assert.equal((await call('save',{type:'account.create'},customer)).status,403);
  const s=await state(customer);assert.ok(s.orders.every(o=>o.companyId==='한빛산업'&&!('bill' in o)&&!('pay' in o)));assert.equal(s.audit.length,0);
  // 12/18: 고객사는 자기 회사 담당자(아이디·이름·상태)만 본다.
  assert.ok(s.accounts.length>0&&s.accounts.every(a=>a.companyId==='한빛산업'&&a.role==='customer'&&!('companies' in a)&&!('master' in a)));
 });
 await t.test('two-row paste is all-or-nothing',async()=>{
  const before=(await state(admin)).orders.length;
  const second={...draft,id:randomUUID(),changes:{...draft.changes,origin:''}};
  assert.equal((await save(customer,[{...draft,id:randomUUID()},second])).status,400);assert.equal((await state(admin)).orders.length,before);
  assert.equal((await save(customer,[{...draft,id:randomUUID()},{...draft,id:randomUUID()}])).status,200);
 });
 await t.test('dispatch requires driver and releases driver information to customer',async()=>{
  assert.equal((await save(admin,[{id,version:2,changes:{status:'배차완료'}}])).status,400);
  assert.equal((await save(admin,[{id,version:2,changes:{status:'배차완료',vehicle:'경기00가0123',driver:'가상 기사',phone:'010-0000-0123',bill:280000,pay:230000}}])).status,200);
  const o=(await state(customer)).orders.find(o=>o.id===id);assert.equal(o.phone,'010-0000-0123');assert.equal(o.status,'배차완료');assert.ok(!('bill' in o));assert.equal((await save(customer,[{id,version:3,changes:{notes:'다시'}}])).status,403);
  assert.equal((await save(admin,[{id,version:3,changes:{status:'배차완료'}}])).status,200);
  const s=await state(admin);const a=s.orders.find(o=>o.id===id);assert.equal(a.bill-a.pay,50000);assert.equal(s.audit.filter(h=>h.orderId===id).length,4);
 });
 await t.test('customer lifecycle, deactivation, reset and logout revoke sessions',async()=>{
  const base={type:'account.create',loginId:'sample3',password:'Demo98765!',name:'담당자',companyId:'샘플회사'};assert.equal((await call('save',base,admin)).status,200);assert.equal((await call('save',base,admin)).status,409);
  const c=await login('sample3',base.password);const s=await state(c);assert.equal(s.orders.length,0);
  assert.equal((await call('save',{type:'account.update',id:s.actor.id,active:false},admin)).status,200);assert.equal((await call('state',undefined,c)).status,401);
  assert.equal((await call('save',{type:'account.update',id:s.actor.id,active:true,password:'Reset1234!'},admin)).status,200);
  const renewed=await login('sample3','Reset1234!');await call('logout',{},renewed);assert.equal((await call('state',undefined,renewed)).status,401);
 });
});
