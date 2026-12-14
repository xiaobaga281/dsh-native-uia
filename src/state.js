import { normalizeRuleList } from './guard.js';

const LIMITS = { steps: 200, log: 300 };

function trim(list, max) {
  while (list.length > max) list.shift();
}

export class Store {
  steps = [];
  log = [];
  target = null;
  killed = false;
  readOnly = process.env.DSH_NATIVE_UIA_READ_ONLY === '1';
  customKeywords = [];
  customApps = [];
  indicatorScreens = 0;
  // Controls official CUA's `cuaInputPreference.blocked`:
  //   background / auto => blockSystemInput=true (background PostMessage + UIA only, never steals focus)
  //   foreground        => blockSystemInput=false (allows explicit useSystemInput:true when needed)
  pointerMode = 'background';
  // Overlay look: picked on the plugin page, persisted in settings.json, sent to indicator-server.ps1.
  themeId = 'brand';
  styleId = 'orb';
  ringOn = process.env.DSH_INDICATOR_RING !== '0';
  pillOn = process.env.DSH_INDICATOR_PILL !== '0';
  mistOn = true;
  captureExclude = process.env.DSH_INDICATOR_CAPTURE_EXCLUDE !== '0';
  // In-app DSH GPU app-cast / fallback WGC floating live preview.
  livePreview = process.env.DSH_INDICATOR_LIVE_PREVIEW !== '0';
  // Official Direct3D12 per-window highlight & pointer click ripple animations (`dsh-cua-animations`).
  winAnimOn = process.env.DSH_INDICATOR_WIN_ANIM !== '0';
  running = false;
  busy = false;
  counters = { stepsRun: 0, actions: 0, stepMsTotal: 0, stepSamples: 0 };

  #targetView() {
    return this.target === null ? null : {
      windowId: String(this.target.windowId ?? ''),
      hwnd: Number(this.target.hwnd ?? this.target.windowId ?? 0) || 0,
      appName: this.target.appName ?? '',
      title: this.target.title ?? '',
    };
  }

  setTarget(window) {
    this.target = window ?? null;
  }

  step(step) {
    this.steps.push({ id: `s${this.steps.length + 1}`, at: Date.now(), ...step });
    trim(this.steps, LIMITS.steps);
    this.counters.stepsRun += 1;
    if (typeof step.ms === 'number') {
      this.counters.stepMsTotal += step.ms;
      this.counters.stepSamples += 1;
    }
    return this.steps[this.steps.length - 1];
  }

  actionDone(n = 1) {
    this.counters.actions += n;
  }

  line(text, level = 'info') {
    this.log.push({ at: Date.now(), level, text });
    trim(this.log, LIMITS.log);
  }

  setKilled(value) {
    this.killed = value === true;
  }

  setPointerMode(value) {
    if (value !== 'background' && value !== 'auto' && value !== 'foreground') return false;
    this.pointerMode = value;
    return true;
  }

  setTheme(value) {
    if (typeof value !== 'string' || value === '') return false;
    this.themeId = value;
    return true;
  }

  setStyle(value) {
    if (typeof value !== 'string' || value === '') return false;
    this.styleId = value;
    return true;
  }

  setRing(value) {
    if (typeof value !== 'boolean') return false;
    this.ringOn = value;
    return true;
  }

  setPill(value) {
    if (typeof value !== 'boolean') return false;
    this.pillOn = value;
    return true;
  }

  setMist(value) {
    if (typeof value !== 'boolean') return false;
    this.mistOn = value;
    return true;
  }

  setCaptureExclude(value) {
    if (typeof value !== 'boolean') return false;
    this.captureExclude = value;
    return true;
  }

  setLivePreview(value) {
    if (typeof value !== 'boolean') return false;
    this.livePreview = value;
    return true;
  }

  setWinAnim(value) {
    if (typeof value !== 'boolean') return false;
    this.winAnimOn = value;
    return true;
  }

  setReadOnly(value) {
    if (typeof value !== 'boolean') return false;
    this.readOnly = value;
    return true;
  }

  setCustomGuard({ keywords, apps } = {}) {
    if (keywords !== undefined) this.customKeywords = normalizeRuleList(keywords, { lowercase: false });
    if (apps !== undefined) this.customApps = normalizeRuleList(apps, { lowercase: false });
    return { customKeywords: [...this.customKeywords], customApps: [...this.customApps] };
  }

  setIndicatorScreens(count) {
    const n = Number(count);
    if (!Number.isFinite(n) || n < 0) return false;
    this.indicatorScreens = Math.floor(n);
    return true;
  }

  snapshot(policy) {
    const c = this.counters;
    return {
      session: {
        busy: this.busy === true,
        running: this.running === true,
        killed: this.killed,
        readOnly: this.readOnly === true,
        customKeywords: [...this.customKeywords],
        customApps: [...this.customApps],
        indicatorScreens: this.indicatorScreens,
        pointerMode: this.pointerMode,
        theme: this.themeId,
        style: this.styleId,
        ring: this.ringOn === true,
        pill: this.pillOn === true,
        mist: this.mistOn === true,
        captureExclude: this.captureExclude === true,
        livePreview: this.livePreview === true,
        target: this.#targetView(),
        policy,
        stats: {
          stepsRun: c.stepsRun,
          actions: c.actions,
          avgStepMs: c.stepSamples > 0 ? Math.round(c.stepMsTotal / c.stepSamples) : 0,
        },
      },
      steps: this.steps.map((s) => ({
        id: s.id,
        label: s.label,
        kind: s.kind ?? 'action',
        status: s.status,
        ms: s.ms ?? null,
        detail: s.detail ?? null,
      })),
      log: this.log.map((l) => ({ at: new Date(l.at).toISOString().slice(11, 19), level: l.level, text: l.text })),
    };
  }

  summary() {
    const last = this.steps[this.steps.length - 1] ?? null;
    return {
      running: this.running === true,
      busy: this.busy === true,
      killed: this.killed,
      readOnly: this.readOnly === true,
      customKeywords: [...this.customKeywords],
      customApps: [...this.customApps],
      indicatorScreens: this.indicatorScreens,
      pointerMode: this.pointerMode,
      theme: this.themeId,
      style: this.styleId,
      ring: this.ringOn === true,
      pill: this.pillOn === true,
      mist: this.mistOn === true,
      captureExclude: this.captureExclude === true,
      livePreview: this.livePreview === true,
      winAnim: this.winAnimOn === true,
      target: this.#targetView(),
      steps: this.counters.stepsRun,
      lastStep: last === null ? null : { label: last.label ?? '', status: last.status ?? '' },
      log: this.log.slice(-3).map((l) => ({ at: new Date(l.at).toISOString().slice(11, 19), level: l.level, text: l.text })),
    };
  }
}
