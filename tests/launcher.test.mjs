import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {join} from 'node:path';

test('launcher opens its own address only after listening, including occupied ports',()=>{
 const events=new Map(),listens=[],opened=[];
 const server={on:(event,fn)=>events.set(event,fn),listen:(port,host)=>listens.push({port,host})};
 const source=readFileSync(new URL('../scripts/demo.mjs',import.meta.url),'utf8').replace(/^import .*;\r?\n/gm,'');
 runInNewContext(source,{createServer:()=>server,serveDemo:()=>{},join,URL,Buffer,Request,console:{log(){},error(){}},process:{env:{PORT:'4188',SystemRoot:'C:\\Windows'},argv:['node','demo.mjs','--open']},execFile:(file,args,opts)=>opened.push({file,args,opts})});
 assert.equal(listens[0].port,4188);assert.equal(opened.length,0);
 events.get('error')({code:'EADDRINUSE'});
 assert.equal(listens[1].port,4189);assert.equal(opened.length,0);
 events.get('listening')();assert.equal(opened.length,1);
 assert.match(opened[0].args.at(-1),/127\.0\.0\.1:4189\/\?build=20261201-inline/);
 assert.equal(opened[0].opts.windowsHide,true);
});
