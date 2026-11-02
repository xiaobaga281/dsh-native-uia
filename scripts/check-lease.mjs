/**
 * Focused check of the overlay lease fix (no real indicator, no desktop):
 *
 * 1. a run that only observes keeps its lease — the bug was that the lease renewed only on the
 *    next *mutating* action, so a long think gap dropped the capsule mid-run;
 * 2. the heartbeat beats on its own while a run is active;
 * 3. observation before any action never claims (a read-only session must not light the screen);
 * 4. end() stops the lease and the heartbeat.
 *
 * Run: node scripts/check-lease.mjs
 */
import assert from 'node:assert';
import { ActivityWindow } from '../src/activity-window.js';

function fakeIndicator() {
  const calls = [];
  return {
    calls,
    async call(cmd, args) {
      calls.push({ cmd, args });
      return { ok: true };
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- 1 + 2: observation-only run survives a gap far longer than the old 90 s lease -------------
{
  const indicator = fakeIndicator();
  // Tiny timings so the test runs in milliseconds: lease 300 ms, beat 60 ms — the same ratios as
  // production (300 s / 30 s) with the same code path.
  const activity = new ActivityWindow({ indicator, leaseMs: 300, beatMs: 60 });
  activity.claim();
  assert.equal(activity.active, true, 'claim did not activate the window');
  assert.equal(indicator.calls[0].cmd, 'show', 'claim did not show the overlay');

  // Observed steps only (what computer_snapshot / computer_windows do inside a run).
  for (let i = 0; i < 8; i++) {
    await sleep(50);
    activity.observe();          // renews the lease...
  }
  await sleep(120);              // ...and the heartbeat covers the gaps between them

  assert.equal(activity.active, true, 'a long observation-only stretch dropped the run (the bug)');
  const beats = indicator.calls.filter((c) => c.cmd === 'beat').length;
  assert(beats >= 3, `heartbeat did not fire: only ${beats} beat(s)`);
  assert(!indicator.calls.some((c) => c.cmd === 'phase' && c.args.phase === 'stopped'), 'the run was收尾 while it was still observing');

  await activity.end({ reason: 'test' });
  const stopped = indicator.calls.find((c) => c.cmd === 'phase' && c.args.phase === 'stopped');
  assert(stopped !== undefined, 'end() did not send the stopped phase');
  const after = indicator.calls.length;
  await sleep(150);
  assert.equal(indicator.calls.length, after, 'end() left a timer running (heartbeat or lease)');
  console.log('✅ 观察期不再掉租约：心跳持续、end() 收尾后无残留定时器');
}

// --- 3: pure observation must not light the overlay -------------------------------------------
{
  const indicator = fakeIndicator();
  const activity = new ActivityWindow({ indicator, leaseMs: 200, beatMs: 50 });
  activity.observe();
  activity.observe();
  await sleep(80);
  assert.equal(activity.active, false, 'observe() claimed a run that never acted');
  assert.equal(indicator.calls.length, 0, 'observe() talked to the overlay before any action');
  console.log('✅ 只读会话不点亮指示层（observe 前无 action 时静默）');
}

// --- 4: an unclaimed end() is a no-op (never sends a stray phase) ------------------------------
{
  const indicator = fakeIndicator();
  const activity = new ActivityWindow({ indicator, leaseMs: 200, beatMs: 50 });
  await activity.end({ reason: 'nothing was running' });
  assert.equal(indicator.calls.length, 0, 'end() on an inactive window still sent a command');
  console.log('✅ 未激活时 end() 不发命令');
}

// --- 5: kill stops the run, and the next action restarts the same capsule -----------------------
{
  const indicator = fakeIndicator();
  const activity = new ActivityWindow({ indicator, leaseMs: 300, beatMs: 60 });
  activity.claim();
  await activity.end({ reason: 'kill' });              // control-page 终止
  assert.equal(activity.active, false, 'end() left the window active');
  assert.equal(activity.phase, 'stopped', 'the window does not report stopped after a kill');
  const stopped = indicator.calls.find((c) => c.cmd === 'phase' && c.args.phase === 'stopped');
  assert(stopped !== undefined, 'end() did not paint the stopped phase');
  assert(indicator.calls.filter((c) => c.cmd === 'phase').length === 1, 'a stop painted more than the one phase it should');

  activity.claim();                                   // the documented restart path
  assert.equal(activity.active, true, 'the next action did not restart the capsule');
  assert.equal(activity.phase, 'acting', 'the window does not report acting after the restart');
  // `end()` left the window inactive, so the restart goes through `show` (which carries
  // phase:'acting'), not through a second `phase` command. Either way the pill must come
  // back as acting with a fresh label, never sit on the stale "stopped" wording.
  const phases = indicator.calls
    .filter((c) => c.cmd === 'phase')
    .map((c) => c.args.phase);
  assert.deepEqual(phases, ['stopped'], `the stop painted ${JSON.stringify(phases)}`);
  const showsAfter = indicator.calls.slice(indicator.calls.indexOf(stopped) + 1).filter((c) => c.cmd === 'show');
  assert.equal(showsAfter.length, 1, `expected one show for the restart, got ${showsAfter.length}`);
  assert.equal(showsAfter[0].args.phase, 'acting', 'the restart did not come back as acting');
  assert(typeof showsAfter[0].args.subtext === 'string', 'the restart did not carry the subtext, so the second line went stale');
  assert(showsAfter[0].args.idleHideMs !== undefined, 'the restart did not re-arm the idle watchdog');
  console.log('✅ 终止→「御屏 · 已停止」→ 下一次动作重新点亮胶囊（show + acting + 新 subtext）');
}

// --- 6: no third state exists (the paused state was removed from the product) ---------------------
{
  const indicator = fakeIndicator();
  const activity = new ActivityWindow({ indicator, leaseMs: 200, beatMs: 50 });
  assert.equal(typeof activity.waiting, 'undefined', 'waiting() is back: a state no switch can reach is dead code');
  assert.equal(typeof activity.resume, 'undefined', 'resume() is back: nothing can resume a run that cannot pause');
  activity.claim();
  activity.claim();                                   // two claims in a row must stay in acting
  const phases = indicator.calls.filter((c) => c.cmd === 'phase').map((c) => c.args.phase);
  assert.deepEqual(phases, [], `a claim produced a phase change: ${JSON.stringify(phases)}`);

  // The one remaining `phase: 'acting'` sender: a claim on a live window that is not acting
  // (defensive — nothing sets that today, but the branch must not go untested and drift).
  const indicator2 = fakeIndicator();
  const activity2 = new ActivityWindow({ indicator: indicator2, leaseMs: 300, beatMs: 60 });
  activity2.claim();
  activity2.phase = 'stopped';                        // simulate a stale non-acting phase
  activity2.claim();
  const phases2 = indicator2.calls.filter((c) => c.cmd === 'phase').map((c) => c.args.phase);
  assert.deepEqual(phases2, ['acting'], `the stale phase was not repainted: ${JSON.stringify(phases2)}`);
  const flip = indicator2.calls.find((c) => c.cmd === 'phase');
  assert(typeof flip.args.subtext === 'string' && typeof flip.args.mode === 'string', 'the phase flip did not carry subtext+mode');
  console.log('✅ 只有 acting/stopped 两态；连点动作不产生多余相位切换；陈旧相位会被重绘');
}

// --- 7: an unclaimed claim lights the screen; an unclaimed end() does not -------------------------
{
  const indicator = fakeIndicator();
  const activity = new ActivityWindow({ indicator, leaseMs: 200, beatMs: 50 });
  await activity.end({ reason: 'nothing was running' });
  assert.equal(activity.active, false, 'end() on an inactive window activated it');
  assert.equal(indicator.calls.length, 0, 'end() on an inactive window still sent a command');
  activity.claim();
  assert.equal(activity.active, true, 'a real claim did not start the overlay');
  assert.equal(indicator.calls[0].cmd, 'show', 'a claim did not show the overlay');
  console.log('✅ 未激活时 end() 静默；真 claim 才点亮（show）');
}

// --- 8: the choke point classifies commands, and internal probes stay silent ---------------------
// This is the flicker regression: the Esc watchdog polls `escape_pressed` every 120 ms. When the
// client inferred "observation = not an action", each poll renewed the lease and beat the overlay
// ~8×/s, which interleaved with the 100 ms pulse and made the ring visibly flicker.
{
  const { CuaWorker } = await import('../src/worker-client.js');
  const fired = { action: [], observe: [] };
  const worker = new CuaWorker({
    logger: () => {},
    onActionStart: (cmd) => fired.action.push(cmd),
    onObserve: (cmd) => fired.observe.push(cmd),
  });
  // Never spawn PowerShell: the classification runs before the request is written, and the
  // returned promise is deliberately left pending (we only assert which hook fired).
  worker.start = () => {};
  worker.proc = { stdin: { write: () => {} }, exitCode: null, killed: false };

  const fire = (cmd) => { worker.call(cmd, {}, { timeoutMs: 5 }).catch(() => {}); };

  for (let i = 0; i < 20; i++) fire('escape_pressed');   // the 120 ms watchdog
  fire('ping');
  fire('set_pointer_mode');
  fire('snapshot');
  fire('list_windows');
  fire('describe');
  fire('capture');
  fire('ocr');
  fire('wait');
  fire('prepare_batch');
  fire('find_text');
  fire('resolve_window');
  fire('pointer_target');
  fire('act');
  fire('pointer_click');
  await sleep(30);

  assert.deepEqual(fired.observe.filter((c) => c === 'escape_pressed'), [],
    'escape_pressed renewed the lease: the Esc watchdog would beat the overlay ~8×/s and the ring would flicker');
  // Only the two real input commands fired here may reach the action hook; the probes must not.
  assert.deepEqual([...fired.action].sort(), ['act', 'pointer_click'],
    `the action hook saw ${JSON.stringify(fired.action)}: a probe leaked into it`);
  assert.deepEqual([...fired.observe].sort(), ['capture', 'describe', 'find_text', 'list_windows', 'ocr', 'pointer_target', 'prepare_batch', 'resolve_window', 'snapshot', 'wait'],
    `observation whitelist drifted: ${JSON.stringify(fired.observe)}`);
  console.log('✅ 咽喉点分类正确：内部探针（escape_pressed/ping/set_pointer_mode）静默，10 个观测命令续租');
}

// --- 9: the heartbeat renders, but a SILENT run still goes out (the 用完不停止 regression) -------
// The immortal-capsule bug: the heartbeat re-armed the lease every 30 s, so a run the model never
// closed with computer_done beat forever and the overlay never stopped. The lease must expire on
// real-activity silence alone — while the beat keeps the renderer fed up to that moment.
{
  const indicator = fakeIndicator();
  const activity = new ActivityWindow({ indicator, leaseMs: 150, beatMs: 40 });
  activity.claim();                                    // one action starts the run…
  await sleep(520);                                    // …then total silence: >3 lease periods
  assert.equal(activity.active, false, 'a silent run is still alive: the heartbeat renewed the lease again (immortal capsule)');
  const stopped = indicator.calls.find((c) => c.cmd === 'phase' && c.args.phase === 'stopped');
  assert(stopped !== undefined, 'the expired run did not paint 已停止 on the way out');
  const beats = indicator.calls.filter((c) => c.cmd === 'beat').length;
  assert(beats >= 3, `the heartbeat stopped feeding the renderer before expiry: only ${beats} beat(s)`);
  const after = indicator.calls.length;
  await sleep(150);
  assert.equal(indicator.calls.length, after, 'a dead run is still beating');

  // Expiry must defer, not fire, while one command is genuinely in flight.
  const ind2 = fakeIndicator();
  let busy = true;
  const activity2 = new ActivityWindow({ indicator: ind2, canEnd: () => !busy, leaseMs: 100, beatMs: 40 });
  activity2.claim();
  await sleep(250);                                    // two lease periods… but busy
  assert.equal(activity2.active, true, 'the lease expired mid-action and dropped the capsule during real work');
  busy = false;
  await sleep(250);                                    // …then silence: it must go out
  assert.equal(activity2.active, false, 'after busy cleared, the deferred lease never ended the run');
  console.log('✅ 心跳只喂渲染不续租：静默 run 在租约内必熄灭；动作在飞时过期推迟而非硬收');
}

console.log('\n全部通过：租约/心跳/观察续租/终止与重启/探针静默/静默自熄 行为符合预期（两态）');
