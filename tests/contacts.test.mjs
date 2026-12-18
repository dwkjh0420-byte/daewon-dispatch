// 12/18 정환: 고객사 본인 비밀번호 변경·담당자 추가(아이디 자동 print01 → print02).
import test from 'node:test';import assert from 'node:assert/strict';import {mkdtempSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'contacts-')),'db.sqlite');
const demo=await import('../lib/demo.ts');const {nextContactId}=await import('../lib/contacts.ts');
test('next contact id keeps the number width and skips used ones',()=>{
 assert.equal(nextContactId('print01',['print01']),'print02');
 assert.equal(nextContactId('print02',['print01','print02','print09']),'print10');
 assert.equal(nextContactId('hanbit',['hanbit']),'hanbit02');
 assert.equal(nextContactId('print01',['print01'],2),'print04');
});
test('customer adds a contact and changes own password',()=>{
 const admin=demo.demoLogin('admin','Daewon!2026').accessToken;
 demo.demoMutate(admin,{type:'account.create',companyId:'프린트박스',name:'담당1',loginId:'print01',password:'Print!2026'});
 const c=demo.demoLogin('print01','Print!2026').accessToken;
 assert.throws(()=>demo.demoMutate(c,{type:'contact.create',name:'담당2',password:'short'}),/비밀번호/);
 const out=demo.demoMutate(c,{type:'contact.create',name:'담당2',password:'Second!2026'});
 assert.equal(out.loginId,'print02');
 assert.equal(demo.demoMutate(c,{type:'contact.create',name:'담당3',password:'Third!2026'}).loginId,'print03');
 const s=demo.demoRead(c);assert.deepEqual(s.accounts.map(a=>a.loginId),['print01','print02','print03']);
 assert.ok(s.accounts.every(a=>a.companyId==='프린트박스'));
 assert.ok(demo.demoLogin('print02','Second!2026').accessToken);
 assert.throws(()=>demo.demoMutate(c,{type:'password.change',current:'wrong-pass',password:'Newpass!2026'}),/현재 비밀번호/);
 demo.demoMutate(c,{type:'password.change',current:'Print!2026',password:'Newpass!2026'});
 assert.throws(()=>demo.demoLogin('print01','Print!2026'),/아이디 또는 비밀번호/);
 assert.ok(demo.demoLogin('print01','Newpass!2026').accessToken);
 assert.throws(()=>demo.demoMutate(c,{type:'account.create',companyId:'프린트박스',name:'x',loginId:'printx',password:'Xxxxxxx!1'}),/관리자/);
 assert.throws(()=>demo.demoMutate(admin,{type:'contact.create',name:'x',password:'Xxxxxxx!1'}),/고객사/);
 // 다른 고객사는 프린트박스 담당자를 못 본다
 const h=demo.demoLogin('hanbit','Daewon!2026').accessToken;assert.ok(demo.demoRead(h).accounts.every(a=>a.companyId==='한빛산업'));
 // 관리자 본인 비밀번호 변경
 demo.demoMutate(admin,{type:'password.change',current:'Daewon!2026',password:'Admin!20261'});
 assert.ok(demo.demoLogin('admin','Admin!20261').accessToken);
});
test('names: everyone renames self, admins rename customer contacts',()=>{
 const admin=demo.demoLogin('admin','Admin!20261').accessToken;
 const c=demo.demoLogin('print01','Newpass!2026').accessToken;
 demo.demoMutate(c,{type:'name.change',name:' 김담당 '});
 assert.equal(demo.demoRead(c).actor.name,'김담당');
 assert.throws(()=>demo.demoMutate(c,{type:'name.change',name:'  '}),/이름/);
 const p2=demo.demoRead(admin).accounts.find(a=>a.loginId==='print02');
 assert.throws(()=>demo.demoMutate(c,{type:'account.update',id:p2.id,name:'x'}),/관리자/);
 demo.demoMutate(admin,{type:'account.update',id:p2.id,name:'박담당'});
 assert.equal(demo.demoRead(admin).accounts.find(a=>a.loginId==='print02').name,'박담당');
 assert.ok(demo.demoRead(admin).audit.some(x=>x.action==='이름 변경'&&x.detail.includes('담당2 → 박담당')));
 demo.demoMutate(admin,{type:'name.change',name:'대표'});assert.equal(demo.demoRead(admin).actor.name,'대표');
});
