import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'dispatch-report-')),'db.sqlite');
const {demoLogin,demoRead,demoMutate}=await import('../lib/demo.ts');
const R=await import('../lib/report.ts');
// 화면이 쓰는 것과 같은 SheetJS 파일(브라우저 전역 XLSX)을 그대로 불러온다.
const sandbox={};vm.runInNewContext(readFileSync(new URL('../public/vendor/xlsx.core.min.js',import.meta.url),'utf8')+';this.XLSX=XLSX;',sandbox);const XLSX=sandbox.XLSX;
const pw='Daewon!2026';

test('code lookup: single, duplicate names need one choice, main is remembered',()=>{
 const codes=[{name:'24시콜',code:'50416'},{name:'한양정밀',code:'10627'},{name:'한양정밀',code:'10191'},{name:'차종식',code:'09999'}];
 const index=R.codeIndex(codes);
 assert.deepEqual(R.resolveCode(index,'24시콜'),{code:'50416',status:'ok',options:['50416']});
 assert.equal(R.resolveCode(index,'차종식').code,'09999');
 assert.equal(R.resolveCode(index,'한양정밀').status,'dup');
 assert.equal(R.resolveCode(index,'한양정밀',{[R.codeKey('한양정밀')]:'10191'}).code,'10191');
 assert.equal(R.resolveCode(R.codeIndex([...codes.slice(0,2),{...codes[2],main:true}]),'한양 정밀').code,'10191');
 assert.equal(R.resolveCode(index,'없는업체').status,'none');
 assert.throws(()=>R.validateCodes([{name:'a',code:'1'},{name:'a',code:'1'}]));
 assert.throws(()=>R.validateCodes([{name:'a',code:'1',main:true},{name:'a',code:'2',main:true}]));
 assert.throws(()=>R.validateCodes([{name:'a',code:'1 2'}]));
});

test('pasted code list: tab or last space, preview of added / changed / removed',()=>{
 const {items,rejected}=R.parseCodeText('거래처명\t코드\n금강농산\t10394\n공명식 사장 10044\n이상한 줄\n금강농산\t10394\n곽준우\tB3117');
 assert.deepEqual(items,[{name:'금강농산',code:'10394'},{name:'공명식 사장',code:'10044'},{name:'곽준우',code:'B3117'}]);
 assert.deepEqual(rejected,['이상한 줄']);
 const current=[{name:'금강농산',code:'10000'},{name:'원콜',code:'50466'},{name:'한양정밀',code:'10627'},{name:'한양정밀',code:'10191',main:true}];
 const m=R.mergeCodes(current,[{name:'금강농산',code:'10394'},{name:'화물맨',code:'50465'},{name:'한양정밀',code:'10191'},{name:'한양정밀',code:'10627'}]);
 assert.deepEqual(m.added.map(x=>x.name),['화물맨']);
 assert.deepEqual(m.changed,[{name:'금강농산',before:['10000'],after:['10394']}]);
 assert.equal(m.same,1);assert.equal(m.removed.length,0);
 assert.ok(m.next.some(x=>x.name==='원콜'));assert.ok(m.next.find(x=>x.code==='10191').main);
 const all=R.mergeCodes(current,[{name:'원콜',code:'50466'}],true);
 assert.equal(all.removed.length,3);assert.deepEqual(all.next,[{name:'원콜',code:'50466'}]);
});

test('chadori row follows the upload form: date + N days, codes, places, amounts',()=>{
 assert.equal(R.CHADORI_HEAD.length,60);assert.equal(R.CHADORI_WIDTHS.length,60);
 assert.equal(R.placeShort('경기 평택시 청북읍 112'),'평택');assert.equal(R.placeShort('인천 남동구 고잔동'),'인천 남동');
 assert.equal(R.placeShort('충청남도 천안시 서북구'),'천안');assert.equal(R.placeShort('화성 송산면'),'화성');assert.equal(R.placeShort('서울특별시 금천구 가산동'),'서울 금천');
 const order={id:'x',companyId:'프린트박스',pickupAt:'2026-12-17T09:30',origin:'경기 화성시 송산면 1\n010-1111-2222',originName:'대원 1공장',destination:'충북 음성군 대소면 2',destinationName:'음성센터',destinationNote:'후문',tonnage:'5톤',cargo:'박스',notes:'메모',status:'배차완료',vehicle:'경기12가3456',driver:'홍길동',phone:'010-1234-5678',bill:250000,pay:200000,buyer:'24시콜',arrivalMode:'next',arrivalTime:'08:00',palletCount:0,updatedAt:'',version:1};
 const codes=[{name:'프린트박스',code:'11338'},{name:'24시콜',code:'50416'}];
 const row=R.chadoriRow(order,{days:3,base:'pickup',today:'2026-12-18',codes});
 const at=col=>row[R.colIndex(col)];
 assert.equal(R.colIndex('A'),0);assert.equal(R.colIndex('AF'),31);assert.equal(R.colIndex('BH'),59);
 // 정환 매크로 MAP_LIST와 같은 열
 assert.equal(at('A'),'2026-12-20');assert.equal(at('B'),'11338');assert.equal(at('C'),null);assert.equal(at('D'),'50416');assert.equal(at('E'),null);
 assert.equal(at('F'),'대원 1공장');assert.equal(at('G'),'음성센터');assert.equal(at('H'),'경기12가3456');assert.equal(at('J'),'5톤');
 assert.equal(at('R'),250000);assert.equal(at('X'),200000);assert.equal(at('AH'),'메모');assert.equal(at('AP'),'홍길동');assert.equal(at('AQ'),'010-1234-5678');
 assert.equal(R.chadoriRow({...order,originName:''},{days:0,base:'pickup',today:'',codes})[R.colIndex('F')],'경기 화성시 송산면 1');
 assert.equal(R.chadoriRow(order,{days:2,base:'today',today:'2026-12-31',codes})[0],'2027-01-02');
 const p=R.chadoriProblems([order,{...order,id:'y',buyer:'',companyId:'새업체'}],codes);
 assert.deepEqual(p.missingSales,['새업체']);assert.equal(p.noBuyer,1);
 // 실제 .xls(BIFF8)로 써서 다시 읽으면 7행 제목, 8행부터 데이터, 코드 앞자리 0 유지
 const sheet=R.chadoriSheet([{...order,companyId:'차종식'}],{days:3,base:'pickup',today:'2026-12-18',codes:[...codes,{name:'차종식',code:'09999'}]});
 const ws=XLSX.utils.aoa_to_sheet(sheet.aoa);ws['!merges']=sheet.merges.map(([a,b,c,d])=>({s:{r:a,c:b},e:{r:c,c:d}}));
 const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,ws,'Sheet1');
 const back=XLSX.read(XLSX.write(wb,{bookType:'xls',type:'array',bookSST:true}),{type:'array'});
 assert.equal(back.SheetNames[0],'Sheet1');
 const s=back.Sheets.Sheet1;
 assert.equal(s.A1.v,R.CHADORI_TITLE);assert.equal(s.A7.v,'날짜');assert.equal(s.BH7.v,'산재공제여부');
 assert.equal(s.A8.v,'2026-12-20');assert.equal(s.B8.v,'09999');assert.equal(s.B8.t,'s');assert.equal(s.R8.v,250000);
});

test('demo: code book is preloaded, admins edit it with versions, buyers never bump order versions',()=>{
 const admin=demoLogin('admin',pw).accessToken,staff=demoLogin('dispatch1',pw).accessToken,customer=demoLogin('hanbit',pw).accessToken;
 const st=demoRead(admin);
 assert.ok(st.codes.length>2000);assert.ok(st.codes.some(c=>c.name==='24시콜'&&c.code==='50416'));assert.ok(st.codes.some(c=>c.name==='프린트박스'&&c.code==='11338'));
 assert.equal(demoRead(customer).codes,undefined);
 const v=st.codesVersion;
 demoMutate(staff,{type:'codes.save',version:v,codes:[...st.codes,{name:'한빛산업',code:'19999'}]});
 assert.throws(()=>demoMutate(admin,{type:'codes.save',version:v,codes:st.codes}),e=>e.status===409);
 assert.throws(()=>demoMutate(customer,{type:'codes.save',version:v+1,codes:[]}),e=>e.status===403);
 const order=demoRead(admin).orders.find(o=>o.companyId==='한빛산업');
 demoMutate(staff,{type:'buyers.save',rows:[{id:order.id,buyer:' 원콜 '}]});
 const after=demoRead(admin).orders.find(o=>o.id===order.id);
 assert.equal(after.buyer,'원콜');assert.equal(after.version,order.version);
 assert.equal(demoRead(customer).orders.find(o=>o.id===order.id).buyer,undefined);
 assert.throws(()=>demoMutate(customer,{type:'buyers.save',rows:[{id:order.id,buyer:'x'}]}),e=>e.status===403);
 assert.throws(()=>demoMutate(admin,{type:'buyers.save',rows:[{id:randomUUID(),buyer:'x'}]}),e=>e.status===404);
 assert.ok(demoRead(admin).audit.some(h=>h.action==='매입처'&&h.detail.includes('원콜')));
 // 12/18 비고·오더NO: 보낸 항목만 고치고(매입처 유지), 버전 그대로, 고객사에는 안 보임, 차도리 AF·AG로 나감
 demoMutate(staff,{type:'buyers.save',rows:[{id:order.id,remark:' 왕복 ',orderNo:'A-123'}]});
 const ex=demoRead(admin).orders.find(o=>o.id===order.id);
 assert.equal(ex.buyer,'원콜');assert.equal(ex.remark,'왕복');assert.equal(ex.orderNo,'A-123');assert.equal(ex.version,order.version);
 const seen=demoRead(customer).orders.find(o=>o.id===order.id);assert.equal(seen.remark,undefined);assert.equal(seen.orderNo,undefined);
 assert.throws(()=>demoMutate(admin,{type:'buyers.save',rows:[{id:order.id}]}),e=>e.status===400);
 assert.throws(()=>demoMutate(admin,{type:'buyers.save',rows:[{id:order.id,orderNo:'x'.repeat(51)}]}),e=>e.status===400);
 const row=R.chadoriRow(ex,{days:0,base:'pickup',today:'2026-12-18',codes:[]});
 assert.equal(row[R.colIndex('AF')],'A-123');assert.equal(row[R.colIndex('AG')],'왕복');
});

// 12/18: 양식 파일에 값만 넣기(엑셀 '이 파일에 문제가 있습니다' 해결). 엑셀이 만든 레코드를 그대로 두고 위치 정보만 다시 계산한다.
test('xls template fill keeps Excel\'s own file: identity, values, formats, growth', async()=>{
 const {fillXlsTemplate,xlsWorkbookStream}=await import('../lib/xls-template.ts');
 const tpl=new Uint8Array(readFileSync(new URL('../public/templates/chadori-form.xls',import.meta.url)));
 // 값이 없으면 원본과 바이트까지 같다(SST·EXTSST·INDEX·DBCELL·BOUNDSHEET·FAT 계산이 엑셀과 같다는 뜻).
 assert.equal(Buffer.compare(Buffer.from(fillXlsTemplate(tpl,0,[])),Buffer.from(tpl)),0);
 const cells=[];for(let i=0;i<700;i++){const r=7+i;cells.push({r,c:0,v:46381},{r,c:1,v:'01338'},{r,c:5,v:'상차지 '+i},{r,c:17,v:150000+i},{r,c:31,v:'ORD-'+i},{r,c:32,v:'비고'});}
 for(const n of [2,700]){
  const out=fillXlsTemplate(tpl,0,cells.slice(0,n*6));
  // 다시 넣어도(값 없이) 그대로 = 위치 정보가 서로 맞는다
  assert.equal(Buffer.compare(Buffer.from(fillXlsTemplate(out,0,[])),Buffer.from(out)),0);
  const wb=XLSX.read(out,{type:'array',cellNF:true});const s=wb.Sheets.Sheet1;
  assert.equal(wb.SheetNames.join(','),'Sheet1,항목설명');
  assert.equal(s.A1.v,'차도리 배차일보등록 업로드 양식');
  assert.equal(s.A8.v,46381);assert.match(s.A8.z,/yyyy/);assert.equal(s.B8.v,'01338');assert.equal(s.R8.v,150000);assert.match(s.R8.z,/#,##0/);
  assert.equal(s['F'+(7+n)].v,'상차지 '+(n-1));assert.equal(s['AF'+(7+n)].v,'ORD-'+(n-1));
  assert.ok(xlsWorkbookStream(out).length>xlsWorkbookStream(tpl).length);
 }
});
