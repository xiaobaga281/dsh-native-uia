// The native daemon is run only with inputs rejected before WGC creates a capture item.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') {
  console.log('SKIP Windows WGC ABI test on this platform.');
} else {
  const helper = fileURLToPath(new URL('../worker/bin/wgc.exe',import.meta.url));
  const lease = 'a'.repeat(32), generation = 'b'.repeat(32), hash = 'c'.repeat(16);
  const base = ['CAPV2','0','960','50','hash',lease,'','','',''];
  const malformed = (...edits) => {
    const copy = [...base];
    for (const [index,value] of edits) copy[index] = value;
    return copy.join('|');
  };
  const requests = [
    [malformed(), 'bad_arg'], // HWND zero: no desktop identity or capture consulted.
    [malformed([1,'1'],[4,'monitor']), 'bad_arg'],
    [malformed([1,'1'],[7,generation]), 'bad_arg'],
    [malformed([1,'1'],[7,generation],[8,String(Number.MAX_SAFE_INTEGER)]), 'bad_arg'],
    [malformed([1,'1'],[9,hash]), 'bad_arg'], // never mix a prior hash without its prior generation and sequence.
    [malformed([1,'1'],[6,Buffer.from('relative/executable.exe').toString('base64')]), 'unverified_identity'],
    [malformed([1,'1'],[6,'not a base64 encoded path']), 'unverified_identity'],
    ['CAPV2DROP|wrong-format', 'bad_arg'],
    ['CAPV2DROP|'+lease, null],
    ['CAP|0|960|50', 'window_not_found'],
    ['CAPHASH|0|960|50', 'window_not_found'],
  ];
  const tryBase = [...base]; tryBase[0]='CAPV2TRY';
  const attempt='d'.repeat(32);
  requests.push(
    [[...tryBase,attempt,''].join('|'),'bad_arg'], // invalid HWND rejected before looking for windows
    [[...tryBase,'bad',''].join('|'),'bad_arg'],
    [[...tryBase,attempt,'corrupt-resume'].join('|'),'bad_arg'],
    [[...tryBase.slice(0,6),Buffer.from('relative.exe').toString('base64'),'', '', '',attempt,'']
      .map((x,i)=>i===1?'1':x).join('|'),'unverified_identity'],
  );
  const p = spawnSync(helper, ['--daemon'], {
    windowsHide: true, input: requests.map(([command]) => command).join('\n')+'\nQUIT\n',
    timeout: 7000, encoding: 'utf8', env:{...process.env,DSH_NATIVE_UIA_WGC_SESSION:'warm'},
  });
  if (p.error) throw p.error;
  assert.equal(p.status,0,p.stderr);
  const replies = p.stdout.trim().split(/\r?\n/).map(s => JSON.parse(s.replace(/^\uFEFF/,'')));
  const ready=replies.shift();
  assert.equal(ready?.ready,true,'helper startup only; no GPU readiness assumed');
  assert.equal(ready?.capV2Try,true,'new native worker advertises non-blocking strict polling with warm leases');
  const oneShot=spawnSync(helper,['--daemon'], {windowsHide:true,input:'QUIT\n',encoding:'utf8',timeout:5000,
    env:{...process.env,DSH_NATIVE_UIA_WGC_SESSION:'oneshot'}});
  assert.equal(oneShot.status,0,oneShot.stderr);
  assert.equal(JSON.parse(oneShot.stdout.trim().replace(/^\uFEFF/, '')).capV2Try,false,'oneshot keeps the old strict protocol');
  assert.equal(replies.length, requests.length);
  replies.forEach((reply,index) => {
    const code = requests[index][1];
    if (code === null) assert.deepEqual(reply,{ok:true,dropped:false});
    else {
      assert.equal(reply.ok,false);
      assert.equal(reply.code,code);
    }
    assert.notEqual(reply.fresh,true);
    assert.equal(Object.hasOwn(reply,'pngBase64'),false);
  });
  console.log('PASS native WGC ABI: bad IDs/sequence/path rejected, exact lease drop and legacy commands remain available; no native frame or desktop window used.');
}
