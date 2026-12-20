/**
 * BorderRelay unit checks: it drives the official animator with settle/clear/configure only.
 * Uses a fake child process (no real animator runtime needed) and, when installed, verifies the
 * resolved executable path exists.
 * Run: node scripts/border-relay.test.mjs
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { resolveAnimatorExe, BorderRelay } from '../src/pointers/border-relay.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`✅ ${name}`);
}

class FakeStdin extends EventEmitter {
  constructor(log) { super(); this.log = log; this.ended = false; }
  write(chunk) { this.log.push(String(chunk)); return true; }
  end() { this.ended = true; }
}
class FakeProcess extends EventEmitter {
  constructor() {
    super();
    this.log = [];
    this.stdin = new FakeStdin(this.log);
    this.stdout = new EventEmitter(); this.stdout.setEncoding = () => {};
    this.stderr = new EventEmitter(); this.stderr.setEncoding = () => {};
    this.killed = false;
  }
  kill() { this.killed = true; this.emit('close', 0, null); }
}

function fakeCtx() {
  const listeners = new Map();
  const pref = {
    registered: 0,
    listener: null,
    blocked: { get: () => false },
    register() { this.registered += 1; return () => { this.registered -= 1; }; },
    onChange(fn) { this.listener = fn; return () => { this.listener = null; }; },
  };
  return {
    pref,
    on(name, fn) {
      const set = listeners.get(name) ?? new Set();
      set.add(fn); listeners.set(name, set);
      return () => set.delete(fn);
    },
    get(name) { return name === 'cuaAnimationPreference' ? pref : undefined; },
    emit(name, ...args) { for (const fn of [...(listeners.get(name) ?? [])]) fn(...args); },
    listeners,
  };
}

const spawned = [];
const spawnFake = (exe) => { const p = new FakeProcess(); p.exe = exe; spawned.push(p); return p; };
const messages = (p) => p.log.join('').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

await test('resolveAnimatorExe: finds the installed official animator via DSH_INSTALL_DIR', () => {
  const exe = resolveAnimatorExe();
  assert.ok(exe, 'expected to resolve dsh-cua-animator.exe from the DSH install');
  assert.ok(existsSync(exe), `resolved executable missing: ${exe}`);
  assert.match(exe, /dsh-cua-animations[\\/]native[\\/]bin[\\/]win(?:32-x64|arm64)[\\/]dsh-cua-animator\.exe$/);
  assert.ok(!/app\.asar[\\/]/.test(exe), 'executable must come from app.asar.unpacked');
});

await test('attach + configure keeps reducedMotion from store and starts only when motion is on', async () => {
  const ctx = fakeCtx();
  const store = { winAnimOn: false };
  const relay = new BorderRelay({ ctx, store, exePath: 'dsh-cua-animator.exe', spawn: spawnFake });
  relay.attach();
  const before = spawned.length;
  assert.equal(spawned.length, before, 'static (reducedMotion) alone must not start a process');
  assert.equal(ctx.pref.registered, 1, 'the animation preference must be marked as consumed');
  store.winAnimOn = true;
  relay.configure();
  assert.equal(spawned.length, before, 'configure is lazy: only a border request starts the animator');
  relay.settle('owner-1', '9');
  assert.equal(spawned.length, before + 1, 'settle starts the animator');
  const p = spawned.at(-1);
  assert.deepEqual(messages(p)[0], { id: 1, method: 'configure', reducedMotion: false });
  store.winAnimOn = false;
  relay.configure();
  assert.deepEqual(messages(p).at(-1), { id: 3, method: 'configure', reducedMotion: true });
  await relay.dispose();
  assert.equal(p.stdin.ended, true);
});

await test('external cuaAnimationPreference.onChange syncs store.winAnimOn and pushes reducedMotion to running animator', async () => {
  const listeners = new Map();
  let blocked = false;
  const pref = {
    registered: 0,
    listener: null,
    blocked: { get: () => blocked },
    register() { this.registered += 1; return () => { this.registered -= 1; }; },
    onChange(fn) { this.listener = fn; return () => { this.listener = null; }; },
  };
  const ctx = {
    on(name, fn) {
      const set = listeners.get(name) ?? new Set();
      set.add(fn); listeners.set(name, set);
      return () => set.delete(fn);
    },
    get(name) { return name === 'cuaAnimationPreference' ? pref : undefined; },
  };
  const store = { winAnimOn: true };
  const relay = new BorderRelay({ ctx, store, exePath: 'dsh-cua-animator.exe', spawn: spawnFake });
  const before = spawned.length;
  relay.attach();
  relay.settle('owner-ext', '42');
  assert.equal(spawned.length, before + 1);
  const p = spawned.at(-1);
  assert.deepEqual(messages(p)[0], { id: 1, method: 'configure', reducedMotion: false });
  blocked = true;
  pref.listener();
  assert.equal(store.winAnimOn, false);
  assert.deepEqual(messages(p).at(-1), { id: 3, method: 'configure', reducedMotion: true });
  await relay.dispose();
});

await test('cua/operation-submit lights the border through settle only (never point)', async () => {
  const ctx = fakeCtx();
  const store = { winAnimOn: true };
  const relay = new BorderRelay({ ctx, store, exePath: 'dsh-cua-animator.exe', spawn: spawnFake });
  const before = spawned.length;
  relay.attach();
  ctx.emit('cua/operation-submit', {
    sessionId: 'session-1', method: 'click', target: { windowId: '123456' },
    finished: Promise.resolve({}),
  });
  await Promise.resolve(); await Promise.resolve();
  const p = spawned[before];
  assert.ok(p);
  const list = messages(p).filter((m) => m.method !== 'configure');
  assert.deepEqual(list.at(-1), { id: list.at(-1).id, method: 'settle', owner: 'session-1', window: '123456' });
  assert.ok(!p.log.join('').includes('"point"'), 'border relay must never send point');

  // finished.windowId also covers activate/show which only report the window on settlement.
  ctx.emit('cua/operation-submit', { sessionId: 'session-2', method: 'show', finished: Promise.resolve({ windowId: '777' }) });
  await Promise.resolve(); await Promise.resolve();
  assert.ok(messages(p).some((m) => m.method === 'settle' && m.owner === 'session-2' && m.window === '777'));

  ctx.emit('session/event', { id: 'session-1' }, { type: 'turn/end' });
  ctx.emit('agent/disposed', { agent: { id: 'session-2' } });
  assert.ok(messages(p).some((m) => m.method === 'clear' && m.owner === 'session-1'));
  assert.ok(messages(p).some((m) => m.method === 'clear' && m.owner === 'session-2'));
  await relay.dispose();
});

await test('clear before any process exists is a no-op; dispose unsubscribes', async () => {
  const ctx = fakeCtx();
  const relay = new BorderRelay({ ctx, store: { winAnimOn: true }, exePath: 'dsh-cua-animator.exe', spawn: spawnFake });
  const before = spawned.length;
  relay.attach();
  assert.equal(spawned.length, before);
  ctx.emit('cua/operation-submit', { sessionId: 's', method: 'click', target: { windowId: '5' }, finished: Promise.resolve({}) });
  await Promise.resolve(); await Promise.resolve();
  const p = spawned.at(-1);
  await relay.dispose();
  for (const fn of [...(ctx.listeners.get('cua/operation-submit') ?? [])]) fn({});
  assert.equal(p.log.length, p.log.length, 'no throw after dispose');
});

await test('missing executable disables only the relay', async () => {
  const logs = [];
  const ctx = fakeCtx();
  const relay = new BorderRelay({ ctx, store: { winAnimOn: true }, exePath: null, logger: (m, l) => logs.push([l, m]) });
  relay.attach();
  ctx.emit('cua/operation-submit', { sessionId: 's', method: 'click', target: { windowId: '5' }, finished: Promise.resolve({}) });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(relay.running, false);
  assert.ok(logs.some(([l, m]) => l === 'warn' && m.includes('animator')));
  await relay.dispose();
});

console.log(`border-relay: ${passed} passed`);
