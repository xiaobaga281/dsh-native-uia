// Read back capability-gap results.json and attempts.jsonl; assert every case has 10 rows
// and the reported failure rate equals 100*(1-successes/attempts).
import fs from 'node:fs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const dir=path.dirname(fileURLToPath(import.meta.url));
const r=JSON.parse(fs.readFileSync(path.join(dir,'results.json'),'utf8'));
const raw=fs.readFileSync(path.join(dir,'attempts.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
assert.equal(r.cases.length,10); assert.equal(raw.length,100);
for(const c of r.cases){ assert.equal(c.attempts,10); assert.equal(c.rows.length,10); const ok=c.rows.filter(x=>x.ok===true).length; assert.equal(ok,c.successes,c.id); assert.equal(c.failureRatePct,Math.round((1-ok/c.attempts)*1000)/10,c.id); assert.equal(raw.filter(x=>x.caseId===c.id).length,10,c.id); }
const fail=raw.filter(x=>x.ok!==true).length; console.log('PASS capability-gap: cases=10 attempts=100 successes='+(100-fail)+' failures='+fail+' failureRatePct='+Math.round(fail)+'');
