import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { CuaWorker, WorkerDeadError } from '../src/worker-client.js';

/**
 * Regression tests for desktop graceful-shutdown teardown of CuaWorker (indicator-server.ps1):
 * - a child that exits without replying to a concurrent/second 'shutdown' must not cost killMs;
 * - concurrent shutdown callers share one 'shutdown' line on stdin;
 * - shutdown never respawns an exited worker and never hangs after the process has exited;
 * - unresponsive processes still get SIGTERM within budget, and idle workers stay reusable.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeProcessFactory() {
  const procs = [];
  const spawnImpl = (command, args, options) => {
    const proc = new EventEmitter();
    proc.command = command;
    proc.args = args;
    proc.options = options;
    proc.killed = false;
    proc.exitCode = null;
    proc.signalCode = null;
    proc.writes = [];
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin = new Writable({
      write(chunk, _enc, cb) {
        const text = chunk.toString();
        proc.writes.push(text);
        proc.onWrite?.(text);
        cb();
      },
    });
    proc.kill = (signal) => {
      if (proc.exitCode !== null) return true;
      proc.killed = true;
      proc.exitSignal = signal;
      setImmediate(() => {
        if (proc.exitCode !== null) return;
        proc.exitCode = null;
        proc.signalCode = signal;
        proc.emit('exit', null, signal);
      });
      return true;
    };
    procs.push(proc);
    return proc;
  };
  return { procs, spawnImpl };
}

const reply = (proc, payload) => proc.stdout.write(`${JSON.stringify(payload)}\n`);
const makeWorker = (fake) => new CuaWorker({
  script: 'C:\\fake\\indicator-server.ps1',
  spawnImpl: fake.spawnImpl,
  onEvent: () => {},
  logger: () => {},
});

const keepAlive = setInterval(() => {}, 50);
try {
  // 1. Idle worker shutdown is a no-op and leaves the worker reusable.
  {
    const fake = fakeProcessFactory();
    const worker = makeWorker(fake);
    await worker.shutdown();
    assert.equal(fake.procs.length, 0, 'idle shutdown must not spawn');
    const ping = worker.call('ping', {}, { timeoutMs: 500 });
    assert.equal(fake.procs.length, 1, 'idle shutdown must not permanently disable lazy spawn');
    reply(fake.procs[0], { id: 1, ok: true, result: { pong: true } });
    assert.deepEqual(await ping, { pong: true });
    fake.procs[0].exitCode = 0;
    fake.procs[0].emit('exit', 0);
  }

  // Display-only transition completion is not a request response. Malformed, retired and
  // shutting-down helpers cannot publish it; receipt carries the actual worker generation.
  {
    const fake = fakeProcessFactory(), events = [];
    const worker = new CuaWorker({ script: 'C:\\fake\\indicator-server.ps1', spawnImpl: fake.spawnImpl,
      onEvent(kind, payload) {
        if (kind === 'silk') {
          events.push(payload);
          if (payload.phase === 'cancelled') throw new Error('fixture visual listener failure');
        }
      } });
    const show = worker.call('show', {}, { timeoutMs: 500 });
    const proc = fake.procs[0];
    const evt = { event: 'silk', phase: 'landed', epoch: 17, owner: 'owner-A', targetHwnd: 42 };
    reply(proc, evt);
    assert.deepEqual(events, [{ phase: 'landed', epoch: 17, owner: 'owner-A', targetHwnd: 42, workerEpoch: 1 }]);
    assert.equal(worker.pending.size, 1, 'unsolicited completion cannot settle an RPC');
    for (const bad of [{ phase:'started' }, { epoch:-1 }, { epoch:'17' }, { owner:'' },
      { owner:'x'.repeat(257) }, { targetHwnd:0 }, { targetHwnd:'42' }, { targetHwnd:0x100000000 }]) reply(proc, { ...evt, ...bad });
    reply(proc, { ...evt, phase:'cancelled' }); // listener failure must not interfere with framing
    assert.equal(events.length, 2);
    reply(proc, { ...evt, id: 1, ok: true, result: { shown:true } });
    assert.deepEqual(await show, { shown:true });
    assert.equal(events.length, 2, 'RPC id takes precedence over an event field');
    proc.exitCode = 0; proc.emit('exit', 0);
    const ping = worker.call('ping', {}, { timeoutMs: 500 }), next = fake.procs[1];
    reply(proc, evt); // late retired generation
    assert.equal(events.length, 2);
    reply(next, { ...evt, epoch:18 });
    assert.equal(events.at(-1).workerEpoch, 2);
    reply(next, { id:2, ok:true, result:{ pong:true } });
    assert.deepEqual(await ping,{ pong:true });
    next.onWrite = text => {
      const msg = JSON.parse(text);
      if (msg.cmd !== 'shutdown') return;
      setImmediate(() => {
        reply(next, { ...evt, epoch:19 });
        reply(next, { id:msg.id, ok:true, result:{} });
        next.exitCode = 0; next.emit('exit', 0);
      });
    };
    await worker.shutdown({ requestMs:100, killMs:100 });
    assert.equal(events.length, 3, 'shutting-down worker cannot return old visuals');
  }

  // 2. ActivityWindow.dispose()-style call('shutdown') + CuaWorker.shutdown() concurrently:
  //    only ONE shutdown line reaches stdin, and both resolve promptly on Send-Ok / exit.
  {
    const fake = fakeProcessFactory();
    const worker = makeWorker(fake);
    const showP = worker.call('show', { phase: 'acting' });
    const proc = fake.procs[0];
    reply(proc, { id: 1, ok: true, result: { ok: true } });
    await showP;
    proc.onWrite = (text) => {
      const msg = JSON.parse(text);
      if (msg.cmd !== 'shutdown') return;
      setImmediate(() => {
        reply(proc, { id: msg.id, ok: true, result: { ok: true } });
        // Close shortly after Send-Ok, without replying to anything else.
        setTimeout(() => {
          if (proc.exitCode !== null) return;
          proc.exitCode = 0;
          proc.emit('exit', 0);
        }, 30);
      });
    };
    const t0 = Date.now();
    const results = await Promise.allSettled([
      worker.call('shutdown', { capsule: true }, { timeoutMs: 4000 }),
      worker.shutdown(),
    ]);
    const elapsed = Date.now() - t0;
    assert(results.every((r) => r.status === 'fulfilled'), 'both shutdown callers must fulfill');
    assert.equal(results[0].value?.ok, true, 'activity caller must receive the single Send-Ok reply');
    const shutdownWrites = proc.writes.map((w) => JSON.parse(w)).filter((w) => w.cmd === 'shutdown');
    assert.equal(shutdownWrites.length, 1, 'concurrent shutdown callers must emit exactly one shutdown line');
    assert(proc.killed === false, 'process exiting before killMs must not be sent SIGTERM');
    assert(elapsed < 1500, `cooperative shutdown took too long: ${elapsed}ms`);
  }

  // 3. Process exits WITHOUT replying to shutdown (simulates missed Send-Ok / slow teardown):
  //    shutdown() resolves on the 'exit' event itself (well under 500ms), never waiting killMs.
  {
    const fake = fakeProcessFactory();
    const worker = makeWorker(fake);
    const pingP = worker.call('ping', {}, { timeoutMs: 500 });
    const proc = fake.procs[0];
    reply(proc, { id: 1, ok: true, result: { ok: true } });
    await pingP;
    const inflight = worker.call('beat', {}, { timeoutMs: 8000 });
    const inflightRejected = assert.rejects(inflight, WorkerDeadError);
    proc.onWrite = (text) => {
      if (JSON.parse(text).cmd !== 'shutdown') return;
      setTimeout(() => {
        proc.exitCode = 0;
        proc.emit('exit', 0);
      }, 120);
    };
    const t0 = Date.now();
    await worker.shutdown({ killMs: 4000, requestMs: 1500 });
    const elapsed = Date.now() - t0;
    assert(elapsed >= 90 && elapsed < 500, `must return on exit event (~120ms), got ${elapsed}ms`);
    assert.equal(proc.killed, false, 'exited process must not be killed');
    assert.equal(worker.running, false);
    assert.equal(worker.pending.size, 0, 'exit must reject remaining pending requests');
    await inflightRejected;
  }

  // 4. Process dies between starting shutdown and writing stdin / after first shutdown:
  //    late call() while stopping must NOT spawn a replacement process.
  {
    const fake = fakeProcessFactory();
    const worker = makeWorker(fake);
    const pingP = worker.call('ping', {}, { timeoutMs: 500 });
    const proc = fake.procs[0];
    reply(proc, { id: 1, ok: true, result: { ok: true } });
    await pingP;
    proc.onWrite = (text) => {
      if (JSON.parse(text).cmd !== 'shutdown') return;
      proc.exitCode = 0;
      proc.emit('exit', 0);
    };
    await worker.shutdown();
    assert.equal(fake.procs.length, 1, 'no respawn during shutdown');
    await assert.rejects(worker.call('ping', {}, { timeoutMs: 200 }), WorkerDeadError);
    await assert.rejects(worker.call('shutdown', {}, { timeoutMs: 200 }), WorkerDeadError);
    assert.equal(fake.procs.length, 1, 'call() after real shutdown must not respawn');
    assert.equal(proc.killed, false);
  }

  // 5. Unresponsive worker: still escalates to SIGTERM within killMs and resolves promptly.
  {
    const fake = fakeProcessFactory();
    const worker = makeWorker(fake);
    const pingP = worker.call('ping', {}, { timeoutMs: 500 });
    const proc = fake.procs[0];
    reply(proc, { id: 1, ok: true, result: { ok: true } });
    await pingP;
    proc.onWrite = (text) => {
      const msg = JSON.parse(text);
      if (msg.cmd === 'shutdown') reply(proc, { id: msg.id, ok: false, error: 'busy', code: 'busy' });
    };
    const t0 = Date.now();
    await worker.shutdown({ killMs: 80, requestMs: 100 });
    const elapsed = Date.now() - t0;
    assert.equal(proc.exitSignal, 'SIGTERM');
    assert(worker.running === false, 'worker must not report running after SIGTERM');
    assert(elapsed >= 60 && elapsed < 1000, `SIGTERM escalation out of budget: ${elapsed}ms`);
    await sleep(20);
  }

  console.log('✅ worker-shutdown-budget.test.mjs 全部通过（5 组关停预算与并发合并用例 + 1 组视觉事件隔离用例）');
} finally {
  clearInterval(keepAlive);
}
