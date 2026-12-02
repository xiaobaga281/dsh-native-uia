/**
 * Live check for the five settings the plugin detail page exposes.
 *
 * The static gates prove the code paths exist; this script proves the running service actually
 * accepts each value, publishes it back in /api/summary, and writes it to settings.json. Each
 * setting is changed once and restored in a finally block, so the person's chosen look and mode
 * survive the check. Theme/style changes paint the real preview capsule for a few seconds.
 *
 * Run against a loaded host: node scripts/verify-config.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const BASE = 'http://127.0.0.1:3099';
const HEADER = { 'x-dsh-cua': '1' };
const settingsPath = join(homedir(), '.dsh', 'native-uia', 'settings.json');

async function summary() {
  const response = await fetch(`${BASE}/api/summary`);
  assert.equal(response.ok, true, `GET /api/summary returned ${response.status}`);
  return response.json();
}

async function write(body) {
  const response = await fetch(`${BASE}/api/action`, {
    method: 'POST',
    headers: { ...HEADER, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const outcome = await response.json();
  assert.equal(response.ok, true, `${body.kind} returned HTTP ${response.status}`);
  assert.equal(outcome.ok, true, `${body.kind} was refused: ${outcome.error ?? 'no reason'}`);
  return outcome;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(field, value) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const state = await summary();
    if (state[field] === value) return state;
    await sleep(100);
  }
  throw new Error(`summary.${field} never became ${JSON.stringify(value)}`);
}

function persisted() {
  try {
    return JSON.parse(readFileSync(settingsPath, 'utf8'));
  } catch (cause) {
    throw new Error(`cannot read ${settingsPath}: ${cause.message}`);
  }
}

const before = await summary();
const nextTheme = before.theme === 'brand' ? 'graphite' : 'brand';
const nextStyle = before.style === 'orb' ? 'wave' : 'orb';
const nextMode = before.pointerMode === 'auto' ? 'foreground' : 'auto';
const beforeCapture = before.captureExclude !== false;
const nextCapture = !beforeCapture;
const tests = [
  { field: 'pointerMode', value: nextMode, body: { kind: 'mode', mode: nextMode } },
  { field: 'theme', value: nextTheme, body: { kind: 'theme', theme: nextTheme } },
  { field: 'style', value: nextStyle, body: { kind: 'style', style: nextStyle } },
  { field: 'mist', value: !before.mist, body: { kind: 'mist', mist: !before.mist } },
  { field: 'captureExclude', value: nextCapture, body: { kind: 'capture', captureExclude: nextCapture } },
];

try {
  for (const test of tests) {
    await write(test.body);
    await waitFor(test.field, test.value);
    const disk = persisted();
    assert.equal(disk[test.field], test.value,
      `${test.field}=${JSON.stringify(test.value)} is live but not persisted in settings.json`);
    console.log(`PASS ${test.field} -> ${JSON.stringify(test.value)} (summary + settings.json)`);
  }

  // A rejected value must not be mistaken for a successful write. Unknown ids are the cheapest
  // refusal to reach without touching the desktop worker.
  const refused = await fetch(`${BASE}/api/action`, {
    method: 'POST',
    headers: { ...HEADER, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'style', style: '__not_a_style__' }),
  });
  const refusal = await refused.json();
  assert.equal(refusal.ok, false, 'an unknown style was accepted');
  console.log(`PASS invalid style is refused (${refusal.error})`);

  console.log('\nall five plugin-page settings are live and persisted; values restored below');
} finally {
  // Restore every field even when one assertion failed, so a failed audit does not leave the
  // person's plugin on a test value.
  for (const [field, value] of [
    ['pointerMode', before.pointerMode],
    ['theme', before.theme],
    ['style', before.style],
    ['mist', before.mist],
    ['captureExclude', beforeCapture],
  ]) {
    const kind = field === 'pointerMode' ? 'mode' : field === 'captureExclude' ? 'capture' : field;
    const body = field === 'captureExclude'
      ? { kind, captureExclude: value }
      : { kind, [kind === 'mode' ? 'mode' : field]: value };
    try {
      await write(body);
      await waitFor(field, value);
    } catch (cause) {
      console.error(`WARN could not restore ${field}=${JSON.stringify(value)}: ${cause.message}`);
    }
  }
}
