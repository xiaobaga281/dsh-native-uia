// Chromium layout control only. Direct DOM setting on an isolated fixture is not a plugin test.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp,readFile,rm,writeFile,stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { startFixture } from './fixture.mjs';
const exec=promisify(execFile),edge=process.env.EDGE_EXE||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const profile=await mkdtemp(join(tmpdir(),'dsh-uia-geometry-'));const fixture=await startFixture();const out=process.argv[2];try{
  const page=fixture.base+'/geometry-test/geometry';
  const {stdout,stderr}=await exec(edge,['--headless=new','--disable-gpu','--no-first-run','--disable-background-networking','--disable-extensions','--no-default-browser-check','--user-data-dir='+profile,'--dump-dom','--run-all-compositor-stages-before-draw','--virtual-time-budget=10000',page],{encoding:'utf8',maxBuffer:3e6,windowsHide:true,timeout:45000});
  const end=Date.now()+6000;while(!fixture.geometry('geometry-test')&&Date.now()<end)await new Promise(r=>setTimeout(r,100));
  const raw=JSON.stringify(fixture.geometry('geometry-test'))||stdout.match(/<pre id="report">([^<]+)<\/pre>/)?.[1];assert.ok(raw&&raw!=='pending','geometry fixture did not report; bytes='+stdout.length+' sample='+stdout.slice(0,220)+' stderr='+stderr.slice(0,240));
  const rows=JSON.parse(raw.replaceAll('&amp;','&').replaceAll('&quot;','"')), [flat,virtual]=rows;assert.equal(flat.before.clientHeight,flat.before.scrollHeight);assert.equal(flat.after.top,0);assert.equal(flat.before.first,flat.after.first);assert.ok(virtual.before.scrollHeight>virtual.before.clientHeight);assert.equal(virtual.after.top,10000);assert.match(virtual.after.first,/250/,JSON.stringify(rows));
  const historical=await readFile(new URL('../capability-gap/server.mjs',import.meta.url));
  const result={test:'fixture-only-layout-control',notPluginAcceptance:true,utc:new Date().toISOString(),edgeExecutableBytes:(await stat(edge)).size,originalFixtureSHA256:createHash('sha256').update(historical).digest('hex'),rows};const data=JSON.stringify(result,null,2)+'\n';if(out)await writeFile(out,data);process.stdout.write(data);
}finally{await fixture.stop();if(dirname(profile)===tmpdir()&&basename(profile).startsWith('dsh-uia-geometry-'))await rm(profile,{recursive:true,force:true,maxRetries:3,retryDelay:250}).catch(()=>{});}
