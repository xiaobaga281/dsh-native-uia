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

// --- 1 + 2: observation-only run survives a gap far longer than the lease window -------------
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
  await activity.end({ reason: 'kill' });              // 面板 / Esc 终止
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

// --- 6: no third state exists (the product has only the states its switches can reach) ---------------------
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
// This is the flicker regression: the Esc watchdog polls `escape_pressed` every 40 ms. When the
// client inferred "observation = not an action", each poll renewed the lease and beat the overlay
// ~8×/s, which interleaved with the pulse tick and made the ring visibly flicker.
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

  for (let i = 0; i < 20; i++) fire('escape_pressed');   // the 40 ms watchdog
  fire('ping');
  fire('set_pointer_mode');
  fire('snapshot');
  fire('list_windows');
  fire('describe');
  fire('capture');
  fire('capture_screen');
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
  assert.deepEqual([...fired.observe].sort(), ['capture', 'capture_screen', 'describe', 'find_text', 'list_windows', 'ocr', 'pointer_target', 'prepare_batch', 'resolve_window', 'snapshot', 'wait'],
    `observation whitelist drifted: ${JSON.stringify(fired.observe)}`);
  console.log('✅ 咽喉点分类正确：内部探针（escape_pressed/ping/set_pointer_mode）静默，11 个观测命令续租');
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

// --- 10: the subtext carries batch progress (appName · last step label (N steps)) ----------------
// The pill's second line carries batch progress, not just the target app name: store.step records
// every step's label and the stepsRun counter, and all of it has to reach the overlay or the person
// watching the screen cannot tell how far the batch has gotten. The composition lives in composeSubtext()
// (activity-window.js, beside the palette — index.js only wires store into it via resolveLabel)
// and the result must reach the overlay through EVERY send site: claim's show, a claim on a live
// window (beat), observe's beat, the heartbeat beat, the stale-phase repaint, and the
// withoutIndicator restore.
{
  const { composeSubtext } = await import('../src/activity-window.js');
  const { Store } = await import('../src/state.js');

  const store = new Store();
  assert.equal(composeSubtext(store), '', 'a session with no target must keep the empty subtext');
  store.setTarget({ windowId: 'w1', appName: '记事本', title: 't' });
  assert.equal(composeSubtext(store), '记事本', 'with no steps yet the subtext stays the bare app name');
  store.step({ label: '点击 确定', status: 'passed' });
  store.step({ label: '输入 御屏', status: 'passed' });
  assert.equal(composeSubtext(store), '记事本 · 输入 御屏（2 步）', 'the subtext must name the last step and the step count');

  // The count is the RUN counter, not steps.length: the store trims steps at 200, so a long run
  // would freeze the display at exactly 200 forever if the length were read instead.
  for (let i = 0; i < 201; i++) store.step({ label: `s${i}`, status: 'passed' });
  assert.equal(store.steps.length, 200, 'the store should have trimmed steps to its cap');
  assert.equal(composeSubtext(store), '记事本 · s200（203 步）', 'the count must come from counters.stepsRun, not the trimmed steps.length');

  // Real chain end to end: real Store → real composeSubtext → ActivityWindow's subtext at all
  // six send sites. Timings: lease 600 ms keeps expiry out of the way, beat 40 ms fires one
  // heartbeat inside the 50 ms pause below.
  const composed = composeSubtext(store);
  const indicator = fakeIndicator();
  const activity = new ActivityWindow({ indicator, leaseMs: 600, beatMs: 40, resolveLabel: () => composeSubtext(store) });
  activity.claim();                                  // show
  activity.claim();                                  // beat (claim on a live acting window)
  activity.observe();                                // beat (observation renew)
  await sleep(50);                                   // beat (heartbeat)
  activity.phase = 'stopped';
  activity.claim();                                  // phase acting (stale-phase repaint)
  await activity.withoutIndicator(async () => {});   // phase hidden + acting (restore branch)
  const sent = indicator.calls.filter((c) => c.cmd === 'show' || c.cmd === 'beat' || (c.cmd === 'phase' && c.args.phase === 'acting'));
  const kinds = { show: 0, beat: 0, acting: 0 };
  for (const c of sent) {
    kinds[c.cmd === 'show' ? 'show' : c.cmd === 'beat' ? 'beat' : 'acting']++;
    assert.equal(c.args.subtext, composed, `${c.cmd} did not carry the progress subtext`);
  }
  assert(kinds.show >= 1 && kinds.beat >= 3 && kinds.acting >= 2, `a send site was not exercised: ${JSON.stringify(kinds)}`);
  console.log('✅ 指示层 subtext 携带批次进度「appName · 最近一步（N 步）」：show/beat×3/相位重绘/恢复分支全透传，计数用 stepsRun');
}

// --- 11: read-only observation mode refuses input at the choke point and never lights the overlay
// P-10: with readOnly, every ACTION_COMMANDS member is refused one layer ABOVE the halt latch —
// before busy()/claim() — so a read-only session (unattended evaluation/demo, DSH_NATIVE_UIA_
// READ_ONLY=1) cannot light the indicator at all, while the observation whitelist keeps working.
{
  const { CuaWorker } = await import('../src/worker-client.js');
  const fired = { action: [], observe: [] };
  const worker = new CuaWorker({
    readOnly: true,
    logger: () => {},
    onActionStart: (cmd) => fired.action.push(cmd),
    onObserve: (cmd) => fired.observe.push(cmd),
  });
  worker.start = () => {};
  worker.proc = { stdin: { write: () => {} }, exitCode: null, killed: false };

  // Every command that can put input on the desktop must answer read_only_mode…
  const inputs = ['act', 'commit_batch', 'launch', 'close_window', 'pointer_click', 'pointer_drag', 'pointer_scroll', 'type_text', 'key'];
  for (const cmd of inputs) {
    await assert.rejects(worker.call(cmd, {}), (error) => error.code === 'read_only_mode',
      `${cmd} was not refused in read-only mode`);
  }
  assert.equal(worker.stats.readOnlyRefused, inputs.length, 'read-only refusals are not counted in stats');
  // …and none of them may reach the claim hook: 只读会话不点亮指示层（拒绝发生在 claim 之前）。
  assert.equal(fired.action.length, 0, 'a read-only refusal claimed the overlay: 只读会话点亮了指示层');
  // 观察照常：懒派生 worker（此处 stub 掉）后走 observe 分支，续租通道不受只读影响。
  // fire-and-forget（同第 8 节）：stub 管道永不回包，await 会挂满 30 s 的 unref 超时；
  // onObserve 在 call() 内同步触发，短超时让 promise 以可捕获的方式落定。
  worker.call('snapshot', {}, { timeoutMs: 5 }).catch(() => {});
  await sleep(20);
  assert.deepEqual(fired.observe, ['snapshot'], 'an observation command did not ride the normal observe path in read-only mode');
  console.log('✅ 只读观察模式：投递类动作在咽喉点拒绝（read_only_mode）且不点亮指示层，观察命令照常');
}

// --- 12: all five plugin-page settings are read at send time, so a live repaint applies all of them
// The page can change pointerMode, theme, style, mist and captureExclude while a run is on screen.
// Each resolver is read inside #send, not captured at claim; a refresh therefore has to carry every
// new value, not just the look settings that happen to be easiest to spot.
{
  const indicator = fakeIndicator();
  const palette = {
    ringFrom: '#010203', ringTo: '#040506', pillBg: '#070809',
    pillBorder: '#0A0B0C', pillText: '#0D0E0F',
  };
  let mode = 'background';
  let style = 'orb';
  let mist = true;
  let capture = true;
  const activity = new ActivityWindow({
    indicator,
    leaseMs: 600,
    beatMs: 60,
    resolveMode: () => mode,
    resolvePalette: () => palette,
    resolveStyle: () => style,
    resolveMist: () => mist,
    resolveCaptureExclude: () => capture,
  });
  activity.claim();
  const show = indicator.calls.find((c) => c.cmd === 'show');
  assert.deepEqual(show.args.palette, palette, 'show did not carry the selected palette');
  assert.equal(show.args.style, 'orb', 'show did not carry the selected capsule style');
  assert.equal(show.args.mist, true, 'show did not carry the selected mist flag');
  assert.equal(show.args.captureExclude, true, 'show did not carry the selected capture guard');
  assert.equal(show.args.mode, 'background', 'show did not carry the selected pointer mode');

  // Move all five controls while the run stays live, then repaint exactly like the page does.
  mode = 'foreground';
  style = 'wave';
  mist = false;
  capture = false;
  assert.equal(await activity.refresh(), true, 'refresh did not repaint a live capsule');
  const repaint = indicator.calls.filter((c) => c.cmd === 'phase').at(-1);
  assert.deepEqual(repaint.args.palette, palette, 'refresh dropped the selected palette');
  assert.equal(repaint.args.style, 'wave', 'refresh dropped the newly selected capsule style');
  assert.equal(repaint.args.mist, false, 'refresh dropped the newly selected mist flag');
  assert.equal(repaint.args.captureExclude, false, 'refresh dropped the newly selected capture guard');
  assert.equal(repaint.args.mode, 'foreground', 'refresh dropped the newly selected pointer mode');
  activity.dispose();
  console.log('✅ 详情页五项配置（投递/氛围光/胶囊/薄云/截屏排除）都在发送时读取，运行中刷新一次全部生效');
}

console.log('\n全部通过：租约/心跳/观察续租/终止与重启/探针静默/静默自熄/进度 subtext/只读咽喉点/五项配置透传行为符合预期（两态）');
