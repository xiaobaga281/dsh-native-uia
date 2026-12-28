// Verify the exact shipped subset of the upstream helper before pinning its bytes.
// Run --write only when deliberately changing the bundled release; CI uses --check.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../kernel/cua-windows/native/bin/win-x64/', import.meta.url));
const dest = new URL('../src/cua-helper-win-x64.json', import.meta.url);
const metadata = 'cua-helper.json';
const upstream = JSON.parse(readFileSync(join(root, metadata), 'utf8'));
assert.equal(upstream.architecture, 'x64');
assert.equal(upstream.executable, 'dsh-cua-windows.exe');
const expected = Object.keys(upstream.files).filter(name =>
  name !== 'CuaProtocol.pdb' && (!/^[^/]+\/System\.CommandLine\.resources\.dll$/.test(name) || name.startsWith('zh-Hans/')));
function walk(prefix = '') {
  return readdirSync(join(root, prefix), { withFileTypes: true }).flatMap(ent => {
    const n = prefix ? prefix + '/' + ent.name : ent.name;
    if (ent.isDirectory()) return walk(n);
    assert(ent.isFile(), 'not a regular release file: ' + n);
    return n;
  });
}
const names = walk().sort();
assert.deepEqual(names, [...expected, metadata].sort(), 'vendored file list differs from declared subset');
const sha = b => createHash('sha256').update(b).digest('hex');
const files = {};
for (const name of names) {
  assert(lstatSync(join(root, name)).isFile());
  const data = readFileSync(join(root, name));
  files[name] = sha(data);
  if (name === metadata) continue;
  // Official config uses CRLF, but the repository expressly checks out text as LF.
  const upstreamHash = name === 'dsh-cua-windows.exe.config' && files[name] !== upstream.files[name]
    ? sha(data.toString('utf8').replace(/\r?\n/g, '\r\n')) : files[name];
  assert.equal(upstreamHash, upstream.files[name], 'upstream SHA-256 mismatch: ' + name);
}
assert.equal(files[upstream.executable], upstream.sha256);
const cast = JSON.parse(readFileSync(join(root, 'dsh-app-cast-helper.json'), 'utf8'));
assert.equal(cast.platform, 'win32-' + upstream.architecture);
assert.equal(files['dsh-app-cast-helper.exe'], cast.sha256, 'app-cast companion metadata mismatch');
const value = JSON.stringify({ schema: 1, arch: upstream.architecture, version: upstream.version, files }, null, 2) + '\n';
if (process.argv[2] === '--write') writeFileSync(dest, value, 'utf8');
else {
  assert(['--check', undefined].includes(process.argv[2]), 'use --check or --write');
  assert.equal(readFileSync(dest, 'utf8'), value, 'pin does not match the reviewed release');
}
console.log(names.length + ' packaged native files: ' + upstream.version + ' ' + upstream.architecture);
