// 12/18 정환: 고객 접수 오더 잠금(배차관리자), 최종 수정자, 총관리자 고객사 계정 삭제.
import test from 'node:test';import assert from 'node:assert/strict';import {mkdtempSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {randomUUID} from 'node:crypto';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'lock-')),'db.sqlite');
const demo=await import('../lib/demo.ts');
const pw='Daewon!2026',tok=l=>demo.demoLogin(l,pw).accessToken;
const day=new Date(Date.now()+9*3600000+86400000).toISOString().slice(0,10);
const draft={pickupAt:day+'T09:30',origin:'잠금 상차',originName:'잠금상차',destination:'인천 서구',tonnage:'5톤',cargo:'',notes:'',pickupMode:'time',arrivalMode:'instant',arrivalTime:''};
const find=(t,id)=>demo.demoRead(t).orders.find(o=>o.id===id);
test('dispatcher cannot change a customer request but can dispatch it; master can',()=>{
 const id=randomUUID();demo.demoMutate(tok('hanbit'),{type:'orders',rows:[{id,version:0,changes:draft}]});
 const staff=tok('dispatch1'),master=tok('admin');
 let o=find(master,id);assert.equal(o.createdRole,'customer');assert.ok(o.updatedBy);
 assert.throws(()=>demo.demoMutate(staff,{type:'orders',rows:[{id,version:o.version,changes:{destination:'부산'}}]}),/총관리자만/);
 // 같은 값을 다시 보내는 건 괜찮다
 demo.demoMutate(staff,{type:'orders',rows:[{id,version:o.version,changes:{tonnage:'5톤',vehicle:'경기00아0000',driver:'기사',phone:'010-1234-5678'}}]});
 o=find(master,id);assert.equal(o.status,'배차완료');assert.equal(o.updatedBy,'배차관리자1');assert.equal(o.updatedRole,'admin');
 demo.demoMutate(master,{type:'orders',rows:[{id,version:o.version,changes:{destination:'부산 강서구'}}]});
 o=find(master,id);assert.equal(o.destination,'부산 강서구');assert.equal(o.createdRole,'customer');
 // 배차관리자가 직접 넣은 오더는 배차관리자도 고친다
 const own=randomUUID();demo.demoMutate(staff,{type:'orders',rows:[{id:own,version:0,companyId:'한빛산업',changes:draft}]});
 demo.demoMutate(staff,{type:'orders',rows:[{id:own,version:1,changes:{destination:'평택'}}]});
 assert.equal(find(master,own).destination,'평택');
});
test('only the master deletes customer accounts',()=>{
 const master=tok('admin');
 demo.demoMutate(master,{type:'account.create',companyId:'삭제검증',name:'삭제',loginId:'deltest01',password:'Delete!2026'});
 const target=demo.demoRead(master).accounts.find(a=>a.loginId==='deltest01');
 const s=demo.demoLogin('deltest01','Delete!2026').accessToken;
 assert.throws(()=>demo.demoMutate(tok('dispatch1'),{type:'account.delete',id:target.id}),/총관리자만/);
 const staffId=demo.demoRead(master).accounts.find(a=>a.loginId==='dispatch1').id;
 assert.throws(()=>demo.demoMutate(master,{type:'account.delete',id:staffId}),/고객사 계정만/);
 demo.demoMutate(master,{type:'account.delete',id:target.id});
 assert.ok(!demo.demoRead(master).accounts.some(a=>a.loginId==='deltest01'));
 assert.throws(()=>demo.demoLogin('deltest01','Delete!2026'),/아이디 또는 비밀번호/);
 assert.throws(()=>demo.demoRead(s),/로그인/);
});
