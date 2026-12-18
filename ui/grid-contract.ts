import type {Order} from '../lib/types.ts';
import {cols,deskCols,esc,badge} from './view.ts';
export type GridColumn={key:keyof Order|'detail'|'profit'|'margin'|'route'|'load'|'driverInfo'|'finance'|'pickupStop'|'arrivalStop';label:string;width:number};
/** showBill: 고객사 화면에서 청구금액 공개 업체일 때만 청구금액 열을 둔다. */
export function columns(admin:boolean,showBill=false):GridColumn[]{
 const fields:GridColumn[]=[{key:'status',label:'배차상태',width:90}];
 if(admin)fields.push({key:'companyId',label:'고객사',width:100});
 fields.push({key:'pickupStop',label:'상차지 / 시간',width:210},{key:'arrivalStop',label:'하차지 / 시간',width:210},{key:'load',label:'톤수 · 화물 / 특이사항',width:175},{key:'driverInfo',label:'차량 · 기사 · 연락처',width:170});
 if(admin)fields.push({key:'finance',label:'청구 / 지급 · 수익률',width:160});
 else if(showBill)fields.push({key:'bill',label:'청구금액',width:110});
 return fields;
}
export type GridOptions={rows:Order[];admin:boolean;showBill?:boolean;showDate?:boolean;owners?:(companyId:string)=>string;open:(row:Order)=>void;save:(row:Order,key:keyof Order,value:string)=>void;paste:(row:Order,key:string,text:string)=>void;origins:(row:Order)=>string[];locked:(row:Order)=>boolean;error:(message:string)=>void};
export type GridMount=(el:HTMLElement,options:GridOptions)=>()=>void;
// 12/18: lib/order-lock.ts requestFields와 같은 목록(고객 접수 내용). lockedRequest 행에서 배차관리자는 못 고친다.
const requestKeys=['pickupAt','origin','destination','tonnage','cargo','notes','pickupMode','arrivalMode','arrivalTime','palletCount','arrivalDate','destinationNote','destinationName','originName'];
export function editable(row:Order,key:string,admin:boolean){if(admin&&(row as Order&{lockedRequest?:boolean}).lockedRequest&&requestKeys.includes(key))return false;return (admin||row.status==='배차전')&&((cols as ReadonlyArray<readonly string[]>).some(([k])=>k===key)||(admin&&(deskCols as ReadonlyArray<readonly string[]>).some(([k])=>k===key)));}
export function gridValue(row:Order,key:GridColumn['key']){
 if(key==='billSource')return row.billSource==='quote'?'견적 자동':row.billSource==='manual'?'수동 입력':'견적 확인';
 if(key==='detail')return '열기';if(key==='profit')return ((row.bill||0)-(row.pay||0)).toLocaleString('ko-KR');
 if(key==='margin')return row.bill?(((row.bill-(row.pay||0))/row.bill)*100).toFixed(1)+'%':'—';
 const v=row[key as keyof Order];if(key==='bill'||key==='pay')return Number(v||0).toLocaleString('ko-KR');
 return key==='pickupAt'?String(v).replace('T',' '):String(v??'');
}

/** 12/17: 오더 등록 시각을 한국시간 MM/DD HH:mm 으로. */
export function createdLabel(iso:string){const t=Date.parse(iso);if(!Number.isFinite(t))return '';const d=new Date(t+9*3600000).toISOString();return d.slice(5,7)+'/'+d.slice(8,10)+' '+d.slice(11,16);}
/** 한국시간 기준 지금부터 상차까지 남은 분(지났으면 음수). */
export function minutesToPickup(row:Pick<Order,'pickupAt'>,now=Date.now()){return Math.round((Date.parse(row.pickupAt+'Z')-(now+9*3600000))/60000);}
export const SOON_MINUTES=120;
/** 배차전: 상차시간 지남(overdue) / 2시간 이내(soon). 배차완료: 상차시간 지남(past). */
export function timing(row:Pick<Order,'pickupAt'|'status'>,now=Date.now()):'overdue'|'soon'|'past'|''{
 const m=minutesToPickup(row,now);if(!Number.isFinite(m))return '';
 if(row.status==='취소')return '';
 if(row.status==='배차전')return m<0?'overdue':m<=SOON_MINUTES?'soon':'';
 return m<0?'past':'';
}
export const span=(min:number)=>{const m=Math.abs(min),h=Math.floor(m/60),d=Math.floor(h/24);return d>=1?d+'일 '+(h%24)+'시간':h?h+'시간'+(m%60?' '+(m%60)+'분':''):m+'분';};
/** 12/17 정환: 행 색은 하차 '당착' 배차전 건만, 상차시간 지난 정도로 — 1시간 미만 색 없음, 1시간 이상 주황, 3시간 이상 빨강. 내일착·지정 하차는 색을 바꾸지 않는다. */
export function lateLevel(row:Pick<Order,'pickupAt'|'status'|'arrivalMode'>,now=Date.now()):'red'|'orange'|''{
 if(row.status!=='배차전'||(row.arrivalMode||'instant')!=='instant')return '';const m=minutesToPickup(row,now);if(!Number.isFinite(m))return '';
 return m<=-180?'red':m<=-60?'orange':'';
}
/** 12/19 정환: 고객사 수정요청 — 배차관리자는 바뀐 내용을 보고 '승인'·'반려', 고객사는 '요청 철회'. */
const changeLabels:Record<string,string>={pickupAt:'상차시간',pickupMode:'상차',origin:'상차지',originName:'상차 업체',destination:'하차지',destinationName:'하차 업체',destinationNote:'하차 특이사항',arrivalMode:'하차',arrivalTime:'하차시간',arrivalDate:'하차일',tonnage:'톤수',palletCount:'파레트',cargo:'화물',notes:'메모',urgent:'긴급',distanceKm:'거리'};
const modeText:Record<string,string>={now:'지금',time:'시간 지정',instant:'당착',same:'당일 지정',next:'내일',date:'날짜 지정'};
function changeValue(k:string,v:unknown){if(v===null||v===undefined||v==='')return '(없음)';if(typeof v==='boolean')return v?'예':'아니오';const t=String(v);
 if(k==='pickupAt')return t.slice(5,10).replace('-','/')+' '+t.slice(11,16);if(k==='pickupMode'||k==='arrivalMode')return modeText[t]||t;return (t.split('\n').find(x=>x.trim())||'').trim();}
function changeTools(row:Order,admin:boolean){
 const p=row.pendingChange;if(!p)return '';const id=esc(row.id),btn=(act:string,label:string,cls='')=>'<button type="button" class="cancel-btn'+cls+'" data-act="changeOrder" data-change="'+act+'" data-id="'+id+'">'+label+'</button>';
 const diff=Object.entries(p.changes||{}).filter(([k])=>k!=='distanceKm').map(([k,v])=>'<li><span>'+esc(changeLabels[k]||k)+'</span> '+esc(changeValue(k,row[k as keyof Order]))+' → <b>'+esc(changeValue(k,v))+'</b></li>').join('');
 return '<span class="change-tag">수정요청</span>'+(admin?'<span class="cancel-tools">'+btn('approve','승인',' approve')+btn('reject','반려')+'</span>':'<span class="cancel-tools">'+btn('withdraw','요청 철회')+'</span><small class="cancel-wait">배차팀 확인 중</small>')+(diff?'<ul class="change-diff">'+diff+'</ul>':'');
}
/** 12/18 정환(B안): 고객사는 '취소 요청'만, 배차관리자가 '취소 확정'·'반려'. 취소 건도 청구·지급은 남는다(회차비). */
function cancelTools(row:Order,admin:boolean){
 const id=esc(row.id),btn=(act:string,label:string,cls='')=>'<button type="button" class="cancel-btn'+cls+'" data-act="cancelOrder" data-cancel="'+act+'" data-id="'+id+'">'+label+'</button>';
 const del=(row as Order&{deletable?:boolean}).deletable?'<button type="button" class="cancel-btn delete-btn" data-act="deleteOrder" data-id="'+id+'" title="총관리자: 오더 삭제(되돌릴 수 없음)">삭제</button>':'';
 if(row.status==='취소')return '<span class="cancel-tools"><button type="button" class="cancel-btn reorder-btn" data-act="reorder" data-id="'+id+'" title="같은 내용으로 새 오더 요청">재요청</button>'+del+'</span>';
 if(row.cancelRequested)return '<span class="cancel-tag">취소요청</span>'+(admin?'<span class="cancel-tools">'+btn('confirm','확정',' strong')+btn('reject','반려')+del+'</span>':'<small class="cancel-wait">배차팀 확인 중</small>');
 return admin?(del?'<span class="cancel-tools">'+del+'</span>':''):'<span class="cancel-tools">'+btn('request','취소 요청')+'</span>';
}
/** 12/18 정환: 목록 높이를 줄이려고 주소는 첫 줄만 한 줄로(넘치면 …). 둘째 줄부터(연락처 등)는 마우스를 올리면 보인다. 수정 칸·문자에는 그대로. */
const first=(v:string)=>(v||'').split('\n').map(x=>x.trim()).find(Boolean)||'';
const more=(v:string)=>(v||'').trim().includes('\n')?' title="'+esc(v.trim())+'"':'';
const oneLine=(v:string,cls:string)=>'<div class="'+cls+' one-line"'+((v||'').trim().includes('\n')||first(v).length>24?' title="'+esc((v||'').trim())+'"':'')+'>'+esc(first(v))+'</div>';
export function rowClass(row:Order,admin:boolean){
 const t=admin?timing(row):'',level=admin?lateLevel(row):'';
 if(row.status==='취소')return 'row-canceled';
 return [row.cancelRequested?'row-cancel-req':row.pendingChange?'row-change-req':'',row.urgent?(row.status==='배차전'?'row-urgent':'row-urgent-done'):'',level==='red'?'row-overdue':level==='orange'?'row-late':'',t==='past'?'row-past':''].filter(Boolean).join(' ');
}
/** 배차관리자 화면 정렬: 지난 배차전 → 긴급 배차전 → 2시간 내 배차전 → 나머지 배차전(시간순) → 배차완료(최근순). */
export function byPriority(a:Order,b:Order){
 const rank=(o:Order)=>{const t=timing(o);return o.status==='취소'?5:o.cancelRequested||o.pendingChange?-1:o.status!=='배차전'?4:t==='overdue'?0:o.urgent?1:t==='soon'?2:3;};
 const ra=rank(a),rb=rank(b);if(ra!==rb)return ra-rb;
 return ra===4?b.pickupAt.localeCompare(a.pickupAt):a.pickupAt.localeCompare(b.pickupAt);
}
function timingTag(row:Order){
 const t=timing(row),m=minutesToPickup(row);
 if(t==='overdue'){const level=lateLevel(row);return '<span class="time-tag '+(level==='red'?'overdue':level==='orange'?'late':'waiting')+'" title="상차시간이 지났는데 아직 배차전입니다">'+span(m)+' 지남</span>';}
 if(t==='soon')return '<span class="time-tag waiting" title="2시간 안에 상차합니다">'+(m<=0?'곧':span(m)+' 후')+' 상차</span>';
 if(t==='past')return '<span class="time-tag past">상차 지남</span>';
 return '';
}
// 12/18: 배차관리자 화면에서 아직 확인 안 한 신규·수정 오더 뱃지(portal.ts가 seenBadge를 붙여 넘긴다).
function seenTag(row:Order){const b=(row as Order&{seenBadge?:string}).seenBadge;if(b!=='new'&&b!=='edit')return '';
 // 12/18 정환: 뱃지를 한 번 누르면 확인 처리되어 사라진다(행 열기·모두 확인도 그대로).
 return '<button type="button" class="seen-badge '+b+'" data-act="seenOne" data-id="'+esc(row.id)+'" title="누르면 확인 처리되어 사라집니다.">'+(b==='new'?'신규':'수정')+'</button>';}
/** showDate: 월별 보기처럼 여러 날짜가 섞일 때 상차 시간 앞에 날짜(MM/DD)를 붙인다. */
export function gridMarkup(row:Order,key:GridColumn['key'],admin:boolean,owners?:(companyId:string)=>string,showDate=false){
 if(key==='pickupStop'){
  // 12/18 정환: 하차 당착·낼착처럼 상차지 업체명 앞에 '지금'(초록)·시각(진한 청록) 라벨. 날짜(월별)·임박/지남 표시는 다음 줄.
  const now=row.pickupMode==='now',tag='<span class="arr-tag pick-tag '+(now?'pick-now':'pick-time')+'">'+(now?'지금':esc(row.pickupAt.slice(11,16)))+'</span>';
  const label=(n:string)=>'<span class="arr-head">'+seenTag(row)+tag+'<span>'+n+'</span></span>';
  const head=row.originName?'<div class="stop-location stop-name">'+label(esc(row.originName))+'</div>'+oneLine(row.origin,'stop-address'):'<div class="stop-location"'+more(row.origin)+'>'+label(esc(first(row.origin)))+'</div>';
  const date=showDate?'<span class="stop-date">'+esc(row.pickupAt.slice(5,10).replace('-','/'))+'</span>':'',late=admin?timingTag(row):'';
  return head+(date||late?'<div class="stop-time">'+date+late+'</div>':'');
 }
 if(key==='arrivalStop'){
  // 12/18 정환 B안: 하차지 이름 앞에 당착(남색)·낼착(보라)·당일/날짜(회색) 라벨. 행 색 규칙(lateLevel)과 별개.
  const mode=row.arrivalMode||'instant',word=mode==='instant'?'당착':mode==='next'?'낼착':mode==='same'?'당일':esc((row.arrivalDate||'').slice(5).replace('-','/'));
  const label=(n:string)=>'<span class="arr-head"><span class="arr-tag arr-'+mode+'">'+word+'</span><span>'+n+'</span></span>';
  const head=row.destinationName?'<div class="stop-location stop-name">'+label(esc(row.destinationName))+'</div>'+oneLine(row.destination,'stop-address'):'<div class="stop-location"'+more(row.destination)+'>'+label(esc(first(row.destination)))+'</div>';
  const time=mode==='instant'?'':'<span class="arr-time">'+esc(row.arrivalTime||'')+'</span>',dist=row.distanceKm!=null?'<span class="row-distance" title="카카오 자동차 추천경로">'+row.distanceKm.toLocaleString('ko-KR')+'km</span>':'';
  return head+(time||dist?'<div class="stop-time">'+time+dist+'</div>':'')+(row.destinationNote?'<div class="row-note stop-note">'+esc(row.destinationNote)+'</div>':'');
 }
 if(key==='bill'&&!admin)return row.bill?'<b class="bill-amount">'+gridValue(row,'bill')+'<small>원</small></b>':'<span class="muted">금액 확인 중</span>';
 if(key==='status')return badge(row.status)+(row.urgent?'<span class="urgent-tag">긴급</span>':'')+changeTools(row,admin)+cancelTools(row,admin)+(row.createdAt?'<small class="created-at" title="오더 등록 시각"><span>등록</span> <span>'+esc(createdLabel(row.createdAt))+'</span></small>':'')+(admin&&row.updatedBy?'<small class="updated-by" title="마지막으로 고친 사람·시각"><span>수정</span> <span>'+esc(row.updatedBy)+(row.updatedAt?' '+esc(createdLabel(row.updatedAt)):'')+'</span></small>':'');
 if(key==='companyId'){const who=owners?.(row.companyId);return esc(row.companyId)+(who?'<small class="owner-line">'+esc(who)+'</small>':'');}
 if(key==='load')return '<b>'+esc(row.palletCount?row.tonnage==='차종 확인'?'파레트 '+row.palletCount+'개':row.tonnage+' · '+row.palletCount+'파레트':row.tonnage)+(row.cargo?.trim()?' · '+esc(row.cargo):'')+'</b>'+(row.tonnage==='차종 확인'?'<br><span class="load-pending">차종 확인</span>':'')+(row.notes?'<br><span class="row-note">'+esc(row.notes)+'</span>':'');
 if(key==='driverInfo')return (admin?'<div class="driver-tools"><input class="driver-paste" data-driver-order="'+esc(row.id)+'" aria-label="기사정보 붙여넣기" placeholder="기사정보 붙여넣기" autocomplete="off"><button type="button" class="sms-btn" data-act="sms" data-id="'+esc(row.id)+'" title="기사에게 보낼 문자 만들기">문자</button></div>':'')+(row.vehicle?'<span class="driver-vehicle">'+esc(row.vehicle)+'</span><span class="driver-person">'+esc(row.driver)+' <span>'+esc(row.phone)+'</span></span>':'<span class="muted">기사 배정 대기</span>');
 // 12/18 정환: 매입처(짧게)·비고·오더NO도 청구·지급 아래에서 바로 직접 입력(배차일보 매입코드에 쓰임).
 // 12/17 정환: 청구·지급은 상세창에 들어가지 않고 칸에서 바로(엑셀처럼) 고친다. Enter·Tab·다른 곳 클릭 시 저장.
 if(key==='finance'){const money=(k:'bill'|'pay',l:string)=>'<label class="money-cell"><small>'+l+'</small><input class="money-input" data-money="'+k+'" data-money-order="'+esc(row.id)+'" inputmode="numeric" autocomplete="off" aria-label="'+l+'운임" value="'+(row[k]?gridValue(row,k):'')+'" placeholder="0"></label>';
   const pending=row.tonnage==='차종 확인'&&row.billSource!=='manual'&&!row.bill;
   return '<div class="finance-edit">'+money('bill','청구')+money('pay','지급')+'<div class="buyer-line"><label class="money-cell buyer-cell"><small>매입처</small><input class="buyer-input buyer-inline" data-buyer-order="'+esc(row.id)+'" maxlength="100" autocomplete="off" aria-label="매입처" value="'+esc(row.buyer||'')+'" placeholder="직접 입력"></label><label class="money-cell remark-cell"><small>비고</small><input class="remark-input remark-inline" data-remark-order="'+esc(row.id)+'" maxlength="200" autocomplete="off" aria-label="비고" value="'+esc(row.remark||'')+'" title="'+esc(row.remark||'')+'"></label></div><label class="money-cell orderno-cell"><small>오더NO</small><input class="orderno-input orderno-inline" data-orderno-order="'+esc(row.id)+'" maxlength="50" autocomplete="off" aria-label="오더NO" value="'+esc(row.orderNo||'')+'"></label></div><div class="finance-sub">'+(pending?'<span class="muted">차종 확인 후 견적</span>':gridValue(row,'profit')+'원 <span>'+gridValue(row,'margin')+'</span>')+'</div>';}
 return esc(gridValue(row,key));
}
