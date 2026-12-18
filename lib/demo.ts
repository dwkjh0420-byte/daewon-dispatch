import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pricedBill, validateSettings, validateDestinations, validateOriginNames, validateSchedule, validateLoad, validateCompanies } from './dispatch-rules.ts';
import type { CompanySettings } from './types.ts';
import type { Actor, Audit, Command, Order, State } from './types.ts';
import { shapeAlerts, type AlertFeed, type RawAlert } from './alerts.ts';
import { validateCodes, mergeCodes } from './report.ts';
import { nextContactId, contactName, goodPassword } from './contacts.ts';
import { requestFields, requestLocked, lockMessage } from './order-lock.ts';
import type { PartnerCode } from './types.ts';

export function fail(status:number,message:string):never { throw Object.assign(new Error(message),{status}); }
const hashToken=(s:string)=>createHash('sha256').update(s).digest('hex');
const now=()=>new Date().toISOString();
const kstDay=(delta:number)=>new Date(Date.now()+9*3600000+delta*86400000).toISOString().slice(0,10);
function encode(password:string) { const salt=randomBytes(16).toString('hex'); return salt+':'+scryptSync(password,salt,32).toString('hex'); }
function matches(password:string, stored:string) { const [salt,hex]=stored.split(':'); return timingSafeEqual(scryptSync(password,salt,32),Buffer.from(hex,'hex')); }
let connection: DatabaseSync;
function db(){
  if(connection) return connection;
  const path=process.env.DEMO_DB_PATH||resolve('.data/dispatch.sqlite');
  mkdirSync(dirname(path),{recursive:true}); connection=new DatabaseSync(path);
  connection.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY, login TEXT NOT NULL UNIQUE, profile TEXT NOT NULL, secret TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, uid TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, company TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS company_orders ON orders(company);
    CREATE TABLE IF NOT EXISTS settings(company TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS history(id TEXT PRIMARY KEY, data TEXT NOT NULL);`);
  connection.exec('BEGIN IMMEDIATE');
  try{
    if(!connection.prepare('SELECT id FROM accounts LIMIT 1').get()){
      const admin=addAccount('admin','대원물류','총관리자','admin','Daewon!2026',{master:true});
      addAccount('hanbit','한빛산업','한빛산업 담당자','customer','Daewon!2026');
      addAccount('mirae','미래정공','미래정공 담당자','customer','Daewon!2026');
      const routes=[['화성 송산면','인천 서구','금형 부품','5톤'],['시흥 정왕동','평택 포승읍','자동차 부품','3.5톤'],['안산 단원구','천안 서북구','파렛트 8매','5톤'],['화성 마도면','이천 마장면','포장 자재','1톤'],['평택 청북읍','대전 대덕구','공작 기계','11톤'],['인천 남동구','광주 오포','철제 프레임','5톤']];
      for(let i=0;i<18;i++){
        const [origin,destination,cargo,tonnage]=routes[i%6]; const assigned=i%4!==0;
        const order:Order={id:randomUUID(),companyId:i%3?'한빛산업':'미래정공',pickupAt:kstDay(-Math.floor(i/6))+'T'+String(8+i%9).padStart(2,'0')+':30',origin,destination,cargo,tonnage,notes:i%5===0?'도착 전 담당자 연락':'',status:!assigned?'배차전':'배차완료',vehicle:assigned?'경기00가'+(1000+i):'',driver:assigned?'가상기사 '+(i+1):'',phone:assigned?'010-0000-'+(1000+i):'',bill:assigned?210000+i*10000:0,pay:assigned?180000+i*9000:0,version:1,updatedAt:now()};
        saveOrder(order); log(admin,order.id,'접수','샘플 운송 요청');
      }
    }
    // 2026-12-10: 총관리자/배차관리자 구분. 예전 DB의 관리자 계정은 모두 총관리자로 유지하고, 데모용 배차관리자 계정을 하나 둔다.
    const staff=connection.prepare("SELECT id,profile FROM accounts WHERE json_extract(profile,'$.role')='admin'").all().map(r=>({id:String(r.id),p:JSON.parse(String(r.profile)) as Actor}));
    if(!staff.some(x=>x.p.master!==undefined))for(const x of staff){x.p.master=true;x.p.companies=[];connection.prepare('UPDATE accounts SET profile=? WHERE id=?').run(JSON.stringify(x.p),x.id);}
    if(!connection.prepare('SELECT id FROM accounts WHERE login=?').get('dispatch1'))addAccount('dispatch1','대원물류','배차관리자1','admin','Daewon!2026',{master:false,companies:['한빛산업']});
    // Migrate persisted prototype statuses without discarding existing orders.
    for(const row of connection.prepare('SELECT data FROM orders').all()){
      const o=JSON.parse(String(row.data));let changed=false;if(!o.billSource){o.billSource=o.bill?'manual':'unmatched';changed=true;}if(o.status==='미배차'||o.status==='운송완료'){
        o.status=o.status==='미배차'?'배차전':'배차완료';changed=true;
      }if(changed)saveOrder(o);
    }
    importDestinations();
    importCodes();
    connection.exec('COMMIT');
  }catch(e){connection.exec('ROLLBACK');throw e}
  return connection;
}
function addAccount(loginId:string,companyId:string,name:string,role:Actor['role'],password:string,extra:Partial<Actor>={}){
  const actor:Actor={id:randomUUID(),loginId,companyId,name,role,active:true,...(role==='admin'?{master:false,companies:[]}:{}),...extra};
  connection.prepare('INSERT INTO accounts VALUES(?,?,?,?)').run(actor.id,loginId,JSON.stringify(actor),encode(password));
  return actor;
}
/** 12/17: data/destinations-*.json(등록 하차지 목록)을 데모 DB에 한 번만 더한다. 같은 업체명·주소(첫 줄)는 새로 더하지 않고 주소 칸(연락처 줄 포함)·특이사항을 목록 값으로 고친다. */
function importDestinations(){
  const dir=resolve('data');if(!existsSync(dir))return;
  connection.exec('CREATE TABLE IF NOT EXISTS imports(id TEXT PRIMARY KEY, at TEXT NOT NULL)');
  for(const file of readdirSync(dir).filter(f=>/^destinations-.+\.json$/.test(f)).sort()){
    const pack=JSON.parse(readFileSync(resolve(dir,file),'utf8')) as {id:string;companyId:string;destinations:{name?:string;destination:string;note?:string}[]};
    if(connection.prepare('SELECT id FROM imports WHERE id=?').get(pack.id))continue;
    if(!connection.prepare("SELECT id FROM accounts WHERE json_extract(profile,'$.companyId')=? AND json_extract(profile,'$.role')='customer'").get(pack.companyId))continue;
    // 같은 업체명 + 주소 첫 줄이면 같은 하차지로 본다(둘째 줄 연락처가 바뀌어도 새로 더하지 않고 고친다).
    const current=settingsFor(pack.companyId),key=(d:{name?:string;destination:string})=>(d.name||'').replace(/\s/g,'').toLowerCase()+'|'+d.destination.split('\n')[0].replace(/\s/g,'').toLowerCase();
    const list=[...(current?.destinations||[])],seen=new Set(list.map(key));let added=0;
    let fixed=0;
    for(const d of pack.destinations){const item={name:(d.name||'').trim(),destination:d.destination.trim(),note:(d.note||'').trim()};
      if(seen.has(key(item))){const i=list.findIndex(x=>key(x)===key(item));if(i>=0&&((list[i].note||'')!==item.note||list[i].destination!==item.destination)){list[i]={...list[i],destination:item.destination,note:item.note};fixed++;}continue;}
      seen.add(key(item));list.push(item);added++;}
    const saved:CompanySettings=current?{...current,version:current.version+1,destinations:list}:{companyId:pack.companyId,version:1,origins:[],defaultOrigin:'',lockedOrigin:false,rates:[],distanceRates:[],quoteFile:'',showBill:false,destinations:list};
    validateDestinations(saved.destinations);
    connection.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(company) DO UPDATE SET data=excluded.data').run(saved.companyId,JSON.stringify(saved));
    connection.prepare('INSERT INTO imports VALUES(?,?)').run(pack.id,now());
    const entry:Audit={id:randomUUID(),at:now(),actor:'시스템',orderId:'',action:'하차지 목록',detail:pack.companyId+' · 하차지 '+added+'곳 가져옴'+(fixed?', '+fixed+'곳 고침':'')+'('+file+')'};connection.prepare('INSERT INTO history VALUES(?,?)').run(entry.id,JSON.stringify(entry));
  }
}
/** 12/17: 차도리 거래처 코드표(한 벌). data/partner-codes.json을 한 번만 합친다(같은 이름은 붙여넣은 코드로 맞춤). */
function codeBook():{version:number;codes:PartnerCode[]}{
  connection.exec('CREATE TABLE IF NOT EXISTS codes(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)');
  const row=connection.prepare('SELECT data FROM codes WHERE id=1').get();return row?JSON.parse(String(row.data)):{version:0,codes:[]};
}
function saveCodeBook(book:{version:number;codes:PartnerCode[]}){connection.prepare('INSERT INTO codes VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(JSON.stringify(book));}
function importCodes(){
  const file=resolve('data','partner-codes.json');if(!existsSync(file))return;
  connection.exec('CREATE TABLE IF NOT EXISTS imports(id TEXT PRIMARY KEY, at TEXT NOT NULL)');
  const pack=JSON.parse(readFileSync(file,'utf8')) as {id:string;codes:PartnerCode[]};
  if(connection.prepare('SELECT id FROM imports WHERE id=?').get(pack.id))return;
  const book=codeBook(),merged=mergeCodes(book.codes,pack.codes);validateCodes(merged.next);
  saveCodeBook({version:book.version+1,codes:merged.next});connection.prepare('INSERT INTO imports VALUES(?,?)').run(pack.id,now());
  const entry:Audit={id:randomUUID(),at:now(),actor:'시스템',orderId:'',action:'거래처 코드',detail:'코드표 가져옴 · 추가 '+merged.added.length+' · 변경 '+merged.changed.length};connection.prepare('INSERT INTO history VALUES(?,?)').run(entry.id,JSON.stringify(entry));
}
function saveOrder(o:Order){connection.prepare('INSERT INTO orders VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(o.id,o.companyId,JSON.stringify(o));}
// 12/17: 알림 프로그램용으로 누가(actorId·역할) 어떤 항목(fields)을 바꿨는지도 함께 남긴다.
function log(a:Actor,orderId:string,action:string,detail:string,fields?:string[]){const entry:Audit&{actorId:string;byRole:string;fields?:string[]}={id:randomUUID(),at:now(),actor:a.name,orderId,action,detail,actorId:a.id,byRole:a.role,...(fields?{fields}:{})};connection.prepare('INSERT INTO history VALUES(?,?)').run(entry.id,JSON.stringify(entry));}
/** 배차관리자 알림: after(변경이력 순번) 이후의 접수·수정. after가 없으면 지금 위치만 알려준다. */
export function demoAlerts(token:string,after:string|null):AlertFeed{
  const a=actor(token);if(a.role!=='admin')fail(403,'배차관리자 계정만 알림을 받을 수 있습니다.');
  const top=Number(db().prepare('SELECT coalesce(max(rowid),0) AS n FROM history').get()!.n);
  if(after===null||after==='')return {cursor:'r'+top,more:false,events:[]};
  const m=/^r(\d{1,15})$/.exec(after);if(!m)fail(400,'알림 위치를 확인하세요.');
  const limit=500,rows=db().prepare("SELECT rowid AS n, data FROM history WHERE rowid>? AND json_extract(data,'$.action') IN ('접수','수정') AND rowid<=? ORDER BY rowid LIMIT ?").all(Number(m[1]),top,limit);
  const more=rows.length===limit,cursor='r'+(more?Number(rows[rows.length-1].n):Math.max(top,Number(m[1])));
  const orderOf=db().prepare('SELECT data FROM orders WHERE id=?');
  const raw:RawAlert[]=rows.map(r=>{const h=JSON.parse(String(r.data));const row=orderOf.get(h.orderId);const o=row?JSON.parse(String(row.data)) as Order:null;
    return {id:h.id,at:h.at,kind:h.action==='접수'?'new':'edit',orderId:h.orderId,companyId:o?.companyId||'',actor:h.actor,actorId:h.actorId||'',byRole:h.byRole||'',fields:h.fields||[],order:o};});
  return {cursor,more,events:shapeAlerts(a,raw)};
}
export function demoLogin(login:string,password:string){
  const row=db().prepare('SELECT * FROM accounts WHERE login=?').get(login);
  if(!row||!matches(password,String(row.secret))||!JSON.parse(String(row.profile)).active)fail(401,'아이디 또는 비밀번호를 확인하세요.');
  const token=randomBytes(32).toString('hex');db().prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());db().prepare('INSERT INTO sessions VALUES(?,?,?)').run(hashToken(token),row.id,Date.now()+12*3600000);
  return {accessToken:token,refreshToken:''};
}
export function demoLogout(token:string){db().prepare('DELETE FROM sessions WHERE token=?').run(hashToken(token))}
function actor(token:string):Actor{
  const row=db().prepare('SELECT profile FROM accounts JOIN sessions ON uid=id WHERE token=? AND expires>?').get(hashToken(token),Date.now());
  if(!row)fail(401,'로그인이 필요합니다.'); const a=JSON.parse(String(row.profile)); if(!a.active)fail(401,'이용이 중지된 계정입니다.'); return a;
}
export function demoRead(token:string):State{
  const a=actor(token);const admin=a.role==='admin'; const rows=admin?db().prepare('SELECT data FROM orders').all():db().prepare('SELECT data FROM orders WHERE company=?').all(a.companyId);
  const settings=connSettings().filter(s=>admin||s.companyId===a.companyId).map(s=>admin?s:{...s,rates:[],distanceRates:[],quoteFile:''});
  // 청구금액 공개 업체만 고객사 화면에 청구금액을 내려준다. 지급운임·적용방식은 항상 숨긴다.
  const showBill=!admin&&settings.some(s=>s.companyId===a.companyId&&s.showBill===true);
  // 12/17: 등록 시각이 없는 예전 오더는 변경 이력의 첫 '접수' 시각으로 채운다.
  const received=new Map<string,string>();for(const h of db().prepare('SELECT data FROM history').all()){const e=JSON.parse(String(h.data)) as Audit;if(e.action==='접수'&&e.orderId&&(!received.has(e.orderId)||e.at<received.get(e.orderId)!))received.set(e.orderId,e.at);}
  return {actor:a,settings,orders:rows.map(r=>{const o=JSON.parse(String(r.data));if(!o.createdAt&&received.has(o.id))o.createdAt=received.get(o.id);if(!admin){delete o.buyer;delete o.remark;delete o.orderNo;if(!showBill)delete o.bill;else o.bill=o.bill||0;delete o.pay;delete o.billSource;if(o.status==='배차전'){o.vehicle='';o.driver='';o.phone='';}}return o}).sort((x,y)=>y.pickupAt.localeCompare(x.pickupAt)),accounts:admin?db().prepare('SELECT profile FROM accounts ORDER BY login').all().map(r=>JSON.parse(String(r.profile))):db().prepare("SELECT profile FROM accounts WHERE json_extract(profile,'$.companyId')=? AND json_extract(profile,'$.role')='customer' ORDER BY login").all(a.companyId).map(r=>{const p=JSON.parse(String(r.profile));return {id:p.id,loginId:p.loginId,name:p.name,companyId:p.companyId,role:p.role,active:p.active};}),audit:admin?db().prepare('SELECT data FROM history ORDER BY rowid DESC LIMIT 1000').all().map(r=>JSON.parse(String(r.data))):[],...(admin?(()=>{const b=codeBook();return {codes:b.codes,codesVersion:b.version};})():{})};

}
function connSettings():CompanySettings[]{return connection.prepare('SELECT data FROM settings').all().map(r=>JSON.parse(String(r.data)))}
function settingsFor(companyId:string){return connSettings().find(s=>s.companyId===companyId)}
const clientFields=['pickupAt','origin','destination','tonnage','cargo','notes','pickupMode','arrivalMode','arrivalTime','palletCount','arrivalDate','distanceKm','urgent','destinationNote','destinationName','originName'];
const staffFields=['status','vehicle','driver','phone','bill','pay','billSource'];
const fieldNames:Record<string,string>={urgent:'긴급',destinationNote:'하차 특이사항',destinationName:'하차 업체명',originName:'상차 업체명',arrivalDate:'하차일',distanceKm:'도로거리(km)',palletCount:'파레트 수',pickupMode:'상차방식',arrivalMode:'하차방식',arrivalTime:'하차시간',pickupAt:'상차일시',origin:'상차지',destination:'하차지',tonnage:'톤수',cargo:'화물정보',notes:'특이사항',status:'배차상태',vehicle:'차량번호',driver:'기사명',phone:'연락처',bill:'청구운임',pay:'지급운임',billSource:'운임적용'};
function validateOrder(o:Order){
  validateSchedule(o);validateLoad(o);
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(o.pickupAt)||!Number.isFinite(Date.parse(o.pickupAt+'Z'))||new Date(o.pickupAt+'Z').toISOString().slice(0,16)!==o.pickupAt)fail(400,'상차일시를 확인하세요.');
  // 12/17: 화물정보는 선택 입력(배차팀이 이미 아는 경우가 많다). 상·하차지와 톤수만 필수.
  if(clientFields.slice(1,4).some(k=>!String(o[k as keyof Order]).trim())) fail(400,'상·하차지와 톤수를 입력하세요.');
  if(typeof o.destinationNote!=='string'||o.destinationNote.length>500)fail(400,'하차 특이사항은 500자까지 입력할 수 있습니다.');
  if(typeof o.originName!=='string'||o.originName.length>100)fail(400,'상차 업체명은 100자까지 입력할 수 있습니다.');
  if(typeof o.destinationName!=='string'||o.destinationName.length>100)fail(400,'하차 업체명은 100자까지 입력할 수 있습니다.');
  if(!['배차전','배차완료','취소'].includes(o.status))fail(400,'배차 상태를 확인하세요.');
  if(o.status==='배차완료'&&(!o.vehicle.trim()||!o.driver.trim()||!o.phone.trim()))fail(400,'배차 완료에 필요한 차량번호, 기사명, 연락처를 입력하세요.');
}
function shortText(v:unknown,length=100){return typeof v==='string'&&v.trim().length>0&&v.length<=length;}
export function demoMutate(token:string,cmd:Command):{loginId?:string}{
  const conn=db();conn.exec('BEGIN IMMEDIATE');let created='';
  try{
    const a=actor(token),admin=a.role==='admin';
    if(cmd.type==='orders'){
      if(!Array.isArray(cmd.rows)||!cmd.rows.length||cmd.rows.length>200)fail(400,'한 번에 1~200행을 저장할 수 있습니다.');
      if(new Set(cmd.rows.map(r=>r?.id)).size!==cmd.rows.length)fail(400,'중복된 접수번호가 있습니다.');
      for(const r of cmd.rows){
        if(!r||!/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(r.id)||!Number.isSafeInteger(r.version)||r.version<0||!r.changes||typeof r.changes!=='object'||Array.isArray(r.changes))fail(400,'올바르지 않은 행입니다.');
        const old=conn.prepare('SELECT data FROM orders WHERE id=?').get(r.id);const previous:Order|undefined=old?JSON.parse(String(old.data)):undefined;
        const company=previous?.companyId||r.companyId||a.companyId;
        if(!admin&&(company!==a.companyId||(r.companyId!==undefined&&r.companyId!==a.companyId)))fail(403,'해당 요청을 수정할 권한이 없습니다.');
        if(previous&&r.companyId&&r.companyId!==previous.companyId)fail(400,'접수한 고객사를 변경할 수 없습니다.');
        if((previous?.version||0)!==r.version)fail(409,'다른 사용자가 먼저 수정했습니다. 최신 내용을 확인한 뒤 다시 입력하세요.');
        if(!admin&&previous&&previous.status!=='배차전')fail(403,'배차 이후 수정은 배차팀에 문의하세요.');
        if(!previous&&admin&&!conn.prepare("SELECT id FROM accounts WHERE json_extract(profile,'$.companyId')=? AND json_extract(profile,'$.role')='customer'").get(company))fail(400,'등록된 고객사를 선택하세요.');
        const allowed=admin?[...clientFields,...staffFields]:clientFields;
        if(previous&&requestLocked(a,previous)&&Object.entries(r.changes).some(([k,v])=>(requestFields as readonly string[]).includes(k)&&v!==(previous[k as keyof Order]??(k==='urgent'?false:k==='palletCount'?0:''))))fail(403,lockMessage);
        for(const [k,v] of Object.entries(r.changes)){
          if(!allowed.includes(k))fail(403,'수정할 수 없는 항목입니다.');
          if(k==='billSource'){if(v!=='quote')fail(400,'자동운임 전환 값을 확인하세요.');}
          else if(k==='urgent'){if(typeof v!=='boolean')fail(400,'긴급 여부를 확인하세요.');}
          else if(k==='distanceKm'){if(v!==null&&(typeof v!=='number'||!Number.isFinite(v)||v<0||v>3000))fail(400,'거리를 확인하세요.');}
          else if(k==='palletCount'){if(!Number.isSafeInteger(v)||Number(v)<0||Number(v)>999)fail(400,'파레트 수를 확인하세요.');}
          else if(k==='bill'||k==='pay'){if(!Number.isSafeInteger(v)||Number(v)<0||Number(v)>99999999999)fail(400,'운임을 확인하세요.');}
          else if(typeof v!=='string'||v.length>1000)fail(400,'입력 길이 또는 형식을 확인하세요.');
        }
        const o:Order={cargo:'',urgent:false,destinationNote:'',destinationName:'',originName:'',arrivalDate:'',distanceKm:null,palletCount:0,status:'배차전',pickupMode:'time',arrivalMode:'instant',arrivalTime:'',notes:'',vehicle:'',driver:'',phone:'',bill:0,pay:0,...previous,...r.changes,id:r.id,companyId:company,...(previous?{}:{createdAt:now()}),updatedAt:now(),version:r.version+1} as Order;
        const settings=settingsFor(company);
        if(admin&&['vehicle','driver','phone'].some(k=>k in r.changes)&&o.vehicle.trim()&&o.driver.trim()&&o.phone.trim())o.status='배차완료';
        const routeChanged=!previous||r.changes.billSource==='quote'||['origin','destination','tonnage'].some(k=>k in r.changes);
        if(admin&&'bill' in r.changes){o.billSource='manual';}
        else if(routeChanged){
          const amount=pricedBill(o,settings)?.bill;
          o.bill=amount??0;o.billSource=amount===undefined?'unmatched':'quote';
        }
        if(o.billSource&&!['quote','manual','unmatched'].includes(o.billSource))fail(400,'청구 운임 적용 방식을 확인하세요.');
        if(clientFields.slice(0,6).some(k=>typeof o[k as keyof Order]!=='string'))fail(400,'필수 입력 항목을 확인하세요.');
        if(o.status==='취소')o.cancelRequested=false;
        if(!previous)o.createdRole=a.role;o.updatedBy=a.name;o.updatedRole=a.role;
        validateOrder(o);
        if(!admin&&previous){
          // 12/19 정환: 고객사 수정은 바로 반영하지 않고 '수정요청'으로 남긴다. 배차관리자가 승인하면 반영(order.change).
          const same=(k:string,v:unknown)=>{const p=previous[k as keyof Order];return v===p||(p==null&&(v===''||v===false||v===0||v===null));};
          const diff=Object.fromEntries(Object.entries(r.changes).filter(([k,v])=>!same(k,v)));
          if(!Object.keys(diff).length)fail(400,'바뀐 내용이 없습니다.');
          previous.pendingChange={changes:diff as Partial<Order>,by:a.name,at:now()};previous.version++;previous.updatedAt=now();saveOrder(previous);
          log(a,previous.id,'수정','수정 요청: '+Object.keys(diff).map(k=>fieldNames[k]||k).join(', '),['pendingChange',...Object.keys(diff)]);
          continue;
        }
        saveOrder(o);
        log(a,o.id,previous?'수정':'접수',Object.entries({...r.changes,bill:o.bill,billSource:o.billSource,status:o.status}).filter(([k,v])=>v!==previous?.[k as keyof Order]).map(([k,v])=>fieldNames[k]+' '+(previous?String(previous[k as keyof Order]??'')+' → ':'')+String(v)).join(' · '),Object.keys(r.changes).filter(k=>(r.changes as Record<string,unknown>)[k]!==previous?.[k as keyof Order]));
      }
    }else if(cmd.type==='origins.save'){
      if(!admin&&cmd.companyId!==a.companyId)fail(403,'자기 회사의 상차지만 관리할 수 있습니다.');
      if(typeof cmd.companyId!=='string'||!conn.prepare("SELECT id FROM accounts WHERE json_extract(profile,'$.companyId')=? AND json_extract(profile,'$.role')='customer'").get(cmd.companyId))fail(400,'고객사를 확인하세요.');
      const current=settingsFor(cmd.companyId);
      if((current?.version||0)!==cmd.version)fail(409,'상차지 목록이 변경됐습니다. 다시 확인하세요.');
      const saved:CompanySettings={companyId:cmd.companyId,version:cmd.version+1,origins:cmd.origins,defaultOrigin:current?.defaultOrigin&&cmd.origins?.includes(current.defaultOrigin)?current.defaultOrigin:'',lockedOrigin:false,rates:current?.rates||[],distanceRates:current?.distanceRates||[],quoteFile:current?.quoteFile||'',showBill:current?.showBill===true,destinations:current?.destinations||[],originNames:(cmd.originNames??(current?.originNames||[]).filter(x=>cmd.origins?.includes(x.origin))).map(x=>({origin:x.origin,name:x.name.trim()}))};
      validateSettings(saved);
      conn.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(company) DO UPDATE SET data=excluded.data').run(saved.companyId,JSON.stringify(saved));
      log(a,'','상차지 목록',saved.companyId+' · '+saved.origins.length+'개');
    }else if(cmd.type==='destinations.save'){
      // 12/17: 상차지별 하차지 등록. 상차지 목록과 같은 권한(고객사는 자기 회사만)·같은 version을 쓴다.
      if(!admin&&cmd.companyId!==a.companyId)fail(403,'자기 회사의 하차지만 관리할 수 있습니다.');
      if(typeof cmd.companyId!=='string'||!conn.prepare("SELECT id FROM accounts WHERE json_extract(profile,'$.companyId')=? AND json_extract(profile,'$.role')='customer'").get(cmd.companyId))fail(400,'고객사를 확인하세요.');
      validateDestinations(cmd.destinations);
      const current=settingsFor(cmd.companyId);
      if((current?.version||0)!==cmd.version)fail(409,'하차지 목록이 변경됐습니다. 다시 확인하세요.');
      const destinations=cmd.destinations.map(d=>({...(d.origin?.trim()?{origin:d.origin.trim()}:{}),name:(d.name||'').trim(),destination:d.destination.trim(),note:(d.note||'').trim()}));
      const saved:CompanySettings=current?{...current,version:cmd.version+1,destinations}:{companyId:cmd.companyId,version:1,origins:[],defaultOrigin:'',lockedOrigin:false,rates:[],distanceRates:[],quoteFile:'',showBill:false,destinations};
      conn.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(company) DO UPDATE SET data=excluded.data').run(saved.companyId,JSON.stringify(saved));
      log(a,'','하차지 목록',saved.companyId+' · '+destinations.length+'개');
    }else{
      if(!admin&&cmd.type!=='password.change'&&cmd.type!=='contact.create'&&cmd.type!=='name.change'&&cmd.type!=='order.cancel'&&cmd.type!=='order.change')fail(403,'관리자 권한이 필요합니다.');
      if(cmd.type==='settings.save'){
        validateSettings(cmd.settings);const incoming=cmd.settings,current=settingsFor(incoming.companyId);
        if((current?.version||0)!==incoming.version)fail(409,'업체 설정이 변경됐습니다. 화면을 닫고 다시 확인하세요.');
        if(!conn.prepare("SELECT id FROM accounts WHERE json_extract(profile,'$.companyId')=? AND json_extract(profile,'$.role')='customer'").get(incoming.companyId))fail(400,'등록된 고객사를 선택하세요.');
        const saved={...incoming,showBill:current?.showBill===true,destinations:current?.destinations||[],originNames:(current?.originNames||[]).filter(x=>incoming.origins.includes(x.origin)),version:incoming.version+1};
        conn.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(company) DO UPDATE SET data=excluded.data').run(saved.companyId,JSON.stringify(saved));
        log(a,'','업체 설정',saved.companyId+' · 지역 단가 '+saved.rates.length+'건 · 거리 구간 '+(saved.distanceRates?.length||0)+'건 · '+saved.quoteFile);
      }else if(cmd.type==='rates.apply'){
        const settings=settingsFor(cmd.companyId);if(!settings||settings.version!==cmd.version)fail(409,'견적표가 변경됐습니다. 최신 견적표를 확인하세요.');
        let count=0;
        for(const row of conn.prepare('SELECT data FROM orders WHERE company=?').all(cmd.companyId)){
          const o:Order=JSON.parse(String(row.data));if(o.status!=='배차전'||o.billSource==='manual')continue;
          const amount=pricedBill(o,settings)?.bill;o.bill=amount??0;o.billSource=amount===undefined?'unmatched':'quote';o.version++;o.updatedAt=now();saveOrder(o);count++;
          log(a,o.id,'견적표 적용',cmd.companyId+' · 청구운임 '+o.bill+' · '+o.billSource);
        }
        log(a,'','견적표 재계산',cmd.companyId+' · '+count+'건');
      }else if(cmd.type==='billing.save'){
        // 청구금액 공개 여부는 단가 설정과 따로 저장한다(버전 충돌 없이 바로 바꿀 수 있게).
        if(typeof cmd.companyId!=='string'||typeof cmd.showBill!=='boolean')fail(400,'청구금액 공개 설정을 확인하세요.');
        if(!conn.prepare("SELECT id FROM accounts WHERE json_extract(profile,'$.companyId')=? AND json_extract(profile,'$.role')='customer'").get(cmd.companyId))fail(400,'등록된 고객사를 선택하세요.');
        const current=settingsFor(cmd.companyId);
        const saved:CompanySettings=current?{...current,showBill:cmd.showBill}:{companyId:cmd.companyId,version:1,origins:[],defaultOrigin:'',lockedOrigin:false,rates:[],distanceRates:[],quoteFile:'',showBill:cmd.showBill};
        conn.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(company) DO UPDATE SET data=excluded.data').run(saved.companyId,JSON.stringify(saved));
        log(a,'','청구금액 공개',saved.companyId+' · '+(cmd.showBill?'공개':'비공개(월말 청구)'));
      }else if(cmd.type==='codes.save'){
        // 12/17: 거래처 코드표는 관리자(총관리자·배차관리자) 모두 고칠 수 있다. 버전으로 동시 수정을 막는다.
        if(!Number.isSafeInteger(cmd.version)||cmd.version<0)fail(400,'코드표 버전을 확인하세요.');
        validateCodes(cmd.codes);const book=codeBook();
        if(book.version!==cmd.version)fail(409,'다른 사람이 거래처 코드를 먼저 고쳤습니다. 다시 확인하세요.');
        const codes=cmd.codes.map(c=>({name:c.name,code:c.code,...(c.main?{main:true}:{})}));
        saveCodeBook({version:book.version+1,codes});log(a,'','거래처 코드',book.codes.length+'개 → '+codes.length+'개');
      }else if(cmd.type==='buyers.save'){
        // 12/17: 매입처는 배차일보용 정보라 오더 버전을 올리지 않는다(다른 사람이 고치던 오더와 충돌하지 않게, 알림도 없음).
        if(!Array.isArray(cmd.rows)||!cmd.rows.length||cmd.rows.length>500)fail(400,'한 번에 1~500건의 매입처를 저장할 수 있습니다.');
        for(const r of cmd.rows){
          // 12/18: 비고(remark)도 같은 방식. buyer·remark 중 보낸 것만 고친다.
          if(!r||typeof r.id!=='string'||(r.buyer===undefined&&r.remark===undefined&&r.orderNo===undefined))fail(400,'저장할 매입처·비고·오더NO가 없습니다.');
          if(r.orderNo!==undefined&&(typeof r.orderNo!=='string'||r.orderNo.length>50))fail(400,'오더NO는 50자까지 입력할 수 있습니다.');
          if(r.buyer!==undefined&&(typeof r.buyer!=='string'||r.buyer.length>100))fail(400,'매입처는 100자까지 입력할 수 있습니다.');
          if(r.remark!==undefined&&(typeof r.remark!=='string'||r.remark.length>200))fail(400,'비고는 200자까지 입력할 수 있습니다.');
          const old=conn.prepare('SELECT data FROM orders WHERE id=?').get(r.id);if(!old)fail(404,'오더를 찾을 수 없습니다.');
          const o:Order=JSON.parse(String(old.data));let dirty=false;
          if(r.buyer!==undefined){const buyer=r.buyer.trim();if((o.buyer||'')!==buyer){log(a,o.id,'매입처',(o.buyer||'없음')+' → '+(buyer||'없음'));o.buyer=buyer;dirty=true;}}
          if(r.remark!==undefined){const remark=r.remark.trim();if((o.remark||'')!==remark){log(a,o.id,'비고',(o.remark||'없음')+' → '+(remark||'없음'));o.remark=remark;dirty=true;}}
          if(r.orderNo!==undefined){const no=r.orderNo.trim();if((o.orderNo||'')!==no){log(a,o.id,'오더NO',(o.orderNo||'없음')+' → '+(no||'없음'));o.orderNo=no;dirty=true;}}
          if(dirty)saveOrder(o);
        }
      }else if(cmd.type==='companies.save'){
        // 담당업체는 배차관리자 본인만 고른다(총관리자도 남의 담당업체는 못 바꾼다).
        validateCompanies(cmd.companies);
        const row=conn.prepare('SELECT profile FROM accounts WHERE id=?').get(cmd.id);if(!row)fail(404,'계정을 찾을 수 없습니다.');
        const target:Actor=JSON.parse(String(row.profile));
        if(target.role!=='admin'||target.id!==a.id||a.master)fail(403,'담당업체는 배차관리자 본인만 고를 수 있습니다.');
        target.companies=cmd.companies.map(c=>c.trim());conn.prepare('UPDATE accounts SET profile=? WHERE id=?').run(JSON.stringify(target),target.id);
        log(a,'','담당업체',target.loginId+' · '+target.companies.length+'개');
      }else if(cmd.type==='account.create'){
        const staff=cmd.role==='admin';
        if(cmd.role!==undefined&&!['admin','customer'].includes(cmd.role))fail(400,'계정 종류를 확인하세요.');
        if(staff&&!a.master)fail(403,'배차관리자 계정은 총관리자만 만들 수 있습니다.');
        if(!/^[a-z0-9][a-z0-9._-]{2,39}$/.test(cmd.loginId)||!shortText(cmd.name)||(!staff&&!shortText(cmd.companyId))||typeof cmd.password!=='string'||cmd.password.length<8||cmd.password.length>128)fail(400,'아이디·비밀번호·고객사 정보를 확인하세요.');
        if(conn.prepare('SELECT id FROM accounts WHERE login=?').get(cmd.loginId))fail(409,'이미 사용 중인 아이디입니다.');
        if(staff){addAccount(cmd.loginId,'대원물류',cmd.name.trim(),'admin',cmd.password);log(a,'','배차관리자 생성',cmd.loginId+' · '+cmd.name.trim());}
        else{addAccount(cmd.loginId,cmd.companyId.trim(),cmd.name.trim(),'customer',cmd.password);log(a,'','계정 생성',cmd.loginId+' · '+cmd.companyId);}
      }else if(cmd.type==='account.update'){
        const row=conn.prepare('SELECT profile FROM accounts WHERE id=?').get(cmd.id);
        if(cmd.active===undefined&&cmd.password===undefined&&cmd.name===undefined)fail(400,'변경 내용을 입력하세요.');
        if(!row)fail(404,'계정을 찾을 수 없습니다.'); const target:Actor=JSON.parse(String(row.profile));
        if(target.role!=='customer'&&(!a.master||target.id===a.id))fail(403,target.id===a.id?'본인 계정은 여기서 바꿀 수 없습니다.':'배차관리자 계정은 총관리자만 관리할 수 있습니다.');
        if(cmd.active!==undefined){if(typeof cmd.active!=='boolean')fail(400,'활성 상태를 확인하세요.');target.active=cmd.active;conn.prepare('UPDATE accounts SET profile=? WHERE id=?').run(JSON.stringify(target),cmd.id);}
        let renamed='';if(cmd.name!==undefined){if(!contactName(cmd.name))fail(400,'이름은 1~100자로 입력하세요.');if(cmd.name.trim()!==target.name){renamed=target.name+' → '+cmd.name.trim();target.name=cmd.name.trim();conn.prepare('UPDATE accounts SET profile=? WHERE id=?').run(JSON.stringify(target),cmd.id);}}
        if(cmd.password!==undefined){if(typeof cmd.password!=='string'||cmd.password.length<8||cmd.password.length>128)fail(400,'비밀번호는 8~128자입니다.');conn.prepare('UPDATE accounts SET secret=? WHERE id=?').run(encode(cmd.password),cmd.id);}
        if(!target.active||cmd.password)conn.prepare('DELETE FROM sessions WHERE uid=?').run(cmd.id);
        if(renamed)log(a,'','이름 변경',target.loginId+' · '+renamed);
        if(cmd.active!==undefined||cmd.password!==undefined)log(a,'','계정 변경',target.loginId+' · '+(cmd.password?'비밀번호 재설정':target.active?'이용 재개':'이용 중지'));
      }else if(cmd.type==='account.delete'){
        // 12/18: 고객사 계정 삭제는 총관리자만. 오더는 업체에 붙어 있어 그대로 남는다.
        if(!a.master)fail(403,'고객사 계정 삭제는 총관리자만 할 수 있습니다.');
        const row=conn.prepare('SELECT profile FROM accounts WHERE id=?').get(cmd.id);if(!row)fail(404,'계정을 찾을 수 없습니다.');
        const target:Actor=JSON.parse(String(row.profile));if(target.role!=='customer')fail(403,'고객사 계정만 삭제할 수 있습니다.');
        conn.prepare('DELETE FROM sessions WHERE uid=?').run(cmd.id);conn.prepare('DELETE FROM accounts WHERE id=?').run(cmd.id);
        log(a,'','고객사 계정 삭제',target.companyId+' / '+target.loginId+' · '+target.name);
      }else if(cmd.type==='password.change'){
        // 12/18: 본인 비밀번호 변경. 현재 비밀번호를 확인한다.
        if(!goodPassword(cmd.password))fail(400,'새 비밀번호는 8~128자로 입력하세요.');
        const row=conn.prepare('SELECT secret FROM accounts WHERE id=?').get(a.id);if(!row||typeof cmd.current!=='string'||!matches(cmd.current,String(row.secret)))fail(400,'현재 비밀번호가 맞지 않습니다.');
        conn.prepare('UPDATE accounts SET secret=? WHERE id=?').run(encode(cmd.password),a.id);
        log(a,'','비밀번호 변경',a.loginId+' · 본인');
      }else if(cmd.type==='order.change'){
        // 12/19 정환: 고객사 수정요청 승인·반려(배차관리자), 철회(고객사).
        if(!['approve','reject','withdraw'].includes(cmd.act))fail(400,'수정 요청 처리 종류를 확인하세요.');
        if((cmd.act==='withdraw')===admin)fail(403,cmd.act==='withdraw'?'요청 철회는 고객사 계정에서 합니다.':'승인·반려는 배차관리자가 합니다.');
        const row=conn.prepare('SELECT data FROM orders WHERE id=?').get(String(cmd.id));const o:Order|undefined=row?JSON.parse(String(row.data)):undefined;
        if(!o||(!admin&&o.companyId!==a.companyId))fail(404,'접수 내역을 찾을 수 없습니다.');
        if(o.version!==cmd.version)fail(409,'다른 사용자가 먼저 수정했습니다. 최신 내용을 확인한 뒤 다시 입력하세요.');
        const pend=o.pendingChange;if(!pend)fail(400,'수정 요청이 없는 오더입니다.');
        const names=Object.keys(pend.changes).map(k=>fieldNames[k]||k).join(', ');
        if(cmd.act==='approve'){
          const n:Order={...o,...pend.changes,version:o.version+1,updatedAt:now(),updatedBy:a.name,updatedRole:a.role};delete n.pendingChange;
          if(['origin','destination','tonnage'].some(k=>k in pend.changes)){const amount=pricedBill(n,settingsFor(n.companyId))?.bill;n.bill=amount??0;n.billSource=amount===undefined?'unmatched':'quote';}
          validateOrder(n);saveOrder(n);
          log(a,n.id,'수정','수정 승인('+pend.by+'): '+Object.entries(pend.changes).map(([k,v])=>(fieldNames[k]||k)+' '+String(o[k as keyof Order]??'')+' → '+String(v)).join(' · '),Object.keys(pend.changes));
        }else{
          delete o.pendingChange;o.version++;o.updatedAt=now();saveOrder(o);
          log(a,o.id,'수정',(cmd.act==='reject'?'수정 요청 반려: ':'수정 요청 철회: ')+names,['pendingChange']);
        }
      }else if(cmd.type==='order.delete'){
        // 12/18 정환: 총관리자만 오더를 지운다(테스트 오더 정리 등). 되돌릴 수 없다.
        if(!a.master)fail(403,'오더 삭제는 총관리자만 할 수 있습니다.');
        const row=conn.prepare('SELECT data FROM orders WHERE id=?').get(String(cmd.id));if(!row)fail(404,'접수 내역을 찾을 수 없습니다.');
        const o:Order=JSON.parse(String(row.data));conn.prepare('DELETE FROM orders WHERE id=?').run(o.id);
        log(a,o.id,'오더 삭제',o.companyId+' · '+o.pickupAt.replace('T',' ')+' · '+(o.originName||o.origin.split('\n')[0])+' → '+(o.destinationName||o.destination.split('\n')[0]));
      }else if(cmd.type==='order.cancel'){
        // 12/18 정환(B안): 고객사는 취소 '요청'만, 배차관리자가 확정·반려. 취소 건도 청구·지급은 남긴다(회차비).
        if(!['request','confirm','reject'].includes(cmd.act))fail(400,'취소 요청 종류를 확인하세요.');
        if((cmd.act==='request')!==!admin)fail(403,cmd.act==='request'?'취소 요청은 고객사 계정에서 합니다.':'취소 확정·반려는 배차관리자가 합니다.');
        const row=conn.prepare('SELECT data FROM orders WHERE id=?').get(String(cmd.id));const o:Order|undefined=row?JSON.parse(String(row.data)):undefined;
        if(!o||(!admin&&o.companyId!==a.companyId))fail(404,'접수 내역을 찾을 수 없습니다.');
        if(o.version!==cmd.version)fail(409,'다른 사용자가 먼저 수정했습니다. 최신 내용을 확인한 뒤 다시 입력하세요.');
        if(o.status==='취소')fail(400,'이미 취소된 오더입니다.');
        let field='cancelRequested',detail='';
        if(cmd.act==='request'){if(o.cancelRequested)fail(400,'이미 취소를 요청했습니다.');o.cancelRequested=true;detail='취소 요청';}
        else if(cmd.act==='reject'){if(!o.cancelRequested)fail(400,'취소 요청이 없는 오더입니다.');o.cancelRequested=false;detail='취소 요청 반려';}
        else{detail=fieldNames.status+' '+o.status+' → 취소';o.status='취소';o.cancelRequested=false;field='status';}
        o.version++;o.updatedAt=now();o.updatedBy=a.name;o.updatedRole=a.role;saveOrder(o);
        log(a,o.id,'수정',detail,[field]);
      }else if(cmd.type==='name.change'){
        // 12/18 정환: 모든 계정이 본인 이름(담당자 이름)을 고친다.
        if(!contactName(cmd.name))fail(400,'이름은 1~100자로 입력하세요.');
        const row=conn.prepare('SELECT profile FROM accounts WHERE id=?').get(a.id);if(!row)fail(404,'계정을 찾을 수 없습니다.');
        const me:Actor=JSON.parse(String(row.profile)),before=me.name;me.name=cmd.name.trim();
        if(me.name!==before){conn.prepare('UPDATE accounts SET profile=? WHERE id=?').run(JSON.stringify(me),a.id);log(a,'','이름 변경',a.loginId+' · '+before+' → '+me.name+' (본인)');}
      }else if(cmd.type==='contact.create'){
        // 12/18: 고객사가 자기 회사 담당자를 추가한다. 아이디는 자동(print01 → print02).
        if(admin)fail(403,'고객사 계정에서 쓰는 기능입니다.');
        if(!contactName(cmd.name)||!goodPassword(cmd.password))fail(400,'담당자 이름과 비밀번호(8~128자)를 확인하세요.');
        const mine=conn.prepare("SELECT login FROM accounts WHERE json_extract(profile,'$.companyId')=? AND json_extract(profile,'$.role')='customer'").all(a.companyId).map(r=>String(r.login));
        let id='';for(let i=0;i<50;i++){const c=nextContactId(a.loginId,mine,i);if(c.length<=40&&!conn.prepare('SELECT id FROM accounts WHERE login=?').get(c)){id=c;break;}}
        if(!id)fail(409,'새 아이디를 만들지 못했습니다. 대원물류에 문의하세요.');
        addAccount(id,a.companyId,cmd.name.trim(),'customer',cmd.password);log(a,'','담당자 추가',id+' · '+a.companyId+' · '+cmd.name.trim());
        created=id;
      }else fail(400,'지원하지 않는 작업입니다.');
    }conn.exec('COMMIT');
  }catch(e){conn.exec('ROLLBACK');throw e;}
  return created?{loginId:created}:{};
}
