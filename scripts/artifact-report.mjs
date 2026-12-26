// Local release diagnostics. Never rewrite a trusted manifest from the files being checked.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { PointerRegistry } from '../src/pointers/registry.js';
import { BRAND_SIGNATURE_FONTS, DEFAULT_BRAND_SIGNATURE_FONT, DEFAULT_TAKEOVER_MOTION } from '../src/themes.js';
import { bundledHelperVersion } from '../src/cua-helper-stage.js';

const read = file => readFileSync(new URL('../' + file, import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const skill = read('kernel/cua/assets/computer-use.md').toString();
const { maxPerAgent, maxTotal } = new PointerRegistry();
assert(skill.includes(`Up to ${maxPerAgent} pointers per agent, ${maxTotal} color slots total`), 'skill pointer limits drifted');
function platforms(root, prefix) {
  const dirs = readdirSync(new URL('../' + root, import.meta.url), {withFileTypes:true})
    .filter(d => d.isDirectory() && d.name.startsWith(prefix)).map(d => d.name);
  assert(dirs.length, 'No packaged platforms under ' + root);
  return dirs;
}
const build = read('worker/silk-animator-source/BUILD.md').toString();
const revision = [...build.matchAll(/^## Private visual revision `([^`]+)`/gm)].at(-1)?.[1];
const animators = 'worker/bin/silk-animator/';
for (const platform of platforms(animators, 'win32-')) {
  const base = animators + platform + '/';
  const silk = JSON.parse(read(base + 'yuping-silk-animator.json'));
  assert.equal(sha(read(base + silk.exe)), silk.exeSha256);
  assert.equal(silk.version, revision, 'visual revision differs from build notes');
}
const fixture = read('worker/silk-animator-source/fixture-result.txt').toString();
const passed = fixture.match(/^PASS /gm)?.length;
assert(passed && !/^FAIL/m.test(fixture));
assert.equal(Number(fixture.match(/^PASS_TOTAL=(\d+)\s*$/m)?.[1]), passed);
const native = 'kernel/cua-windows/native/bin/';
for (const platform of platforms(native, 'win-')) {
  const version = bundledHelperVersion(platform.slice('win-'.length));
  assert(version);
  assert.equal(version, JSON.parse(read(native + platform + '/cua-helper.json')).version);
  console.log('CUA %s %s', platform, version);
}
console.log('Silk %s | recorded passes %d | pointers %d/%d', revision, passed, maxPerAgent, maxTotal);
console.log('Motion %s | signature %s | fonts %s', DEFAULT_TAKEOVER_MOTION, DEFAULT_BRAND_SIGNATURE_FONT, BRAND_SIGNATURE_FONTS.map(f => f.name).join(', '));
for (const file of ['pointerhost.cs', 'pointerhost.exe', 'popup.cs', 'popup.exe']) {
  const bytes = read('worker/bin/' + file);
  console.log('%s %d B SHA-256 %s', file, bytes.length, sha(bytes));
}
