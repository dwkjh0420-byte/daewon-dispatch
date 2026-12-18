import type {Order} from '../lib/types.ts';
// 12/17: 배차관리자 전용 문자생성기. 업체명과 주소를 합친 상·하차지로 기사에게 보낼 문자를 만든다(운임은 넣지 않는다).
const days=['일','월','화','수','목','금','토'];
function dayLabel(date:string){const d=new Date(date+'T00:00:00Z');return Number.isFinite(d.getTime())?date.slice(5,7).replace(/^0/,'')+'/'+date.slice(8,10).replace(/^0/,'')+'('+days[d.getUTCDay()]+')':date;}
/** 12/17: 업체명 한 줄, 주소(Alt+Enter로 적은 연락처 줄 포함) 한 줄씩. 업체명이 없으면 주소만. */
export function placeLines(name:string|undefined,address:string){return [(name||'').trim(),...String(address||'').split('\n').map(x=>x.trim())].filter(Boolean);}
/** 한 줄로 합친 표기(예전 형식): 업체명 (주소 첫 줄) + 나머지 줄. */
export function place(name:string|undefined,address:string){const n=(name||'').trim(),[a,...rest]=address.trim().split('\n').map(x=>x.trim());const more=rest.filter(Boolean);return (n?n+' ('+a+')':a)+(more.length?'\n'+more.join('\n'):'');}
export function arrivalLabel(o:Pick<Order,'arrivalMode'|'arrivalTime'|'arrivalDate'>){
 return o.arrivalMode==='date'?dayLabel(o.arrivalDate||'')+' '+(o.arrivalTime||'')+' 도착':o.arrivalMode==='next'?'내일 '+(o.arrivalTime||'')+' 도착':o.arrivalMode==='same'?'당일 '+(o.arrivalTime||'')+' 도착':'당착';
}
// 12/17 정환: 상차 블록(고객사명 필수 · 상차 업체명 · 주소) · 빈 줄 · 하차 블록(업체명/주소/연락처) 순서. 머리말([대원물류 배차])과 거리(km)는 넣지 않는다. 긴급이면 첫 줄에 [긴급].
export function smsText(o:Order){
 const load=o.tonnage==='차종 확인'?'파레트 '+(o.palletCount||0)+'개':o.tonnage+(o.palletCount?' · 파레트 '+o.palletCount+'개':'');
 const pickup=['상차: '+dayLabel(o.pickupAt.slice(0,10))+' '+(o.pickupMode==='now'?'즉시':o.pickupAt.slice(11,16)),o.companyId,...placeLines(o.originName?.trim()&&o.originName.trim()!==o.companyId?o.originName:'',o.origin)];
 const drop=['하차: '+arrivalLabel(o),...placeLines(o.destinationName,o.destination)];
 if(o.destinationNote?.trim())drop.push('하차 특이사항: '+o.destinationNote.trim());
 const rest=['차량: '+load+(o.cargo?.trim()?' / 화물: '+o.cargo.trim():'')];
 if(o.notes?.trim())rest.push('메모: '+o.notes.trim());
 return [...(o.urgent?['[긴급]']:[]),...pickup,'',...drop,'',...rest].join('\n');
}
