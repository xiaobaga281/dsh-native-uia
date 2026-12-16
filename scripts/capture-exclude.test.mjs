import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { ActivityWindow } from '../src/activity-window.js';
import { Store } from '../src/state.js';

/**
 * Focused regressions for the opt-in capture-exclusion switch:
 *   - Host store, activity payloads and the indicator worker all default to OFF.
 *   - Clicking the off switch only opens the warning dialog; nothing is written.
 *   - Cancel / Escape / backdrop keep it off and return focus.
 *   - Confirm performs the existing { kind: 'capture', captureExclude: true } write.
 *   - Turning an enabled switch off skips the dialog and writes false immediately.
 *
 * Run: npm run test:capture
 */

// --- Host defaults and payload propagation (no worker process is spawned) --------------------
{
  const previous = process.env.DSH_INDICATOR_CAPTURE_EXCLUDE;
  try {
    delete process.env.DSH_INDICATOR_CAPTURE_EXCLUDE;
    const defaults = new Store();
    assert.equal(defaults.captureExclude, false, 'Store must default capture exclusion off');
    assert.equal(defaults.summary().captureExclude, false);
    assert.equal(defaults.setCaptureExclude(true), true);
    assert.equal(defaults.summary().captureExclude, true);
    for (const value of ['1', 'true', 'yes']) {
      process.env.DSH_INDICATOR_CAPTURE_EXCLUDE = value;
      assert.equal(new Store().captureExclude, value === '1', `only explicit 1 should opt in, got env=${value}`);
    }
    process.env.DSH_INDICATOR_CAPTURE_EXCLUDE = '0';
    assert.equal(new Store().captureExclude, false);
  } finally {
    if (previous === undefined) delete process.env.DSH_INDICATOR_CAPTURE_EXCLUDE;
    else process.env.DSH_INDICATOR_CAPTURE_EXCLUDE = previous;
  }

  const calls = [];
  const defaultActivity = new ActivityWindow({
    indicator: { async call(cmd, args) { calls.push({ cmd, args }); return {}; } },
  });
  defaultActivity.claim();
  assert.equal(calls[0].cmd, 'show');
  assert.equal(calls[0].args.captureExclude, false, 'an omitted resolver must send captureExclude=false');
  await defaultActivity.end({ reason: 'test' });

  const optedInCalls = [];
  const optedInActivity = new ActivityWindow({
    indicator: { async call(cmd, args) { optedInCalls.push({ cmd, args }); return {}; } },
    resolveCaptureExclude: () => true,
  });
  optedInActivity.claim();
  assert.equal(optedInCalls[0].args.captureExclude, true, 'an explicit true resolver must still opt in');
  await optedInActivity.end({ reason: 'test' });

  const root = new URL('../', import.meta.url);
  const worker = readFileSync(new URL('worker/indicator-server.ps1', root), 'utf8');
  assert.match(worker, /captureExclude = EnvInt 'DSH_INDICATOR_CAPTURE_EXCLUDE' 0\b/, 'indicator worker must default capture exclusion off');
  const host = readFileSync(new URL('src/index.js', root), 'utf8');
  assert(host.includes('resolveCaptureExclude: () => store.captureExclude === true'), 'host must pass only an explicit true preference to the activity window');

  // Regression: the saved preference arrives on show/beat/phase. It has to be remembered BEFORE
  // the window is made visible; setting WDA_EXCLUDEFROMCAPTURE on an already-visible window makes
  // DWM recompose it and reads as a blink on the physical monitor.
  for (const fn of ['Cmd-Show', 'Cmd-Beat', 'Cmd-Phase']) {
    const start = worker.indexOf(`function ${fn}(`);
    assert(start >= 0, `${fn} missing from indicator worker`);
    const body = worker.slice(start, worker.indexOf('\nfunction ', start + 1));
    const syncAt = body.indexOf('Sync-CapturePreference $wantCapture');
    assert(syncAt >= 0, `${fn} must sync the capture preference before drawing`);
    for (const marker of ['Show-Overlay', '.Show()', 'Set-PhaseInPlace']) {
      const at = body.indexOf(marker);
      if (at >= 0) assert(syncAt < at, `${fn}: Sync-CapturePreference must run before ${marker}`);
    }
  }
  const showStart = worker.indexOf('function Show-Overlay(');
  const showBody = worker.slice(showStart, worker.indexOf('\nfunction ', showStart + 1));
  const prepareAt = showBody.indexOf('Prepare-OverlayForShow');
  const firstShowAt = showBody.indexOf('$win.Show()');
  assert(prepareAt >= 0 && firstShowAt >= 0 && prepareAt < firstShowAt,
    'Show-Overlay must create the HWND and set the capture affinity before Show()');
  const prepareStart = worker.indexOf('function Prepare-OverlayForShow');
  assert(prepareStart >= 0, 'Prepare-OverlayForShow missing');
  const prepareBody = worker.slice(prepareStart, worker.indexOf('\nfunction ', prepareStart + 1));
  assert(prepareBody.includes('EnsureHandle()'), 'Prepare-OverlayForShow must create the HWND before Show()');
  assert(prepareBody.indexOf('Set-CaptureExclusion') < prepareBody.indexOf('$win.Show()') || !prepareBody.includes('$win.Show()'),
    'Prepare-OverlayForShow must apply the affinity before any Show()');
  assert(!/hide-during-capture/.test(worker), 'stale hide-during-capture fallback wording in indicator worker');
}

// A tiny synchronous hooks renderer, just enough to exercise client.js without adding dependencies.
const Fragment = Symbol('Fragment');
let dirty = false;
let currentInst = null;
let currentIndex = 0;
const instances = new Map();
let visited = [];

function sameDeps(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
}
function slot(init) {
  const inst = currentInst;
  const i = currentIndex++;
  if (inst.hooks.length <= i) inst.hooks.push(init());
  return inst.hooks[i];
}
const react = {
  Fragment,
  createElement(type, props, ...children) {
    const flat = [];
    const push = (child) => {
      if (Array.isArray(child)) child.forEach(push);
      else if (child !== null && child !== undefined && child !== false && child !== true) flat.push(child);
    };
    children.forEach(push);
    return { type, props: { ...(props ?? {}), children: flat } };
  },
  useState(initial) {
    const cell = slot(() => ({ kind: 'state', value: typeof initial === 'function' ? initial() : initial }));
    const set = (next) => {
      const value = typeof next === 'function' ? next(cell.value) : next;
      if (!Object.is(value, cell.value)) {
        cell.value = value;
        dirty = true;
      }
    };
    return [cell.value, set];
  },
  useRef(initial) {
    return slot(() => ({ kind: 'ref', ref: { current: initial } })).ref;
  },
  useCallback(fn, deps) {
    const cell = slot(() => ({ kind: 'callback', fn, deps }));
    if (!sameDeps(cell.deps, deps)) {
      cell.fn = fn;
      cell.deps = deps;
    }
    return cell.fn;
  },
  useEffect(effect, deps) {
    const cell = slot(() => ({ kind: 'effect', init: false, cleanup: undefined, deps: undefined, effect, pending: true }));
    cell.effect = effect;
    if (!cell.init || deps === undefined || !sameDeps(cell.deps, deps)) {
      cell.nextDeps = deps;
      cell.pending = true;
    }
  },
};

function renderNode(vnode, path) {
  if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return null;
  if (typeof vnode === 'string' || typeof vnode === 'number') return { type: '#text', text: String(vnode), props: {}, children: [] };
  if (Array.isArray(vnode)) return vnode.map((child, i) => renderNode(child, `${path}[${i}]`)).filter(Boolean);
  const { type, props } = vnode;
  if (type === Fragment) return renderNode(props.children, `${path}.f`);
  if (typeof type === 'function') {
    let inst = instances.get(path);
    if (!inst || inst.type !== type) {
      if (inst) cleanupInstance(inst);
      inst = { type, path, hooks: [] };
      instances.set(path, inst);
    }
    visited.push(inst);
    const previousInst = currentInst;
    const previousIndex = currentIndex;
    currentInst = inst;
    currentIndex = 0;
    let out;
    try {
      out = type(props);
    } finally {
      currentInst = previousInst;
      currentIndex = previousIndex;
    }
    return renderNode(out, `${path}/r`);
  }
  const node = { type, props: { ...props, children: undefined }, children: [] };
  if (props && props.ref) props.ref.current = node;
  node.focus = () => { document.activeElement = node; };
  node.setAttribute = () => {};
  node.isConnected = true;
  node.children = props.children.flatMap((child, i) => {
    const rendered = renderNode(child, `${path}.c${i}`);
    return Array.isArray(rendered) ? rendered.filter(Boolean) : (rendered ? [rendered] : []);
  });
  return node;
}
function cleanupInstance(inst) {
  for (const cell of inst.hooks) {
    if (cell.kind === 'effect' && typeof cell.cleanup === 'function') cell.cleanup();
  }
}
function renderRoot(root, treeRef) {
  let passes = 0;
  do {
    if (++passes > 40) throw new Error('render loop did not settle');
    dirty = false;
    visited = [];
    treeRef.tree = renderNode(root, 'root');
    for (const inst of visited) {
      for (const cell of inst.hooks) {
        if (cell.kind !== 'effect') continue;
        if (cell.init && cell.pending !== true) continue;
        if (cell.init && typeof cell.cleanup === 'function') cell.cleanup();
        const effect = cell.effect;
        cell.cleanup = effect();
        cell.init = true;
        cell.deps = cell.nextDeps;
        cell.pending = false;
      }
    }
  } while (dirty);
  return treeRef.tree;
}
function textOf(node) {
  if (!node) return '';
  if (node.type === '#text') return node.text;
  return node.children.map(textOf).join('');
}
function descendants(node, out = []) {
  if (!node) return out;
  out.push(node);
  for (const child of node.children ?? []) descendants(child, out);
  return out;
}
function findNode(node, predicate) {
  return descendants(node).find(predicate) ?? null;
}
function byClass(node, className) {
  return findNode(node, (n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).includes(className));
}
function buttonByText(root, text) {
  return findNode(root, (n) => n.type === 'button' && textOf(n).trim() === text);
}

const timers = new Set();
const originalSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const timer = originalSetTimeout(() => { timers.delete(timer); fn(...args); }, ms);
  timers.add(timer);
  return timer;
};
const originalClearTimeout = globalThis.clearTimeout;
globalThis.clearTimeout = (timer) => { timers.delete(timer); originalClearTimeout(timer); };

const listeners = new Map();
const created = [];
const document = {
  visibilityState: 'visible',
  activeElement: null,
  head: { appendChild(node) { created.push(node); } },
  body: { appendChild() {} },
  querySelector() { return null; },
  addEventListener(type, handler) {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(handler);
  },
  removeEventListener(type, handler) { listeners.get(type)?.delete(handler); },
  createElement(tag) {
    if (tag === 'canvas') {
      return {
        width: 0,
        height: 0,
        getContext() {
          return {
            createImageData(w, h) { return { data: new Uint8ClampedArray(w * h * 4) }; },
            putImageData() {},
          };
        },
        toDataURL() { return 'data:image/png;base64,AA=='; },
      };
    }
    return { tagName: tag.toUpperCase(), dataset: {}, textContent: '', style: {}, appendChild() {}, remove() {}, click() {} };
  },
};
document.head.appendChild = (node) => { created.push(node); };
function emitDocumentEvent(type, event) {
  for (const handler of [...(listeners.get(type) ?? [])]) handler(event);
}

let serverCaptureExclude = false;
const actionRequests = [];
async function fakeFetch(url, options = {}) {
  if (url.endsWith('/api/summary')) {
    const summary = {
      apiToken: 'test-token',
      pointerMode: 'background', theme: 'brand', style: 'orb',
      ring: true, pill: true, mist: true,
      captureExclude: serverCaptureExclude,
      livePreview: true, winAnim: true, readOnly: false,
      customKeywords: [], customApps: [], indicatorScreens: 0,
      appGrants: [], appIcons: {}, appGrantsPersistent: true, appGrantsAvailable: true,
      visionStatus: { ocrAvailable: true, ocrRunning: false },
      running: false, busy: false, auditTail: [],
      config: {
        host: '127.0.0.1', port: 3099, leaseMs: 300000, idleMs: 120000,
        themes: [], styles: [], defaultTheme: 'brand', defaultStyle: 'orb',
        readOnly: false, gpuCastAvailable: true, winAnimAvailable: true,
      },
    };
    return { ok: true, status: 200, json: async () => summary };
  }
  if (url.endsWith('/api/action')) {
    const body = JSON.parse(options.body);
    actionRequests.push(body);
    if (body.kind === 'capture') serverCaptureExclude = body.captureExclude;
    return { ok: true, status: 200, json: async () => ({ ok: true, captureExclude: serverCaptureExclude }) };
  }
  throw new Error(`unexpected fetch ${url}`);
}

let definition;
const sandbox = {
  window: { __ModuleLoader__: { load(value) { definition = value; } } },
  document,
  fetch: fakeFetch,
  console,
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setInterval,
  clearInterval,
  queueMicrotask,
  performance,
};
vm.runInNewContext(readFileSync(new URL('../client/client.js', import.meta.url), 'utf8'), sandbox, { filename: 'client.js' });
assert.equal(definition.id, 'dsh-native-uia');
const module = { exports: {} };
const required = [];
const exported = definition.factory((name) => {
  required.push(name);
  if (name === 'react') return react;
  throw new Error(`unexpected require ${name}`);
});
assert.deepEqual(required, ['react']);
let ConfigPanel = null;
exported.apply({
  slots: {
    inject(name, callback) { if (name === 'plugins.bundle.config') callback(); },
    register(options, component) { if (options.name === 'plugins.bundle.config') ConfigPanel = component; },
  },
  inject(deps, callback) {
    if (deps.includes('uiSession')) {
      callback({
        slots: this.slots,
        uiSession: { pendingInteractions: { getSnapshot: () => new Map() } },
      });
    }
    return () => {};
  },
  get() { return undefined; },
});
assert.equal(typeof ConfigPanel, 'function');
assert(created.some((node) => node.textContent?.includes('.dsh-uia-modal-backdrop')), 'modal CSS was not injected');

const root = react.createElement(ConfigPanel);
const state = {};
const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => originalSetTimeout(resolve, 0));
};
let tree = renderRoot(root, state);
await settle();
tree = renderRoot(root, state);
assert(textOf(tree).includes('截屏排除'), 'config panel did not render');
const captureToggle = () => findNode(tree, (n) => n.type === 'button' && typeof n.props.title === 'string' && n.props.title.startsWith('截屏排除'));
let toggle = captureToggle();
assert(toggle, 'capture exclusion toggle missing');
assert.equal(toggle.props['aria-pressed'], 'false', 'capture exclusion must start off');
assert.equal(serverCaptureExclude, false);
assert.equal(actionRequests.length, 0);

// Off -> on first opens the warning, without writing anything.
document.activeElement = toggle;
toggle.props.onClick();
tree = renderRoot(root, state);
let dialog = findNode(tree, (n) => n.props.role === 'dialog');
assert(dialog, 'confirmation dialog did not open');
assert(dialog.props['aria-modal'] === 'true');
const dialogText = textOf(dialog);
assert(dialogText.includes('开启后氛围光和胶囊会一直显示在物理屏幕上'), `warning copy missing: ${dialogText}`);
assert(!dialogText.includes('短暂消失'), `stale blink wording still present: ${dialogText}`);
assert.equal(actionRequests.length, 0, 'capture exclusion must not be enabled before confirmation');
assert.equal(captureToggle().props['aria-pressed'], 'false');
let cancel = buttonByText(dialog, '取消');
let confirm = buttonByText(dialog, '确认开启');
assert(cancel && confirm, 'dialog actions missing');
assert.equal(document.activeElement, cancel, 'safe cancel action should receive initial focus');

// Escape cancels without enabling.
emitDocumentEvent('keydown', { key: 'Escape', preventDefault() {} });
tree = renderRoot(root, state);
assert.equal(findNode(tree, (n) => n.props.role === 'dialog'), null, 'Escape did not close the dialog');
assert.equal(actionRequests.length, 0);
assert.equal(captureToggle().props['aria-pressed'], 'false');
assert.equal(document.activeElement, toggle, 'focus should return to the toggle');

// Backdrop click also cancels.
captureToggle().props.onClick();
tree = renderRoot(root, state);
dialog = findNode(tree, (n) => n.props.role === 'dialog');
assert(dialog);
const backdrop = findNode(tree, (n) => typeof n.props.className === 'string' && n.props.className.includes('dsh-uia-modal-backdrop'));
assert(backdrop);
backdrop.props.onMouseDown({ target: backdrop, currentTarget: backdrop });
tree = renderRoot(root, state);
assert.equal(findNode(tree, (n) => n.props.role === 'dialog'), null);
assert.equal(actionRequests.length, 0);

// Explicit confirmation performs the existing API write and turns the switch on.
captureToggle().props.onClick();
tree = renderRoot(root, state);
dialog = findNode(tree, (n) => n.props.role === 'dialog');
confirm = buttonByText(dialog, '确认开启');
confirm.props.onClick();
tree = renderRoot(root, state);
assert.equal(findNode(tree, (n) => n.props.role === 'dialog'), null, 'dialog should close after confirmation');
assert.equal(serverCaptureExclude, true, 'confirm did not enable capture exclusion');
assert.equal(actionRequests.length, 1);
assert.deepEqual(actionRequests[0], { kind: 'capture', captureExclude: true });
await settle();
tree = renderRoot(root, state);
toggle = captureToggle();
assert.equal(toggle.props['aria-pressed'], 'true');
assert.equal(toggle.props.title, '截屏排除已开启，点击关闭');

// Turning it back off is immediate and never shows the opt-in warning.
toggle.props.onClick();
tree = renderRoot(root, state);
assert.equal(findNode(tree, (n) => n.props.role === 'dialog'), null, 'turning off must not ask for confirmation');
assert.equal(actionRequests.length, 2);
assert.deepEqual(actionRequests[1], { kind: 'capture', captureExclude: false });
assert.equal(serverCaptureExclude, false);
await settle();
tree = renderRoot(root, state);
assert.equal(captureToggle().props['aria-pressed'], 'false');

for (const inst of instances.values()) cleanupInstance(inst);
for (const timer of timers) originalClearTimeout(timer);
assert.equal(timers.size, 0, 'test left timers behind');
console.log('capture exclusion UI: default off, warning dialog, cancel paths and confirm all OK');
