import { createHash } from 'node:crypto';
import { constants, createReadStream, readFileSync } from 'node:fs';
import { access, copyFile, lstat, mkdir, mkdtemp, readFile, realpath, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const executable = 'dsh-cua-windows.exe';
const runtimeLog = 'dsh-cua-windows.log';
const shipped = fileURLToPath(new URL('../kernel/cua-windows/native/bin/', import.meta.url));
const checksum = (data) => createHash('sha256').update(data).digest('hex');
const mismatch = (why) => Object.assign(new Error('Native helper integrity: ' + why), { code: 'CUA_HELPER_INTEGRITY' });
const ascii = (path) => /^[\x20-\x7e]+$/.test(path);
const sourceCache = new Map();

async function directory(path) {
  if (!(await lstat(path)).isDirectory()) throw mismatch('not a regular directory: ' + path);
}

async function inventory(root, { signal, allowRuntimeLog }) {
  signal?.throwIfAborted();
  await directory(root);
  const files = [];
  async function descend(prefix) {
    for (const item of await readdir(join(root, prefix), { withFileTypes: true })) {
      signal?.throwIfAborted();
      const name = prefix ? prefix + '/' + item.name : item.name;
      // The bundled helper itself may put this non-loadable diagnostic beside its EXE.
      if (allowRuntimeLog && name === runtimeLog && item.isFile()) continue;
      if (item.isFile()) files.push(name);
      else if (item.isDirectory() && !item.isSymbolicLink()) await descend(name);
      else throw mismatch('unexpected link or non-file: ' + name);
    }
  }
  await descend('');
  return files.sort();
}

function stamp(stat) {
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join('/');
}

async function verifyTree(root, hashes, { signal, allowRuntimeLog = false, cachePackage = false } = {}) {
  const actual = await inventory(root, { signal, allowRuntimeLog });
  const expected = Object.keys(hashes).sort();
  if (actual.length !== expected.length || actual.some((s, i) => s !== expected[i])) {
    throw mismatch('missing/unexpected file in ' + root);
  }
  for (const name of expected) {
    signal?.throwIfAborted();
    const path = join(root, name);
    const stat = await lstat(path, { bigint: true });
    if (!stat.isFile()) throw mismatch('not a regular file: ' + name);
    const fingerprint = hashes[name] + '/' + stamp(stat);
    // Only immutable package files use metadata caching; hash every staged payload before reuse.
    if (cachePackage && sourceCache.get(path) === fingerprint) continue;
    const hash = createHash('sha256');
    // Async reads and bounded chunks keep the DSH event loop responsive on large dependencies.
    for await (const chunk of createReadStream(path, { signal, highWaterMark: 64 * 1024 })) hash.update(chunk);
    if (hash.digest('hex') !== hashes[name]) throw mismatch('SHA-256 mismatch: ' + path);
    if (stamp(await lstat(path, { bigint: true })) !== stamp(stat)) throw mismatch('file changed during check: ' + path);
    if (cachePackage) {
      if (sourceCache.size >= 512) sourceCache.delete(sourceCache.keys().next().value);
      sourceCache.set(path, fingerprint);
    }
  }
  signal?.throwIfAborted();
}

async function readPin(pinPath, arch, signal) {
  const manifest = JSON.parse(await readFile(pinPath, { encoding: 'utf8', signal }));
  const { version, files } = manifest;
  if (manifest.schema !== 1 || manifest.arch !== arch || typeof version !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,63}$/i.test(version)
      || !files || typeof files !== 'object' || Array.isArray(files) || !Object.hasOwn(files, executable)) {
    throw mismatch('invalid release manifest');
  }
  const keys = Object.keys(files).sort();
  const folded = new Set();
  for (const path of keys) {
    if (!/^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/i.test(path)
        || path.split('/').some(p => p.endsWith('.') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[.]|$)/i.test(p))
        || folded.has(path.toLowerCase()) || !/^[a-f0-9]{64}$/.test(files[path])) {
      throw mismatch('invalid manifest file: ' + path);
    }
    folded.add(path.toLowerCase());
  }
  const digest = checksum(JSON.stringify([arch, version, keys.map(k => [k, files[k]])]));
  return { files, tag: version + '-' + digest };
}

async function existing(path) {
  try { return await lstat(path); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

const retryDest = (error) => error.code === 'CUA_HELPER_INTEGRITY' || error.code === 'ENOENT';

// The plugin owns only freshly-created temporary directories. A previous generation can
// remain mapped into another process: never overwrite, rename, or remove it.
export async function stageNativeTree({ source, pin, dataDir, arch, signal }) {
  signal?.throwIfAborted();
  if (!/^[a-z0-9]+$/i.test(arch)) throw mismatch('invalid architecture');
  const { files, tag } = await readPin(pin, arch, signal);
  await verifyTree(source, files, { signal, cachePackage: true });
  const bin = resolve(dataDir, 'bin');
  const base = join(bin, 'cua-windows-' + arch);
  await mkdir(bin, { recursive: true });
  await directory(bin);
  await mkdir(base, { recursive: true });
  await directory(base);
  for (let i = 0; i < 16; i++) {
    signal?.throwIfAborted();
    const dest = join(base, i ? tag + '-repair-' + i : tag);
    if (await existing(dest)) {
      try { await verifyTree(dest, files, { signal, allowRuntimeLog: true }); return join(dest, executable); }
      catch (e) { if (retryDest(e)) continue; throw e; }
    }
    const tmp = await mkdtemp(join(base, '.cua-stage-'));
    const cleanup = async () => {
      const path = resolve(tmp);
      if (dirname(path) !== base || !basename(path).startsWith('.cua-stage-')) throw mismatch('unexpected staging path');
      await rm(path, { recursive: true, force: true });
    };
    try {
      for (const name of Object.keys(files)) {
        signal?.throwIfAborted();
        const dst = join(tmp, name);
        await mkdir(dirname(dst), { recursive: true });
        await copyFile(join(source, name), dst, constants.COPYFILE_EXCL);
      }
      await verifyTree(tmp, files, { signal });
      signal?.throwIfAborted();
      try {
        await rename(tmp, dest);
      } catch (e) {
        // Windows and POSIX report different errors for a concurrent directory publish.
        if (!(await existing(dest))) throw e;
        try { await verifyTree(dest, files, { signal, allowRuntimeLog: true }); }
        catch (verifyError) { if (retryDest(verifyError)) continue; throw verifyError; }
      }
      signal?.throwIfAborted();
      return join(dest, executable);
    } finally { await cleanup(); }
  }
  throw mismatch('too many damaged generations in ' + base);
}

/** Current-user private ASCII candidates; explicit runtimeTemp is tried alone. */
export function asciiStageCandidates({ runtimeTemp } = {}) {
  return runtimeTemp !== undefined
    ? [runtimeTemp]
    : [tmpdir(), process.env.LOCALAPPDATA, process.env.APPDATA].filter(Boolean);
}

/** Resolve existing private ASCII directories once for both staging and diagnostics. */
export async function asciiStageBases({ runtimeTemp, signal } = {}) {
  const bases = [];
  for (const candidate of asciiStageCandidates({ runtimeTemp })) {
    signal?.throwIfAborted();
    try {
      const temp = await realpath(candidate);
      if (ascii(temp) && (await lstat(temp)).isDirectory()) bases.push(temp);
    } catch { /* try next private candidate */ }
  }
  return bases;
}

/** Non-mutating diagnostic mirror of asciiStageRoot, shared by doctor.js. */
export async function probeAsciiStageRoot(dataDir, { runtimeTemp } = {}) {
  if (typeof dataDir !== 'string' || dataDir.trim() === '') {
    return { ok: false, reason: 'dataDir 未配置' };
  }
  let physical;
  try {
    physical = await realpath(dataDir);
    const st = await lstat(physical);
    if (!st.isDirectory()) return { ok: false, reason: 'dataDir 不是目录' };
    if (ascii(physical)) {
      try {
        await access(physical, constants.W_OK);
        return { ok: true, root: physical, dataDir: true };
      } catch {
        return { ok: false, reason: 'dataDir 是 ASCII 路径但不可写' };
      }
    }
  } catch {
    const configured = resolve(dataDir);
    if (ascii(configured)) {
      try {
        const parent = dirname(configured);
        if (!(await lstat(parent)).isDirectory()) return { ok: false, reason: 'dataDir 父路径不是目录' };
        await access(parent, constants.W_OK);
        return { ok: true, root: configured, dataDir: true, pending: true };
      } catch {
        return { ok: false, reason: 'dataDir 尚不存在且父目录不可写' };
      }
    }
    physical = configured;
  }
  for (const base of await asciiStageBases({ runtimeTemp })) {
    try { await access(base, constants.W_OK); } catch { continue; }
    const root = join(base, 'yuping-native-' + checksum(physical));
    try {
      const st = await lstat(root);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      await access(root, constants.W_OK);
    } catch (error) {
      if (error?.code !== 'ENOENT') continue;
    }
    return { ok: true, root, base };
  }
  return {
    ok: false,
    reason: runtimeTemp !== undefined
      ? '指定 runtimeTemp 不可用（需为可写 ASCII 目录）'
      : '未找到当前用户可写的 ASCII 暂存目录（TEMP/LOCALAPPDATA/APPDATA）',
  };
}

async function asciiStageRoot(dataDir, { signal, runtimeTemp } = {}) {
  signal?.throwIfAborted();
  await mkdir(dataDir, { recursive: true });
  const physical = await realpath(dataDir);
  if (ascii(physical)) {
    await access(physical, constants.W_OK);
    return physical;
  }
  // The vendored Windows helper otherwise copies to its own loose ASCII mirror, bypassing
  // this verification. Use only current-user private ASCII temp roots scoped to dataDir.
  for (const base of await asciiStageBases({ runtimeTemp, signal })) {
    signal?.throwIfAborted();
    try {
      const root = join(base, 'yuping-native-' + checksum(physical));
      await mkdir(root, { recursive: true });
      await directory(root);
      await access(root, constants.W_OK);
      signal?.throwIfAborted();
      return root;
    } catch {
      signal?.throwIfAborted();
      // Candidate exists but cannot host the verified root; keep trying later private candidates.
    }
  }
  throw Object.assign(new Error('No usable ASCII staging path'), { code: 'CUA_HELPER_ASCII_PATH' });
}

/**
 * Release version recorded in the per-architecture pin manifest. This is the exact version
 * the staker verifies every bundled helper file against, so the diagnostic label shown in the
 * settings panel can never drift from the binaries that actually ship. Read lazily; the
 * manifest is a plain JSON file next to this module.
 */
export function bundledHelperVersion(arch = process.arch) {
  try {
    const manifest = JSON.parse(readFileSync(new URL('./cua-helper-win-' + arch + '.json', import.meta.url), 'utf8'));
    return typeof manifest?.version === 'string' && manifest.version !== '' ? manifest.version : null;
  } catch {
    return null;
  }
}

export async function stageCuaHelper(dataDir, { signal, runtimeTemp } = {}) {
  if (process.platform !== 'win32') return undefined;
  const arch = process.arch;
  const root = await asciiStageRoot(dataDir, { signal, runtimeTemp });
  return stageNativeTree({
    source: join(shipped, 'win-' + arch),
    pin: new URL('./cua-helper-win-' + arch + '.json', import.meta.url),
    dataDir: root, arch, signal,
  });
}

const NO_HELPER = Object.freeze({ source: 'none', verification: 'not-applicable' });

/** Prepare once per supervisor attempt. Reports describe the embedded helper only, never the host provider. */
export function createHelperPreparation({
  dataDir, notify = () => {},
  platform = process.platform, stage = stageCuaHelper,
}) {
  const source = 'bundled';
  const omitted = platform !== 'win32';
  let state = omitted ? NO_HELPER : { source, verification: 'pending' };
  let revision = 0;
  function set(current, update) {
    if (current !== revision) return;
    state = update;
    notify();
  }
  return {
    snapshot(owner) { return owner === 'official' || owner === 'other' ? NO_HELPER : { ...state }; },
    async prepare({ signal } = {}) {
      signal?.throwIfAborted();
      if (omitted) return undefined;
      const current = ++revision;
      set(current, { source, verification: 'pending' });
      try {
        const path = await stage(dataDir, { signal });
        signal?.throwIfAborted();
        if (!path) throw mismatch('no staged path');
        set(current, { source, verification: 'verified' });
        return path;
      } catch (error) {
        signal?.throwIfAborted();
        const detail = error?.code === 'CUA_HELPER_ASCII_PATH' ? '找不到可验证的原生助手目录。请将 dataDir 配置为可写的纯 ASCII 路径。'
          : '随包助手无法完成完整性校验或部署，未启动。';
        set(current, { source, verification: 'rejected', detail });
        throw Object.assign(new Error(detail, { cause: error }), { code: error?.code ?? 'CUA_HELPER_PREPARATION_FAILED' });
      }
    },
  };
}
