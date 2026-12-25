/**
 * Focused regression suite for ActivityWindow (no real indicator, no desktop):
 *   1. observation-only run keeps its lease while heartbeat keeps the renderer alive;
 *   2. pure observation before any action stays silent;
 *   3. unclaimed end() is a no-op;
 *   4. stop -> stopped phase -> next claim restarts acting with fresh subtext;
 *   5. strict two-state machine (acting / stopped) with stale-phase repaint;
 *   6. heartbeat does NOT renew the lease (silent runs expire cleanly, deferred when busy);
 *   7. composeSubtext carries batch progress through every send site;
 *   8. all runtime settings (mode, palette, style, ring, pill, mist, captureExclude)
 *      are evaluated at send time and repainted live; no arbitrary settings change lights an idle screen.
 *
 * Run: npm run test:lease
 */
import assert from 'node:assert/strict';
import { ActivityWindow, composeSubtext } from '../src/activity-window.js';
import { Store } from '../src/state.js';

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

// --- 1 + 2: observation-only run survives beyond a lease window; end() cleans timers ----------
{
  const indicator = fakeIndicator();
  const activity = new ActivityWindow({ indicator, leaseMs: 300, beatMs: 60 });
  activity.claim();
  assert.equal(activity.active, true, 'claim did not activate the window');
  assert.equal(indicator.calls[0].cmd, 'show', 'claim did not show the overlay');

  for (let i = 0; i < 8; i++) {
    await sleep(50);
    activity.observe();
  }
  await sleep(120);

  assert.equal(activity.active, true, 'observation-only stretch dropped the run');
  const beats = indicator.calls.filter((c) => c.cmd === 'beat').length;
  assert(beats >= 3, `heartbeat did not fire: only ${beats} beat(s)`);
  assert(!indicator.calls.some((c) => c.cmd === 'phase' && c.args.phase === 'stopped'), 'run ended while still observing');

  await activity.end({ reason: 'test' });
  const stopped = indicator.calls.find((c) => c.cmd === 'phase' && c.args.phase === 'stopped');
  assert(stopped !== undefined, 'end() did not send stopped phase');
  const after = indicator.calls.length;
  await sleep(150);
  assert.equal(indicator.calls.length, after, 'end() left a timer running');
  console.log('✅ 1. 观察期持续续租、心跳稳定，end() 收尾后无残留定时器');
}

// --- 3: observe() lights the overlay on first observation (matching official CUA behavior) ---
{
  const indicator = fakeIndicator();
  const activity = new ActivityWindow({ indicator, leaseMs: 200, beatMs: 50 });
  activity.observe();
  assert.equal(activity.active, true, 'first observe() did not light the overlay');
  assert.equal(indicator.calls[0].cmd, 'show', 'first observe() did not send show');
  activity.observe();
  assert.equal(indicator.calls.at(-1).cmd, 'beat', 'second observe() did not renew with beat');
  await activity.settle({ reason: 'turn ended', holdMs: 80 });
  assert.equal(activity.active, true, 'settle() dropped overlay before holdMs elapsed');
  assert.equal(activity.phase, 'holding', 'settle() did not enter holding phase');
  await sleep(130);
  assert.equal(activity.active, false, 'settle() never ended after holdMs elapsed');
  assert.equal(activity.phase, 'stopped', 'settle() did not transition to stopped');
  console.log('✅ 2. 首次观察自动点亮指示层，settle() 按 holdMs 平滑滞留后收尾');
}

// --- 4: unclaimed end() is a no-op ------------------------------------------------------------
{
  const indicator = fakeIndicator();
  const activity = new ActivityWindow({ indicator, leaseMs: 200, beatMs: 50 });
  await activity.end({ reason: 'nothing running' });
  assert.equal(indicator.calls.length, 0, 'end() on inactive window sent a command');
  activity.claim();
  assert.equal(activity.active, true);
  assert.equal(indicator.calls[0].cmd, 'show');
  activity.dispose();
  console.log('✅ 3. 未激活时 end() 静默，真 claim 才点亮');
}

// --- 5: stop -> restart -----------------------------------------------------------------------
{
  const indicator = fakeIndicator();
  const activity = new ActivityWindow({ indicator, leaseMs: 300, beatMs: 60 });
  activity.claim();
  await activity.end({ reason: 'kill', emergency: true });
  assert.equal(activity.active, false);
  assert.equal(activity.phase, 'stopped');
  const stopped = indicator.calls.find((c) => c.cmd === 'phase' && c.args.phase === 'stopped');
  assert(stopped !== undefined);
  assert.equal(stopped.args.emergency, true, 'emergency stops must skip the return sweep');
  assert.equal(indicator.calls.filter((c) => c.cmd === 'phase').length, 1);

  activity.claim();
  assert.equal(activity.active, true);
  assert.equal(activity.phase, 'acting');
  const showsAfter = indicator.calls.slice(indicator.calls.indexOf(stopped) + 1).filter((c) => c.cmd === 'show');
  assert.equal(showsAfter.length, 1);
  assert.equal(showsAfter[0].args.phase, 'acting');
  assert.equal(typeof showsAfter[0].args.subtext, 'string');
  assert(showsAfter[0].args.idleHideMs !== undefined);
  activity.dispose();
  console.log('✅ 4. 终止后下一次 claim 正常重新点亮（show + acting + 新 subtext）');
}

// --- 6: strict two-state machine & stale-phase repaint ----------------------------------------
{
  const indicator = fakeIndicator();
  const activity = new ActivityWindow({ indicator, leaseMs: 200, beatMs: 50 });
  assert.equal(typeof activity.waiting, 'undefined');
  assert.equal(typeof activity.resume, 'function', 'resume is available to cancel a settle hold');
  activity.claim();
  activity.claim();
  assert.deepEqual(indicator.calls.filter((c) => c.cmd === 'phase').map((c) => c.args.phase), []);
  activity.dispose();

  const indicator2 = fakeIndicator();
  const activity2 = new ActivityWindow({ indicator: indicator2, leaseMs: 300, beatMs: 60 });
  activity2.claim();
  activity2.phase = 'stopped';
  activity2.claim();
  assert.deepEqual(indicator2.calls.filter((c) => c.cmd === 'phase').map((c) => c.args.phase), ['acting']);
  activity2.dispose();
  console.log('✅ 5. 严格两态（acting/stopped），连点无多余相位切换，陈旧相位可重绘');
}

// --- 7: heartbeat feeds renderer without extending lease; busy defers expiry ------------------
{
  const indicator = fakeIndicator();
  const activity = new ActivityWindow({ indicator, leaseMs: 150, beatMs: 40 });
  activity.claim();
  await sleep(520);
  assert.equal(activity.active, false, 'silent run never expired (immortal capsule)');
  assert(indicator.calls.some((c) => c.cmd === 'phase' && c.args.phase === 'stopped'));
  assert(indicator.calls.filter((c) => c.cmd === 'beat').length >= 3);
  const after = indicator.calls.length;
  await sleep(150);
  assert.equal(indicator.calls.length, after, 'dead run kept beating');

  const ind2 = fakeIndicator();
  let busy = true;
  const activity2 = new ActivityWindow({ indicator: ind2, canEnd: () => !busy, leaseMs: 100, beatMs: 40 });
  activity2.claim();
  await sleep(250);
  assert.equal(activity2.active, true, 'lease expired mid-action while busy');
  busy = false;
  await sleep(250);
  assert.equal(activity2.active, false, 'deferred lease never ended after busy cleared');
  console.log('✅ 6. 心跳不续租，静默必熄灭；动作在飞时推迟收尾');
}

// --- 8: composeSubtext carries progress through all send sites --------------------------------
{
  const store = new Store();
  assert.equal(composeSubtext(store), '');
  store.setTarget({ windowId: 'w1', appName: '记事本', title: 't' });
  assert.equal(composeSubtext(store), '记事本');
  store.step({ label: '点击 确定', status: 'passed' });
  store.step({ label: '输入 御屏', status: 'passed' });
  assert.equal(composeSubtext(store), '记事本 · 输入 御屏（2 步）');
  for (let i = 0; i < 201; i++) store.step({ label: `s${i}`, status: 'passed' });
  assert.equal(store.steps.length, 200);
  assert.equal(composeSubtext(store), '记事本 · s200（203 步）');

  const composed = composeSubtext(store);
  const indicator = fakeIndicator();
  const activity = new ActivityWindow({ indicator, leaseMs: 600, beatMs: 40, resolveLabel: () => composeSubtext(store) });
  activity.claim();
  activity.claim();
  activity.observe();
  await sleep(50);
  activity.phase = 'stopped';
  activity.claim();
  await activity.refresh();
  const sent = indicator.calls.filter((c) => c.cmd === 'show' || c.cmd === 'beat' || (c.cmd === 'phase' && c.args.phase === 'acting'));
  for (const c of sent) {
    assert.equal(c.args.subtext, composed, `${c.cmd} dropped progress subtext`);
  }
  activity.dispose();
  console.log('✅ 7. 进度 subtext 在 show/beat/相位重绘/refresh 全透传');
}

// --- 9: runtime settings (mode/palette/style/ring/pill/mist/captureExclude) live repaint ------
{
  const indicator = fakeIndicator();
  const palette = {
    ringFrom: '#010203', ringTo: '#040506', pillBg: '#070809',
    pillBorder: '#0A0B0C', pillText: '#0D0E0F',
  };
  let mode = 'background';
  let style = 'orb';
  let ring = true;
  let pill = true;
  let mist = true;
  let capture = true;
  const activity = new ActivityWindow({
    indicator,
    leaseMs: 600,
    beatMs: 60,
    resolveMode: () => mode,
    resolvePalette: () => palette,
    resolveStyle: () => style,
    resolveRing: () => ring,
    resolvePill: () => pill,
    resolveMist: () => mist,
    resolveCaptureExclude: () => capture,
  });
  activity.claim();
  const show = indicator.calls.find((c) => c.cmd === 'show');
  assert.deepEqual(show.args.palette, palette);
  assert.equal(show.args.style, 'orb');
  assert.equal(show.args.ring, true);
  assert.equal(show.args.pill, true);
  assert.equal(show.args.mist, true);
  assert.equal(show.args.captureExclude, true);
  assert.equal(show.args.mode, 'background');
  assert.equal(show.args.livePreview, undefined, 'external WPF livePreview field must not be sent');

  mode = 'foreground';
  style = 'inverse';
  ring = false;
  pill = false;
  mist = false;
  capture = false;
  assert.equal(await activity.refresh(), true);
  const repaint = indicator.calls.filter((c) => c.cmd === 'phase').at(-1);
  assert.deepEqual(repaint.args.palette, palette);
  assert.equal(repaint.args.style, 'inverse');
  assert.equal(repaint.args.ring, false);
  assert.equal(repaint.args.pill, false);
  assert.equal(repaint.args.mist, false);
  assert.equal(repaint.args.captureExclude, false);
  assert.equal(repaint.args.mode, 'foreground');
  await activity.end({ reason: 'settings-test' });
  const afterStop = indicator.calls.length;
  for (const enabled of [true, false]) {
    ring = pill = mist = enabled;
    style = enabled ? 'orb' : 'inverse';
    assert.equal(await activity.refresh(), false, 'idle refresh is silent regardless of visual switches');
    assert.equal(indicator.calls.length, afterStop, 'stopped state cannot be revived by an appearance change');
  }
  await activity.dispose();
  console.log('✅ 8. 全部外观与行为配置实时读取并透传，停止及空闲时外观更新不点亮');
}

// --- 9: a new turn resumes a pending settle hold instead of letting the old timer hide it ----
{
  const indicator = fakeIndicator();
  const activity = new ActivityWindow({ indicator, leaseMs: 600, beatMs: 60 });
  activity.claim();
  await activity.settle({ reason: 'turn ended', holdMs: 80 });
  assert.equal(activity.phase, 'holding');
  assert.equal(await activity.resume(), true, 'resume must cancel the pending settle hold');
  assert.equal(activity.phase, 'acting');
  assert.equal(activity.graceTimer, null, 'settle timer must be cleared on resume');
  await sleep(130);
  assert.equal(activity.active, true, 'resumed activity must stay visible past the old hold deadline');
  const phase = indicator.calls.filter((c) => c.cmd === 'phase').at(-1);
  assert.equal(phase.args.phase, 'acting');
  await activity.end({ reason: 'done' });
  await sleep(30);
  assert.equal(activity.active, false);
  console.log('✅ 9. 新 turn 的 resume() 取消待执行的 settle 计时并恢复 acting');
}

// An operation can arrive before turn/start. It must independently cancel the old hold.
for (const entry of ['claim', 'observe']) {
  const indicator = fakeIndicator();
  const activity = new ActivityWindow({ indicator, leaseMs: 1000, beatMs: 35, resolveTargetHwnd: () => 42 });
  activity.claim();
  await activity.settle({ holdMs: 80 });
  const before = indicator.calls.length;
  activity[entry]({ visible: true });
  assert.equal(activity.phase, 'acting');
  assert.equal(activity.graceTimer, null);
  assert.ok(activity.timer && activity.heartbeat);
  const first = indicator.calls[before];
  if (entry === 'observe') assert.equal(first.args.targetHwnd, 42);
  else assert.equal(first.args.mode, 'foreground');
  assert.equal(await activity.resume(), false, 'late turn/start must not resume twice');
  await sleep(140);
  assert.equal(activity.active, true);
  assert.equal(indicator.calls.filter(c => c.cmd === 'show').length, 1);
  assert(!indicator.calls.some(c => c.args?.phase === 'stopped'));
  assert(indicator.calls.slice(before + 1).some(c => c.cmd === 'beat'));
  await activity.end();
  console.log(`✅ ${entry} 独立取消旧收尾并恢复心跳，不重复显示`);
}

console.log('\n🎉 test:lease 全部通过');
