// Read back benchmark-summary.json + every raw run file + benchmark.md, and assert the
// displayed table numbers equal the raw runs/summary. Emits benchmark-consistency.txt.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const s = JSON.parse(readFileSync(join(here, 'benchmark-summary.json'), 'utf8'));
const md = readFileSync(join(here, 'benchmark.md'), 'utf8');
const r1 = (x) => Math.round(x * 10) / 10;
const med = (a) => { const v=[...a].sort((x,y)=>x-y); const n=v.length; return n%2 ? v[(n-1)/2] : (v[n/2-1]+v[n/2])/2; };
const lines = ['benchmark consistency check (read back from raw logs)', `generated=${new Date().toISOString()}`];

function checkRow(row) {
  const a = JSON.parse(readFileSync(join(here, 'after', row.measurementId + '.json'), 'utf8'));
  assert.equal(a.runs.length, 10); assert.equal(a.summary.n, 10);
  const ad = a.runs.map((x) => x.durationMs); assert(Math.abs(r1(med(ad)) - a.summary.medianMs) < 0.11);
  assert.equal(a.summary.successRatePct, r1(100 * a.runs.filter((x) => x.ok === true).length / 10));
  assert.equal(a.summary.successRatePct, row.afterSuccessRatePct);
  assert(Math.abs(a.summary.medianMs - row.afterMedianMs) < 0.11);
  assert.equal(a.runs.every((x) => typeof x.i === 'number' && Number.isFinite(x.durationMs) && typeof x.ok === 'boolean' && typeof x.detail === 'string'), true);
  assert(a.command && a.startedAt && a.finishedAt);
  assert(row.baselineMedianMs != null, `baseline numeric value required for ${row.measurementId}`);
  const b = JSON.parse(readFileSync(join(here, 'baseline', row.measurementId + '.json'), 'utf8'));
  assert.equal(b.runs.length, 10); assert(Math.abs(r1(med(b.runs.map((x)=>x.durationMs))) - b.summary.medianMs) < 0.11);
  assert(Math.abs(b.summary.medianMs - row.baselineMedianMs) < 0.11);
  assert.equal(b.summary.successRatePct, row.baselineSuccessRatePct);
  assert(b.command && b.startedAt && b.finishedAt);
  assert(md.includes(String(row.baselineMedianMs)), `baseline appears for ${row.measurementId}`);
  assert(md.includes(row.measurementId), `measurement id appears in md for ${row.measurementId}`);
  return row.baselineMedianMs != null && row.afterSuccessRatePct >= 95 && row.afterMedianMs <= row.thresholdMs;
}

let checked = 0;
assert.equal(s.rows.length, 18);
for (const row of s.rows) {
  if (!row.measurementId) throw new Error('unmeasured row remains: '+row.sceneId);
  const expected = checkRow(row);
  if (row.primaryAchieved !== undefined) assert.equal(row.primaryAchieved, expected, row.sceneId+' primary');
  else assert.equal(row.achieved, expected, row.sceneId);
  assert.equal(row.fullCoverage, true, row.sceneId+' fullCoverage');
  if (row.subpaths) {
    assert.equal(row.subpaths.length, row.subpathCount);
    assert.equal(row.subpathAchieved, s.subpaths.filter(x=>x.parentSceneId===row.sceneId && x.achieved).length);
    assert.equal(row.achieved, row.primaryAchieved && row.subpathAchieved===row.subpathCount);
  }
  assert(md.includes(row.verdict.split('（')[0]) || md.includes(row.verdict));
  checked++;
  lines.push(`${row.sceneId} ${row.measurementId}: baseline=${row.baselineMedianMs} threshold=${row.thresholdMs} after=${row.afterMedianMs} success=${row.afterSuccessRatePct}% -> ${row.verdict} [raw files agree]`);
  if (row.subpaths) for (const id of row.subpaths) lines.push(`   subpath ${id} listed`);
}
assert.equal(checked, 18);
for (const sub of s.subpaths) {
  const expected = checkRow(sub);
  assert.equal(sub.achieved, expected, 'subpath '+sub.measurementId);
  lines.push(`   subpath ${sub.parentSceneId} ${sub.measurementId}: baseline=${sub.baselineMedianMs} threshold=${sub.thresholdMs} after=${sub.afterMedianMs} success=${sub.afterSuccessRatePct}% -> ${sub.verdict} [raw files agree]`);
}
assert.deepEqual({all:s.counts.all, covered:s.counts.covered, measured:s.counts.measured, achieved:s.counts.achieved, improvement:s.counts.improvement, nonRegression:s.counts.nonRegression, failedMeasured:s.counts.failedMeasured, partial:s.counts.partial, unmeasured:s.counts.unmeasured, subpathMeasurements:s.counts.subpathMeasurements, subpathAchieved:s.counts.subpathAchieved}, {all:18,covered:18,measured:18,achieved:18,improvement:2,nonRegression:16,failedMeasured:0,partial:0,unmeasured:0,subpathMeasurements:4,subpathAchieved:4});
lines.push(`PASS: 18/18 scenes fully covered; 18 measured raw logs have 10 runs each; 18 achieved (2 improvement + 16 non-regression); 4 subpath logs, 4 achieved; 0 partial, 0 unmeasured, 0 failed.`);
const out = lines.join('\n') + '\n';
writeFileSync(join(here, 'benchmark-consistency.txt'), out);
console.log(out);
