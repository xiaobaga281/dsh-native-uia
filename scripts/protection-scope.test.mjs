import assert from 'node:assert/strict';
import { protectionScope, protectionFeed } from '../src/protection-scope.js';

const services = new Map(Object.entries({
  yupingEmbeddedProvider: true, yupingGuard() {}, yupingEnrich() {}, cuaEmergency: {abortAll() {}},
}));
const base = { lifecycle: {owner:'embedded',state:'active'}, readOnly:true, get:k=>services.get(k),
  gainToolsReady:true, multiPointer:true, popupEnabled:true, windows:true };
const covers = s => ['embeddedKernel','kernelReadOnly','kernelRiskGuard','emergencyStop','resultEnrichment'].map(k=>s[k]);
assert.deepEqual(covers(protectionScope(base)), Array(5).fill(true));
for (const owner of ['official','other','none','unknown',undefined]) {
  const c = protectionScope({...base,lifecycle:{owner,state:'active'}});
  assert.deepEqual(covers(c), Array(5).fill(false));
  assert(c.readOnlyRequested && c.virtualPointer && c.popup);
}
for (const state of ['waiting','mounting','disposing','failed','conflict']) {
  const c = protectionScope({...base,lifecycle:{owner:'embedded',state}});
  assert.deepEqual(covers(c), Array(5).fill(false));
}
assert.equal(protectionScope({...base,readOnly:false}).kernelReadOnly,false);
assert.equal(protectionScope({...base,multiPointer:false}).virtualPointer,false);
assert.equal(protectionScope({...base,popupEnabled:false}).popup,false);
assert.equal(protectionScope({...base,gainToolsReady:false}).popup,false);
assert.equal(protectionScope({...base,windows:false}).virtualPointer,false);
services.delete('cuaEmergency'); assert.equal(protectionScope(base).emergencyStop,false);
services.delete('yupingGuard'); assert(!protectionScope(base).kernelRiskGuard && !protectionScope(base).kernelReadOnly);
services.delete('yupingEnrich'); assert.equal(protectionScope(base).resultEnrichment,false);
services.delete('yupingEmbeddedProvider'); assert.equal(protectionScope(base).owner,'unknown');
let owner = 'embedded';
const feed = protectionFeed(()=>({owner}),{heartbeat:80,limit:1});
const first = await feed.watch(0);
const pending = feed.watch(first.revision);
await assert.rejects(feed.watch(first.revision),/上限/);
owner='official'; feed.notify();
assert.equal((await pending).capabilities.owner,'official');
const second = await feed.watch(0);
assert(second.revision > first.revision);
const ac = new AbortController();
const aborted = feed.watch(second.revision,[ac.signal]); ac.abort();
await assert.rejects(aborted,/关闭/);
owner='other'; const fallback = await feed.watch(second.revision);
assert.equal(fallback.capabilities.owner,'other');
const late = feed.watch(fallback.revision); feed.close(); await assert.rejects(late,/关闭/);
await assert.rejects(feed.watch(0),/关闭/);
console.log('PASS protection scope: hook-level ownership; independent gain switches; read-only/foreign/phase matrix; wake/abort/ceiling/close.');
