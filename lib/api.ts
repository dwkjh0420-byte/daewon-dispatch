import {roadDistance,enrichDistances,withDistances} from './distance.ts';
import type { Command } from './types.ts';
const name='dw_session', refreshName='dw_refresh';
type Tokens={accessToken:string;refreshToken:string};
const fail=(status:number,message:string):never=>{throw Object.assign(new Error(message),{status})};
const throttles=new Map<string,{count:number,until:number}>();
export async function handlePortal(req:Request):Promise<Response>{
  const headers=new Headers({'Cache-Control':'no-store, private','Content-Type':'application/json; charset=utf-8','Vary':'Cookie','X-Content-Type-Options':'nosniff'});
  const result=(data:unknown,status=200)=>new Response(JSON.stringify(data),{status,headers});
  try{
    const mode=process.env.DISPATCH_MODE??(process.env.NODE_ENV==='production'?'supabase':'demo');
    if(!['demo','supabase'].includes(mode)||(mode==='demo'&&(process.env.VERCEL||process.env.NODE_ENV==='production')))fail(503,'운영 환경에는 Supabase 설정이 필요합니다.');
    const demo=mode==='demo',secure=!demo&&process.env.NODE_ENV==='production';
    const cookie=(key:string,v:string,age:number)=>headers.append('Set-Cookie',key+'='+encodeURIComponent(v)+'; HttpOnly; Path=/; SameSite=Lax; Max-Age='+age+(secure?'; Secure':''));
    const set=(t:Tokens)=>{cookie(name,t.accessToken,demo?43200:3600);if(t.refreshToken)cookie(refreshName,t.refreshToken,604800);};
    const cookies=Object.fromEntries((req.headers.get('cookie')||'').split(';').map(x=>x.trim().split('=')));
    let access=decodeURIComponent(cookies[name]||'');const refresh=decodeURIComponent(cookies[refreshName]||'');
    const action=new URL(req.url).searchParams.get('action')||'state';
    if(req.method==='GET'&&action==='config')return result({demo});
    if(req.method==='POST'){
      const origin=req.headers.get('origin');
      if(origin&&origin!==new URL(req.url).origin)fail(403,'다른 사이트에서의 변경 요청입니다.');
      if(!req.headers.get('content-type')?.startsWith('application/json'))fail(415,'JSON 요청이 필요합니다.');
    }
    const readJson=async()=>{const raw=await req.text();if(raw.length>1000000)fail(413,'한 번에 저장하는 행 수를 줄여주세요.');try{return JSON.parse(raw)}catch{fail(400,'잘못된 요청입니다.')}};
    const local=demo?await import('./demo.ts'):null, prod=demo?null:await import('./supabase-server.ts');
    if(req.method==='POST'&&action==='login'){
      const body=await readJson(); const loginId=String(body?.loginId??'').trim().toLowerCase(),pwd=body?.password;
      if(loginId.length>40||typeof pwd!=='string'||pwd.length>128||!pwd.length)fail(400,'로그인 정보를 확인하세요.');
      const key=loginId;const prior=throttles.get(key);if(prior&&prior.until>Date.now()&&prior.count>=12)fail(429,'잠시 후 다시 로그인하세요.');
      try{set(local?local.demoLogin(loginId,pwd):await prod!.productionLogin(loginId,pwd));throttles.delete(key);return result({ok:true});}
      catch(e){if(throttles.size>10000)for(const [k,v] of throttles)if(v.until<=Date.now())throttles.delete(k);
        throttles.set(key,prior&&prior.until>Date.now()?{...prior,count:prior.count+1}:{count:1,until:Date.now()+60000});throw e;}
    }
    if(req.method==='POST'&&action==='logout'){
      if(local)local.demoLogout(access);else if(access)await prod!.productionLogout(access).catch(()=>{});
      cookie(name,'',0);cookie(refreshName,'',0);return result({ok:true});
    }
    const renew=async()=>{if(!prod||!refresh) return fail(401,'로그인이 필요합니다.');const t=await prod.productionRefresh(refresh);access=t.accessToken;set(t);};
    let renewed=false;if(!access){await renew();renewed=true;}
    const execute=async()=>{
      if(req.method==='POST'&&action==='distance'){
        const who=local?local.demoRead(access).actor:await prod!.productionActor(access),body=await readJson();
        const limitKey='distance:'+who.id,prior=throttles.get(limitKey);if(prior&&prior.until>Date.now()&&prior.count>=30)fail(429,'거리 조회는 잠시 후 다시 시도하세요.');
        throttles.set(limitKey,{count:prior&&prior.until>Date.now()?prior.count+1:1,until:prior&&prior.until>Date.now()?prior.until:Date.now()+60000});
        return result(await roadDistance(body.origin,body.destination));
      }
      if(req.method==='GET'&&action==='state'){const state=local?local.demoRead(access):await prod!.productionRead(access);return result({...state,orders:withDistances(state.orders)});}
      // 12/17: 배차관리자 PC 알림 프로그램(notifier/)이 몇 초마다 읽는다.
      if(req.method==='GET'&&action==='alerts'){const after=new URL(req.url).searchParams.get('after');if(after&&after.length>80)fail(400,'알림 위치를 확인하세요.');return result(local?local.demoAlerts(access,after):await prod!.productionAlerts(access,after));}
      if(req.method==='GET'&&action==='realtime')return result(prod?await prod.productionRealtime(access):null);
      if(req.method==='POST'&&action==='save'){
        const cmd=await req.clone().json() as Command;
        if(!cmd||typeof cmd!=='object')fail(400,'잘못된 작업입니다.');
        if(cmd.type==='orders'){
          if(!Array.isArray(cmd.rows)||!cmd.rows.length||cmd.rows.length>200)fail(400,'한 번에 1~200행을 저장하세요.');
          if(cmd.rows.some(row=>!row||!row.changes||typeof row.changes!=='object'||'distanceKm' in row.changes))fail(400,'오더 입력값을 확인하세요.');
          const snapshot=local?local.demoRead(access):await prod!.productionRead(access);
          cmd.rows=await enrichDistances(cmd.rows,snapshot.orders);
        }
        const out=local?local.demoMutate(access,cmd):await prod!.productionMutate(access,cmd);
        return result({ok:true,...(out||{})});
      }
      return fail(404,'요청을 찾을 수 없습니다.');
    };
    if(req.method==='POST'&&action==='save'){if(Number(req.headers.get('content-length'))>1000000)fail(413,'요청이 너무 큽니다.');const body=await req.clone().text();if(body.length>1000000)fail(413,'요청이 너무 큽니다.');try{JSON.parse(body)}catch{fail(400,'잘못된 JSON 요청입니다.');}}
    try{return await execute()}catch(e){if(!renewed&&prod&&refresh&&(e as {status?:number}).status===401){await renew();return await execute()}throw e;}
  }catch(e){const err=e as {status?:number;message?:string};const status=err.status&&err.status>=400&&err.status<=599?err.status:500;return result({error:status<500?err.message:'서버 설정 또는 연결을 확인하세요.'},status);}
}
