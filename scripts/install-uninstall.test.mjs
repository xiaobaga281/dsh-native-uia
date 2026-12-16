#!/usr/bin/env node
/**
 * Install / uninstall safety regression (0.10.2 "bundle-in-use" bug).
 *
 * Two independent layers are checked, both offline and without touching the
 * real DSH profile:
 *
 *   1. cordis.patch.yml composition, modelled with the same semantics DSH uses
 *      (bundle patches apply in profile order; later `disabled: true` overrides
 *      an earlier row; uninstalling simply removes this bundle's patch layer):
 *        - installed: shared modules have exactly one enabled row, owned by
 *          御屏's `native-uia-*` ids, while the host rows are disabled;
 *        - uninstalled: all `native-uia-*` rows disappear, host rows recover,
 *          and no remaining row matches a御屏 contribution by `id + name`.
 *      DSH's plugin manager refuses removal with `bundle-in-use` exactly when
 *      a still-active entry has the same id *and* name as one of the bundle's
 *      inserted rows. The distinct ids above are what prevents that.
 *
 *   2. scripts/install.mjs profile round-trip on a throw-away manifest:
 *      status -> install -> install(no-op) -> status -> remove -> status ->
 *      install again. Only `dsh.profile.bundles` and `dependencies` may change,
 *      every mutation leaves a backup, and unrelated entries are preserved.
 *
 * Run: node scripts/install-uninstall.test.mjs
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const PATCH = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8');
const unquote = (s) => s.trim().replace(/^['"]|['"]$/g, '');

// ---------------------------------------------------------------------------
// 1. Parse cordis.patch.yml (only the small, fixed subset used by this repo).
// ---------------------------------------------------------------------------
const overrides = [];
const inserts = [];
let inInsert = false;
let cur = null;
for (const raw of PATCH.split(/\r?\n/)) {
  if (/^- insert:\s*$/.test(raw)) { inInsert = true; cur = null; continue; }
  if (!inInsert) {
    const m = /^- id:\s*(\S+)\s*$/.exec(raw);
    if (m) { cur = { id: unquote(m[1]) }; overrides.push(cur); continue; }
    if (cur) {
      const nm = /^  name:\s*(.+?)\s*$/.exec(raw);
      const dm = /^  disabled:\s*(true|false)\s*$/.exec(raw);
      if (nm) cur.name = unquote(nm[1]);
      if (dm) cur.disabled = dm[1] === 'true';
    }
    continue;
  }
  const im = /^    - id:\s*(\S+)\s*$/.exec(raw);
  if (im) { cur = { id: unquote(im[1]) }; inserts.push(cur); continue; }
  if (cur) {
    const nm = /^      name:\s*(.+?)\s*$/.exec(raw);
    const inj = /^      inject:\s*(.+?)\s*$/.exec(raw);
    if (nm) cur.name = unquote(nm[1]);
    if (inj) cur.inject = inj[1].trim();
  }
}

const hostShared = [
  ['frame-forwarding', '@deepseek-ai/dsh-frame-forwarding'],
  ['app-cast', '@deepseek-ai/dsh-app-cast'],
  ['cua-animations', '@deepseek-ai/dsh-cua-animations'],
];
const hostIds = new Set([...hostShared.map(([id]) => id), 'ui-cua']);
const contributionIds = inserts.map((row) => row.id);
const contributionNames = inserts.map((row) => row.name);

assert.equal(inserts.length, 4, 'expected 4 inserted rows (native-uia + 3 shared modules)');
assert.equal(new Set(contributionIds).size, contributionIds.length, 'inserted row ids must be unique');
assert.ok(contributionIds.every((id) => id === 'native-uia' || id.startsWith('native-uia-')),
  `every inserted row id must be owned by御屏 (native-uia*): ${contributionIds.join(', ')}`);
assert.ok(inserts.every((row) => !hostIds.has(row.id)),
  'an inserted row must never reuse a host row id (would make DSH uninstall see bundle-in-use)');
assert.ok(inserts.some((row) => row.id === 'native-uia' && row.name === 'dsh-native-uia'),
  'native-uia row must still point at dsh-native-uia');
for (const [hostId, moduleName] of hostShared) {
  const row = inserts.find((r) => r.id === `native-uia-${hostId}`);
  assert(row, `missing owned row native-uia-${hostId}`);
  assert.equal(row.name, moduleName, `native-uia-${hostId} must mount ${moduleName}`);
  const ov = overrides.find((o) => o.id === hostId);
  assert(ov, `missing disabled override for host row ${hostId}`);
  assert.equal(ov.disabled, true, `host row ${hostId} must be disabled while御屏 is installed`);
  assert.equal(ov.name, moduleName, `override for ${hostId} must keep the host module name`);
}
assert(!overrides.some((o) => o.id === 'ui-cua'), 'ui-cua belongs to the host and must not be overridden');
assert(!inserts.some((r) => r.name === '@deepseek-ai/dsh-cua' || r.id === 'ui-cua'),
  'ui-cua must never be inserted again (official CUA is mutually exclusive)');
assert.equal(inserts.filter((r) => r.name === '@deepseek-ai/dsh-frame-forwarding').length, 1);
assert.equal(inserts.filter((r) => r.name === '@deepseek-ai/dsh-app-cast').length, 1);
assert.equal(inserts.filter((r) => r.name === '@deepseek-ai/dsh-cua-animations').length, 1);

// Minimal model of DSH's patch application for the rows that matter.
function compose(baseRows, patchRows) {
  const rows = baseRows.map((row) => ({ ...row }));
  for (const p of patchRows) {
    if (p.insert) { rows.push(...p.insert.map((row) => ({ ...row }))); continue; }
    const target = rows.find((row) => row.id === p.id);
    if (!target) continue;
    if (p.name && p.name !== target.name) continue;
    if (p.disabled !== undefined) target.disabled = p.disabled;
  }
  return rows;
}
function flatten(rows) {
  return rows.flatMap((row) => [row, ...(Array.isArray(row.config) ? flatten(row.config) : [])]);
}

const hostBase = flatten([
  { id: 'ui-cua', name: '@deepseek-ai/dsh-cua' },
  {
    id: 'cua-runtime', name: '@deepseek-ai/dsh-cua/runtime-group', group: true,
    config: hostShared.map(([id, name]) => ({ id, name })),
  },
]);
const ourPatch = [
  ...overrides.map((row) => ({ ...row })),
  { insert: inserts.map((row) => ({ ...row })) },
];

// installed composition
const installed = compose(hostBase, ourPatch);
for (const [hostId] of hostShared) {
  const hostRow = installed.find((row) => row.id === hostId);
  assert.equal(hostRow.disabled, true, `host row ${hostId} must be disabled while installed`);
  const active = installed.filter((row) => row.name === hostRow.name && !row.disabled);
  assert.equal(active.length, 1, `installed: exactly one active ${hostRow.name} instance`);
  assert.equal(active[0].id, `native-uia-${hostId}`, 'the active instance must be御屏\'s own row');
}
assert.equal(installed.filter((row) => row.name === '@deepseek-ai/dsh-cua' && !row.disabled).length, 1,
  'ui-cua is provided by the host exactly once');
assert.equal(new Set(installed.map((row) => row.id)).size, installed.length, 'installed row ids are unique');

// simulate uninstall: the bundle layer is gone (DSH removes the name from dsh.profile.bundles)
const afterRemove = compose(hostBase, []);
for (const [hostId] of hostShared) {
  const row = afterRemove.find((r) => r.id === hostId);
  assert.ok(row, `host row ${hostId} must still be declared by the host after uninstall`);
  assert.ok(!row.disabled, `host row ${hostId} must be active again after御屏 uninstall`);
}
assert.equal(afterRemove.filter((r) => r.id.startsWith('native-uia')).length, 0,
  'no御屏 row may remain in the composition after uninstall');
// This is the exact condition DSH plugin-manager removeBundle() uses: after disabling and
// reloading, an active entry matching one of the bundle's inserted rows by *both* id and name
// throws bundle-in-use.
const us = new Map(inserts.map((row) => [row.id, row.name]));
const collisions = afterRemove.filter((row) => !row.disabled && us.get(row.id) === row.name);
assert.equal(collisions.length, 0,
  `uninstall would throw bundle-in-use for: ${collisions.map((row) => `${row.id}=${row.name}`).join(', ')}`);
for (const row of inserts) {
  assert(!hostIds.has(row.id), `inserted row id ${row.id} must not equal a host row id`);
}
console.log('✅ 1. cordis.patch.yml：安装时共享模块只有一个御屏自有实例、宿主行被禁用；卸载后御屏行全部消失、宿主行恢复、无 id+name 冲突（不会 bundle-in-use）');

// ---------------------------------------------------------------------------
// 2. scripts/install.mjs round-trip on a throw-away profile.
// ---------------------------------------------------------------------------
const tmp = mkdtempSync(join(tmpdir(), 'yp-install-test-'));
try {
  const manifestPath = join(tmp, 'package.json');
  const original = {
    name: 'yp-install-test-profile',
    private: true,
    dependencies: {
      'dsh-native-uia-ui': 'link:somewhere-legacy',
      'some-other-plugin': '^1.2.3',
    },
    dsh: { profile: { bundles: ['some-other-bundle', 'dsh-native-uia-ui'] } },
    custom: { keep: true },
  };
  writeFileSync(manifestPath, JSON.stringify(original, null, 2) + '\n', 'utf8');
  const run = (mode) => spawnSync(process.execPath, [join(HERE, 'install.mjs'), mode], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, DSH_PROFILE: tmp }, timeout: 30000,
  });
  const read = () => JSON.parse(readFileSync(manifestPath, 'utf8'));
  const backups = () => readdirSync(tmp).filter((name) => name.startsWith('package.json.bak-')).length;
  const linkSpec = `link:${ROOT}`;

  assert.notEqual(run('status').status, 0, 'fresh profile without御屏 must report status=missing');
  let r = run('install');
  assert.equal(r.status, 0, `install failed: ${r.stdout}\n${r.stderr}`);
  let m = read();
  assert.deepEqual(m.dsh.profile.bundles, ['some-other-bundle', 'dsh-native-uia'],
    'install must append dsh-native-uia and drop the retired dsh-native-uia-ui bundle entry');
  assert.equal(m.dependencies['dsh-native-uia'], linkSpec, 'install must register link:<plugin dir>');
  assert.equal(m.dependencies['some-other-plugin'], '^1.2.3', 'unrelated dependencies must be preserved');
  assert.deepEqual(m.custom, { keep: true }, 'unrelated manifest fields must be preserved');
  assert.equal(backups(), 1, 'first install must leave a backup');
  assert.equal(run('status').status, 0, 'status must pass after install');

  r = run('install');
  assert.equal(r.status, 0);
  assert.equal(backups(), 1, 're-installing an already registered profile must not rewrite/backup');
  m = read();
  assert.equal(m.dsh.profile.bundles.filter((b) => b === 'dsh-native-uia').length, 1, 'no duplicate bundle entry');

  r = run('remove');
  assert.equal(r.status, 0, `remove failed: ${r.stdout}\n${r.stderr}`);
  m = read();
  assert(!m.dsh.profile.bundles.includes('dsh-native-uia'), 'remove must drop the bundle entry');
  assert(!m.dsh.profile.bundles.includes('dsh-native-uia-ui'), 'remove must also drop the retired bundle entry');
  assert(!('dsh-native-uia' in m.dependencies), 'remove must drop the dependency');
  assert(!('dsh-native-uia-ui' in m.dependencies), 'remove must drop the retired dependency');
  assert.deepEqual(m.dsh.profile.bundles, ['some-other-bundle'], 'other bundles must be preserved');
  assert.equal(m.dependencies['some-other-plugin'], '^1.2.3', 'other dependencies must be preserved');
  assert.deepEqual(m.custom, { keep: true }, 'unrelated fields must be preserved');
  assert.equal(backups(), 2, 'remove must leave a backup');
  assert.notEqual(run('status').status, 0, 'status must report missing after remove');

  r = run('install');
  assert.equal(r.status, 0, 're-install after remove must succeed');
  m = read();
  assert.deepEqual(m.dsh.profile.bundles, ['some-other-bundle', 'dsh-native-uia']);
  assert.equal(m.dependencies['dsh-native-uia'], linkSpec);
  assert.equal(backups(), 3);
  assert.equal(run('status').status, 0);

  // A profile whose manifest is not valid JSON must be refused untouched.
  const badDir = join(tmp, 'bad');
  spawnSync(process.execPath, ['-e', `require('fs').mkdirSync(${JSON.stringify(badDir)},{recursive:true})`]);
  const badManifest = join(badDir, 'package.json');
  writeFileSync(badManifest, '{ not json', 'utf8');
  const badRun = spawnSync(process.execPath, [join(HERE, 'install.mjs'), 'install'], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, DSH_PROFILE: badDir }, timeout: 30000,
  });
  assert.notEqual(badRun.status, 0, 'invalid manifest JSON must fail');
  assert.equal(readFileSync(badManifest, 'utf8'), '{ not json', 'invalid manifest must not be rewritten');
  console.log('✅ 2. install.mjs：status → install（登记 bundle + link 依赖、清旧 dsh-native-uia-ui）→ 重复 install 不重写 → remove（只删御屏条目、保留其他插件、留备份）→ 再次 install 成功');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log('\n🎉 test:install 全部通过');
