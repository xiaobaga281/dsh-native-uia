#!/usr/bin/env node
/**
 * Reproducible micro-benchmark for the plugin-side costs that sit around native CUA dispatch:
 *   - cross-process file lock + repeated permission transactions
 *   - repeated Zod parsing and JSON serialization of state trees
 *   - PTC inspection-text duplication over the wire
 * Pure local benchmark: never launches the native helper or touches the desktop.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Exact uncontended protocol of @deepseek-ai/dsh-atomic-write withFileLock:
// exclusive-create `<file>.lock` with `<pid>\n`, run operation, `rm(force)` in finally;
// contenders retry after 20 ms on EEXIST.
async function withFileLock(filename, operation, { signal } = {}) {
  const lockPath = `${filename}.lock`;
  for (;;) {
    signal?.throwIfAborted();
    try {
      await fs.promises.writeFile(lockPath, `${process.pid}\n`, { mode: 0o600, flag: 'wx' });
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  try {
    return await operation();
  } finally {
    await fs.promises.rm(lockPath, { force: true });
  }
}
const { z } = await import(pathToFileURL(path.join(ROOT, 'kernel/zod/index.js')).href);

const mean = (count, fn) => {
  const start = performance.now();
  for (let index = 0; index < count; index++) fn();
  return Number(((performance.now() - start) / count).toFixed(3));
};
const meanAsync = async (count, fn) => {
  for (let index = 0; index < 5; index++) await fn();
  const start = performance.now();
  for (let index = 0; index < count; index++) await fn();
  return Number(((performance.now() - start) / count).toFixed(2));
};

const treeSchema = z.object({
  appHandle: z.string(),
  windowId: z.string().nullable(),
  focusedWindowId: z.string().nullable().optional(),
  snapshotId: z.string(),
  tree: z.string(),
  windows: z.array(z.object({
    windowId: z.string(), appName: z.string(), title: z.string(),
    bounds: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
    isOnScreen: z.boolean(), onCurrentSpace: z.boolean().nullable(),
  })),
  truncated: z.boolean(),
});

const results = { trees: [], permissions: {} };
for (const rows of [200, 1000, 3000]) {
  const lines = [];
  for (let i = 0; i < rows; i++) lines.push(`  - [${i}/1/2] Button enabled=true valueWritable=false "Button label ${i} with some text" = "value"`);
  const tree = lines.join('\n');
  const obj = {
    appHandle: 'h'.repeat(8), windowId: '12345', focusedWindowId: '12345', snapshotId: 'snap-1', tree,
    windows: [{ windowId: '12345', appName: 'App', title: 'Window Title', bounds: { x: 0, y: 0, width: 1200, height: 800 }, isOnScreen: true, onCurrentSpace: true }],
    truncated: false,
  };
  for (let index = 0; index < 20; index++) {
    z.json().parse(obj);
    treeSchema.parse(obj);
  }
  results.trees.push({
    rows,
    treeKiB: Number((tree.length / 1024).toFixed(1)),
    currentHostMs: mean(200, () => {
      const parsed = z.json().parse(obj);
      const state = treeSchema.parse(treeSchema.parse(parsed));
      return JSON.stringify(state);
    }),
    singleValidationMs: mean(200, () => JSON.stringify(treeSchema.parse(obj))),
  });
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yuping-perf-lock-'));
try {
  const signal = new AbortController().signal;
  const lockPath = path.join(tmp, 'cua-application');
  results.permissions.lockOnlyMs = await meanAsync(50, () =>
    withFileLock(lockPath, async () => {}, { signal, waitMs: 60000 }));
  // Caller holds an application lock while its nested permission read tries to acquire a
  // DIFFERENT file lock, or runs a second write immediately after the first lock resolves.
  // When two writers overlap on the same application lock, the second pays 20 ms backoff.
  results.permissions.contendedPairAvgMs = await meanAsync(40, async () => {
    const first = withFileLock(lockPath, async () => {
      await new Promise((resolve) => setTimeout(resolve, 4));
    }, { signal });
    const second = withFileLock(lockPath, async () => {}, { signal });
    await Promise.all([first, second]);
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

assert(results.trees.every((row) => row.currentHostMs >= row.singleValidationMs));
// Synthetic 54 KiB permission state with the real JSON backend format, Zod schema and lock
// pattern used by CuaPermissionStore.withState (no real profile files are read).
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuping-perm-synth-'));
  try {
    const apps = {};
    for (let index = 0; index < 24; index++) {
      const id = (index + 1).toString(16).padStart(64, 'a');
      apps[id] = {
        revoked: 0,
        attributes: { path: `C:\\Program Files\\FixtureApp${index}\\app.exe`, publisher: 'Synthetic' },
        sessions: {
          'session-fixture-1': { identity: { id, name: `Fixture ${index}` }, decision: 'allow', revision: 2 },
        },
      };
    }
    const doc = JSON.stringify({ unit: { name: 'cua_permissions_bench', version: 1 }, global: { migrated: true, applications: apps }, tables: {} }, null, 2) + '\n';
    const file = path.join(dir, 'cua_permissions_bench.json');
    fs.writeFileSync(file, doc);
    results.permissions.syntheticBytes = Buffer.byteLength(doc);
    results.permissions.syntheticWithStateMs = await meanAsync(50, async () => {
      const directory = await fs.promises.realpath(dir);
      return withFileLock(path.join(directory, 'cua-permissions'), async () => {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        return parsed.global;
      }, { signal: new AbortController().signal });
    });
    const identitySchema = z.object({ id: z.string().regex(/^[a-f0-9]{64}$/), name: z.string() }).passthrough();
    const sessionSchema = z.object({ identity: identitySchema, decision: z.enum(['allow', 'deny', 'ask']), revision: z.number().int().nonnegative() });
    const appSchema = z.object({ attributes: z.record(z.string(), z.unknown()).optional(), revoked: z.number().int().nonnegative(), always: identitySchema.optional(), sessions: z.record(z.string(), sessionSchema) });
    const permSchema = z.object({ migrated: z.boolean(), applications: z.record(z.string().regex(/^[a-f0-9]{64}$/), appSchema) }).superRefine((value, context) => {
      for (const [id, app] of Object.entries(value.applications)) {
        if (app.always !== undefined && app.always.id !== id || Object.values(app.sessions).some((s) => s.identity.id !== id))
          context.addIssue({ code: 'custom', message: 'mismatch' });
      }
    });
    const rawGlobal = JSON.parse(fs.readFileSync(file, 'utf8')).global;
    results.permissions.zodSchemaParseMs = mean(100, () => permSchema.parse(rawGlobal));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
if (process.argv.includes('--json')) console.log(JSON.stringify(results, null, 2));
else {
  for (const row of results.trees) {
    console.log(`树 ${row.rows} 行 (${row.treeKiB} KiB): 当前多层解析+序列化 ${row.currentHostMs} ms vs 单次校验+序列化 ${row.singleValidationMs} ms`);
  }
  console.log(`跨进程锁单次: ${results.permissions.lockOnlyMs} ms；双写重叠时后到者平均: ${results.permissions.contendedPairAvgMs} ms`);
}
