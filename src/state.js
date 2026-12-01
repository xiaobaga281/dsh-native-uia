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
  target = null;
  killed = false;
  // When the kill latch was armed (ms epoch). index.js uses the age to decide whether a mutating
  // command is the one the person stopped or their next instruction — see HALT_LATCH_MS there.
  killedAt = 0;
  // Read-only observation mode: read once at activation from DSH_NATIVE_UIA_READ_ONLY=1. The
  // desktop worker refuses every ACTION_COMMANDS delivery at the call() choke point (error code
  // read_only_mode); the observation whitelist (snapshot/find_text/parse/ocr) stays available.
  // guard.POLICY.note names the mode from the same env switch.
  readOnly = process.env.DSH_NATIVE_UIA_READ_ONLY === '1';
  pointerMode = 'background';
  // Overlay look: picked on the plugin page, persisted in settings.json, and sent with every
  // indicator command. The catalog lives in themes.js; these are only the selected ids.
  themeId = 'brand';
  styleId = 'orb';
  // The thin smoke at the capsule's inner lip is decoration, not information: it carries no state
  // and the capsule is fully legible without it. So it is the person's choice, persisted like the
  // other look settings. Default on -- it is the intended look, and a default-off decoration is a
  // feature nobody finds.
  mistOn = true;
  // Whether the activation permission request was granted. False = every delivery command is
  // refused at the worker choke point, exactly like read-only mode; observation stays available so
  // the person can see what the plugin WOULD control before deciding. Read at the choke point, not
  // cached in the client, so a future re-ask (panel button) applies to the next call immediately.
  armed = false;
  running = false;
  counters = { stepsRun: 0, actions: 0, blocked: 0, refused: 0, stepMsTotal: 0, stepSamples: 0 };
  // Mouse buttons currently held down by computer_mouse action:"down". A dangling press is a stuck
  // desktop (every later click becomes a drag), so it is tracked here and released on run end.
  heldButtons = new Set();
  // Repetition watchdog: signature -> {total, misses}. A model that keeps clicking the same point
  // (or re-invoking the same ref after a missed verify) needs to be told to change approach; the
  // alternative is an unbounded loop that looks like progress in the step list.
  attempts = new Map();
  // When the model last pressed ctrl+c (epoch ms, 0 = never). clipboard read is allowed only after
  // this, so a run cannot read whatever the user happened to have copied before it started.
  ctrlCAt = 0;

  noteAttempt(sig, ok) {
    const key = String(sig);
    const cur = this.attempts.get(key) ?? { total: 0, misses: 0 };
    cur.total += 1;
    cur.misses = ok ? 0 : cur.misses + 1;
    if (this.attempts.size > 80 && !this.attempts.has(key)) this.attempts.clear();
    this.attempts.set(key, cur);
    return cur;
  }

  clearAttempts() {
    this.attempts.clear();
  }

  /* Views shared by snapshot() and the state-class SSE frames: a partial frame must carry
     the same mapped shape a full snapshot delivers, or the panel would render two dialects.
     The emits used to carry {reason} only — the live stream kept the panel "fresh"
     (refreshing lastEventAt and suppressing the polling fallback) while delivering nothing
     the page could render, so windows/tree/target/killed/busy/pointerMode froze during live. */
  #targetView() {
    return this.target === null ? null : {
      windowId: this.target.windowId,
      appName: this.target.appName,
      title: this.target.title,
    };
  }

  #windowsView() {
    return this.windows.map((w) => ({
      windowId: w.windowId,
      appName: w.appName,
      title: w.title,
      pid: w.pid,
      rect: w.rect,
      isForeground: w.isForeground === true,
    }));
  }

  #treeView() {
    return this.tree.map((n) => ({
      ref: n.ref,
      controlType: n.controlType,
      name: n.name ?? '',
      className: n.className ?? '',
      depth: n.depth ?? 0,
      patterns: n.patterns ?? [],
      enabled: n.enabled !== false,
      isOffscreen: n.isOffscreen === true,
      rect: n.rect ?? null,
    }));
  }

  setTarget(window) {
    this.target = window ?? null;
    this.emit('state', { reason: 'target', target: this.#targetView() });
  }

  setWindows(windows) {
    this.windows = windows.slice(0, LIMITS.windows);
    this.emit('state', { reason: 'windows', windows: this.#windowsView() });
  }

  setTree(nodes, meta) {
    this.tree = nodes.slice(0, LIMITS.tree);
    this.treeMeta = meta ?? null;
    this.emit('state', { reason: 'tree', tree: this.#treeView() });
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

  holdButton(button) {
    this.heldButtons.add(String(button || 'left'));
    return true;
  }

  releaseButton(button) {
    return this.heldButtons.delete(String(button || 'left'));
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
    // Arming records WHEN. The kill latch refuses only the command that was in flight at the
    // stop instant; index.js reads this age to tell "the stopped command" from "the person's next
    // instruction". Without the timestamp every arm looked infinitely old or brand new.
    if (value === true) this.killedAt = Date.now();
    this.emit('state', { reason: 'killed', killed: this.killed });
  }

  setPointerMode(value) {
    if (value !== 'background' && value !== 'auto' && value !== 'foreground') return false;
    this.pointerMode = value;
    this.emit('state', { reason: 'pointerMode', pointerMode: value });
    return true;
  }

  setTheme(value) {
    if (typeof value !== 'string' || value === '') return false;
    this.themeId = value;
    this.emit('state', { reason: 'theme', theme: value });
    return true;
  }

  setStyle(value) {
    if (typeof value !== 'string' || value === '') return false;
    this.styleId = value;
    this.emit('state', { reason: 'style', style: value });
    return true;
  }

  setMist(value) {
    // Strict on purpose: a settings file holding "false" as a string must not turn the smoke back on.
    if (typeof value !== 'boolean') return false;
    this.mistOn = value;
    this.emit('state', { reason: 'mist', mist: value });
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
        theme: this.themeId,
        style: this.styleId,
        mist: this.mistOn === true,
        armed: this.armed === true,
        target: this.#targetView(),
        policy,
        stats: {
          stepsRun: c.stepsRun,
          actions: c.actions,
          blocked: c.blocked,
          refused: c.refused,
          avgStepMs: c.stepSamples > 0 ? Math.round(c.stepMsTotal / c.stepSamples) : 0,
        },
      },
      windows: this.#windowsView(),
      tree: this.#treeView(),
      steps: this.steps.map((s) => ({
        id: s.id,
        label: s.label,
        kind: s.kind ?? 'action',
        status: s.status,
        ms: s.ms ?? null,
        verify: s.verify ?? null,
        detail: s.detail ?? null,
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

  /**
   * What the plugin-page panel polls: the run's state plus its most recent step and log lines.
   * Deliberately not a slice of snapshot(): the panel does not draw the element tree, and polling
   * a 900-node tree every couple of seconds would be paid for nothing.
   */
  summary() {
    const last = this.steps[this.steps.length - 1] ?? null;
    return {
      running: this.running === true,
      busy: this.busy === true,
      killed: this.killed,
      pointerMode: this.pointerMode,
      theme: this.themeId,
      style: this.styleId,
      mist: this.mistOn === true,
      armed: this.armed === true,
      target: this.#targetView(),
      steps: this.counters.stepsRun,
      blocked: this.counters.blocked,
      lastStep: last === null ? null : { label: last.label ?? '', status: last.status ?? '' },
      log: this.log.slice(-3).map((l) => ({ at: new Date(l.at).toISOString().slice(11, 19), level: l.level, text: l.text })),
    };
  }
}
