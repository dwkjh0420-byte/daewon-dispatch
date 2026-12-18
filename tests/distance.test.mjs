import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {roadDistance} from '../lib/distance.ts';
process.env.KAKAO_REST_API_KEY='test-key-never-return-to-browser';
process.env.DISPATCH_MODE='demo';
process.env.DEMO_DB_PATH=join(mkdtempSync(join(tmpdir(),'dispatch-distance-')),'db.sqlite');
const {handlePortal}=await import('../lib/api.ts');
const calls=[];
const fake=async(url,options)=>{url=new URL(url);calls.push({url,options});if(url.hostname==='dapi.kakao.com'){if(url.searchParams.get('query').includes('오류'))return Response.json({documents:[]});return Response.json({documents:[{x:'127.01',y:'37.21',address_name:url.searchParams.get('query')+' 확인주소'}]});}return Response.json({routes:[{result_code:0,summary:{distance:10834}}]});};
test('Kakao geocoding and recommended road route use server-only authorization, caching and decimal km',async()=>{
 const row=await roadDistance('서울시 서버조회 출발','인천시 서버조회 도착',fake);assert.equal(row.distanceKm,10.8);assert.equal(calls.length,3);assert.ok(calls.every(c=>c.options.headers.Authorization==='KakaoAK test-key-never-return-to-browser'));assert.equal(calls.at(-1).url.searchParams.get('priority'),'RECOMMEND');
 assert.ok(!JSON.stringify(row).includes('test-key'));await roadDistance('서울시 서버조회 출발','인천시 서버조회 도착',fake);assert.equal(calls.length,3);
 await assert.rejects(roadDistance('오류상차지','오류하차지',fake),e=>e.status===422);
 await assert.rejects(roadDistance('서울시 경로없음 출발','인천시 경로없음 도착',async(url,opts)=>new URL(url).hostname==='dapi.kakao.com'?fake(url,opts):Response.json({routes:[{result_code:104}]})),e=>e.status===422);
});
test('authenticated distance preview and server-enriched order save persist values and reject client-forged km',async()=>{
 const original=globalThis.fetch;globalThis.fetch=fake;
 const req=(action,body,cookie='')=>handlePortal(new Request('http://localhost:4177/api/portal?action='+action,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json',Origin:'http://localhost:4177',Cookie:cookie},body:body===undefined?undefined:JSON.stringify(body)}));
 try{
  assert.equal((await req('distance',{origin:'서울시 API조회 출발',destination:'인천시 API조회 도착'})).status,401);
  const login=await req('login',{loginId:'hanbit',password:'Daewon!2026'}),cookie=login.headers.getSetCookie().map(v=>v.split(';')[0]).join(';');
  const preview=await req('distance',{origin:'서울시 API조회 출발',destination:'인천시 API조회 도착'},cookie);assert.equal(preview.status,200);assert.equal((await preview.json()).distanceKm,10.8);
  const id=randomUUID(),changes={pickupAt:'2026-12-04T13:00',origin:'서울시 API조회 출발',destination:'인천시 API조회 도착',tonnage:'5톤',cargo:'거리저장검증',notes:'',arrivalMode:'date',arrivalDate:'2026-12-07',arrivalTime:'16:00'};
  assert.equal((await req('save',{type:'orders',rows:[{id,version:0,changes:{...changes,distanceKm:999}}]},cookie)).status,400);
  assert.equal((await req('save',{type:'orders',rows:[{id,version:0,changes}]},cookie)).status,200);
  let state=await (await req('state',undefined,cookie)).json();assert.equal(state.orders.find(o=>o.id===id).distanceKm,10.8);assert.equal(state.orders.find(o=>o.id===id).arrivalDate,'2026-12-07');assert.ok(!JSON.stringify(state).includes('test-key'));
  assert.equal((await req('save',{type:'orders',rows:[{id,version:1,changes:{destination:'오류하차지'}}]},cookie)).status,200);
  state=await (await req('state',undefined,cookie)).json();assert.equal(state.orders.find(o=>o.id===id).pendingChange.changes.distanceKm,null);
 }finally{globalThis.fetch=original;}
});
