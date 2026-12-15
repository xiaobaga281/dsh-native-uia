import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'results');
const load = (n) => JSON.parse(readFileSync(join(DIR, n), 'utf8'));
const avg = (a) => Math.round(a.reduce((x, y) => x + y, 0) / a.length);
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

const bigOld = load('real-big-old.json');
const bigNew = load('real-big-new.json');
const smallOld = load('real-old.json');
const smallNew = load('real-new.json');
const sweepOld = load('real-sweep-old.json');
const sweepNew = load('real-sweep-new.json');
const ctlOld = load('controlled-old.json');
const ctlNew = load('controlled-new.json');

const pick = (j, k) => j[k].map((r) => r.elapsed);
const summary = {
  bigWindow: {
    hwnd: bigOld.hwnd || 1835026,
    waitOld: avg(pick(bigOld, 'wait')), waitNew: avg(pick(bigNew, 'wait')),
    parseOld: avg(pick(bigOld, 'parseWaitText')), parseNew: avg(pick(bigNew, 'parseWaitText')),
    findOld: avg(pick(bigOld, 'findAfterWait')), findNew: avg(pick(bigNew, 'findAfterWait')),
    freshOld: avg(pick(bigOld, 'findFresh')), freshNew: avg(pick(bigNew, 'findFresh')),
    screenOld: avg(pick(bigOld, 'screenFullOcr')), screenNew: avg(pick(bigNew, 'screenFullOcr')),
    screenCapOld: avg(bigOld.screenCaptureOnly.map((r) => r.elapsed)),
    screenCapNewWarm: avg(bigNew.screenCaptureOnly.slice(1).map((r) => r.elapsed)),
    screenCapNewCold: bigNew.screenCaptureOnly[0].elapsed,
    findOldCached: bigOld.findAfterWait.filter((r) => r.cacheHit).length,
    findNewCached: bigNew.findAfterWait.filter((r) => r.cacheHit).length,
    findOldCaptures: bigOld.findAfterWait.map((r) => r.captures),
    findNewCaptures: bigNew.findAfterWait.map((r) => r.captures),
    screenLinesOld: bigOld.screenFullOcr.map((r) => r.lines),
    screenLinesNew: bigNew.screenFullOcr.map((r) => r.lines),
  },
  smallWindow: {
    hwnd: smallOld.hwnd || 8128300,
    waitOld: avg(pick(smallOld, 'wait')), waitNew: avg(pick(smallNew, 'wait')),
    parseOld: avg(pick(smallOld, 'parseWaitText')), parseNew: avg(pick(smallNew, 'parseWaitText')),
    findOld: avg(pick(smallOld, 'findAfterWait')), findNew: avg(pick(smallNew, 'findAfterWait')),
    screenOld: avg(pick(smallOld, 'screenFullOcr')), screenNew: avg(pick(smallNew, 'screenFullOcr')),
  },
  sweep: Object.fromEntries(['waitText', 'parseWaitText', 'waitChanged'].map((k) => [k, {
    old: avg(sweepOld.tools[k].map((r) => r.elapsed)), new: avg(sweepNew.tools[k].map((r) => r.elapsed)),
    oldMed: med(sweepOld.tools[k].map((r) => r.elapsed)), newMed: med(sweepNew.tools[k].map((r) => r.elapsed)),
  }])),
  controlled: Object.fromEntries(['waitText', 'parseWaitText', 'waitChanged'].map((k) => [k, {
    old: avg(ctlOld[k].map((r) => r.elapsed)), new: avg(ctlNew[k].map((r) => r.elapsed)),
  }])),
};
writeFileSync(join(DIR, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
