#!/usr/bin/env node
/**
 * Install / uninstall safety regression (0.10.2 "bundle-in-use" bug).
 *
 * Two independent layers are checked, both offline and without touching the
 * real DSH profile:
 *
 *   1. Check contribution IDs and the absence of overrides to the host's rows.
 *      The real RC.4 Include composition is checked in host-config-rc4.test.mjs.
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
// Portable structural gate. Whether a declared row starts is determined by
// Cordis dependency injection and verified separately against installed RC.4.
const rows = PATCH.split(/\r?\n/u).filter((line) => line.trim() && !line.trimStart().startsWith('#')).join('\n');
assert.match(rows, /^- insert:\s*$/m);
assert(!/^- id:/m.test(rows), 'bundle must not permanently override official host rows');
const parts = rows.split(/\n {4}- id: /).slice(1);
const entries = new Map(parts.map((part) => [part.split('\n', 1)[0].trim(), part]));
assert.equal(entries.size, parts.length, 'contribution IDs must be unique');
assert.deepEqual([...entries.keys()], ['native-uia']);
assert.match(entries.get('native-uia'), /name: 'dsh-native-uia'/);
assert.match(entries.get('native-uia'), /inject: \[cuaInputPreference\]/);
assert(!rows.includes("'@deepseek-ai/dsh-cua'"));
console.log('✅ 1. 仅御屏主行为启用必需项；官方配置不受覆盖，投屏附属服务由内核按需挂载。');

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
