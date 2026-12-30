import { createHash } from 'node:crypto';
import {
  constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

const executable = 'dsh-cua-animator.exe';
const manifestName = 'yuping-silk-animator.json';
const required = Object.freeze([
  executable, executable + '.config', 'System.Text.Json.dll', 'System.Buffers.dll',
  'System.Memory.dll', 'System.Runtime.CompilerServices.Unsafe.dll', 'System.Text.Encodings.Web.dll',
  'System.Threading.Tasks.Extensions.dll', 'Microsoft.Bcl.AsyncInterfaces.dll', 'Microsoft.Bcl.HashCode.dll',
  'System.IO.Pipelines.dll', 'System.Numerics.Vectors.dll', 'SharpGen.Runtime.COM.dll', 'SharpGen.Runtime.dll',
  'Vortice.D3DCompiler.dll', 'Vortice.Direct3D12.dll', 'Vortice.DirectX.dll', 'Vortice.DXGI.dll', 'Vortice.Mathematics.dll',
]);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const invalid = (message) => Object.assign(new Error('Silk animator integrity: ' + message), { code: 'SILK_RUNTIME_INTEGRITY' });
const sourceHashCache = new Map();

function cachedHash(path, expectedDigest) {
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) throw invalid('not a regular file');
  const ageMs = Date.now() - Number(before.mtimeMs);
  const stamp = [before.dev, before.ino, before.size, before.mtimeNs, before.ctimeNs].join('/');
  const entry = sourceHashCache.get(path);
  if (ageMs >= 2000 && entry && entry.stamp === stamp && entry.digest === expectedDigest) return entry.digest;
  const bytes = bytesOf(path);
  const digest = hash(bytes);
  if (ageMs >= 2000) {
    if (sourceHashCache.size >= 64) sourceHashCache.delete(sourceHashCache.keys().next().value);
    sourceHashCache.set(path, { stamp, digest });
  }
  return digest;
}

function directory(path) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid('not a regular directory');
  return realpathSync.native(path);
}

function existing(path) {
  try { return lstatSync(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function bytesOf(path) {
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) throw invalid('not a regular file');
  const bytes = readFileSync(path);
  const after = lstatSync(path, { bigint: true });
  if ([ 'dev', 'ino', 'size', 'mtimeNs', 'ctimeNs' ].some(key => before[key] !== after[key]))
    throw invalid('file changed while checking');
  return bytes;
}

function readPin(source, arch) {
  const bytes = bytesOf(join(source, manifestName));
  const manifest = JSON.parse(bytes.toString('utf8'));
  const hashes = manifest.files;
  if (manifest.format !== 'yuping-silk-animator-v1' || manifest.exe !== executable ||
      manifest.platform !== arch || !hashes || typeof hashes !== 'object' || Array.isArray(hashes) ||
      hashes[executable] !== manifest.exeSha256 || !required.every(name => Object.hasOwn(hashes, name)))
    throw invalid('incomplete or incompatible runtime manifest');
  const keys = Object.keys(hashes).sort();
  const folded = new Set([manifestName]);
  for (const name of keys) {
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name) || name.endsWith('.') ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[.]|$)/i.test(name) ||
        folded.has(name.toLowerCase()) || !/^[a-f0-9]{64}$/.test(hashes[name]))
      throw invalid('invalid manifest file name or digest');
    folded.add(name.toLowerCase());
  }
  const manifestHash = hash(bytes);
  return { hashes, keys, manifestHash, tag: manifestHash };
}

function verifyTree(path, pin, { cacheSource = false } = {}) {
  directory(path);
  const entries = readdirSync(path, { withFileTypes: true });
  const expected = [manifestName, ...pin.keys].sort();
  const names = entries.map(entry => entry.name).sort();
  if (entries.some(entry => !entry.isFile() || entry.isSymbolicLink()) ||
      names.length !== expected.length || names.some((name, i) => name !== expected[i]))
    throw invalid('missing/unexpected runtime file');
  if (hash(bytesOf(join(path, manifestName))) !== pin.manifestHash) throw invalid('manifest changed');
  for (const name of pin.keys) {
    const file = join(path, name);
    const actual = cacheSource ? cachedHash(file, pin.hashes[name]) : hash(bytesOf(file));
    if (actual !== pin.hashes[name]) throw invalid('file digest mismatch: ' + name);
  }
}

const repairable = error => error.code === 'SILK_RUNTIME_INTEGRITY' || error.code === 'ENOENT';

// Same content-addressed generations as the CUA helper. This visual-only initialization runs
// once, before either consumer is created, not on an operation or animation callback. Preserve
// old mapped generations; publish a complete verified tree atomically. No ACL changes or bypass.
// Missing/corrupt data or failed stage selects the stock animator, never a partial private one.
export function resolvePrivateAnimator({ privateDir, dataDir, runtimeDir } = {}) {
  if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch) ||
      typeof privateDir !== 'string' || (!runtimeDir && typeof dataDir !== 'string')) return null;
  const arch = process.arch === 'arm64' ? 'win-arm64' : 'win32-x64';
  try {
    // Require explicit source and stage paths. Realpath confines the publish/cleanup operations
    // to the created runtime directories rather than the package or an old loaded generation.
    if (!isAbsolute(privateDir) || !isAbsolute(runtimeDir ?? dataDir)) return null;
    const source = directory(privateDir);
    const pin = readPin(source, arch);
    verifyTree(source, pin, { cacheSource: true });
    const basePath = resolve(runtimeDir ?? join(dataDir, 'bin', 'silk-animator', arch));
    if (basePath.toLowerCase() === source.toLowerCase() || basePath.toLowerCase().startsWith(source.toLowerCase() + '\\')) return null;
    mkdirSync(basePath, { recursive: true });
    const base = directory(basePath);
    if (base.toLowerCase() === source.toLowerCase() || base.toLowerCase().startsWith(source.toLowerCase() + '\\')) return null;
    const finish = dest => {
      verifyTree(dest, pin);
      return { exePath: realpathSync.native(join(dest, executable)), privateProtocol: true };
    };
    for (let i = 0; i < 16; i++) {
      const dest = join(base, pin.tag + (i ? '-repair-' + i : ''));
      if (existing(dest)) {
        try { return finish(dest); }
        catch (error) { if (repairable(error)) continue; throw error; }
      }
      const tmp = mkdtempSync(join(base, '.silk-stage-'));
      if (dirname(tmp) !== base || !basename(tmp).startsWith('.silk-stage-')) throw invalid('unexpected stage path');
      try {
        for (const name of [manifestName, ...pin.keys])
          copyFileSync(join(source, name), join(tmp, name), constants.COPYFILE_EXCL);
        verifyTree(tmp, pin);
        try { renameSync(tmp, dest); }
        catch (error) {
          if (!existing(dest)) throw error;
          try { return finish(dest); }
          catch (verifyError) { if (repairable(verifyError)) continue; throw verifyError; }
        }
        return finish(dest);
      } finally {
        // Own unique staging directory only; do not recurse into untrusted or inherited paths.
        if (existing(tmp)) {
          directory(tmp);
          for (const name of [manifestName, ...pin.keys]) {
            const file = join(tmp, name);
            if (existing(file)) unlinkSync(file);
          }
          rmdirSync(tmp);
        }
      }
    }
  } catch { /* Retain stock visual fallback. */ }
  return null;
}

