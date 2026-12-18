import {createServer} from 'node:http';
import {serveDemo} from './demo-app.mjs';
import {execFile} from 'node:child_process';
import {join} from 'node:path';
let port=Number(process.env.PORT||4188);
const firstPort=port,address='127.0.0.1';
const site=()=> 'http://'+address+':'+port;
const server=createServer(async(req,res)=>{
 try{
   if(req.headers.host!==new URL(site()).host&&req.headers.host!=='localhost:'+port){res.writeHead(403).end();return}
   let length=0;const chunks=[];for await(const chunk of req){length+=chunk.length;if(length>1000000){res.writeHead(413).end();return}chunks.push(chunk);}
   const response=await serveDemo(new Request(new URL(req.url,'http://'+req.headers.host),{method:req.method,headers:req.headers,body:chunks.length?Buffer.concat(chunks):undefined}));
   for(const [k,v] of response.headers)if(k!=='set-cookie')res.setHeader(k,v);
   const cookies=response.headers.getSetCookie();if(cookies.length)res.setHeader('Set-Cookie',cookies);
   res.writeHead(response.status);res.end(Buffer.from(await response.arrayBuffer()));
 }catch(err){console.error('Demo request failed:',err.message);res.writeHead(500).end();}
});
server.on('error',e=>{
 if(e.code==='EADDRINUSE'&&port<firstPort+20){if(port===firstPort)console.log('[안내] '+port+' 포트에 이미 켜진 데모 서버가 있습니다. 예전 검은 창이 남아 있으면 닫고 다시 실행하세요(예전 창은 업데이트 전 프로그램이라 화면이 멈출 수 있음).');port++;server.listen(port,address);return;}
 console.error(e.message);process.exitCode=1;
});
server.on('listening',()=>{
 console.log('Daewon demo 2026-12-01 / OneDrive project: '+site());
 if(process.argv.includes('--open')){
   const powershell=join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
   execFile(powershell,['-NoProfile','-WindowStyle','Hidden','-Command',"Start-Process '"+site()+"/?build=20261201-inline'"],{windowsHide:true},err=>{if(err)console.error('Open this address in your browser: '+site());});
 }
});
server.listen(port,address);
