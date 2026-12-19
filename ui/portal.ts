import {requestLocked,requestFields} from '../lib/order-lock.ts';
import { mountControls } from './controls.ts';
import { parseDriver, pricedBill, routeKey, validateSchedule, validateLoad } from '../lib/dispatch-rules.ts';
import { addColumn, addRow, checkSection, distanceSection, pasteBands, readBands, removeColumn, removeRow, runCheck } from './pricing.ts';
import { selectQuote } from './quote.ts';
import type { CompanySettings } from '../lib/types.ts';
import type { Actor, Command, Order, RowChange, State } from '../lib/types.ts';
import { exportOrders } from '../lib/export.ts';
import { smsText } from './sms.ts';
import { createReport } from './report.ts';
import {byPriority,timing,type GridMount} from './grid-contract.ts';
import {badge,brand,cols,dayTime,deskCols,esc,field,icon,kstToday,loginView,money,opt,rate,statuses} from './view.ts';
type Page='orders'|'stats'|'accounts'|'audit'|'settings'|'report'|'codes';
type Modal={mode:'order';row?:Order}|{mode:'paste'}|{mode:'account';role?:'admin'|'customer';companyId?:string}|{mode:'copy'}|{mode:'sms';row:Order}|{mode:'manage';account:Actor}|{mode:'companies';account:Actor}|{mode:'report'}|{mode:'password'}|{mode:'contact'}|null;
type Focus=''|'overdue'|'soon'|'urgent';
const timeSlots=(keep='')=>{const list=Array.from({length:48},(_,i)=>String(Math.floor(i/2)).padStart(2,'0')+':'+(i%2?'30':'00'));return /^([01]\d|2[0-3]):[0-5]\d$/.test(keep)&&!list.includes(keep)?[...list,keep].sort():list;};
const titles={orders:'배차 현황',stats:'운송 통계',accounts:'계정 관리',audit:'변경 이력',settings:'견적서 관리',report:'배차일보',codes:'거래처 코드'};
const parseDate=(s:string)=>s.trim().replace(/^(\d{4})[./](\d{1,2})[./](\d{1,2})/,(_,y,m,d)=>y+'-'+m.padStart(2,'0')+'-'+d.padStart(2,'0')).replace(/\s+/,'T').replace(/T(\d):/,'T0$1:');
const typed=(key:string,v:string)=>key==='pickupAt'?parseDate(v):['bill','pay'].includes(key)?Number(v.replaceAll(',','')):v.trim();
function parseTSV(text:string):string[][]{
 const rows:string[][]=[];let row:string[]=[],value='',quoted=false;
 for(let i=0;i<text.length;i++){const c=text[i];if(c==='"'&&quoted&&text[i+1]==='"'){value+='"';i++}
 else if(c==='"'&&(quoted||value===''))quoted=!quoted;else if(!quoted&&c==='\t'){row.push(value);value='';}
 else if(!quoted&&(c==='\n'||c==='\r')){if(c==='\r'&&text[i+1]==='\n')i++;row.push(value);rows.push(row);row=[];value='';}else value+=c;}
 if(quoted)throw Error('닫히지 않은 따옴표가 있습니다.');row.push(value);rows.push(row);
 return rows.filter(r=>r.some(v=>v.trim()!==''));
}
async function request(action:string,body?:unknown){
 const res=await fetch('/api/portal?action='+action,{method:body===undefined?'GET':'POST',cache:'no-store',credentials:'same-origin',...(body===undefined?{}:{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});
 const data=await res.json();if(!res.ok)throw Object.assign(Error(data.error||'요청에 실패했습니다.'),{status:res.status});return data;
}
const scripts=new Map<string,Promise<void>>();
function loadScript(src:string){let p=scripts.get(src);if(!p){p=new Promise<void>((ok,no)=>{const s=document.createElement('script');s.src=src;s.onload=()=>ok();s.onerror=()=>{scripts.delete(src);no(Error('엑셀 모듈을 불러오지 못했습니다.'))};document.head.append(s)});scripts.set(src,p)}return p;}
export function mountPortal(root:HTMLElement,grid:GridMount,watch?:(cb:()=>void)=>()=>void){
 let state:State|null=null,demo=false,dead=false,page:Page='orders',modal:Modal=null,tab='전체',query='',from='',to='',company='',group='일별',busy=false,revision=0,signature='',syncError=false,owner='',mineOnly=true,focus:Focus='',minute=0;
 let distanceTimer:ReturnType<typeof setTimeout>|undefined;
 const closeControls=mountControls(root);
 let boardDay=kstToday(),draftOpen=false,draftDirty=false,editingRow:Order|undefined;
 // 12/17: 고객사 화면 월별 보기. monthly면 boardMonth(YYYY-MM)의 모든 요청을 날짜순으로 보여준다.
 let monthly=false,boardMonth=kstToday().slice(0,7);
 const byMonth=()=>monthly&&!admin()&&page==='orders'&&!focus;
 const openFolders=new Set<string>();
 // 12/17: PC 알림 프로그램에서 누르면 /?order=접수번호 로 열린다. 로그인 뒤 그 오더의 날짜·업체 목록을 보여 준다(12/18부터 수정 칸은 열지 않음).
 let pendingOrder=typeof location!=='undefined'?new URLSearchParams(location.search).get('order')||'':'';
 // PC 프로그램(notifier/)이 알림을 누르면 화면을 새로 불러오지 않고 이 함수로 오더를 연다. 로그인 전이면 로그인 뒤에 연다.
 if(typeof window!=='undefined'){
   const host=window as unknown as {__dwOpen?:(id:string)=>void;__dwRefresh?:()=>void};
   host.__dwOpen=(id:string)=>{pendingOrder=String(id||'');if(state&&pendingOrder)void refresh().then(()=>{if(pendingOrder&&state)openPending();});};
   // PC 프로그램이 새 알림을 받으면 바로 목록을 다시 읽는다(고치던 내용이 있으면 그대로 두고 다음에 반영).
   host.__dwRefresh=()=>{if(state&&!busy)void refresh();};
   (host as {__dwReload?:()=>void}).__dwReload=()=>{void manualRefresh();};
 }
 // PC 프로그램 안(WebView2)에서만 머리줄에 새로고침 버튼을 보인다.
 const inApp=typeof window!=='undefined'&&!!(window as unknown as {chrome?:{webview?:unknown}}).chrome?.webview;
 async function manualRefresh(){if(busy)return;draftOpen=false;editingRow=undefined;modal=null;one<HTMLDialogElement>('dialog')?.close();one('dialog')?.remove();try{await refresh(true);message('최신 내용으로 새로고침했습니다.');}catch(e){message((e as Error).message||'서버에 연결할 수 없습니다.',true);}}
 root.addEventListener('input',e=>{if((e.target as Element).closest?.('#quickOrder'))draftDirty=true;},true);
 root.addEventListener('change',e=>{if((e.target as Element).closest?.('#quickOrder'))draftDirty=true;},true);
 if(typeof document!=='undefined')document.addEventListener('visibilitychange',()=>{if(!document.hidden&&state&&!busy)void refresh();});
 let closeGrid=()=>{},disconnect=()=>{},timer:ReturnType<typeof setInterval>|undefined,toastTimer:ReturnType<typeof setTimeout>|undefined,queue:Promise<void>=Promise.resolve();
 const admin=()=>state?.actor.role==='admin';
 const master=()=>admin()&&!!state?.actor.master;
 const staff=()=>(state?.accounts||[]).filter(x=>x.role==='admin');
 const one=<T extends Element=HTMLElement>(s:string)=>root.querySelector<T>(s)!;
 // 12/17: 배차일보(차도리 양식 내려받기)·거래처 코드 화면. 담당 범위(inScope)의 오더만 본다.
 const report=createReport({root,state:()=>state!,orders:()=>inScope(),save:(cmd,done)=>save(cmd,done),message,loadScript,hold:on=>{modal=on?{mode:'report'}:null;}});
 report.setRender(()=>render());
 function message(msg:string,bad=false){if(dead)return;let box=one('#toast');if(!box){box=document.createElement('div');box.id='toast';box.setAttribute('role','status');root.append(box)}box.textContent=msg;box.className=bad?'bad':'';box.hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>box.hidden=true,5000);}
 function bootError(err:unknown){root.innerHTML='<section class="boot"><h2>배차 포털 연결 확인</h2><p>'+esc((err as Error).message)+'</p><button data-act="retry">다시 연결</button></section>'}
 function login(){disconnect();clearInterval(timer);closeGrid();signature='';state=null;modal=null;page='orders';tab='전체';query=from=to=company=owner='';mineOnly=true;focus='';boardDay=kstToday();monthly=false;boardMonth=kstToday().slice(0,7);draftOpen=false;editingRow=undefined;if(!dead)root.innerHTML=loginView(demo);}
 async function refresh(force=false){
   const ticket=++revision;try{const data:State=await request('state');if(dead||ticket!==revision)return;
     const snap=JSON.stringify(data);const changed=snap!==signature;signature=snap;state=data;
     // 12/17: 접수·수정 칸이 열려 있어도 아직 아무것도 고치지 않았으면 목록은 계속 새로 그린다(새 오더가 바로 보이게).
     const act=document.activeElement as HTMLElement|null,inDraft=!!act?.closest?.('#quickOrder'),draftBusy=draftOpen&&draftDirty;
     const editing=!!root.querySelector('.cell-editor,.ag-cell-inline-editing')||(['INPUT','SELECT','TEXTAREA'].includes(act?.tagName||'')&&!(inDraft&&!draftDirty));
     const tick=Math.floor(Date.now()/60000),newMinute=tick!==minute;minute=tick;
     if(force||(!modal&&!draftBusy&&!editing&&(changed||syncError||(newMinute&&admin()&&page==='orders')))){
       if(editingRow&&!draftDirty)editingRow=state.orders.find(o=>o.id===editingRow!.id)||editingRow;
       const keep=inDraft?(act as HTMLInputElement).name:'';render();if(keep&&draftOpen)root.querySelector<HTMLElement>('#quickOrder [name="'+keep+'"]')?.focus();
     }else if(changed&&(modal||draftBusy||editing)){signature='';}
     if(pendingOrder&&state)openPending();
     syncError=false;const indicator=one('#live');if(indicator)indicator.innerHTML='<i></i> 동기화 중';
   }catch(e){if(ticket!==revision||dead)return;if((e as {status?:number}).status===401){login();return;}syncError=true;const indicator=one('#live');if(indicator)indicator.textContent='연결 재시도 중';if(force)throw e;}
 }
 // 12/18 정환: 배차관리자 화면 '신규'·'수정' 뱃지. 이 PC(브라우저)에서 아직 안 본 오더는 신규, 고객 접수 내용(상·하차·시간·톤수·화물 등)이
 // 바뀐 오더는 수정. 행을 열거나 '모두 확인'을 누르면 사라진다. 내가 저장한 변경은 뱃지를 만들지 않는다. 처음 쓰는 PC는 지금 있는 오더를 모두 본 것으로 시작.
 const seenFields=['pickupAt','pickupMode','origin','originName','destination','destinationName','destinationNote','arrivalMode','arrivalDate','arrivalTime','tonnage','cargo','palletCount','notes','urgent'] as const;
 let seen:Record<string,string>|null=null,seenOwner='';
 // 12/18: 취소요청·취소는 기존 지문 뒤에 붙여(평소 지문은 그대로) 바뀌면 '수정' 뱃지가 뜬다.
 const fingerprint=(o:Order)=>JSON.stringify([...seenFields.map(k=>o[k as keyof Order]??''),...(o.cancelRequested?['취소요청']:[]),...(o.status==='취소'?['취소']:[]),...(o.pendingChange?['수정요청',JSON.stringify(o.pendingChange.changes)]:[])]);
 function seenMap(){if(!state||!admin())return null;const key='dw-seen-'+state.actor.id;if(seen&&seenOwner===key)return seen;seenOwner=key;
   try{seen=JSON.parse(localStorage.getItem(key)||'null');}catch{seen=null}
   if(!seen||typeof seen!=='object'){seen=Object.fromEntries(state.orders.map(o=>[o.id,fingerprint(o)]));storeSeen();}
   return seen;}
 function storeSeen(){if(!seen||!state)return;const live=new Set(state.orders.map(o=>o.id));for(const id of Object.keys(seen))if(!live.has(id))delete seen[id];try{localStorage.setItem(seenOwner,JSON.stringify(seen))}catch{}}
 function badgeOf(o:Order):''|'new'|'edit'{const m=seenMap();if(!m)return '';const f=m[o.id];return f===undefined?'new':f!==fingerprint(o)?'edit':'';}
 function markSeen(ids:string[]){const m=seenMap();if(!m||!state)return;let changed=false;for(const id of ids){const o=state.orders.find(x=>x.id===id);if(o&&m[id]!==fingerprint(o)){m[id]=fingerprint(o);changed=true;}}if(changed)storeSeen();}
 function badgeCount(){return admin()?inScope().filter(o=>badgeOf(o)).length:0;}
 function openPending(){
   const id=pendingOrder;pendingOrder='';try{history.replaceState(null,'',location.pathname)}catch{}
   const o=state?.orders.find(x=>x.id===id);if(!o){message('알림의 오더를 찾을 수 없습니다. 삭제되었거나 볼 수 없는 오더입니다.',true);return;}
   // 12/18 정환: 알림을 누르면 수정 칸을 열지 않고 그 날짜·그 업체 오더만 보여 준다(신규/수정 뱃지로 표시).
   page='orders';focus='';tab='전체';query=from=to=owner='';company=admin()?o.companyId:'';monthly=false;boardDay=o.pickupAt.slice(0,10);boardMonth=boardDay.slice(0,7);modal=null;draftOpen=false;editingRow=undefined;
   if(admin()&&mineOnly){const sc=scope();if(sc&&!sc.has(o.companyId))mineOnly=false;}
   render();message(o.companyId+' '+(o.originName||o.origin)+' 오더를 표시했습니다.');
 }
 async function start(){try{const config=await request('config');if(dead)return;demo=config.demo;await refresh(true);if(state&&!dead)track();}catch(e){if(!dead)bootError(e)}}
 function track(){clearInterval(timer);disconnect();timer=setInterval(()=>{if(!document.hidden&&!busy)void refresh()},3000);if(watch&&!demo)disconnect=watch(()=>{if(!busy)void refresh()});}
 async function save(cmd:Command,done:string|(()=>string),close=false,onResult?:(r:unknown)=>void){
   if(busy)return false;busy=true;root.classList.add('saving');const dialog=one<HTMLDialogElement>('dialog');if(dialog)dialog.querySelectorAll<HTMLButtonElement>('button[type=submit]').forEach(b=>b.disabled=true);
   try{const r=await request('save',cmd);onResult?.(r);if(close)dismiss();const wasSeen=cmd.type==='orders'?cmd.rows.filter(x=>x.version===0||!badgeOf(state?.orders.find(o=>o.id===x.id)||({} as Order))).map(x=>x.id):[];await refresh(true);markSeen(wasSeen);message(typeof done==='function'?done():done);return true}
   catch(e){if((e as {status?:number}).status===401){login();message('세션이 만료되었습니다. 다시 로그인해 주세요.',true);return false}
     const error=(e as Error).message,area=one('.modal-error');if(area)area.textContent=error;else message(error,true);
     if(!modal&&!draftOpen)await refresh(true).catch(()=>{});return false;
   }finally{busy=false;root.classList.remove('saving');dialog?.querySelectorAll<HTMLButtonElement>('button[type=submit]').forEach(b=>b.disabled=false);}
 }
 /** 배차관리자가 고른 담당업체(기본 보기, '전체 업체'로 바로 전환) · 총관리자는 담당자 필터. null이면 모든 업체. */
 function scope():Set<string>|null{
   if(!admin()||!state)return null;
   if(!master()){const mine=state.actor.companies||[];return mine.length&&mineOnly?new Set(mine):null;}
   if(!owner)return null;
   if(owner==='none'){const taken=new Set(staff().filter(x=>!x.master).flatMap(x=>x.companies||[]));return new Set(companies().filter(c=>!taken.has(c)));}
   return new Set(staff().find(x=>x.id===owner)?.companies||[]);
 }
 function inScope(){const sc=scope();return (state?.orders||[]).filter(o=>!sc||sc.has(o.companyId));}
 const focusTest:Record<Exclude<Focus,''>,(o:Order)=>boolean>={overdue:o=>timing(o)==='overdue',soon:o=>timing(o)==='soon',urgent:o=>!!o.urgent&&o.status==='배차전'};
 function subset(){if(page==='orders'&&focus)return inScope().filter(focusTest[focus]);return (page==='orders'?inScope():state?.orders||[]).filter(o=>(page!=='orders'||(byMonth()?o.pickupAt.slice(0,7)===boardMonth:o.pickupAt.slice(0,10)===boardDay))&&(!from||o.pickupAt.slice(0,10)>=from)&&(!to||o.pickupAt.slice(0,10)<=to)&&(!company||o.companyId===company)&&(!query||[o.origin,o.destination,o.cargo,o.vehicle,o.driver,o.companyId].some(v=>v.toLowerCase().includes(query.toLowerCase()))));}
 function visible(){const rows=subset().filter(o=>tab==='전체'||o.status===tab);return admin()&&page==='orders'?rows.sort(byPriority):byMonth()?rows.sort((a,b)=>a.pickupAt.localeCompare(b.pickupAt)):rows;}
 const monthLabel=(m:string)=>m.slice(0,4)+'년 '+Number(m.slice(5,7))+'월';
 function monthSummary(){const rows=subset(),done=rows.filter(o=>o.status==='배차완료').length,shown=config().showBill===true,total=rows.reduce((s,o)=>s+(o.bill||0),0);
   return '<div class="month-summary"><span><small>'+esc(monthLabel(boardMonth))+'</small><b>'+money(rows.length)+'</b>건</span><span><small>배차완료</small><b>'+money(done)+'</b>건</span><span><small>배차전</small><b>'+money(rows.length-done)+'</b>건</span>'+(shown?'<span><small>청구금액 합계</small><b>'+money(total)+'</b>원</span>':'')+'<button type="button" class="primary month-export" data-act="monthExport"'+(rows.length?'':' disabled')+'>'+icon('dl')+'월별 엑셀 다운로드</button></div>';}
 /** 12/18 정환: 청구금액 공개 업체(고객사 화면)는 일별 목록 위에 금일 합계. 취소 건도 청구(회차비)가 있으면 합계에 넣는다. */
 function daySummary(){if(admin()||config().showBill!==true)return '';const rows=subset(),done=rows.filter(o=>o.status==='배차완료').length,canceled=rows.filter(o=>o.status==='취소').length,total=rows.reduce((s,o)=>s+(o.bill||0),0);
   return '<div class="month-summary day-summary"><span><small>'+esc(boardDay.slice(5).replace('-','/'))+' 합계</small><b>'+money(rows.length)+'</b>건</span><span><small>배차완료</small><b>'+money(done)+'</b>건</span><span><small>배차전</small><b>'+money(rows.length-done-canceled)+'</b>건</span>'+(canceled?'<span><small>취소</small><b>'+money(canceled)+'</b>건</span>':'')+'<span class="day-total"><small>청구금액 합계</small><b>'+money(total)+'</b>원</span></div>';}
 function ownersOf(c:string){return staff().filter(x=>!x.master&&(x.companies||[]).includes(c)).map(x=>x.name).join(', ');}
 function config(c=company||(!admin()?state!.actor.companyId:companies()[0]||'')):CompanySettings{
   const stored=state!.settings?.find(s=>s.companyId===c);
   return stored||{companyId:c,version:0,origins:[...new Set(state!.orders.filter(o=>o.companyId===c).map(o=>o.origin))],defaultOrigin:'',lockedOrigin:false,rates:[],quoteFile:''};
 }
 // 12/17: 상차지도 업체명(originName)과 주소(origin)를 나눈다. 목록(origins)은 주소, 업체명은 originNames에 둔다. 거리 조회는 주소로.
 function originName(c:string,address:string){const key=routeKey(address||'');return key?(config(c).originNames||[]).find(x=>routeKey(x.origin)===key)?.name||'':'';}
 function originField(value='',c=company||(!admin()?state!.actor.companyId:companies()[0]||''),name?:string){
   const settings=config(c),picked=value||settings.defaultOrigin,label=name??originName(c,picked);
   return originNameField(label,c)+'<label class="field origin-address-field">상차지 주소 <em>*</em><textarea name="origin" required maxlength="250" autocomplete="off" rows="1" data-multiline title="Alt+Enter로 줄바꿈 · 거리는 첫 줄 주소로 계산">'+esc(picked)+'</textarea></label>';
 }
 function originNameField(name:string,c:string){
   const values=[...new Set(config(c).origins)];
   return '<label class="field origin-field origin-name-field">상차 업체명<div class="origin-combo" data-kind="origin" data-company="'+esc(c)+'"><div class="combo-input"><input name="originName" role="combobox" aria-label="상차 업체명" aria-autocomplete="list" aria-controls="originChoices" aria-expanded="false" maxlength="100" autocomplete="off" value="'+esc(name)+'" placeholder="선택 또는 입력"><button type="button" data-origin-toggle aria-label="상차지 목록 열기" tabindex="-1">'+icon('chevron')+'</button></div><div class="origin-menu dest-menu" hidden><div id="originChoices" role="listbox" aria-label="등록 상차지" hidden>'+values.map((v,i)=>{const n=originName(c,v);return '<div class="origin-item" role="none"><button id="originChoice'+i+'" type="button" role="option" aria-selected="false" data-origin-value="'+esc(n)+'" data-search="'+esc(n+' '+v)+'" data-address="'+esc(v)+'">'+(n?'<b class="choice-name">'+esc(n)+'</b><small class="choice-address">'+esc(v)+'</small>':'<b class="choice-name">'+esc(v)+'</b>')+'</button><button type="button" class="origin-remove" data-act="originRemove" data-value="'+esc(v)+'" aria-label="'+esc(n||v)+' 목록에서 삭제">−</button></div>';}).join('')+'<div class="choice-empty" hidden>등록 목록에 없습니다. 업체명·주소를 입력하고 +로 저장하세요.</div></div><div class="origin-tools"><span>입력한 업체명·주소를 상차지 목록에 저장</span><button type="button" data-act="originAdd" aria-label="상차지 목록에 추가">+</button></div></div></div></label>';
 }
 /** 업체(고객사)가 바뀌면 상차지 목록을 그 업체 것으로 바꾸고 기본 상차지를 채운다. */
 function resetOrigin(form:HTMLElement,c:string){
   const box=form.querySelector<HTMLElement>('.origin-name-field .origin-combo');if(!box)return;const settings=config(c);
   const wrap=document.createElement('div');wrap.innerHTML=originNameField('',c);delete box.dataset.pickName;delete box.dataset.pickAddress;box.dataset.company=c;box.querySelector('.origin-menu')!.replaceWith(wrap.querySelector('.origin-menu')!);
   (form.querySelector('[name=origin]') as HTMLInputElement).value=settings.defaultOrigin;(form.querySelector('[name=originName]') as HTMLInputElement).value=originName(c,settings.defaultOrigin);
   refreshDestination(form,c);
 }
 // 12/17: 등록 하차지(업체명 + 주소 + 하차 특이사항). 상차지와 따로 쓰는 업체 공통 목록이고,
 // 업체명 목록에서 고르면 주소·특이사항이 같이 채워진다. 거리 계산·단가는 주소(destination)로만 한다.
 function savedDestinations(c:string){const seen=new Set<string>();return (config(c).destinations||[]).filter(d=>{const k=routeKey(d.name||'')+'|'+routeKey(d.destination);if(seen.has(k))return false;seen.add(k);return true;});}
 function destinationField(name='',c=company||(!admin()?state!.actor.companyId:companies()[0]||''),origin=''){
   const list=savedDestinations(c),empty='등록 목록에 없습니다. 업체명·주소를 입력하고 +로 저장하세요.';
   return '<label class="field origin-field dest-field">하차 업체명<div class="origin-combo" data-kind="destination" data-company="'+esc(c)+'"><div class="combo-input"><input name="destinationName" role="combobox" aria-label="하차 업체명" aria-autocomplete="list" aria-controls="destChoices" aria-expanded="false" maxlength="100" autocomplete="off" value="'+esc(name)+'" placeholder="선택 또는 입력"><button type="button" data-origin-toggle aria-label="하차지 목록 열기" tabindex="-1">'+icon('chevron')+'</button></div><div class="origin-menu dest-menu" hidden><div id="destChoices" role="listbox" aria-label="등록 하차지" hidden>'+list.map((d,i)=>'<div class="origin-item" role="none"><button id="destChoice'+i+'" type="button" role="option" aria-selected="false" data-origin-value="'+esc(d.name||'')+'" data-search="'+esc((d.name||'')+' '+d.destination)+'" data-address="'+esc(d.destination)+'" data-note="'+esc(d.note||'')+'">'+(d.name?'<b class="choice-name">'+esc(d.name)+'</b><small class="choice-address">'+esc(d.destination)+'</small>':'<b class="choice-name">'+esc(d.destination)+'</b>')+(d.note?'<small class="choice-note">특이사항 · '+esc(d.note)+'</small>':'')+'</button><button type="button" class="origin-remove" data-act="destRemove" data-name="'+esc(d.name||'')+'" data-value="'+esc(d.destination)+'" aria-label="'+esc(d.name||d.destination)+' 목록에서 삭제">−</button></div>').join('')+'<div class="choice-empty" hidden>'+empty+'</div></div><div class="origin-tools"><span>입력한 업체명·주소·특이사항을 하차지 목록에 저장</span><button type="button" data-act="destAdd" aria-label="하차지 목록에 추가">+</button></div></div></div></label>';
 }
 function addressField(value=''){return '<label class="field dest-address-field">하차지 주소 <em>*</em><textarea name="destination" required maxlength="250" autocomplete="off" rows="1" data-multiline title="Alt+Enter로 줄바꿈 · 거리는 첫 줄 주소로 계산">'+esc(value)+'</textarea></label>';}
 function destinationNoteField(value=''){return '<label class="field dest-note-field">하차 특이사항<input name="destinationNote" maxlength="500" autocomplete="off" value="'+esc(value)+'"></label>';}
 /** 상차지·업체가 바뀌면 하차지 목록을 그 상차지 것으로 다시 그린다(입력한 값은 유지). */
 function refreshDestination(form:HTMLElement,c?:string){
   const old=form.querySelector<HTMLElement>('.dest-field');if(!old)return;const box=old.querySelector<HTMLElement>('.origin-combo')!;
   const origin=form.querySelector<HTMLInputElement>('[name=origin]')?.value||'';
   // 입력칸은 그대로 두고 목록만 바꾼다(Tab 이동 중 포커스가 끊기지 않게).
   const next=c??box.dataset.company,wrap=document.createElement('div');wrap.innerHTML=destinationField('',next,origin);
   if(next!==box.dataset.company){delete box.dataset.pickName;delete box.dataset.pickAddress;}box.dataset.company=next||'';box.querySelector('.origin-menu')!.replaceWith(wrap.querySelector('.origin-menu')!);
 }
 function companies(){return [...new Set((state?.accounts||[]).filter(a=>a.role==='customer').map(a=>a.companyId))].sort()}
 function changePage(p:Page){page=p;tab='전체';query='';from=to='';draftOpen=false;editingRow=undefined;render();}
 // 12/18: 고객사에게 '계정 관리' 자리는 '담당자 관리'(자기 회사 담당자 보기·추가).
 const pageTitle=(p:Page)=>p==='accounts'&&!admin()?'담당자 관리':titles[p];
 function nav(p:Page,i:string){const n=p==='orders'?badgeCount():0;return '<button class="navitem '+(page===p?'selected':'')+'" data-page="'+p+'">'+icon(i)+pageTitle(p)+(n?'<span class="nav-badge" title="확인 안 한 신규·수정 오더">'+n+'</span>':'')+'</button>'}
 function render(){
  if(dead||!state)return;closeGrid();closeGrid=()=>{};const a=state.actor,toast=one('#toast');
  const dt=new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',year:'numeric',month:'long',day:'numeric',weekday:'short'}).format(new Date());
  root.innerHTML=`<div class="shell"><aside><div class="sidebrand">${brand()}</div><div class="workspace-id">${icon('layers')}<div>${esc(admin()?'대원물류':a.companyId)}<small>${admin()?'배차 운영':'고객사'}</small></div></div><div class="navlabel">운송 관리</div>${nav('orders','truck')}${admin()?nav('stats','stats')+nav('report','dl')+'<div class="navlabel">운영 관리</div>'+nav('accounts','users')+nav('audit','history')+nav('settings','sheet')+nav('codes','grid'):'<div class="navlabel">우리 회사</div>'+nav('accounts','users')}<div class="side-foot"><span class="avatar">${esc(a.name.charAt(0))}</span><div><b>${esc(a.name)}</b><small>${admin()?(master()?'총관리자':'배차관리자'):'고객사 담당자'}</small></div><button class="square" data-act="myPassword" aria-label="내 정보 변경" title="내 정보 변경 (이름·비밀번호)">${icon('lock')}</button><button class="square" data-act="logout" aria-label="로그아웃">${icon('logout')}</button></div></aside><div class="main"><header><button data-act="menu" class="square mobile-menu" aria-label="메뉴 열기">${icon('menu')}</button><div class="crumb">운영 포털 <span>/</span> <b>${pageTitle(page)}</b></div>${inApp?'<button class="app-refresh" data-act="appRefresh" title="최신 내용으로 새로고침 (F5)">'+icon('refresh')+'새로고침</button>':''}<div class="header-date">${icon('calendar')}${esc(dt)}</div>${demo?'<span class="sample">12/17 UI 11</span>':''}</header><section class="content"><div class="page-title"><div><div class="section-code">${({orders:'DISPATCH BOARD',stats:'TRANSPORT ANALYTICS',accounts:'CLIENT ACCOUNTS',audit:'ACTIVITY LOG',settings:'CLIENT SETTINGS',report:'DISPATCH REPORT',codes:'PARTNER CODES'})[page]}</div><h1>${pageTitle(page)}</h1></div>${page==='accounts'&&!admin()?'<button class="primary" data-act="contact">'+icon('plus')+'담당자 추가</button>':page==='accounts'?(master()?'<button data-act="staffAccount">'+icon('plus')+'배차관리자 추가</button> ':'')+'<button class="primary" data-act="account">'+icon('plus')+'고객사 계정 생성</button>':''}</div><section id="body"></section></section></div></div>`;
  // 12/19: 저장 후 다시 그려도 방금 띄운 안내(토스트)는 남긴다.
  if(toast)root.append(toast);
  if(page==='orders')orders();else if(page==='report'&&admin())report.reportView(one('#body'));else if(page==='codes'&&admin())report.codesView(one('#body'));else if(page==='stats')stats();else if(page==='accounts')accounts();else if(page==='settings')settingsView();else historyView();
 }
 function metrics(){const all=subset();return '<div class="metrics">'+['전체 요청',...statuses].map((s,i)=>`<button class="metric metric-${i}" data-status="${i?s:'전체'}"><span class="metric-icon">${icon(['layers','clock','truck','done'][i])}</span><span class="metric-label">${s}</span><strong>${money(i?all.filter(o=>o.status===s).length:all.length)}<small>건</small></strong></button>`).join('')+'</div>'}
 function filters(search=true){if(page==='orders')return `<form id="boardFilters" class="filters board-filters">${!admin()?'<div class="view-switch" role="group" aria-label="보기 방식"><button type="button" data-view="day" class="'+(monthly?'':'on')+'" aria-pressed="'+!monthly+'">일별</button><button type="button" data-view="month" class="'+(monthly?'on':'')+'" aria-pressed="'+monthly+'">월별</button></div>':''}${byMonth()?'<input name="boardMonth" aria-label="조회 월" type="month" value="'+boardMonth+'" required><button type="button" data-act="thisMonth" class="linkbtn">이번 달</button>':`<input name="boardDay" aria-label="요청 날짜" type="date" value="${boardDay}" required><button type="button" data-act="today" class="linkbtn">오늘</button>`}<label class="search">${icon('search')}<input name="search" aria-label="운송내역 검색" placeholder="상·하차지 / 기사 검색" value="${esc(query)}"></label><button type="submit" class="soft">검색</button></form>`;return `<form id="filters" class="filters">${search?'<label class="search">'+icon('search')+'<input name="search" aria-label="운송내역 검색" placeholder="상·하차지, 기사명 검색" value="'+esc(query)+'"></label>':''}<div class="date-range"><input name="from" aria-label="조회 시작일" type="date" value="${from}"><span>–</span><input name="to" aria-label="조회 종료일" type="date" value="${to}"></div>${admin()?'<select name="company" aria-label="고객사 필터"><option value="">전체 고객사</option>'+companies().map(c=>opt(c,company)).join('')+'</select>':''}<button class="soft" type="submit">조회</button>${from||to||query||company?'<button type="button" class="linkbtn" data-act="clear">초기화</button>':''}</form>`;}
 function orders(){
   one('#body').innerHTML=(admin()?staffBar():'')+`<div class="panel"><div class="panel-head"><h2>${icon('sheet')}${byMonth()?esc(monthLabel(boardMonth))+' 운송내역':'요청목록 <button class="add-row" data-act="addRow" aria-label="요청 행 추가">+</button>'}</h2><details class="list-tools"><summary>더보기</summary><div class="actions">${admin()?'<button data-page="settings">견적서 관리</button>':''}<button data-act="copy">${icon('sheet')}행 복사</button><button data-act="paste">${icon('paste')}여러 행 입력</button><button data-act="export">${icon('dl')}엑셀 다운로드</button>${admin()?'<button data-act="ledger">'+icon('dl')+'배차일보(차도리)</button>':''}</div></details></div>${focus?focusBanner():filters()}${byMonth()?monthSummary():daySummary()}<div id="quickSlot"></div><div class="tabs">${['전체',...statuses].map(s=>'<button data-status="'+s+'" class="'+(s===tab?'on':'')+'">'+s+'</button>').join('')}${admin()&&badgeCount()?'<button type="button" class="seen-all" data-act="seenAll">신규·수정 '+badgeCount()+'건 모두 확인</button>':''}<span id="live" class="live"><i></i> 동기화 중</span></div><div id="grid" class="grid-wrap"></div><div class="grid-foot"><span><b>${money(visible().length)}</b>건 조회</span>${admin()?'<span>기사정보 붙여넣기 → 자동저장 · 행을 두 번 누르면 수정</span>':''}</div></div>`;
   closeGrid=grid(one('#grid'),{rows:admin()?visible().map(o=>{const b=badgeOf(o),l=requestLocked(state?.actor,o),del=master();return b||l||del?{...o,...(b?{seenBadge:b}:{}),...(l?{lockedRequest:true}:{}),...(del?{deletable:true}:{})}:o}):visible(),admin:admin(),showBill:!admin()&&config().showBill===true,showDate:byMonth(),owners:master()?ownersOf:undefined,open:o=>openInline(o),save:(o,k,v)=>{const combined=admin()&&['vehicle','driver','phone'].includes(k)?parseDriver(v):null;const ticket=o.version;queue=queue.then(async()=>{await save({type:'orders',rows:[{id:o.id,version:ticket,changes:combined||{[k]:typed(k,v)}}]},'변경사항을 저장했습니다.')}).catch(e=>message(String(e),true));},paste:pasteAt,origins:o=>config(o.companyId).origins,locked:()=>false,error:m=>message(m,true)});
   if(draftOpen)inlineForm();
 }
 const focusNames:Record<Exclude<Focus,''>,string>={overdue:'상차시간 지난 배차전',soon:'2시간 안에 상차할 배차전',urgent:'긴급 배차전'};
 /** 배차관리자 상단: 주의할 건 요약(날짜와 무관하게 전체), 담당업체/담당자 필터, 그날 요청이 있는 업체 탭. */
 function staffBar(){
   const rows=inScope(),count=(f:Exclude<Focus,''>)=>rows.filter(focusTest[f]).length,sc=scope();
   const chip=(f:Exclude<Focus,''>,label:string)=>{const n=count(f);return '<button class="alert-chip alert-'+f+(focus===f?' on':'')+(n?'':' zero')+'" data-focus="'+f+'"><span>'+label+'</span><strong>'+n+'<small>건</small></strong></button>';};
   const mine=state!.actor.companies||[];
   const scopeTool=master()
     ?'<label class="owner-filter">담당자<select name="ownerFilter" aria-label="담당자별 보기"><option value="">전체 업체</option>'+staff().filter(x=>!x.master).map(x=>'<option value="'+esc(x.id)+'"'+(owner===x.id?' selected':'')+'>'+esc(x.name)+' ('+(x.companies||[]).length+')</option>').join('')+'<option value="none"'+(owner==='none'?' selected':'')+'>담당자 없는 업체</option></select></label>'
     :(mine.length?'<div class="view-switch scope-switch" role="group" aria-label="업체 보기"><button type="button" data-act="scopeMine" class="'+(mineOnly?'on':'')+'" aria-pressed="'+mineOnly+'">내 업체 '+mine.length+'곳</button><button type="button" data-act="scopeAll" class="'+(mineOnly?'':'on')+'" aria-pressed="'+!mineOnly+'">전체 업체</button></div>':'')+'<button class="scope-btn" data-act="myCompanies">'+icon('users')+(mine.length?'내 업체 고르기':'담당업체 설정')+'</button>';
   const dayRows=rows.filter(o=>o.pickupAt.slice(0,10)===boardDay),list=[...new Set([...dayRows.map(o=>o.companyId),...(company?[company]:[])])].sort((a,b)=>dayRows.filter(o=>o.companyId===b&&o.status==='배차전').length-dayRows.filter(o=>o.companyId===a&&o.status==='배차전').length||a.localeCompare(b));
   const tabs='<div class="company-tabs"><button data-company="" class="'+(!company?'on':'')+'">'+(sc?'담당 업체 전체':'전체 업체')+'</button>'+list.map(c=>'<button data-company="'+esc(c)+'" class="'+(company===c?'on':'')+'">'+esc(c)+' <small>'+dayRows.filter(o=>o.companyId===c&&o.status==='배차전').length+'</small></button>').join('')+'</div>';
   return '<div class="alert-bar">'+chip('overdue','상차 지남 · 배차전')+chip('soon','2시간 내 상차 · 배차전')+chip('urgent','긴급 · 배차전')+'<div class="scope-tool">'+scopeTool+'</div></div>'+(!master()&&!mine.length?'<p class="scope-hint">담당업체를 고르면 내 업체만 먼저 보이고 알림도 내 업체 것만 옵니다. 지금은 모든 업체가 보이고 알림도 모두 옵니다.</p>':!master()&&!mineOnly?'<p class="scope-hint scope-all">다른 업체 오더도 함께 보는 중입니다. 알림은 계속 내 업체 것만 옵니다.</p>':'')+tabs;
 }
 function focusBanner(){return '<div class="focus-banner">'+icon('clock')+'<b>'+focusNames[focus as Exclude<Focus,''>]+'</b> · 날짜와 상관없이 모두 표시합니다<button type="button" class="linkbtn" data-act="focusOff">해제</button></div>';}
 function openInline(row?:Order){
   const cleared=!!row&&!!badgeOf(row);if(cleared)markSeen([row!.id]);
   if(row&&!admin()&&row.status!=='배차전'){message('배차 후 수정은 배차팀에 문의하세요.');return;}
   draftOpen=true;draftDirty=false;editingRow=row&&!admin()&&row.pendingChange?{...row,...row.pendingChange.changes}:row;if(cleared)render();else inlineForm();one<HTMLInputElement>('#quickOrder [name=origin]')?.focus();
 }
 function inlineForm(){
   const friday=new Date(boardDay+'T00:00:00Z').getUTCDay()===5,dayAfter=(n:number)=>new Date(Date.parse(boardDay+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
   const o=editingRow,today=boardDay===kstToday(),pm=today?(o?.pickupMode||(o?'time':'now')):'time',am=o?.arrivalMode||'instant';
   // 시간은 직접 입력하지 않고 00:00~23:30(30분 단위)에서 고른다. 예전에 저장된 다른 시각은 목록에 그대로 끼워 둔다.
   const time=(name:string,value:string,hidden:boolean)=>'<select class="time-input" data-time name="'+name+'" aria-label="'+(name==='pickupTime'?'상차시간':'하차시간')+'" '+(hidden?'hidden disabled':'required')+'>'+timeSlots(value).map(t=>'<option value="'+t+'"'+(t===value?' selected':'')+'>'+t+'</option>').join('')+'</select>';
   const pickup='<label class="field schedule-field">상차시간<div class="time-pair"><select name="pickupMode" aria-label="상차 방식">'+(today?opt('now',pm).replace('>now<','>지금<'):'')+opt('time',pm).replace('>time<','>시간 지정<')+'</select>'+time('pickupTime',o?.pickupAt.slice(11,16)||'09:00',pm==='now')+'</div></label>';
   const arrival='<label class="field schedule-field">하차시간<div class="time-pair"><select name="arrivalMode" aria-label="하차 방식">'+opt('instant',am).replace('>instant<','>당착<')+opt('same',am).replace('>same<','>당일 지정<')+opt('next',am).replace('>next<','>내일<')+(friday?opt('date',am).replace('>date<','>날짜 지정<'):'')+'</select><input class="arrival-date" name="arrivalDate" aria-label="하차일" type="date" min="'+dayAfter(1)+'" max="'+dayAfter(3)+'" value="'+esc(o?.arrivalDate||dayAfter(1))+'" '+(am==='date'?'required':'hidden disabled')+'>'+time('arrivalTime',o?.arrivalTime||'08:00',am==='instant')+'</div></label>';
   const byPallet=o?.tonnage==='차종 확인';
   const load='<label class="field load-choice">톤수 / 파레트<div class="load-inputs"><select name="loadBasis" aria-label="차량 요청 기준">'+opt('tonnage',byPallet?'pallet':'tonnage').replace('>tonnage<','>톤수 지정<')+opt('pallet',byPallet?'pallet':'tonnage').replace('>pallet<','>파레트 수<')+'</select><input name="tonnage" aria-label="톤수" value="'+esc(byPallet?'':o?.tonnage||'')+'" '+(byPallet?'hidden disabled':'required')+'><input name="palletCount" aria-label="파레트 수" type="number" min="1" max="999" step="1" placeholder="개수" value="'+esc(o?.palletCount||'')+'" '+(byPallet?'required':'hidden disabled')+'></div><small class="pallet-hint" '+(byPallet?'':'hidden')+'>차종은 배차팀 확인 · 규격·총중량은 메모에 입력</small></label>';
   // 12/17: 상차 구역(업체명·주소·상차시간) / 하차 구역(업체명·주소·하차시간·하차 특이사항)으로 나눠 상·하차 시간을 헷갈리지 않게 한다.
   const c0=o?.companyId||company||(!admin()?state!.actor.companyId:companies()[0]);
   const route='<div class="stop-sections"><section class="stop-section stop-pickup" aria-label="상차"><div class="stop-head"><h4 class="stop-title">상차</h4><div class="stop-actions"><button type="button" class="stop-btn" data-act="originUpdate" title="목록에서 고른 상차 업체의 업체명·주소를 지금 입력값으로 고쳐 저장">수정 저장</button><button type="button" class="stop-btn" data-act="stopClear" data-stop="pickup" title="상차 업체명·주소 비우기">초기화</button></div></div><div class="stop-grid">'+originField(o?.origin||'',c0,o?o.originName||'':undefined)+pickup+'</div></section><span class="flow-arrow" aria-hidden="true">→</span><section class="stop-section stop-drop" aria-label="하차"><div class="stop-head"><h4 class="stop-title">하차</h4><div class="stop-actions"><button type="button" class="stop-btn" data-act="destUpdate" title="목록에서 고른 하차 업체의 업체명·주소·특이사항을 지금 입력값으로 고쳐 저장">수정 저장</button><button type="button" class="stop-btn" data-act="stopClear" data-stop="drop" title="하차 업체명·주소·특이사항 비우기">초기화</button></div></div><div class="stop-grid">'+destinationField(o?.destinationName||'',c0)+'<div class="dest-wrap">'+addressField(o?.destination||'')+'<span id="routeDistance" class="route-distance" title="카카오 자동차 추천경로" aria-live="polite">'+(o?.distanceKm!=null?o.distanceKm.toLocaleString('ko-KR')+' km':'거리 자동 계산')+'</span></div>'+arrival+destinationNoteField(o?.destinationNote||'')+'</div></section></div>';
   one('#quickSlot').innerHTML='<form id="quickOrder" class="quick-order"><div class="dense-top '+(admin()?'with-client':'')+' '+(am==='date'?'with-date':'')+'">'+(admin()?companyField(o?.companyId||company||companies()[0]):'')+route+'</div><div class="dense-bottom '+(o&&admin()?'with-finance with-buyer':'')+'">'+load+field('cargo','화물 (선택)',o?.cargo||'')+field('notes','메모',o?.notes||'')+(o&&admin()?field('bill','청구',String(o.bill||0),'number')+field('pay','지급',String(o.pay||0),'number')+field('buyer','매입처',o.buyer||'')+field('remark','비고',o.remark||'')+field('orderNo','오더NO',o.orderNo||''):'')+'<div class="quick-save"><label class="urgent-check" title="급하게 배차가 필요한 건"><input type="checkbox" name="urgent"'+(o?.urgent?' checked':'')+'><span>긴급</span></label><button class="primary" type="submit">'+(o?'저장':'추가')+'</button><button type="button" data-act="cancelRow">취소</button></div></div><p class="modal-error" role="alert"></p></form>';
   // 12/18 정환: 고객사가 접수한 오더는 배차관리자가 접수 내용을 못 고친다(기사정보·운임·상태만). 총관리자는 그대로.
   if(o&&requestLocked(state?.actor,o)){const f=one<HTMLFormElement>('#quickOrder');f.classList.add('request-locked');
     f.querySelectorAll<HTMLInputElement|HTMLSelectElement|HTMLTextAreaElement>('input,select,textarea').forEach(el=>{const n=el.name;if(['pickupMode','pickupTime','arrivalMode','arrivalTime','arrivalDate','originName','destinationName','origin','destination','destinationNote','tonnage','palletCount','cargo','notes'].includes(n)){if(el instanceof HTMLSelectElement||(el as HTMLInputElement).type==='checkbox')el.setAttribute('disabled','');else el.readOnly=true;}});
     f.querySelectorAll<HTMLButtonElement>('.origin-combo button,.stop-btn,[data-act=originAdd],[data-act=destAdd],[data-act=originRemove],[data-act=destRemove],[data-act=stopClear],[data-act=originUpdate],[data-act=destUpdate]').forEach(b=>b.disabled=true);
     const note=document.createElement('p');note.className='lock-note';note.textContent='고객사가 접수한 오더입니다. 접수 내용은 총관리자만 고칠 수 있고, 여기서는 기사정보·운임·상태만 입력합니다.';f.prepend(note);}


 }
 function scheduleDistance(){
   clearTimeout(distanceTimer);const form=one<HTMLFormElement>('#quickOrder');if(!form)return;
   const read=(name:string)=>(form.elements.namedItem(name) as HTMLInputElement).value.trim(),origin=read('origin'),destination=read('destination'),label=one('#routeDistance');
   if(origin.length<3||destination.length<3){label.dataset.route='';label.dataset.complete='0';label.textContent='거리 자동 계산';return;}
   const routeKey=JSON.stringify([origin,destination]);if(label.dataset.route===routeKey&&label.dataset.complete==='1')return;
   label.dataset.route=routeKey;label.dataset.complete='0';label.textContent='거리 계산 중';
   distanceTimer=setTimeout(async()=>{if(!form.isConnected)return;try{const data=await request('distance',{origin,destination});if(form.isConnected&&read('origin')===origin&&read('destination')===destination){label.dataset.complete='1';label.textContent=data.distanceKm.toLocaleString('ko-KR')+' km';label.title=data.originLabel+' → '+data.destinationLabel+' · 카카오 자동차 추천경로';}}
   catch(e){if(form.isConnected&&read('origin')===origin&&read('destination')===destination){label.textContent='거리 확인';label.title=(e as Error).message;}}},700);
 }

 async function editDestinations(button:HTMLElement,add:boolean){
   // 12/17: 하차지 목록은 상차지와 따로 쓰는 업체 공통 목록이다(상차지를 몰라도 저장·선택).
   if(originsBusy)return;const box=button.closest<HTMLElement>('.origin-combo')!,form=box.closest('form')!,c=config(box.dataset.company);
   const read=(n:string)=>(form.querySelector<HTMLInputElement>('[name='+n+']')?.value||'').trim();
   const note=read('destinationNote'),name=add?read('destinationName'):(button.dataset.name||'').trim(),address=add?read('destination'):(button.dataset.value||'').trim();
   if(!address){message('저장할 하차지 주소를 먼저 입력하세요.',true);form.querySelector<HTMLInputElement>('[name=destination]')?.focus();return;}
   const key=(d:{name?:string;destination:string})=>routeKey(d.name||'')+'|'+routeKey(d.destination),target=key({name,destination:address});
   const list=savedDestinations(c.companyId).map(d=>({name:d.name||'',destination:d.destination,note:d.note||''})),found=list.find(d=>key(d)===target);
   if(add&&found&&found.note===note){message('이미 등록된 하차지입니다.');return;}
   const destinations=add?(found?list.map(d=>key(d)===target?{...d,note}:d):[...list,{name,destination:address,note}]):list.filter(d=>key(d)!==target);
   originsBusy=true;button.setAttribute('disabled','');
   try{await request('save',{type:'destinations.save',companyId:c.companyId,version:c.version,destinations});await refresh();
     if(!box.isConnected)return;refreshDestination(form,c.companyId);form.querySelector<HTMLButtonElement>('.dest-field [data-origin-toggle]')?.click();
     message(add?(found?'하차 특이사항을 고쳐 저장했습니다.':'하차지 목록에 추가했습니다.'):'목록에서 삭제했습니다. 기존 오더는 유지됩니다.');
   }catch(e){message((e as Error).message,true);await refresh();}finally{originsBusy=false;button.removeAttribute('disabled');}
 }
 let originsBusy=false;

 /** 12/17: 목록에서 고른 업체(상차·하차)를 지금 입력값으로 고쳐 저장한다. 같은 자리의 항목을 바꾸므로 새로 만들고 지울 필요가 없다. */
 async function updateSaved(button:HTMLElement,kind:'origin'|'destination'){
   if(originsBusy)return;const form=button.closest('form')!,box=form.querySelector<HTMLElement>(kind==='origin'?'.origin-name-field .origin-combo':'.dest-field .origin-combo')!,c=config(box.dataset.company);
   const read=(n:string)=>(form.querySelector<HTMLInputElement>('[name='+n+']')?.value||'').trim();
   const label=kind==='origin'?'상차':'하차',pickAddress=box.dataset.pickAddress,pickName=box.dataset.pickName||'';
   if(pickAddress===undefined){message('▾ 목록에서 고칠 '+label+' 업체를 먼저 고른 뒤, 내용을 고치고 수정 저장을 누르세요.',true);return;}
   const name=read(kind==='origin'?'originName':'destinationName'),address=read(kind==='origin'?'origin':'destination'),note=read('destinationNote');
   if(!address){message(label+'지 주소를 입력하세요.',true);return;}
   let body:Record<string,unknown>;
   if(kind==='destination'){
     const key=(d:{name?:string;destination:string})=>routeKey(d.name||'')+'|'+routeKey(d.destination),from=key({name:pickName,destination:pickAddress}),to=key({name,destination:address});
     const list=savedDestinations(c.companyId).map(d=>({name:d.name||'',destination:d.destination,note:d.note||''}));
     const i=list.findIndex(d=>key(d)===from);if(i<0){message('고른 하차지가 목록에 없습니다. +로 새로 추가하세요.',true);return;}
     if(to!==from&&list.some(d=>key(d)===to)){message('같은 업체명·주소의 하차지가 이미 있습니다.',true);return;}
     // 12/19 정환: 띄어쓰기·줄바꿈(연락처 줄)만 고쳐도 저장되게 글자 그대로 비교한다(예전엔 공백을 뺀 키로 비교해 '바뀐 내용 없음'으로 막혔다).
     if(list[i].name===name&&list[i].destination===address&&list[i].note===note){message('바뀐 내용이 없습니다.');return;}
     list[i]={name,destination:address,note};body={type:'destinations.save',companyId:c.companyId,version:c.version,destinations:list};
   }else{
     const i=c.origins.findIndex(v=>routeKey(v)===routeKey(pickAddress));if(i<0){message('고른 상차지가 목록에 없습니다. +로 새로 추가하세요.',true);return;}
     if(routeKey(address)!==routeKey(pickAddress)&&c.origins.some(v=>routeKey(v)===routeKey(address))){message('같은 주소의 상차지가 이미 있습니다.',true);return;}
     if(c.origins[i]===address&&originName(c.companyId,address)===name){message('바뀐 내용이 없습니다.');return;}
     const origins=c.origins.map((v,j)=>j===i?address:v),originNames=(c.originNames||[]).filter(x=>routeKey(x.origin)!==routeKey(pickAddress)&&routeKey(x.origin)!==routeKey(address));
     body={type:'origins.save',companyId:c.companyId,version:c.version,origins,originNames:name?[...originNames,{origin:address,name}]:originNames};
   }
   originsBusy=true;button.setAttribute('disabled','');
   try{await request('save',body);await refresh();if(!box.isConnected)return;
     if(kind==='destination')refreshDestination(form,c.companyId);else{const wrap=document.createElement('div');wrap.innerHTML=originNameField('',c.companyId);box.querySelector('.origin-menu')!.replaceWith(wrap.querySelector('.origin-menu')!);}
     box.dataset.pickName=name;box.dataset.pickAddress=address;message(label+' 업체를 고쳐 저장했습니다. 기존 오더는 그대로입니다.');
   }catch(e){message((e as Error).message,true);await refresh();}finally{originsBusy=false;button.removeAttribute('disabled');}
 }
 /** 12/17: 상차·하차 구역의 업체 입력칸을 비운다(시간은 그대로). */
 function clearStop(button:HTMLElement){
   const form=button.closest('form')!,pickup=button.dataset.stop==='pickup';
   const box=form.querySelector<HTMLElement>(pickup?'.origin-name-field .origin-combo':'.dest-field .origin-combo');if(box){delete box.dataset.pickName;delete box.dataset.pickAddress;}
   for(const n of pickup?['originName','origin']:['destinationName','destination','destinationNote']){const el=form.querySelector<HTMLInputElement>('[name='+n+']');if(el)el.value='';}
   form.querySelector<HTMLInputElement>(pickup?'[name=origin]':'[name=destination]')?.dispatchEvent(new Event('input',{bubbles:true}));
   form.querySelector<HTMLInputElement>(pickup?'[name=originName]':'[name=destinationName]')?.focus();
 }
 async function editOrigins(button:HTMLElement,add:boolean){
   if(originsBusy)return;const box=button.closest<HTMLElement>('.origin-combo')!,form=box.closest('form')!,c=config(box.dataset.company);
   const addressInput=form.querySelector<HTMLInputElement>('[name=origin]')!,nameInput=form.querySelector<HTMLInputElement>('[name=originName]')!;
   const value=(add?addressInput.value:button.dataset.value||'').trim(),name=nameInput.value.trim();
   if(!value){message('저장할 상차지 주소를 먼저 입력하세요.',true);addressInput.focus();return;}
   const known=c.origins.find(v=>routeKey(v)===routeKey(value)),names=(c.originNames||[]).filter(x=>routeKey(x.origin)!==routeKey(value));
   if(add&&known&&originName(c.companyId,known)===name){message('이미 등록된 상차지입니다.');return;}
   const origins=add?(known?c.origins:[...c.origins,value]):c.origins.filter(v=>v!==value);
   const originNames=add&&name?[...names,{origin:known||value,name}]:names;
   originsBusy=true;button.setAttribute('disabled','');
   try{await request('save',{type:'origins.save',companyId:c.companyId,version:c.version,origins,originNames});await refresh();
     if(!box.isConnected)return;const wrap=document.createElement('div');wrap.innerHTML=originNameField('',c.companyId);box.querySelector('.origin-menu')!.replaceWith(wrap.querySelector('.origin-menu')!);form.querySelector<HTMLButtonElement>('.origin-name-field [data-origin-toggle]')?.click();message(add?(known?'상차 업체명을 고쳐 저장했습니다.':'상차지를 목록에 추가했습니다.'):'목록에서 삭제했습니다. 기존 오더는 유지됩니다.');
   }catch(e){message((e as Error).message,true);await refresh();}finally{originsBusy=false;button.removeAttribute('disabled');}
 }


 async function quickSubmit(form:HTMLFormElement,data:FormData){
   const val=(k:string)=>String(data.get(k)||'').trim(),o=editingRow;
   const pickupMode=val('pickupMode') as 'now'|'time';
   const clock=new Date(Date.now()+9*3600000).toISOString().slice(11,16);
   const changes:Partial<Order>={pickupAt:pickupMode==='now'&&o?.pickupMode==='now'?o.pickupAt:boardDay+'T'+(pickupMode==='now'?clock:val('pickupTime')),pickupMode,arrivalMode:val('arrivalMode') as 'instant'|'same'|'next'|'date',arrivalTime:val('arrivalMode')==='instant'?'':val('arrivalTime'),arrivalDate:val('arrivalMode')==='date'?val('arrivalDate'):'',origin:val('origin'),originName:val('originName'),destination:val('destination'),tonnage:val('loadBasis')==='pallet'?'차종 확인':val('tonnage'),palletCount:val('loadBasis')==='pallet'?Number(val('palletCount')):(o?.palletCount||0),cargo:val('cargo'),notes:val('notes'),destinationName:val('destinationName'),destinationNote:val('destinationNote'),urgent:data.get('urgent')==='on'};
   validateSchedule(changes as Order);validateLoad(changes as Order);
   if(o&&admin()){if(val('bill')!==String(o.bill||0))changes.bill=Number(val('bill'));if(val('pay')!==String(o.pay||0))changes.pay=Number(val('pay'));}
   // 12/17: 고친 항목만 보낸다(그대로인 상·하차지·톤수까지 보내면 서버가 청구금액을 견적으로 다시 계산해 버림).
   const dflt:Partial<Record<keyof Order,unknown>>={pickupMode:'time',arrivalMode:'instant',palletCount:0,urgent:false};
   // 12/19: 고객사는 수정요청이 걸려 있으면 화면엔 요청 내용을 보여 주지만, 보낼 때는 실제 오더와 비교한 전체 차이를 보낸다(요청을 통째로 바꿈).
   const base=o&&!admin()?(state?.orders.find(x=>x.id===o.id)||o):o;
   if(base)for(const k of Object.keys(changes) as (keyof Order)[])if((base[k]??dflt[k]??'')===(changes[k]??''))delete changes[k];
   const buyerChanged=!!o&&admin()&&data.has('buyer')&&val('buyer')!==(o.buyer||'');
   const remarkChanged=!!o&&admin()&&data.has('remark')&&val('remark')!==(o.remark||'');
   const noChanged=!!o&&admin()&&data.has('orderNo')&&val('orderNo')!==(o.orderNo||'');
   const ok=o&&!Object.keys(changes).length?buyerChanged||remarkChanged||noChanged||(draftOpen=false,editingRow=undefined,render(),false):await save({type:'orders',rows:[{id:o?.id||crypto.randomUUID(),version:o?.version||0,companyId:o?.companyId||val('companyId')||state!.actor.companyId,changes}]},o?(admin()?'저장했습니다.':'수정 요청을 보냈습니다. 배차팀이 승인하면 반영됩니다.'):'추가했습니다.');
   // 12/17: 매입처(직접 입력)는 배차일보용이라 따로 저장한다(오더 버전은 그대로).
   if(ok&&(buyerChanged||remarkChanged||noChanged)&&o)await save({type:'buyers.save',rows:[{id:o.id,...(buyerChanged?{buyer:val('buyer')}:{}),...(remarkChanged?{remark:val('remark')}:{}),...(noChanged?{orderNo:val('orderNo')}:{})}]},'저장했습니다.'+(buyerChanged?' 매입처 '+(val('buyer')||'비움'):'')+(remarkChanged?' 비고 '+(val('remark')?'저장':'비움'):'')+(noChanged?' 오더NO '+(val('orderNo')||'비움'):''));
   if(ok){draftOpen=false;editingRow=undefined;render();}
 }

 function pasteAt(first:Order,key:string,text:string){
   try{
     const combined=admin()&&['vehicle','driver','phone'].includes(key)?parseDriver(text):null;
     if(combined){void save({type:'orders',rows:[{id:first.id,version:first.version,changes:combined}]},'기사정보를 나눠 저장하고 배차완료로 처리했습니다.');return;}
     const keys=cols.map(x=>String(x[0]));const n=keys.indexOf(key);if(n<0)throw Error('상차일시~특이사항 중 시작할 셀을 선택하세요.');const table=parseTSV(text),list=visible(),idx=list.findIndex(o=>o.id===first.id);
     const rows=table.map((r,i)=>{if(r.length>keys.length-n)throw Error('붙여넣을 열이 입력 범위를 벗어납니다.');const o=list[idx+i];if(!o&&n!==0)throw Error('새 행은 상차일시부터 입력하세요.');return {id:o?.id||crypto.randomUUID(),version:o?.version||0,companyId:o?.companyId||first.companyId,changes:Object.fromEntries(r.map((v,j)=>[keys[j+n],typed(keys[j+n],v)]))}});
     void save({type:'orders',rows},rows.length+'개 행을 저장했습니다.');
   }catch(e){message((e as Error).message,true);}
 }
 function stats(){const rows=subset(),by=new Map<string,{n:number,b:number,p:number}>();for(const o of rows){const k=group==='고객사별'?o.companyId:o.pickupAt.slice(0,group==='월별'?7:10);const v=by.get(k)||{n:0,b:0,p:0};v.n++;v.b+=o.bill||0;v.p+=o.pay||0;by.set(k,v);}
 const b=rows.reduce((s,o)=>s+(o.bill||0),0),p=rows.reduce((s,o)=>s+(o.pay||0),0);
 one('#body').innerHTML='<div class="metrics">'+[['청구운임',money(b),'원'],['지급운임',money(p),'원'],['수익금',money(b-p),'원'],['수익률',rate(b,p),'']].map(([label,v,u])=>'<div class="metric fin"><span class="metric-label">'+label+'</span><strong>'+v+'<small>'+u+'</small></strong></div>').join('')+'</div><div class="panel"><div class="panel-head"><h2>'+icon('stats')+'운송 실적</h2></div>'+filters(false)+'<div class="tabs">'+['일별','월별','고객사별'].map(s=>'<button class="'+(s===group?'on':'')+'" data-group="'+s+'">'+s+'</button>').join('')+'</div>'+table([group,'운송 건수','청구운임','지급운임','수익금','수익률'],[...by].sort((a,b)=>b[0].localeCompare(a[0])).map(([k,v])=>[esc(k),v.n+'건',money(v.b),money(v.p),money(v.b-v.p),rate(v.b,v.p)]))+'</div>'}
 function table(head:string[],rows:string[][]){return '<div class="table-scroll"><table class="data"><thead><tr>'+head.map(v=>'<th>'+esc(v)+'</th>').join('')+'</tr></thead><tbody>'+rows.map(r=>'<tr>'+r.map(v=>'<td>'+v+'</td>').join('')+'</tr>').join('')+'</tbody></table>'+(!rows.length?'<div class="empty">조회된 내역이 없습니다.</div>':'')+'</div>';}
 // 12/18: 고객사 '담당자 관리' — 자기 회사 담당자 목록과 추가. 아이디는 자동(print01 → print02).
 function contactsView(){const me=state!.actor,list=state!.accounts.filter(a=>a.role==='customer');
   one('#body').innerHTML='<div class="panel"><div class="panel-head"><h2>'+icon('users')+esc(me.companyId)+' 담당자 <small>'+list.length+'</small></h2></div><p class="guide folder-guide">같은 회사 담당자는 운송내역을 함께 봅니다. <b>담당자 추가</b>를 누르고 이름과 처음 비밀번호만 넣으면 아이디는 자동으로 만들어집니다(예: '+esc(me.loginId)+' 다음 번호). 새 담당자는 로그인한 뒤 왼쪽 아래 자물쇠 버튼에서 이름과 비밀번호를 바꿀 수 있습니다. 담당자를 빼야 할 때는 대원물류에 말씀해 주세요.</p>'+table(['아이디','담당자','상태'],list.map(a=>[esc(a.loginId)+(a.id===me.id?' <small class="muted">(나)</small>':''),esc(a.name),a.active?'사용 중':'<span class="muted">사용 중지</span>']))+'</div>';}
 function accounts(){if(!admin()){contactsView();return}const rows=state!.accounts.filter(a=>a.role==='customer'),me=state!.actor;
 // 12/17: 같은 업체의 담당자 계정은 업체 폴더(접고 펴기) 아래에 묶는다. 업체별 청구금액 공개 여부도 폴더 머리에서 바꾼다.
 const groups=new Map<string,Actor[]>();for(const a of rows){const list=groups.get(a.companyId)||[];list.push(a);groups.set(a.companyId,list);}
 const clients=[...groups].sort(([x],[y])=>x.localeCompare(y,'ko')).map(([name,list])=>{const open=openFolders.has(name),shown=config(name).showBill===true,live=list.filter(a=>a.active).length;
   return '<section class="client-folder'+(open?' open':'')+'"><div class="client-folder-head"><button type="button" class="folder-toggle" data-folder="'+esc(name)+'" aria-expanded="'+open+'">'+icon('chevron')+'<b>'+esc(name)+'</b><small>담당자 '+list.length+'명'+(live<list.length?' · 사용 중지 '+(list.length-live):'')+'</small></button><span class="bill-chip '+(shown?'on':'')+'">'+(shown?'청구금액 공개':'월말 청구 · 비공개')+'</span><label class="bill-visibility">청구금액<select data-bill-visibility="'+esc(name)+'" aria-label="'+esc(name)+' 청구금액 공개 설정"><option value="hide"'+(!shown?' selected':'')+'>비공개 (월말 청구)</option><option value="show"'+(shown?' selected':'')+'>공개</option></select></label><button type="button" class="add-contact" data-add-contact="'+esc(name)+'">'+icon('plus')+'담당자 추가</button></div>'+(open?'<div class="client-folder-body">'+table(['아이디','담당자','상태','관리'],list.map(a=>[esc(a.loginId),esc(a.name),a.active?'사용 중':'<span class="muted">사용 중지</span>','<button data-manage="'+esc(a.id)+'">계정 관리</button>']))+'</div>':'')+'</section>';});
 const team=staff().map(x=>{const list=x.companies||[],self=x.id===me.id;return [esc(x.name)+(self?' <small class="muted">(나)</small>':''),esc(x.loginId),x.master?'<span class="role-tag master">총관리자</span>':'<span class="role-tag">배차관리자</span>',x.master?'<span class="muted">모든 업체</span>':list.length?'<b>'+list.length+'곳</b> <span class="muted company-preview">'+esc(list.slice(0,4).join(', '))+(list.length>4?' 외':'')+'</span>':'<span class="muted">미설정 (모든 업체 표시·알림)</span>',x.active?'사용 중':'사용 중지',(!x.master&&self?'<button data-companies-for="'+esc(x.id)+'">담당업체</button> ':'')+(master()&&!self?'<button data-manage="'+esc(x.id)+'">계정 관리</button>':'')];});
 one('#body').innerHTML='<div class="panel staff-panel"><div class="panel-head"><h2>'+icon('truck')+'배차관리자 <small>'+team.length+'</small></h2></div>'+table(['이름','아이디','권한','담당업체','상태','관리'],team)+'</div><div class="panel"><div class="panel-head"><h2>'+icon('users')+'고객사 계정 <small>업체 '+groups.size+' · 계정 '+rows.length+'</small></h2></div><p class="guide folder-guide">같은 고객사명으로 만든 계정은 업체 폴더 안에 담당자로 묶입니다. <b>청구금액</b>을 공개로 두면 그 업체 담당자 화면의 운송내역에 청구금액이 보이고, 비공개(월말 청구)면 보이지 않습니다.</p><div class="client-folders">'+(clients.join('')||'<div class="empty">등록된 고객사 계정이 없습니다.</div>')+'</div></div>';}
 function settingsView(){
   if(!company)company=companies()[0]||'';const c=config(company);
   one('#body').innerHTML='<div class="panel"><div class="panel-head"><h2>'+icon('sheet')+'업체별 단가 설정</h2></div><form id="quoteCompany" class="settings-form"><label class="field">업체<select name="settingsCompany">'+companies().map(x=>opt(x,company)).join('')+'</select></label></form><p class="guide pricing-order">이 업체의 요청은 <b>지역별 단가</b>를 먼저 찾고, 없으면 <b>거리 구간별 단가</b>를 적용합니다. 둘 다 없으면 청구금액 0원으로 두고 견적 확인으로 표시합니다. 수동으로 입력한 금액은 재계산하지 않습니다.</p><div class="actions pricing-apply"><button data-act="quoteApply" '+(!c.rates.length&&!c.distanceRates?.length?'disabled':'')+'>배차전 자동운임 재계산</button></div><section class="quote-settings"><h3>지역별 단가</h3><p>'+(c.quoteFile?esc(c.quoteFile)+' · '+c.rates.length+'개 단가':'업로드한 견적표가 없습니다.')+'</p><p class="guide">상차지·하차지·톤수가 일치하면 적용합니다. 상차지 빈칸은 해당 업체의 모든 상차지에 적용하고, 견적표의 상차지는 접수 드롭다운에 자동으로 추가합니다.</p><div class="actions"><button data-act="quoteUpload">견적표 업로드</button></div>'+table(['상차지','하차지','톤수','청구금액'],c.rates.slice(0,100).map(r=>[esc(r.origin||'전체'),esc(r.destination),esc(r.tonnage),money(r.bill)]))+(c.rates.length>100?'<p class="guide">첫 100개 단가를 표시합니다.</p>':'')+'</section>'+distanceSection(c)+checkSection(c)+'</div>';
 }
 function historyView(){one('#body').innerHTML='<div class="panel"><div class="panel-head"><h2>'+icon('history')+'변경 기록</h2></div>'+table(['수정 시각','수정자','작업','요청 번호','변경 내용'],state!.audit.map(h=>[esc(new Date(h.at).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',hour12:false})),esc(h.actor),esc(h.action),esc(h.orderId?.slice(0,8)||'—'),esc(h.detail)]))+'</div>';}
 function dismiss(){modal=null;one<HTMLDialogElement>('dialog')?.close();one('dialog')?.remove();}
 function companyField(value=company){return admin()?'<label class="field">고객사<select name="companyId" required>'+companies().map(c=>opt(c,value)).join('')+'</select></label>':''}
 function show(m:NonNullable<Modal>){
   dismiss();modal=m;let body='',title='',submit='저장',readonly=false;
   if(m.mode==='order'){const o=m.row;readonly=!!o&&!admin()&&o.status!=='배차전';title=o?'운송 요청 상세':'신규 배차 요청';submit=o?'변경사항 저장':'배차 요청 등록';
   body='<div class="form-grid">'+(!o?companyField():field('companyDisplay','고객사',o.companyId))+
   cols.map(([k,l])=>k==='origin'?originField(o?.origin||'',o?.companyId||company||(!admin()?state!.actor.companyId:companies()[0]),o?o.originName||'':undefined):k==='destination'?destinationField(o?.destinationName||'',o?.companyId||company||(!admin()?state!.actor.companyId:companies()[0]),o?.origin||config(o?.companyId||company||(!admin()?state!.actor.companyId:companies()[0])).defaultOrigin)+addressField(o?.destination||'')+destinationNoteField(o?.destinationNote||''):field(k,l,o?.[k]??(k==='pickupAt'?kstToday()+'T09:00':''),k==='pickupAt'?'datetime-local':'text',k!=='notes')).join('')+'</div>';
   if(admin())body+='<label class="field driver-line">기사정보 한번에 붙여넣기<input name="driverLine" placeholder="대전00아0000 가상기사 010-0000-0000" autocomplete="off"><small class="muted">차량번호 차주명 연락처를 붙여넣으면 3개 항목과 배차완료가 자동 입력됩니다. 저장 버튼을 눌러 반영하세요.</small></label>';
   if(o||admin())body+='<h3>배차 정보</h3><div class="form-grid"><label class="field">배차상태<select name="status" '+(!admin()?'disabled':'')+'>'+statuses.map(s=>opt(s,o?.status||'배차전')).join('')+'</select></label>'+deskCols.filter(([k])=>admin()||!['bill','pay'].includes(k)).map(([k,l])=>field(k,l,String(o?.[k]??(['bill','pay'].includes(k)?'0':'')),['bill','pay'].includes(k)?'number':'text')).join('')+'</div>';
   }else if(m.mode==='sms'){title='문자 만들기';submit='문자 복사';body='<p class="guide">상차는 고객사명·업체명·주소, 하차는 업체명·주소 줄로 나눠 넣었습니다. 필요하면 고친 뒤 복사해서 보내세요. 운임은 들어가지 않습니다.</p><label class="field">문자 내용<textarea name="smsText" class="sms-text" rows="16" aria-label="문자 내용">'+esc(smsText(m.row))+'</textarea></label>';
   }else if(m.mode==='copy'){title='운송 요청 행 복사';submit='클립보드에 복사';const count=visible().length;body='<p class="guide">조회된 '+count+'건 중 복사할 행 범위를 선택하세요. 상차일시부터 특이사항까지 6열을 엑셀에 붙여넣을 수 있습니다.</p><div class="form-grid">'+field('first','시작 행','1','number',true)+field('last','마지막 행',String(count),'number',true)+'</div><textarea name="manualCopy" class="copy-preview" aria-label="복사할 데이터" hidden></textarea>'; }else if(m.mode==='paste'){title='여러 행 입력';submit='일괄 접수';body=companyField()+'<p class="guide">엑셀에서 아래 순서로 셀을 복사해 붙여넣으세요. 제목 행은 생략할 수 있습니다.</p><div class="paste-cols">'+cols.map(([,l])=>'<span>'+l+'</span>').join('')+'</div><label class="field">운송 요청 데이터<textarea name="tsv" rows="8" placeholder="2026-12-01 09:00&#9;화성 송산면&#9;인천 서구&#9;5톤&#9;금형 부품" required></textarea></label><small class="muted">상차일시 형식 YYYY-MM-DD HH:mm · 최대 200행</small>';
   }else if(m.mode==='account'&&m.role==='admin'){title='배차관리자 추가';body='<div class="form-grid">'+field('name','이름','','text',true)+field('loginId','아이디','','text',true)+field('password','초기 비밀번호','','password',true)+'</div><p class="guide">배차관리자는 배차 현황을 보고 수정할 수 있습니다. 계정 관리는 총관리자만 합니다. 담당업체는 배차관리자 본인이 로그인해서 고릅니다.</p>';}
   else if(m.mode==='account'){title=m.companyId?m.companyId+' 담당자 추가':'고객사 계정 생성';body='<div class="form-grid">'+field('companyId','고객사명',m.companyId||'','text',true)+field('name','담당자명','','text',true)+field('loginId','아이디','','text',true)+field('password','초기 비밀번호','','password',true)+'</div><p class="guide">같은 고객사명으로 등록한 계정은 운송내역을 공유합니다. 아이디는 3~40자, 비밀번호는 8~128자입니다.</p>';}
   else if(m.mode==='companies'){const a=m.account,picked=new Set(a.companies||[]),all=[...new Set([...companies(),...picked])].sort((x,y)=>x.localeCompare(y,'ko'));title='내 담당업체';submit='담당업체 저장';
     body='<p class="guide">고른 업체가 배차 현황에 먼저 보이고, 신규오더·오더수정 알림도 이 업체 것만 옵니다. 휴무자 대신 처리할 때는 배차 현황 위 <b>전체 업체</b>를 누르면 다른 업체 오더도 볼 수 있습니다. 하나도 고르지 않으면 모든 업체가 보이고 알림도 모두 옵니다.</p><div class="company-picker"><div class="picker-tools"><label class="search">'+icon('search')+'<input name="companySearch" aria-label="업체 검색" placeholder="업체명 검색" autocomplete="off"></label><span class="picker-count"><b>'+picked.size+'</b> / '+all.length+'곳 선택</span><button type="button" class="linkbtn" data-act="pickShown">보이는 업체 모두 선택</button><button type="button" class="linkbtn" data-act="pickNone">선택 해제</button></div><div class="picker-list">'+all.map(c=>'<label class="pick"><input type="checkbox" name="pick" value="'+esc(c)+'"'+(picked.has(c)?' checked':'')+'><span>'+esc(c)+'</span>'+'<small>'+esc(staff().filter(x=>!x.master&&x.id!==a.id&&(x.companies||[]).includes(c)).map(x=>x.name).join(', '))+'</small>'+'</label>').join('')+(!all.length?'<div class="empty">등록된 고객사가 없습니다.</div>':'')+'</div></div>';}
   else if(m.mode==='password'){title='내 정보 변경';submit='저장';body='<p>'+esc(state!.actor.loginId)+'</p><div class="form-grid">'+field('myName','이름',state!.actor.name,'text',true)+'</div><h3>비밀번호 변경</h3><div class="form-grid">'+field('current','현재 비밀번호','','password')+field('password','새 비밀번호','','password')+field('confirm','새 비밀번호 확인','','password')+'</div><p class="guide">이름만 바꿀 때는 비밀번호 칸을 비워 두세요. 새 비밀번호는 8자 이상이고, 다음 로그인부터 씁니다.</p>';}
   else if(m.mode==='contact'){title='담당자 추가';submit='추가';body='<div class="form-grid">'+field('name','담당자 이름','','text',true)+field('password','처음 비밀번호','','password',true)+'</div><p class="guide">아이디는 자동으로 만들어져 저장 후 알려 드립니다. 새 담당자에게 아이디와 처음 비밀번호를 전해 주시고, 로그인 후 자물쇠 버튼에서 비밀번호를 바꾸게 해 주세요.</p>';}
   else if(m.mode==='manage'){const a=m.account;title=a.role==='admin'?'배차관리자 계정 관리':'고객사 계정 관리';body='<p>'+esc(a.companyId)+' · '+esc(a.loginId)+'</p><div class="form-grid">'+field('name','이름',a.name,'text',true)+'<label class="field">이용 상태<select name="active">'+opt('사용 중',a.active?'사용 중':'')+opt('사용 중지',!a.active?'사용 중지':'')+'</select></label>'+field('password','새 비밀번호 (변경 시 입력)','','password')+'</div>'+(master()&&a.role==='customer'?'<div class="danger-zone"><button type="button" class="danger" data-act="deleteAccount">계정 삭제</button><small>삭제하면 이 아이디로 로그인할 수 없고 되돌릴 수 없습니다. 이 업체의 오더 기록은 그대로 남습니다.</small></div>':'');}
   const d=document.createElement('dialog');d.innerHTML='<form id="modalForm"><div class="dialog-head"><h2>'+title+'</h2><button type="button" class="square" data-act="dismiss" aria-label="닫기">'+icon('close')+'</button></div><div class="dialog-body">'+body+'<p role="alert" class="modal-error"></p></div><div class="dialog-foot"><button type="button" data-act="dismiss">닫기</button>'+(!readonly?'<button class="primary" type="submit">'+submit+'</button>':'')+'</div></form>';root.append(d);d.showModal();d.oncancel=e=>{e.preventDefault();if(!busy){dismiss();render()}};
   if(m.mode==='order'){d.querySelector<HTMLSelectElement>('[name=companyId]')?.addEventListener('change',e=>{resetOrigin(d.querySelector('form')!,(e.target as HTMLSelectElement).value);});
     if(readonly)d.querySelectorAll<HTMLSelectElement>('select').forEach(el=>el.disabled=true);
     d.querySelector<HTMLInputElement>('[name=companyDisplay]')?.setAttribute('readonly','');if(readonly)d.querySelectorAll<HTMLInputElement>('input').forEach(el=>el.readOnly=true);if(!admin())for(const k of ['driver','vehicle','phone'])d.querySelector<HTMLInputElement>('[name='+k+']')?.setAttribute('readonly','');}
 }
 async function modalSubmit(data:FormData){if(!modal||!state)return;const m=modal;const val=(k:string)=>String(data.get(k)??'').trim();let cmd:Command;
 if(m.mode==='sms'){const area=one<HTMLTextAreaElement>('[name=smsText]'),text=area.value;try{await navigator.clipboard.writeText(text);dismiss();message('문자 내용을 복사했습니다.');}catch{area.focus();area.select();one('.modal-error').textContent='선택된 내용을 Ctrl+C 또는 복사 메뉴로 복사하세요.';}return;}
 if(m.mode==='copy'){const start=Number(val('first')),end=Number(val('last')),rows=visible();if(!Number.isInteger(start)||!Number.isInteger(end)||start<1||end<start||end>rows.length)throw Error('조회된 행 안에서 복사 범위를 선택하세요.');
   const text=rows.slice(start-1,end).map(o=>cols.map(([k])=>{const v=k==='pickupAt'?dayTime(o[k]):o[k];return /[\t\r\n"]/.test(v)?'"'+v.replaceAll('"','""')+'"':v}).join('\t')).join('\n');
   const area=one<HTMLTextAreaElement>('[name=manualCopy]');area.hidden=false;area.value=text;area.focus();area.select();
   try{await navigator.clipboard.writeText(text);if(area.isConnected){dismiss();message((end-start+1)+'개 행을 복사했습니다.')}}catch{if(area.isConnected)one('.modal-error').textContent='선택된 내용을 Ctrl+C 또는 복사 메뉴로 복사하세요.';}return;
 }if(m.mode==='order'){const o=m.row;const keys=[...cols.map(x=>String(x[0])),'originName','destinationName','destinationNote',...(admin()?['status',...deskCols.map(x=>String(x[0]))]:[])];const changes=Object.fromEntries(keys.map(k=>[k,typed(k,val(k))]).filter(([k,v])=>!o||(o[k as keyof Order]??(['originName','destinationName','destinationNote'].includes(String(k))?'':undefined))!==v));if(admin()&&one<HTMLFormElement>('#modalForm').dataset.manualBill!=='true'&&(!o||['origin','destination','tonnage'].some(k=>k in changes)))delete changes.bill;
 if(!Object.keys(changes).length){dismiss();return}
 cmd={type:'orders',rows:[{id:o?.id||crypto.randomUUID(),version:o?.version||0,companyId:o?.companyId||val('companyId')||state.actor.companyId,changes}]};
 }else if(m.mode==='paste'){const list=parseTSV(String(data.get('tsv')||''));if(list[0]?.[0]?.trim()==='상차일시')list.shift();if(list.length<1||list.length>200)throw Error('1~200행을 입력하세요.');const rows:RowChange[]=list.map((r,i)=>{if(r.length<5||r.length>6)throw Error((i+1)+'행의 열 수를 확인하세요. 필수 5열, 특이사항 포함 6열입니다.');return {id:crypto.randomUUID(),version:0,companyId:val('companyId')||state!.actor.companyId,changes:Object.fromEntries(cols.map(([k],j)=>[k,typed(k,r[j]||'')]))}});cmd={type:'orders',rows};
 }else if(m.mode==='account'){if(m.role!=='admin')openFolders.add(val('companyId'));cmd={type:'account.create',companyId:m.role==='admin'?'대원물류':val('companyId'),name:val('name'),loginId:val('loginId'),password:String(data.get('password')),...(m.role==='admin'?{role:'admin' as const}:{})};}
 else if(m.mode==='companies'){mineOnly=true;await save({type:'companies.save',id:m.account.id,companies:data.getAll('pick').map(String)},'담당업체를 저장했습니다.',true);return;}
 else if(m.mode==='password'){const pw=String(data.get('password')||''),cur=String(data.get('current')||''),nm=val('myName').trim(),renamed=nm!==state.actor.name;
   if(!nm)throw Error('이름을 입력하세요.');if(pw||cur||data.get('confirm')){if(!cur)throw Error('현재 비밀번호를 입력하세요.');if(pw!==String(data.get('confirm')||''))throw Error('새 비밀번호 두 칸이 서로 다릅니다.');if(pw.length<8)throw Error('새 비밀번호는 8자 이상입니다.');}
   if(!renamed&&!pw){dismiss();return;}
   if(renamed&&!pw){await save({type:'name.change',name:nm},'이름을 '+nm+'(으)로 바꿨습니다.',true);return;}
   if(renamed&&!await save({type:'name.change',name:nm},'이름을 바꿨습니다.'))return;
   await save({type:'password.change',current:cur,password:pw},(renamed?'이름과 ':'')+'비밀번호를 바꿨습니다. 다음 로그인부터 새 비밀번호를 쓰세요.',true);return;}
 else if(m.mode==='contact'){let made='';const ok=await save({type:'contact.create',name:val('name'),password:String(data.get('password')||'')},()=>'담당자를 추가했습니다. 새 아이디는 '+made+' 입니다.',true,r=>{made=String((r as {loginId?:string}).loginId||'');});void ok;return;}
 else{if(m.mode!=='manage')return;const nm=val('name').trim();if(!nm)throw Error('이름을 입력하세요.');cmd={type:'account.update',id:m.account.id,active:val('active')==='사용 중',...(nm!==m.account.name?{name:nm}:{}),...(data.get('password')?{password:String(data.get('password'))}:{})};}
 await save(cmd,'저장했습니다.',true);}
 async function click(ev:Event){
  const t=(ev.target as Element).closest<HTMLElement>('button');if(!t||busy)return;const d=t.dataset;
  if(d.rep!==undefined&&await report.click(t))return;
  if(d.demo){const f=one<HTMLFormElement>('#loginForm');(f.elements.namedItem('loginId') as HTMLInputElement).value=d.demo;(f.elements.namedItem('password') as HTMLInputElement).value='Daewon!2026';f.requestSubmit();return}
  if(d.company!==undefined){company=d.company;render();return}
  if(d.view){monthly=d.view==='month';if(monthly)boardMonth=boardDay.slice(0,7);else if(boardDay.slice(0,7)!==boardMonth)boardDay=boardMonth===kstToday().slice(0,7)?kstToday():boardMonth+'-01';draftOpen=false;editingRow=undefined;tab='전체';render();return}
  if(d.page){changePage(d.page as Page);return}if(d.group){group=d.group;stats();return}if(d.status){tab=d.status;render();return}
  if(d.manage){const a=state?.accounts.find(x=>x.id===d.manage);if(a)show({mode:'manage',account:a});return}
  if(d.folder!==undefined){if(!openFolders.delete(d.folder))openFolders.add(d.folder);accounts();return}
  if(d.addContact){show({mode:'account',companyId:d.addContact});return}
  if(d.companiesFor){const a=state?.accounts.find(x=>x.id===d.companiesFor);if(a)show({mode:'companies',account:a});return}
  if(d.focus){focus=focus===d.focus?'':d.focus as Focus;tab='전체';draftOpen=false;editingRow=undefined;render();return}
  if(d.act==='changeOrder'){const row=state?.orders.find(o=>o.id===d.id),act=d.change as 'approve'|'reject'|'withdraw';if(!row)return;
   await save({type:'order.change',id:row.id,version:row.version,act},act==='approve'?'수정 요청을 승인했습니다. 오더에 반영됐습니다.':act==='reject'?'수정 요청을 반려했습니다. 원래 내용 그대로입니다.':'수정 요청을 철회했습니다.');return;}
  if(d.act==='reorder'){const row=state?.orders.find(o=>o.id===d.id);if(!row)return;
   // 12/18 정환: 취소한 오더를 같은 내용으로 새로 요청한다. 새 오더(배차전)가 생기고 수정 칸이 열려 시간 등을 바로 고친다.
   const changes:Record<string,unknown>={};for(const k of requestFields){const v=row[k as keyof Order];if(v!==undefined&&v!==null)changes[k]=v;}
   if(row.urgent)changes.urgent=true;if(typeof row.distanceKm==='number')changes.distanceKm=row.distanceKm;
   const id=crypto.randomUUID();
   if(await save({type:'orders',rows:[{id,version:0,companyId:row.companyId,changes:changes as RowChange['changes']}]},'같은 내용으로 다시 요청했습니다. 시간 등 바꿀 내용을 고쳐 저장하세요.')){const fresh=state?.orders.find(o=>o.id===id);if(fresh)openInline(fresh);}
   return;}
  if(d.act==='deleteOrder'){const row=state?.orders.find(o=>o.id===d.id);if(!row||!master())return;
   if(t.dataset.armed!=='1'){t.dataset.armed='1';t.textContent='한 번 더';setTimeout(()=>{if(t.isConnected&&t.dataset.armed==='1'){t.dataset.armed='';t.textContent='삭제';}},4000);return;}
   await save({type:'order.delete',id:row.id},'오더를 삭제했습니다.');return;}
  if(d.act==='cancelOrder'){const row=state?.orders.find(o=>o.id===d.id),act=d.cancel as 'request'|'confirm'|'reject';if(!row)return;
   // 취소 요청·확정은 한 번 더 눌러야 보낸다(실수 방지). 반려는 바로.
   if(act!=='reject'&&t.dataset.armed!=='1'){t.dataset.armed='1';t.textContent=act==='request'?'한 번 더 누르면 요청':'한 번 더';setTimeout(()=>{if(t.isConnected&&t.dataset.armed==='1'){t.dataset.armed='';t.textContent=act==='request'?'취소 요청':'확정';}},4000);return;}
   await save({type:'order.cancel',id:row.id,version:row.version,act},act==='request'?'취소를 요청했습니다. 배차팀이 확인하면 취소로 바뀝니다.':act==='confirm'?'오더를 취소했습니다. 청구·지급 금액은 그대로 남아 있습니다.':'취소 요청을 반려했습니다.');return;}
  switch(d.act){case 'sms':{const row=state?.orders.find(o=>o.id===d.id);if(row&&admin())show({mode:'sms',row});break;}case 'originAdd':case 'originRemove':await editOrigins(t,d.act==='originAdd');break;case 'destAdd':case 'destRemove':await editDestinations(t,d.act==='destAdd');break;case 'originUpdate':await updateSaved(t,'origin');break;case 'destUpdate':await updateSaved(t,'destination');break;case 'stopClear':clearStop(t);break;case 'addRow':openInline();break;case 'cancelRow':draftOpen=false;editingRow=undefined;one('#quickSlot').replaceChildren();break;case 'today':boardDay=kstToday();query='';draftOpen=false;editingRow=undefined;render();break;case 'retry':await start();break;case 'eye':{const i=one<HTMLInputElement>('[name=password]');i.type=i.type==='password'?'text':'password';break}
   case 'quoteUpload':{const c=config();await loadScript('/vendor/jszip.min.js');await loadScript('/workbook.js');const next=await selectQuote(c);if(next){const known=new Set(next.origins.map(o=>o.replace(/\s/g,'').toLowerCase()));const added=[...new Set(next.rates.map(r=>r.origin.trim()).filter(o=>o&&!known.has(o.replace(/\s/g,'').toLowerCase())))];await save({type:'settings.save',settings:{...next,origins:[...next.origins,...added].slice(0,100)}},'업체 견적표를 저장했습니다.'+(added.length?' 상차지 '+added.length+'곳을 드롭다운에 추가했습니다.':''));}break;}case 'bandAdd':addRow(root);break;case 'bandColAdd':addColumn(root);break;case 'bandColRemove':removeColumn(root,t);break;case 'bandRemove':removeRow(root,t);break;case 'bandSave':{const c=config();let bands;try{bands=readBands(root)}catch(e){message((e as Error).message,true);break;}await save({type:'settings.save',settings:{...c,distanceRates:bands}},'거리 구간별 단가를 저장했습니다.');break;}case 'priceCheck':runCheck(root,config());break;
   case 'quoteApply':{const c=config();await save({type:'rates.apply',companyId:c.companyId,version:c.version},'배차전 요청의 자동 청구금액을 다시 계산했습니다.');break;}
   case 'appRefresh':await manualRefresh();break;
   case 'menu':root.querySelector('.shell')?.classList.toggle('menu-open');break;
   case 'logout':await request('logout',{});revision++;login();break;
   case 'clear':from=to=query=company='';render();break;case 'copy':if(visible().length)show({mode:'copy'});else message('복사할 행이 없습니다.');break;case 'new':await refresh(true);if(state)show({mode:'order'});break;case 'paste':await refresh(true);if(state)show({mode:'paste'});break;case 'account':show({mode:'account'});break;case 'myPassword':show({mode:'password'});break;case 'deleteAccount':{if(modal?.mode!=='manage')break;const acc=modal.account;if(t.dataset.armed!=='1'){t.dataset.armed='1';t.textContent='한 번 더 누르면 '+acc.loginId+' 삭제';break;}openFolders.add(acc.companyId);await save({type:'account.delete',id:acc.id},acc.loginId+' 계정을 삭제했습니다.',true);break;}case 'seenOne':if(d.id){markSeen([d.id]);render();}break;case 'seenAll':markSeen(inScope().map(o=>o.id));render();break;case 'contact':show({mode:'contact'});break;case 'staffAccount':show({mode:'account',role:'admin'});break;case 'scopeMine':mineOnly=true;company='';focus='';render();break;case 'scopeAll':mineOnly=false;company='';render();break;case 'myCompanies':if(state)show({mode:'companies',account:state.accounts.find(x=>x.id===state!.actor.id)||state.actor});break;case 'focusOff':focus='';render();break;
   case 'pickShown':case 'pickNone':{root.querySelectorAll<HTMLInputElement>('.picker-list .pick:not([hidden]) input').forEach(x=>x.checked=d.act==='pickShown');countPicks();break;}case 'dismiss':dismiss();render();break;
   case 'thisMonth':boardMonth=kstToday().slice(0,7);query='';render();break;
   case 'monthExport':{const rows=visible();if(!rows.length){message('내려받을 운송내역이 없습니다.');break;}await loadScript('/vendor/jszip.min.js');await loadScript('/workbook.js');await exportOrders(rows,'customer',boardMonth.replace('-','-')+'월');message(monthLabel(boardMonth)+' 운송내역 '+rows.length+'건을 엑셀로 내려받았습니다.');break;}
   // 12/18 정환: '배차일보'는 파일을 고르지 않고 내장 차도리 양식으로 바로(N일 후 팝업) 만든다. 지금 보이는 배차완료 건만.
   case 'ledger':{if(!admin())break;const list=visible().filter(o=>o.status==='배차완료'||(o.status==='취소'&&((o.bill||0)>0||(o.pay||0)>0)));if(!list.length){message('지금 목록에 배차완료된 오더가 없습니다.',true);break;}const nc=list.filter(o=>o.status==='취소').length;report.openFor(list,'배차 현황에 보이는 배차완료 '+(list.length-nc)+'건'+(nc?' + 청구·지급 있는 취소 '+nc+'건':''));break;}
   case 'export':{await loadScript('/vendor/jszip.min.js');await loadScript('/workbook.js');await exportOrders(visible(),admin()?'admin':'customer');break;}
  }
 }
 async function submit(ev:Event){
   ev.preventDefault();const f=ev.target as HTMLFormElement;const data=new FormData(f);
   if(f.id==='loginForm'){if(busy)return;busy=true;try{await request('login',{loginId:data.get('loginId'),password:data.get('password')});await refresh(true);if(state)track()}
     catch(e){const er=one('.form-error');if(er)er.textContent=(e as Error).message;}finally{busy=false}}
   else if(f.id==='quickOrder'){try{await quickSubmit(f,data)}catch(e){one('#quickOrder .modal-error').textContent=(e as Error).message;}}
   else if(f.id==='boardFilters'){query=String(data.get('search')||'').trim();render();}
   else if(f.id==='filters'){const start=String(data.get('from')||''),end=String(data.get('to')||'');if(start&&end&&start>end){message('시작일이 종료일보다 늦습니다.',true);return}
     from=start;to=end;query=String(data.get('search')||'').trim();company=String(data.get('company')||'');render();}
   else if(['reportForm','reportFilters','codeAdd','codeEdit','codePaste'].includes(f.id)){if(busy)return;try{await report.submit(f,data)}catch(e){const er=f.querySelector('.modal-error');if(er)er.textContent=(e as Error).message;else message((e as Error).message,true);}}
   else if(f.id==='modalForm'){try{await modalSubmit(data)}catch(e){const er=one('.modal-error');if(er)er.textContent=(e as Error).message;}}
 }
 function previewBill(form:HTMLFormElement){if(form.dataset.manualBill==='true')return;
   const v=(k:string)=>(form.elements.namedItem(k) as HTMLInputElement)?.value||'';
   const c=modal?.mode==='order'?modal.row?.companyId||v('companyId')||company||companies()[0]:'';
   const bill=pricedBill({origin:v('origin'),destination:v('destination'),tonnage:v('tonnage'),distanceKm:null},config(c))?.bill;
   const field=form.elements.namedItem('bill') as HTMLInputElement;if(field)field.value=String(bill??0);
 }
 const change=(e:Event)=>{const target=e.target as HTMLInputElement;
   if(admin()&&report.change(target))return;
   if(target.matches?.('.money-input')){inlineMoney(target);return;}
   if(target.dataset.billVisibility!==undefined){const showBill=target.value==='show',name=target.dataset.billVisibility;void save({type:'billing.save',companyId:name,showBill},name+' 청구금액을 '+(showBill?'공개로 바꿨습니다. 고객사 화면에 청구금액이 보입니다.':'비공개로 바꿨습니다. 고객사 화면에서 청구금액을 숨깁니다.')).then(ok=>{if(!ok&&page==='accounts')accounts();});return;}
   if(target.name==='boardDay'){boardDay=target.value||kstToday();draftOpen=false;editingRow=undefined;render();return;}
   if(target.name==='boardMonth'){boardMonth=/^\d{4}-\d{2}$/.test(target.value)?target.value:kstToday().slice(0,7);render();return;}
   if(target.closest('#quickOrder')){
     const f=target.closest<HTMLFormElement>('form')!;
     if(['origin','destination'].includes(target.name))scheduleDistance();
     if(target.name==='loadBasis'){const pallet=target.value==='pallet';for(const name of ['tonnage','palletCount']){const field=f.elements.namedItem(name) as HTMLInputElement;field.hidden=field.disabled=(name==='tonnage'?pallet:!pallet);field.required=!field.disabled;}f.querySelector<HTMLElement>('.pallet-hint')!.hidden=!pallet;}
     if(target.name==='companyId')resetOrigin(f,target.value);
     if(target.name==='origin')refreshDestination(f);
     if(target.name==='pickupMode'){const time=f.elements.namedItem('pickupTime') as HTMLInputElement;time.hidden=time.disabled=target.value==='now';time.required=!time.disabled;}
     if(target.name==='arrivalMode'){const time=f.elements.namedItem('arrivalTime') as HTMLInputElement,date=f.elements.namedItem('arrivalDate') as HTMLInputElement;time.hidden=time.disabled=target.value==='instant';time.required=!time.disabled;const sel=time as unknown as HTMLSelectElement;for(const option of sel.options)option.disabled=false;const pick=f.elements.namedItem('pickupTime') as HTMLInputElement,pickMode=(f.elements.namedItem('pickupMode') as HTMLSelectElement).value,start=pickMode==='now'?new Date(Date.now()+9*3600000).toISOString().slice(11,16):pick.value;if(target.value==='same'&&/^\d{2}:\d{2}$/.test(start)&&time.value<start)time.value=[...sel.options].find(option=>option.value>=start)?.value||'23:30';date.hidden=date.disabled=target.value!=='date';date.required=!date.disabled;f.querySelector('.dense-top')!.classList.toggle('with-date',target.value==='date');}

     return;
   }

   if(target.name==='origin'&&target.closest('#modalForm'))refreshDestination(target.closest('form')!);
   if(['origin','companyId'].includes(target.name)&&admin()&&target.closest('#modalForm'))previewBill(target.closest('form')!);
   if(target.name==='settingsCompany'){company=target.value;settingsView();}
   if(target.name==='ownerFilter'){owner=target.value;company='';render();}
   if(target.name==='pick')countPicks();
 };
 function inlineDriver(target:HTMLInputElement,text:string){
   const row=state?.orders.find(o=>o.id===target.dataset.driverOrder);if(!row||!admin())return;
   const parts=parseDriver(text);if(!parts){message('차량번호 차주명 연락처를 한 줄로 붙여넣으세요.',true);return;}
   queue=queue.then(async()=>{await save({type:'orders',rows:[{id:row.id,version:row.version,changes:parts}]},'기사정보 저장 · 배차완료 처리했습니다.');}).catch(e=>message(String(e),true));
 }
 /** 12/17: 배차 현황 청구·지급 칸에서 바로 고친 금액을 저장한다. 같은 값이면 저장하지 않는다. */
 function inlineMoney(target:HTMLInputElement){
   const row=state?.orders.find(o=>o.id===target.dataset.moneyOrder),k=target.dataset.money as 'bill'|'pay';if(!row||!admin()||(k!=='bill'&&k!=='pay'))return;
   const digits=target.value.replace(/[^\d]/g,'');const value=digits?Number(digits):0;
   if(!Number.isSafeInteger(value)||value>1000000000){message('금액을 확인하세요.',true);target.value=row[k]?row[k]!.toLocaleString('ko-KR'):'';return;}
   target.value=value?value.toLocaleString('ko-KR'):'';if(value===(row[k]||0))return;
   queue=queue.then(async()=>{await save({type:'orders',rows:[{id:row.id,version:row.version,changes:{[k]:value}}]},(k==='bill'?'청구':'지급')+' '+value.toLocaleString('ko-KR')+'원 저장했습니다.');}).catch(e=>message(String(e),true));
 }
 function countPicks(){const b=root.querySelector('.picker-count b');if(b)b.textContent=String(root.querySelectorAll('.picker-list input:checked').length);}
 const input=(e:Event)=>{const target=e.target as HTMLInputElement;
   if(admin()&&report.input(target))return;
   if(target.name==='companySearch'){const q=target.value.trim().toLowerCase();root.querySelectorAll<HTMLElement>('.picker-list .pick').forEach(x=>x.hidden=!!q&&!x.textContent!.toLowerCase().includes(q));return;}
   if(['origin','destination'].includes(target.name)&&target.closest('#quickOrder'))scheduleDistance();
   if(target.matches('.driver-paste')){if(parseDriver(target.value))inlineDriver(target,target.value);return;}

   if(target.name==='bill'&&target.closest('#modalForm'))target.closest<HTMLFormElement>('form')!.dataset.manualBill='true';
   if(['origin','destination','tonnage'].includes(target.name)&&admin()&&target.closest('#modalForm'))previewBill(target.closest('form')!);
   if(target.name!=='driverLine')return;
   const parts=parseDriver(target.value);if(!parts)return;const form=target.closest('form')!;
   for(const [key,value] of Object.entries(parts)){const el=form.elements.namedItem(key) as HTMLInputElement|HTMLSelectElement;if(el)el.value=value;}
 };
 const paste=(e:Event)=>{const event=e as ClipboardEvent,target=e.target as HTMLInputElement;
   if(target.closest('#bandMatrix')){const text=event.clipboardData?.getData('text/plain')||'';const n=/[\t\n]/.test(text.trim())?pasteBands(root,text):0;if(n){e.preventDefault();message('단가 '+n+'개를 표에 채웠습니다. 확인한 뒤 거리 단가 저장을 누르세요.');}return;}
   if(target.matches('.driver-paste')){e.preventDefault();const text=event.clipboardData?.getData('text/plain')||'';target.value=text;inlineDriver(target,text);return;}
   if(!admin()||!['driverLine','vehicle','driver','phone'].includes(target.name))return;
   const parts=parseDriver(event.clipboardData?.getData('text/plain')||'');if(!parts)return;
   e.preventDefault();const form=target.closest('form')!;
   for(const [key,value] of Object.entries(parts)){const el=form.elements.namedItem(key) as HTMLInputElement|HTMLSelectElement;if(el)el.value=value;}
   const line=form.elements.namedItem('driverLine') as HTMLInputElement;if(line)line.value=event.clipboardData!.getData('text/plain');
 };
 root.addEventListener('change',change);root.addEventListener('input',input);root.addEventListener('paste',paste);
 // 12/17: 청구·지급 칸은 Enter(또는 다른 곳 클릭·Tab)로 저장, Esc는 되돌림.
 root.addEventListener('keydown',e=>{const t=e.target as HTMLInputElement;if(t.matches?.('.buyer-input,.remark-input,.orderno-input')&&(e.key==='Enter'||e.key==='Escape')){e.preventDefault();if(e.key==='Escape'){const row=state?.orders.find(o=>o.id===(t.dataset.buyerOrder||t.dataset.remarkOrder||t.dataset.ordernoOrder));t.value=(t.dataset.remarkOrder?row?.remark:t.dataset.ordernoOrder?row?.orderNo:row?.buyer)||'';}t.blur();return;}if(!t.matches?.('.money-input'))return;
   if(e.key==='Enter'){e.preventDefault();t.blur();}else if(e.key==='Escape'){const row=state?.orders.find(o=>o.id===t.dataset.moneyOrder),k=t.dataset.money as 'bill'|'pay';if(row)t.value=row[k]?row[k]!.toLocaleString('ko-KR'):'';t.blur();}});
 const onClick=(e:Event)=>{void click(e).catch(err=>message(err.message,true))};const onSubmit=(e:Event)=>{void submit(e).catch(err=>message(err.message,true))};
 root.addEventListener('click',onClick);root.addEventListener('submit',onSubmit);void start();
 return ()=>{clearTimeout(distanceTimer);closeControls();dead=true;revision++;clearInterval(timer);clearTimeout(toastTimer);disconnect();closeGrid();root.removeEventListener('change',change);root.removeEventListener('input',input);root.removeEventListener('paste',paste);root.removeEventListener('click',onClick);root.removeEventListener('submit',onSubmit);};
}
