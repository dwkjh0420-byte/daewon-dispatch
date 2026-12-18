
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { handlePortal } from '../lib/api.ts';
const root=dirname(dirname(fileURLToPath(import.meta.url)));
try{process.loadEnvFile(join(root,'.env.local'));}catch{}
process.env.DISPATCH_MODE='demo';
process.env.DEMO_DB_PATH ||= join(root,'.data','dispatch.sqlite');

const html='<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>대원물류 | 배차운영센터</title><link rel="icon" href="data:,"><link rel="preload" href="/fonts/PretendardVariable.woff2" as="font" type="font/woff2" crossorigin><link rel="stylesheet" href="/portal.css"><main id="portal"><p class="boot">대원물류 배차운영센터를 여는 중…</p></main><script type="module">import {mountPortal} from "/ui/portal.ts"; import {mountGrid} from "/ui/offline-grid.ts"; mountPortal(document.querySelector("#portal"),mountGrid);</script><script>setTimeout(function(){var b=document.querySelector("#portal .boot");if(b)b.innerHTML="화면 파일을 불러오지 못했습니다.<br>예전에 켜 둔 데모 서버(검은 창)가 남아 있으면 <b>모두 닫고 Start-Demo를 다시 실행</b>한 뒤 새로고침(F5)하세요.";},8000);</script></html>';
const sources=new Set(['portal','view','grid-contract','offline-grid','quote','controls','pricing','sms','report'].map(k=>'/ui/'+k+'.ts'));
const files=new Map([['/portal.css','text/css'],['/workbook.js','text/javascript'],['/vendor/jszip.min.js','text/javascript'],['/vendor/xlsx.core.min.js','text/javascript'],['/templates/chadori-form.xls','application/vnd.ms-excel'],['/fonts/PretendardVariable.woff2','font/woff2']]);
export async function serveDemo(req){
 const url=new URL(req.url);
 if(url.pathname==='/api/portal')return handlePortal(req);
 if(req.method!=='GET')return new Response(null,{status:405});
 const response=(body,mime)=>new Response(body,{headers:{'Content-Type':mime.startsWith('font/')?mime:mime+'; charset=utf-8','Cache-Control':mime.startsWith('font/')?'public, max-age=31536000, immutable':'no-store','X-Content-Type-Options':'nosniff'}});
 if(url.pathname==='/')return response(html,'text/html');
 if(['/lib/export.ts','/lib/dispatch-rules.ts','/lib/report.ts','/lib/xls-template.ts','/lib/order-lock.ts'].includes(url.pathname))return response(stripTypeScriptTypes(await readFile(join(root,url.pathname.slice(1)),'utf8')),'text/javascript');
 if(sources.has(url.pathname))return response(stripTypeScriptTypes(await readFile(join(root,url.pathname.slice(1)),'utf8')),'text/javascript');
 if(files.has(url.pathname))return response(await readFile(join(root,'public',url.pathname.slice(1))),files.get(url.pathname));
 return new Response(null,{status:404});
}