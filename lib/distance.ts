type Point={x:string;y:string;label:string};
export type RoadDistance={distanceKm:number;originLabel:string;destinationLabel:string;source:'kakao-driving'};
const results=new Map<string,{at:number;value:RoadDistance}>(),pending=new Map<string,Promise<RoadDistance>>(),points=new Map<string,Point>();
const fail=(status:number,message:string):never=>{throw Object.assign(Error(message),{status});};
// 12/17: 여러 줄이면 첫 줄(주소)만 거리 조회에 쓴다(둘째 줄부터는 연락처 등).
const normalized=(s:string)=>String(s??'').split('\n')[0].trim().replace(/\s+/g,' ');
async function json(url:URL,key:string,fetcher:typeof fetch){
 let response:Response;try{response=await fetcher(url,{headers:{Authorization:'KakaoAK '+key},signal:AbortSignal.timeout(6500),cache:'no-store'});}catch{fail(503,'카카오 거리 조회에 연결하지 못했습니다.');}
 if(!response!.ok){if(response!.status===401||response!.status===403)fail(503,'카카오 API 키 또는 사용 권한을 확인하세요.');if(response!.status===429)fail(429,'카카오 조회 한도에 도달했습니다. 잠시 후 다시 확인하세요.');fail(503,'카카오 거리 조회를 완료하지 못했습니다.');}
 try{return await response!.json();}catch{fail(503,'카카오 응답을 확인하지 못했습니다.');}
}
async function geocode(text:string,key:string,fetcher:typeof fetch):Promise<Point>{
 const cached=points.get(text);if(cached)return cached;
 const url=new URL('https://dapi.kakao.com/v2/local/search/address.json');url.searchParams.set('query',text);url.searchParams.set('size','3');
 let docs=(await json(url,key,fetcher)).documents||[];
 if(!docs.length){url.pathname='/v2/local/search/keyword.json';docs=(await json(url,key,fetcher)).documents||[];}
 if(!docs.length)fail(422,'상·하차지의 도로명주소 또는 정확한 장소명을 입력하세요.');
 const first=docs[0];
 if(docs.length>1){const second=docs[1],spread=Math.hypot(Number(first.x)-Number(second.x),Number(first.y)-Number(second.y));if(spread>.18&&!/(서울|부산|인천|대구|대전|광주광역|울산|세종|경기|강원|충북|충남|충청|전북|전남|전라|경북|경남|경상|제주)/.test(text))fail(422,'같은 이름의 장소가 여러 곳입니다. 시·도와 상세주소를 함께 입력하세요.');}
 const point={x:String(first.x),y:String(first.y),label:String(first.road_address_name||first.address_name||first.place_name||text)};
 if(!Number.isFinite(Number(point.x))||!Number.isFinite(Number(point.y)))fail(422,'주소 좌표를 확인하세요.');
 if(points.size>=1000)points.delete(points.keys().next().value!);points.set(text,point);return point;
}
export async function roadDistance(origin:string,destination:string,fetcher:typeof fetch=fetch):Promise<RoadDistance>{
 if(typeof origin!=='string'||typeof destination!=='string'||normalized(origin).length<3||normalized(destination).length<3||origin.length>250||destination.length>250)fail(422,'상·하차지를 시·군·구까지 입력하세요.');
 const key:string=process.env.KAKAO_REST_API_KEY?.trim()||fail(503,'카카오 REST API 키 설정을 확인하세요.');
 origin=normalized(origin);destination=normalized(destination);const id=JSON.stringify([origin,destination]),cached=results.get(id);
 if(cached&&Date.now()-cached.at<86400000)return cached.value;
 if(pending.has(id))return pending.get(id)!;
 const task=(async()=>{const [from,to]=await Promise.all([geocode(origin,key,fetcher),geocode(destination,key,fetcher)]);
 const url=new URL('https://apis-navi.kakaomobility.com/v1/directions');url.searchParams.set('origin',from.x+','+from.y);url.searchParams.set('destination',to.x+','+to.y);url.searchParams.set('priority','RECOMMEND');url.searchParams.set('summary','true');
 const route=(await json(url,key,fetcher)).routes?.[0],metres=route?.summary?.distance;
 if(route?.result_code!==0||!Number.isFinite(metres)||metres<0||metres>3000000)fail(422,'해당 상·하차지의 도로 경로를 찾지 못했습니다.');
 const value:RoadDistance={distanceKm:Math.round(metres/100)/10,originLabel:from.label,destinationLabel:to.label,source:'kakao-driving'};
 if(results.size>=500)results.delete(results.keys().next().value!);results.set(id,{at:Date.now(),value});return value;})();
 pending.set(id,task);try{return await task;}finally{pending.delete(id);}
}

export async function enrichDistances(rows:any[],existing:Array<{id:string;origin:string;destination:string}>){
 const before=new Map(existing.map(row=>[row.id,row])),output=rows.map(row=>({...row,changes:{...row.changes}}));
 let next=0;await Promise.all(Array.from({length:Math.min(4,output.length)},async()=>{while(next<output.length){const row=output[next++],old=before.get(row.id);if(old&&!('origin' in row.changes)&&!('destination' in row.changes))continue;
 const origin=row.changes.origin??old?.origin,destination=row.changes.destination??old?.destination;
 if(old&&origin===old.origin&&destination===old.destination)continue;
 try{row.changes.distanceKm=(await roadDistance(origin,destination)).distanceKm;}catch{row.changes.distanceKm=null;}
 }}));return output;
}

const warming=new Map<string,number>();let warmingCount=0;
export function withDistances<T extends {origin:string;destination:string;distanceKm?:number|null}>(orders:T[]):T[]{
 return orders.map(row=>{
   const key=JSON.stringify([normalized(row.origin),normalized(row.destination)]),cached=results.get(key);
   if(row.distanceKm!=null)return row;
   if(cached&&Date.now()-cached.at<86400000)return {...row,distanceKm:cached.value.distanceKm};
   if(process.env.KAKAO_REST_API_KEY&&warmingCount<4&&Date.now()-(warming.get(key)||0)>60000){warming.set(key,Date.now());warmingCount++;void roadDistance(row.origin,row.destination).catch(()=>{}).finally(()=>warmingCount--);}
   return row;
 });
}
