import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createHelperPreparation, stageNativeTree, stageCuaHelper } from '../src/cua-helper-stage.js';

if (process.argv[2] === 'child') {
  console.log(await stageNativeTree(JSON.parse(process.argv[3])));
} else {
  await main();
}

function asyncStage(opts) {
  return new Promise((ok, bad) => {
    const p = spawn(process.execPath, [fileURLToPath(import.meta.url), 'child', JSON.stringify(opts)], { windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', b => { out += b; }); p.stderr.on('data', b => { err += b; });
    p.on('error', bad);
    p.on('close', code => code === 0 ? ok(out.trim()) : bad(new Error(err || 'child failed: ' + code)));
  });
}

async function main() {
  const home = mkdtempSync(join(resolve(tmpdir()), 'yuping-stage-test-'));
  const dataDir = join(home, 'data');
  const exeName = 'dsh-cua-windows.exe';
  const lib = 'lang/x.dll';
  const mtime = new Date('2020-01-01T00:00:00Z');
  const digest = b => createHash('sha256').update(b).digest('hex');
  function fixture(id, version, text) {
    const source = join(home, id), pin = join(home, id + '.json');
    mkdirSync(join(source, 'lang'), { recursive: true });
    const files = {};
    for (const [name, contents] of [[exeName, 'fake-exe'], [lib, text]]) {
      const path = join(source, name);
      writeFileSync(path, contents);
      utimesSync(path, mtime, mtime);
      files[name] = digest(contents);
    }
    writeFileSync(pin, JSON.stringify({ schema: 1, version, arch: 'x64', files }));
    return { source, pin, dataDir, arch: 'x64' };
  }
  try {
    const v1 = fixture('release-a', '0.3.0-rc.3', 'aaaaaaaa');
    const v2 = fixture('release-b', '0.3.0-rc.4', 'bbbbbbbb');
    const [p1, p2] = await Promise.all([stageNativeTree(v1), stageNativeTree(v2)]);
    assert.notEqual(p1, p2);
    assert.equal(await stageNativeTree(v1), p1, 'downgrade should use exact old generation without overwriting');
    assert.equal(readFileSync(join(dirname(p1), lib), 'utf8'), 'aaaaaaaa');
    assert.equal(readFileSync(join(dirname(p2), lib), 'utf8'), 'bbbbbbbb');
    console.log('OK versioned upgrade and downgrade with identical size/mtime');

    const v1patch = fixture('release-a-patch', '0.3.0-rc.3', 'cccccccc');
    assert.notEqual(await stageNativeTree(v1patch), p1, 'changed payload within the same version needs a new path');
    const library = join(dirname(p1), lib);
    assert.equal(await stageNativeTree(v1), p1);
    const before = statSync(library);
    writeFileSync(library, 'dddddddd'); utimesSync(library, before.atime, before.mtime);
    const repair = await stageNativeTree(v1);
    assert.notEqual(repair, p1);
    assert.equal(readFileSync(join(dirname(repair), lib), 'utf8'), 'aaaaaaaa');
    assert.equal(readFileSync(library, 'utf8'), 'dddddddd', 'must not change another instance’s open files');
    writeFileSync(join(dirname(repair), 'dsh-cua-windows.log'), 'ordinary runtime log');
    assert.equal(await stageNativeTree(v1), repair, 'regular helper diagnostics must not trigger a fresh deployment');
    writeFileSync(join(dirname(repair), 'extra.dll'), 'do not load');
    const repair2 = await stageNativeTree(v1);
    assert.notEqual(repair2, repair);
    assert(!existsSync(join(dirname(repair2), 'extra.dll')));
    console.log('OK same-version rebuild, same-size corruption, known log and unexpected DLL isolation');

    const srcDll = join(v1.source, lib);
    writeFileSync(srcDll, 'eeeeeeee'); utimesSync(srcDll, mtime, mtime);
    await assert.rejects(stageNativeTree(v1), /SHA-256 mismatch/);
    console.log('OK damaged source fails closed despite existing good generation');

    const racing = { ...v2, dataDir: join(home, 'racing') };
    const results = await Promise.all(Array.from({ length: 6 }, () => asyncStage(racing)));
    assert.equal(new Set(results).size, 1);
    const base = dirname(dirname(results[0]));
    assert.deepEqual(readdirSync(base), [basename(dirname(results[0]))], 'no visible partial output or scratch dirs');
    assert.equal(readFileSync(join(dirname(results[0]), lib), 'utf8'), 'bbbbbbbb');
    console.log('OK six independent cold-start processes converge on one complete generation');

    // Retired external options must not influence the official bundled preparation.
    // Use the independently staged, verified fixture generation, never the old supplied path.
    for (const helperPath of [undefined, join(v2.source, exeName), v2.source, 'relative.exe', join(home, 'missing.exe')]) {
      for (const allowUnverifiedHelper of [undefined, false, true, 'true']) {
        let stages = 0;
        const helper = createHelperPreparation({
          dataDir, helperPath, allowUnverifiedHelper, platform: 'win32',
          stage: async (dir) => { assert.equal(dir, dataDir); stages++; return repair2; },
        });
        assert.equal(await helper.prepare(), repair2, 'retired path must never become the launch target');
        assert.equal(stages, 1);
        assert.deepEqual(helper.snapshot(), { source: 'bundled', verification: 'verified' });
        assert.deepEqual(helper.snapshot('official'), { source: 'none', verification: 'not-applicable' });
      }
    }
    const brokenPin = createHelperPreparation({
      dataDir, helperPath: join(v2.source, exeName), allowUnverifiedHelper: true, platform: 'win32',
      stage: async () => { throw Object.assign(new Error('bad pin'), { code: 'CUA_HELPER_INTEGRITY' }); },
    });
    await assert.rejects(brokenPin.prepare(), { code: 'CUA_HELPER_INTEGRITY' });
    assert.equal(brokenPin.snapshot().source, 'bundled');
    assert.equal(brokenPin.snapshot().verification, 'rejected', 'no unverified fallback on pin failure');
    console.log('OK retired helper override options always use the bundled stage; damaged pin has no fallback');

    const large = fixture('big', '0.3.0-rc.3', Buffer.alloc(32 * 1024 * 1024, 21));
    const t0 = performance.now();
    let ticks = 0, recent = t0, largestGap = 0;
    const clock = setInterval(() => {
      const now = performance.now();
      largestGap = Math.max(largestGap, now - recent);
      recent = now;
      ++ticks;
    }, 1);
    try { await stageNativeTree(large); }
    finally { clearInterval(clock); }
    assert(ticks >= 1, 'event loop should run while the 32 MiB helper is copied and verified');
    console.log('OK asynchronous 32 MiB helper: elapsed ' + Math.round(performance.now() - t0) +
      'ms, ' + ticks + ' timer turns, max observed timer gap ' + Math.round(largestGap) + 'ms');

    const stopper = new AbortController();
    const abortDir = join(home, 'aborted-deployment');
    const aborting = stageNativeTree({ ...large, dataDir: abortDir, signal: stopper.signal });
    setImmediate(() => stopper.abort());
    await assert.rejects(aborting, { name: 'AbortError' });
    const abortedTree = join(abortDir, 'bin', 'cua-windows-x64');
    assert(!existsSync(abortedTree) || readdirSync(abortedTree).length === 0);
    const lateSignal = new AbortController();
    let finish;
    const late = createHelperPreparation({
      platform: 'win32', dataDir, stage: () => new Promise(resolve => { finish = resolve; }),
    });
    const lateResult = late.prepare({ signal: lateSignal.signal });
    lateSignal.abort();
    finish(p1);
    await assert.rejects(lateResult, { name: 'AbortError' });
    assert.equal(late.snapshot().verification, 'pending', 'cancelled attempt cannot report verified');
    console.log('OK cancellation prevents unpublished and late-success stages');

    if (process.platform === 'win32' && process.arch === 'x64') {
      const actualDir = join(home, 'actual');
      const helper = createHelperPreparation({ dataDir: actualDir });
      const exe = await helper.prepare();
      assert(exe.startsWith(resolve(actualDir) + sep), 'must launch from fresh staged path');
      assert(existsSync(join(dirname(exe), 'dsh-app-cast-helper.exe')), 'staged dir must include dsh-app-cast-helper.exe');
      assert.deepEqual(helper.snapshot(), { source: 'bundled', verification: 'verified' });
      const probe = spawnSync(exe, [], { cwd: dirname(exe), windowsHide: true, encoding: 'utf8', timeout: 12000 });
      if (probe.error) throw probe.error;
      assert.match(probe.stderr, /dsh Windows provider/i);
      assert.equal(await stageCuaHelper(actualDir), exe);
      const chineseDir = join(home, '中文数据');
      const unicode = await stageCuaHelper(chineseDir, { runtimeTemp: home });
      assert.match(unicode, /^[\x20-\x7e]+$/);
      assert(unicode.startsWith(join(home, 'yuping-native-')));
      assert(existsSync(join(dirname(unicode), 'dsh-app-cast-helper.exe')), 'ASCII staged dir must include dsh-app-cast-helper.exe');
      assert.equal(await stageCuaHelper(chineseDir, { runtimeTemp: home }), unicode);
      const asciiAlias = join(home, 'alias-for-localized-root');
      symlinkSync(chineseDir, asciiAlias, 'junction');
      assert.equal(await stageCuaHelper(asciiAlias, { runtimeTemp: home }), unicode,
        'resolve an ASCII junction to the same physically localized root and verified mirror');
      const localizedAlias = join(home, '中文路径');
      symlinkSync(actualDir, localizedAlias, 'junction');
      assert.equal(await stageCuaHelper(localizedAlias, { runtimeTemp: chineseDir }), exe,
        'resolve a localized junction directly to its physically ASCII verified root');
      await assert.rejects(stageCuaHelper(chineseDir, { runtimeTemp: chineseDir }), { code: 'CUA_HELPER_ASCII_PATH' });
      console.log('OK safe ASCII staging for localized dataDir and actual staged EXE no-provider diagnostic');
    }
  } finally {
    const p = resolve(home);
    assert.equal(dirname(p), resolve(tmpdir()));
    assert(basename(p).startsWith('yuping-stage-test-'));
    rmSync(p, { recursive: true, force: true });
  }
}
