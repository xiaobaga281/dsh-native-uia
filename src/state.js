import { EventEmitter } from 'node:events';

const LIMITS = { steps: 200, log: 300, blocked: 120, windows: 80, tree: 900 };

function trim(list, max) {
  while (list.length > max) list.shift();
}

export class Store extends EventEmitter {
  windows = [];
  tree = [];
  steps = [];
  blocked = [];
  log = [];
  screenshot = null;
  target = null;
  killed = false;
  pointerMode = 'background';
  running = false;
  visionRoute = false;
  counters = { stepsRun: 0, actions: 0, blocked: 0, refused: 0, stepMsTotal: 0, stepSamples: 0 };
  startedAt = Date.now();

  setTarget(window) {
    this.target = window ?? null;
    this.emit('state', { reason: 'target' });
  }

  setWindows(windows) {
    this.windows = windows.slice(0, LIMITS.windows);
    this.emit('state', { reason: 'windows' });
  }

  setTree(nodes, meta) {
    this.tree = nodes.slice(0, LIMITS.tree);
    this.treeMeta = meta ?? null;
    this.emit('state', { reason: 'tree' });
  }

  setScreenshot(entry) {
    this.screenshot = { ...entry, at: Date.now() };
    this.emit('screenshot', this.screenshot);
  }

  step(step) {
    this.steps.push({ id: `s${this.steps.length + 1}`, at: Date.now(), ...step });
    trim(this.steps, LIMITS.steps);
    this.counters.stepsRun++;
    if (typeof step.ms === 'number') {
      this.counters.stepMsTotal += step.ms;
      this.counters.stepSamples++;
    }
    this.emit('step', this.steps[this.steps.length - 1]);
    return this.steps[this.steps.length - 1];
  }

  actionDone(n = 1) {
    this.counters.actions += n;
  }

  block(entry) {
    this.blocked.push({ id: `b${this.blocked.length + 1}`, at: Date.now(), ...entry });
    trim(this.blocked, LIMITS.blocked);
    this.counters.blocked++;
    this.emit('blocked', this.blocked[this.blocked.length - 1]);
    return this.blocked[this.blocked.length - 1];
  }

  line(text, level = 'info') {
    this.log.push({ at: Date.now(), level, text });
    trim(this.log, LIMITS.log);
    this.emit('log', this.log[this.log.length - 1]);
  }

  setKilled(value) {
    this.killed = value;
    this.emit('state', { reason: 'killed' });
  }

  setPointerMode(value) {
    if (value !== 'background' && value !== 'auto' && value !== 'foreground') return false;
    this.pointerMode = value;
    this.emit('state', { reason: 'pointerMode' });
    return true;
  }

  snapshot(policy) {
    const c = this.counters;
    return {
      session: {
        busy: this.busy === true,
        running: this.running === true,
        killed: this.killed,
        pointerMode: this.pointerMode,
        target: this.target === null ? null : {
          windowId: this.target.windowId,
          appName: this.target.appName,
          title: this.target.title,
        },
        policy,
        remoteChannel: this.remoteChannel ?? 'pending',
        stats: {
          stepsRun: c.stepsRun,
          actions: c.actions,
          blocked: c.blocked,
          refused: c.refused,
          avgStepMs: c.stepSamples > 0 ? Math.round(c.stepMsTotal / c.stepSamples) : 0,
          visionRoute: this.visionRoute,
        },
      },
      windows: this.windows.map((w) => ({
        windowId: w.windowId,
        appName: w.appName,
        title: w.title,
        pid: w.pid,
        rect: w.rect,
        isForeground: w.isForeground === true,
      })),
      tree: this.tree.map((n) => ({
        ref: n.ref,
        controlType: n.controlType,
        name: n.name ?? '',
        className: n.className ?? '',
        depth: n.depth ?? 0,
        patterns: n.patterns ?? [],
        enabled: n.enabled !== false,
        isOffscreen: n.isOffscreen === true,
        rect: n.rect ?? null,
      })),
      steps: this.steps.map((s) => ({
        id: s.id,
        label: s.label,
        kind: s.kind ?? 'action',
        status: s.status,
        ms: s.ms ?? null,
        verify: s.verify ?? null,
        detail: s.detail ?? null,
        screenshotUrl: s.screenshotUrl ?? null,
      })),
      blocked: this.blocked.map((b) => ({
        id: b.id,
        reason: b.reason,
        raw: b.raw ?? null,
        at: new Date(b.at).toISOString().slice(11, 19),
      })),
      log: this.log.map((l) => ({ at: new Date(l.at).toISOString().slice(11, 19), level: l.level, text: l.text })),
    };
  }
}
