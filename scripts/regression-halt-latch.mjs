#!/usr/bin/env node
/**
 * The kill latch must refuse only the command that was in flight at the stop instant.
 *
 * Measured bug (2026-11-21): Esc armed the latch, the next mutating call consumed it and was
 * refused, and the model — reading "本轮已被终止" — never retried. `killed` stayed true, the run
 * could not light again, and the person saw an unresponsive overlay. A second Esc re-armed it,
 * so every stop kept poisoning one more action.
 *
 * This exercises the real halt callback from src/index.js against a fake store: no desktop input,
 * no worker spawn.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const source = readFileSync(join(root, 'src/index.js'), 'utf8');

// Pull the production halt callback and its window constant out of index.js so the test cannot
// drift from the shipped logic.
const latchMs = Number(source.match(/const HALT_LATCH_MS = (\d+);/)?.[1]);
const haltBody = source.match(/halt: \(\) => \{([\s\S]*?)\n    \},/)?.[1];

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`PASS ${name}`); }
  catch (error) { console.log(`FAIL ${name}: ${error.message}`); process.exitCode = 1; }
}

test('the latch window and the halt callback are present in the shipped source', () => {
  assert.ok(Number.isFinite(latchMs) && latchMs > 0, 'HALT_LATCH_MS is missing or not a number');
  assert.ok(typeof haltBody === 'string' && haltBody.length > 0, 'the halt callback was not found in index.js');
  assert.match(haltBody, /killedAt/, 'the halt callback no longer considers when the latch was armed');
});

// Build a store shaped like src/state.js and run the production halt body against it.
function makeHalt() {
  const logged = [];
  const store = { killed: false, killedAt: 0, setKilled(v) { this.killed = v; if (v) this.killedAt = Date.now(); } };
  const logger = (m) => logged.push(m);
  const halt = new Function('store', 'logger', 'HALT_LATCH_MS', `return () => {${haltBody}\n};`)(store, logger, latchMs);
  return { store, halt, logged };
}

test('a stopped command is refused inside the latch window', () => {
  const { store, halt, logged } = makeHalt();
  store.setKilled(true);                       // Esc fired
  const message = halt();                      // the in-flight command arrives immediately
  assert.equal(typeof message, 'string', 'the command in flight at the stop was allowed through');
  assert.match(message, /本轮已被终止/);
  assert.equal(store.killed, false, 'the one-shot latch was not cleared after refusing');
  assert.equal(logged.length, 1);
});

test('the next instruction after the window is delivered, not refused', () => {
  const { store, halt, logged } = makeHalt();
  store.setKilled(true);
  store.killedAt = Date.now() - (latchMs + 500);   // the person asked for something new
  const message = halt();
  assert.equal(message, null, 'a fresh instruction was refused because of an old stop');
  assert.equal(store.killed, false, 'the stale latch was left armed');
  assert.equal(logged.length, 0, 'a stale latch logged a stop that did not apply to this action');
});

test('an unarmed latch never blocks anything', () => {
  const { halt, logged } = makeHalt();
  assert.equal(halt(), null);
  assert.equal(logged.length, 0);
});

test('a latch with no timestamp is treated as stale, not as fresh', () => {
  // Defensive: a store restored from an older build has no killedAt. Reading it as age 0 would
  // make the very first action after an upgrade look like the stopped command.
  const { store, halt } = makeHalt();
  store.killed = true;
  store.killedAt = 0;
  assert.equal(halt(), null, 'a timestamp-less latch blocked a new instruction');
});

test('Esc clears the latch even when no command ever consumes it', () => {
  // The overlay is dismissed by Esc, so nothing else would ever clear a latch nobody read: the
  // panel kept showing 已终止. index.js schedules a clear after the window.
  assert.match(source, /clearAt/, 'index.js does not schedule a latch clear after Esc');
  assert.match(source, /HALT_LATCH_MS \+ 250/, 'the scheduled clear does not wait for the latch window to pass');
});

test('Esc is sampled while the run is live, not only while the overlay is painted', () => {
  // The overlay self-closes after DSH_NATIVE_UIA_IDLE_MS (20 s default) of tool silence, so a
  // model thinking pause set activity.active=false. Gating the watchdog on that made Esc dead
  // exactly when a person watches the agent work — the reported "运行中按 ESC 没反应".
  const esc = source.match(/const escTimer = setInterval\(\(\) => \{([\s\S]*?)\n    \}, (\d+)\)/)?.[1] ?? '';
  assert.ok(esc !== '', 'the Esc watchdog block was not found');
  assert.doesNotMatch(esc, /!activity\.active/, 'the watchdog still gates on the rendered overlay');
  assert.match(esc, /store\.running !== true && store\.busy !== true/,
    'the watchdog does not gate on the live run plus in-flight commands');
});

console.log(`\n${passed}/7 halt-latch regressions passed (no desktop input)`);
