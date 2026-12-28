import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { ActivityWindow } from '../src/activity-window.js';
import { protectionFeed } from '../src/protection-scope.js';
import { Store } from '../src/state.js';
import { THEMES, STYLES, TAKEOVER_MOTIONS, BRAND_SIGNATURE_FONTS } from '../src/themes.js';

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
    assert.equal(defaults.showBrandSignature, false, 'brand signature is opt-in');
    assert.equal(defaults.summary().showBrandSignature, false);
    assert.equal(defaults.setBrandSignature('true'), false, 'non-boolean signature intent rejected');
    assert.equal(defaults.showBrandSignature, false);
    assert.equal(defaults.setBrandSignature(true), true);
    assert.equal(defaults.summary().showBrandSignature, true);
    assert.equal(defaults.brandSignatureFont, 'gabriola', 'brand signature font defaults to gabriola');
    assert.equal(defaults.summary().brandSignatureFont, 'gabriola');
    assert.equal(defaults.setBrandSignatureFont('invalid'), false);
    assert.equal(defaults.setBrandSignatureFont('minimal-sans'), true);
    assert.equal(defaults.summary().brandSignatureFont, 'minimal-sans');
    assert.equal(defaults.takeoverMotion, 'fade', 'takeover motion must default to clean fade');
    assert.equal(defaults.summary().takeoverMotion, 'fade');
    assert.equal(defaults.setTakeoverMotion('invalid'), false);
    assert.equal(defaults.setTakeoverMotion('droplet'), true);
    assert.equal(defaults.summary().takeoverMotion, 'droplet');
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
  assert.equal(calls[0].args.showBrandSignature, false, 'an omitted signature resolver must send false');
  assert.equal(calls[0].args.brandSignatureFont, 'gabriola', 'an omitted font resolver must default to gabriola');
  assert.equal(calls[0].args.takeoverMotion, 'fade', 'an omitted motion resolver must default to fade');
  await defaultActivity.end({ reason: 'test' });

  const optedInCalls = [];
  const optedInActivity = new ActivityWindow({
    indicator: { async call(cmd, args) { optedInCalls.push({ cmd, args }); return {}; } },
    resolveCaptureExclude: () => true,
    resolveBrandSignature: () => true,
    resolveBrandSignatureFont: () => 'minimal-sans',
    resolveTakeoverMotion: () => 'droplet',
  });
  optedInActivity.claim();
  assert.equal(optedInCalls[0].args.captureExclude, true, 'an explicit true resolver must still opt in');
  assert.equal(optedInCalls[0].args.showBrandSignature, true, 'an explicit true signature resolver must opt in');
  assert.equal(optedInCalls[0].args.brandSignatureFont, 'minimal-sans', 'explicit signature font resolver must propagate');
  assert.equal(optedInCalls[0].args.takeoverMotion, 'droplet', 'explicit droplet resolver must propagate');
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
    if (props.key != null) path += ':key:' + props.key;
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
  // Browser-like DOM data-* reflection; the takeover Canvas commits its exact landing via
  // the target element's real dataset. Do not fabricate a canvas implementation in this
  // hooks harness: native-browser Canvas pixels are covered by isolated preview QA.
  const dataKey = (key) => key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  node.dataset = {};
  for (const [key, value] of Object.entries(node.props)) {
    if (key.startsWith('data-') && value !== undefined && value !== null) node.dataset[dataKey(key)] = String(value);
  }
  node.setAttribute = (key, value) => {
    node.props[key] = String(value);
    if (key.startsWith('data-')) node.dataset[dataKey(key)] = String(value);
  };
  node.removeAttribute = (key) => {
    delete node.props[key];
    if (key.startsWith('data-')) delete node.dataset[dataKey(key)];
  };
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
    // Match React unmount semantics: a view removal must dispose its polling effects
    // before mounting the replacement. This also exercises modal cleanup faithfully.
    for (const [path, inst] of instances) {
      if (!visited.includes(inst)) { cleanupInstance(inst); instances.delete(path); }
    }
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

let uiGeneration = 'a'.repeat(48);
let serverCaptureExclude = false;
let serverBrandSignature; // older/omitted summary is explicitly OFF
let serverBrandSignatureFont = 'gabriola';
let serverTakeoverMotion = 'fade';
const serverLook = { theme: 'brand', style: 'orb', ring: true, pill: true, mist: true };
// B-06 fixture: the summary starts read-only while the config snapshot (which lags behind writes)
// keeps saying readOnly:true for the whole scenario, so a config-based switch would stick on.
let serverReadOnly = true;
let owner = 'embedded', loseFeed = false, stallNext = null, recovery = null;
let nativeHelper = { source: 'bundled', verification: 'verified' }, phaseOverride = null, guardAvailable = true, sceneRecovery = null;
let visionStatus = { ocrAvailable: true, ocrRunning: false }, gpuCastAvailable = true, winAnimAvailable=true;
const protection = protectionFeed(() => ({owner, phase: recovery?.state ?? phaseOverride ?? (owner === 'embedded' ? 'active' : 'conflict'), recovery, nativeHelper, sceneRecovery, detail: owner === 'embedded' ? '已挂载' : '测试提供者正在使用内核',
  embeddedKernel:owner === 'embedded' && (!phaseOverride || phaseOverride === 'active'), readOnlyRequested:serverReadOnly, kernelReadOnly:serverReadOnly && owner === 'embedded' && guardAvailable, kernelRiskGuard:owner === 'embedded' && guardAvailable, emergencyStop:owner === 'embedded', resultEnrichment:owner === 'embedded', virtualPointer:false, popup:true}));
const staleConfigReadOnly = true;
const actionRequests = [];
const summaryRequests = [];
let inFlightSummaries = 0;
let maxConcurrentSummaries = 0;
let summaryGate = null;
let summaryHang = false;
let accelerateSummaryTimeout = false;
let protectionRequests = 0;
async function fakeRpc(channel, endpoint, payload, signal) {
  if (endpoint === 'protection') {
    protectionRequests++;
    if (loseFeed) throw new Error('simulated transport loss');
    if (stallNext) { const stalled = stallNext; stallNext = null; return stalled; }
    if (payload.instanceId !== uiGeneration) return {ok:false,error:{message:'御屏实例已更换'}};
    return {ok:true,value:{instanceId:uiGeneration,...await protection.watch(payload.after,[signal])}};
  }
  assert.equal(channel, '/dsh-native-uia');
  if (endpoint === 'summary') {
    summaryRequests.push(payload.include);
    if (summaryHang) {
      summaryHang = false;
      return new Promise(() => {});
    }
    inFlightSummaries += 1;
    if (inFlightSummaries > maxConcurrentSummaries) maxConcurrentSummaries = inFlightSummaries;
    try {
      if (summaryGate) {
        const gate = summaryGate;
        summaryGate = null;
        await gate;
      }
      const summary = {
        instanceId: uiGeneration,
        pointerMode: 'background', ...serverLook,
        captureExclude: serverCaptureExclude,
        ...(serverBrandSignature === undefined ? {} : { showBrandSignature: serverBrandSignature }),
        brandSignatureFont: serverBrandSignatureFont,
        takeoverMotion: serverTakeoverMotion,
        livePreview: true, winAnim: true, readOnly: serverReadOnly,
        customKeywords: [], customApps: [], indicatorScreens: 0,
        appGrants: [], appIcons: {}, appGrantsPersistent: true, appGrantsAvailable: true,
        visionStatus, gpuCastAvailable, winAnimAvailable,
        running: false, busy: false, auditTail: [],
        config: {
          kernelLifecycle: { state: 'conflict', detail: '测试提供者正在使用内核' },
          host: '127.0.0.1', port: 3099, leaseMs: 300000, idleMs: 120000,
          themes: THEMES, styles: STYLES, takeoverMotions: TAKEOVER_MOTIONS, brandSignatureFonts: BRAND_SIGNATURE_FONTS,
          defaultTheme: 'brand', defaultStyle: 'orb', defaultTakeoverMotion: 'fade', defaultBrandSignatureFont: 'gabriola',
          readOnly: staleConfigReadOnly, gpuCastAvailable: true, winAnimAvailable: true,
        },
      };
      return { ok: true, value: summary };
    } finally {
      inFlightSummaries -= 1;
    }
  }
  if (endpoint === 'action') {
    assert.equal(payload.instanceId, 'a'.repeat(48));
    const body = JSON.parse(JSON.stringify(payload.body));
    actionRequests.push(body);
    if (Object.hasOwn(serverLook, body.kind)) serverLook[body.kind] = body[body.kind];
    if (body.kind === 'capture') serverCaptureExclude = body.captureExclude;
    if (body.kind === 'brandSignature') serverBrandSignature = body.showBrandSignature;
    if (body.kind === 'brandSignatureFont') serverBrandSignatureFont = body.brandSignatureFont;
    if (body.kind === 'takeoverMotion') serverTakeoverMotion = body.takeoverMotion;
    if (body.kind === 'read_only') { serverReadOnly = body.readOnly; protection.notify(); }
    return { ok: true, value: { ok: true, captureExclude: serverCaptureExclude, readOnly: serverReadOnly, showBrandSignature: serverBrandSignature === true, brandSignatureFont: serverBrandSignatureFont, takeoverMotion: serverTakeoverMotion } };
  }
  throw new Error(`unexpected RPC ${endpoint}`);
}

let definition;
const sandbox = {
  window: { __ModuleLoader__: { load(value) { definition = value; } } },
  document,
  fetch: () => { throw new Error("direct fetch must not be used"); },
  console,
  setTimeout: (fn, ms, ...args) => globalThis.setTimeout(fn, accelerateSummaryTimeout && ms === 8000 ? 25 : ms, ...args),
  clearTimeout: globalThis.clearTimeout,
  setInterval,
  clearInterval,
  queueMicrotask, AbortController,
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
let ConfigPanel = null, RowPanel = null;
exported.apply({
  connection: { rpc: { call: fakeRpc } },
  slots: {
    inject(name, callback) { if (['plugins.bundle.config','plugins.row.config'].includes(name)) callback(); },
    register(options, component) {
      if (options.name === 'plugins.bundle.config') ConfigPanel = component;
      if (options.name === 'plugins.row.config') {
        assert.equal(options.key, 'dsh-native-uia#native-uia', 'existing row route must remain unchanged');
        RowPanel = component;
      }
    },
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
assert.equal(typeof RowPanel, 'function');
assert(created.some((node) => node.textContent?.includes('.dsh-uia-modal-backdrop')), 'modal CSS was not injected');
// B-01 regression: the approval-* rules live behind the same injected style element; a stray `;`
// after the fu-ack rule used to turn the following concatenations into discarded unary + strings.
const injectedCss = created.map((node) => node.textContent ?? '').join('\n');
for (const selector of [
  '.dsh-uia-approval-list', '.dsh-uia-approval-row', '.dsh-uia-approval-icon',
  '.dsh-uia-approval-icon img', '.dsh-uia-approval-fallback', '.dsh-uia-approval-copy',
  '.dsh-uia-approval-name', '.dsh-uia-approval-kind', '.dsh-uia-approval-kind[data-allow=true]',
  '.dsh-uia-approval-kind[data-allow=false]', '.dsh-uia-approval-empty',
]) {
  assert(injectedCss.includes(selector), `approval CSS missing from the injected style: ${selector}`);
}
assert(!injectedCss.includes('NaN'), 'injected CSS must not contain NaN from a broken string concat');

const root = react.createElement(ConfigPanel);
const state = {};
const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => originalSetTimeout(resolve, 0));
};
let tree = renderRoot(root, state);
assert(!byClass(tree,'dsh-uia-warn'),'initial loading should not flash any yellow status card');
await settle();
tree = renderRoot(root, state);
assert(!byClass(tree,'dsh-uia-warn'),'initial protection request should remain neutral until confirmed or failed');
await settle(); tree = renderRoot(root, state);
assert(textOf(tree).includes('内核只读：已拦截写入'), 'read-only must be positively confirmed by the live owner');
const warningCount = () => descendants(tree).filter(n => n.props?.className === 'dsh-uia-warn').length;
const healthyDetails = () => {
  assert.equal(warningCount(), 0, 'healthy detail page has no yellow status card');
  assert(!textOf(tree).includes('当前保护范围') && !textOf(tree).includes('操控内核：已就绪'));
  assert(!textOf(tree).includes('随包助手已通过清单校验'), 'duplicate healthy verifier notice hidden');
};
healthyDetails();
assert(summaryRequests.every(x => x === ''), 'ordinary bundle details must not request full notes/recipes');
assert(textOf(tree).includes('配方与应用笔记') && buttonByText(tree,'打开管理'));
const refreshDetail = async () => { protection.notify(); emitDocumentEvent('visibilitychange',{}); await settle(); tree = renderRoot(root,state); };
serverReadOnly = false; await refreshDetail(); healthyDetails();
assert(textOf(tree).includes('已关闭：御屏不以只读模式拦截写入。'));
serverReadOnly = true; await refreshDetail(); healthyDetails();
guardAvailable = false; await refreshDetail();
assert.equal(warningCount(),1,'missing guard must surface instead of hiding a real problem');
assert(textOf(tree).includes('只读守卫未就绪') && textOf(tree).includes('当前内核能力未就绪：自定义高危确认'));
guardAvailable = true; nativeHelper = {source:'bundled',verification:'rejected',detail:'模拟清单校验失败'}; await refreshDetail();
assert.equal(warningCount(),1);assert(textOf(tree).includes('原生助手校验失败')&&textOf(tree).includes('模拟清单校验失败'));
nativeHelper = {source:'bundled',verification:'pending'}; await refreshDetail();
assert.equal(warningCount(),1);assert(textOf(tree).includes('正在校验原生助手'));
nativeHelper = null;await refreshDetail();
assert.equal(warningCount(),1);assert(textOf(tree).includes('校验状态未确认'));
nativeHelper = {source:'bundled',verification:'verified'}; phaseOverride='failed'; await refreshDetail();
assert.equal(warningCount(),1);assert(textOf(tree).includes('操控内核：启动失败'));
owner='unknown';phaseOverride='active';await refreshDetail();
assert.equal(warningCount(),1);assert(textOf(tree).includes('操控内核：状态未确认')&&!textOf(tree).includes('操控内核：已就绪'));
owner='embedded';phaseOverride = null; sceneRecovery={state:'restart-required',pendingCount:1}; await refreshDetail();
assert.equal(warningCount(),1);assert(textOf(tree).includes('批次隔离')&&textOf(tree).includes('完全退出并重新打开 DSH'));
assert(!/宽松模式|严格模式|自动解除隔离/.test(textOf(tree)),'obsolete retired scene mode guidance must not be displayed');
sceneRecovery={state:'awaiting-native-confirmation',pendingCount:1}; await refreshDetail();
assert(textOf(tree).includes('需要原执行器确认不再继续派发'));
sceneRecovery = null; await refreshDetail(); healthyDetails();

// The new entry uses the existing management pane and an actual component unmount, not
// a duplicate CRUD panel, a private host route, or an eager transfer of user data.
const heavy = 'notes,recipes';
const readsAtEntry = summaryRequests.length;
buttonByText(tree,'打开管理').props.onClick(); tree=renderRoot(root,state); await settle(); tree=renderRoot(root,state);
assert(textOf(tree).includes('自动化配方库') && textOf(tree).includes('应用经验笔记'));
assert(!textOf(tree).includes('只读观察模式') && !textOf(tree).includes('截屏排除'), 'ConfigPanel must be unmounted in manager view');
assert.equal(descendants(tree).filter(n=>n.type==='section'&&n.props['aria-label']==='御屏配方与笔记').length,1);
assert.equal(summaryRequests[readsAtEntry],heavy,'first full payload only on explicit navigation');
assert.equal(actionRequests.length,0);
buttonByText(tree,'+ 新增笔记').props.onClick(); tree=renderRoot(root,state);
for (const [field,value] of [['应用名','Bench'],['select','popup'],['适用场景','格式选择'],['已验证','在弹层选择格式并核对预览']]) {
  const node=findNode(tree,n=>field==='select' ? n.type==='select' && n.props.value==='general'
    : n.props.placeholder?.startsWith(field));
  node.props.onChange({target:{value}});
  tree=renderRoot(root,state);
}
buttonByText(tree,'保存笔记').props.onClick(); await settle(); tree=renderRoot(root,state);
assert.deepEqual(actionRequests.shift(),{kind:'save_note',noteKind:'popup',app:'Bench',aliases:'',tags:'',
  scene:'格式选择',note:'在弹层选择格式并核对预览'});
const protectionWhileManaging=protectionRequests, readsWhileManaging=summaryRequests.length;
emitDocumentEvent('visibilitychange',{}); await settle(); tree=renderRoot(root,state);
assert(summaryRequests.slice(readsWhileManaging).length>0);
assert(summaryRequests.slice(readsWhileManaging).every(x=>x===heavy), 'only the manager polls when open');
assert.equal(protectionRequests,protectionWhileManaging,'configuration protection poll must be stopped in manager view');
const readsAtBack=summaryRequests.length;
buttonByText(tree,'返回插件详情').props.onClick(); tree=renderRoot(root,state);
assert(!byClass(tree,'dsh-uia-warn'),'returning to detail should not flash a warning before reads resolve');
await settle(); tree=renderRoot(root,state);
assert(textOf(tree).includes('只读观察模式')&&buttonByText(tree,'打开管理'));
assert(!textOf(tree).includes('自动化配方库') && !textOf(tree).includes('返回插件详情'));
const readsAfterBack=summaryRequests.length;
emitDocumentEvent('visibilitychange',{});await settle();tree=renderRoot(root,state);
assert(summaryRequests.slice(readsAtBack).length>0 && summaryRequests.slice(readsAtBack).every(x=>x===''));
assert(summaryRequests.slice(readsAfterBack).length>0, 'only the light bundle summary resumes');
healthyDetails();
const rowStart=summaryRequests.length;
tree=renderRoot(react.createElement(RowPanel,{view:'summary'}),state);await settle();
assert(textOf(tree).includes('管理自动化配方与应用经验笔记')&&!textOf(tree).includes('自动化配方库'));
assert.equal(summaryRequests.length,rowStart,'official row summary must not mount the heavy panel');
tree=renderRoot(react.createElement(RowPanel,{view:'page'}),state);await settle();
tree=renderRoot(react.createElement(RowPanel,{view:'page'}),state);
assert(textOf(tree).includes('自动化配方库')&&descendants(tree).filter(n=>n.type==='section'&&n.props['aria-label']==='御屏配方与笔记').length===1);
assert(summaryRequests.slice(rowStart).every(x=>x===heavy)&&summaryRequests.length>rowStart);
tree=renderRoot(root,state);await settle();tree=renderRoot(root,state);await settle();tree=renderRoot(root,state);healthyDetails();
assert.equal(actionRequests.length,0,'entry, navigation and status rendering must not write settings');

owner = 'official'; protection.notify(); await settle(); tree = renderRoot(root,state);
assert(findNode(tree,n=>n.props.role === 'alert' && textOf(n).includes('御屏只读已开启，但不限制当前提供者')));
assert(textOf(tree).includes('DSH 官方内核') && textOf(tree).includes('内核级急停：御屏未覆盖'));
assert(textOf(tree).includes('关闭官方 CUA 设置中的电脑操控'));
assert(textOf(tree).includes('虚拟鼠标未启用，独立弹窗已启用'));
assert(!textOf(tree).includes('内核只读：已拦截写入') && serverReadOnly, 'no stale coverage or automatic policy edit');
loseFeed = true; protection.notify(); await settle(); tree = renderRoot(root,state);
assert(textOf(tree).includes('保护状态未确认') && !textOf(tree).includes('DSH 官方内核'));
assert.equal(warningCount(),1,'unknown coverage uses one existing diagnostic notice, not two cards');
loseFeed = false; owner = 'other'; emitDocumentEvent('visibilitychange', {}); await settle(); tree = renderRoot(root,state);
assert(textOf(tree).includes('其他提供者'));
owner='unknown'; protection.notify(); await settle(); tree=renderRoot(root,state);
assert(textOf(tree).includes('提供者：未确认') && textOf(tree).includes('自定义高危确认：未确认'));
assert(!textOf(tree).includes('急停：御屏未覆盖') && !textOf(tree).includes('提供者：提供者未确认'));
assert(textOf(tree).includes('虚拟鼠标未启用，独立弹窗已启用'));
recovery={state:'waiting_release',component:'操控内核',operation:'释放',leaseRetained:true};
protection.notify();await settle();tree=renderRoot(root,state);
assert(textOf(tree).includes('操控内核：等待释放') && textOf(tree).includes('停滞组件：操控内核（释放）'));
assert(!textOf(tree).includes('需要手动重启'));
recovery={...recovery,state:'restart_required'};
nativeHelper={source:'bundled',verification:'rejected',detail:'未按清单校验'};
protection.notify();await settle();tree=renderRoot(root,state);
assert(findNode(tree,n=>n.props.role==='alert'&&textOf(n).includes('需要手动重启')));
assert(textOf(tree).includes('完全退出并重新打开 DSH')&&textOf(tree).includes('原生助手校验失败，未启用'));
const runtime=()=>findNode(tree,n=>n.type==='div' && n.props.className==='dsh-uia-stat' && textOf(n).startsWith('运行能力'));
assert(textOf(runtime()).includes('OCR 助手已找到，未运行')&&!textOf(tree).includes('能力就绪'));
visionStatus=undefined;gpuCastAvailable=undefined;winAnimAvailable=undefined;
// Force the summary poll through the same real panel slot, while stale config still says ready.
emitDocumentEvent('visibilitychange',{});await settle();tree=renderRoot(root,state);
assert.match(textOf(runtime()),/投屏状态未确认 · 动效状态未确认 · OCR 状态未确认/);
visionStatus={ocrAvailable:false};gpuCastAvailable=false;winAnimAvailable=false;recovery=null;nativeHelper=null;owner='official';
emitDocumentEvent('visibilitychange',{});await settle();tree=renderRoot(root,state);
assert.match(textOf(runtime()),/投屏组件未注册 · 动效组件未注册 · OCR 助手不可用/);
assert(!textOf(tree).includes('需要手动重启'),'late recovery clears manual restart guidance');
visionStatus={ocrAvailable:true,ocrRunning:true};gpuCastAvailable=true;winAnimAvailable=true;
emitDocumentEvent('visibilitychange',{});await settle();tree=renderRoot(root,state);
assert.match(textOf(runtime()),/投屏组件已就绪 · 动效组件已就绪 · OCR 运行中/);
// A transport may ignore abort and resolve late. After the watchdog, the safety indicator
// must be unknown even when the ordinary dashboard summary is still healthy.
let releaseStalled;
owner = 'embedded'; stallNext = new Promise(resolve => { releaseStalled = resolve; });
protection.notify(); await settle(); tree = renderRoot(root,state);
assert(textOf(tree).includes('内核只读：已拦截写入'));
owner = 'other'; await new Promise(resolve => originalSetTimeout(resolve,2700));
tree = renderRoot(root,state);
assert(textOf(tree).includes('保护状态未确认') && !textOf(tree).includes('内核只读：已拦截写入'));
releaseStalled({ok:true,value:{instanceId:uiGeneration,revision:99,capabilities:{
  owner:'embedded',phase:'active',embeddedKernel:true,kernelReadOnly:true,kernelRiskGuard:true,emergencyStop:true,
  resultEnrichment:true,readOnlyRequested:true,virtualPointer:true,popup:true
}}});
await settle(); tree = renderRoot(root,state);
assert(!textOf(tree).includes('内核只读：已拦截写入'),'late broad coverage must be ignored');
emitDocumentEvent('visibilitychange', {}); await settle(); tree = renderRoot(root,state);
assert(textOf(tree).includes('其他提供者'));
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

// B-06: the read-only switch follows summary.readOnly only. Turning it off must show immediately
// (optimistic), even though the config snapshot still says readOnly:true, and that stale config
// must not bounce the switch back on after the follow-up refresh.
const readOnlyToggle = () => findNode(tree, (n) => n.type === 'button' && typeof n.props.title === 'string' && n.props.title.startsWith('只读观察模式'));
let readOnly = readOnlyToggle();
assert(readOnly, 'read-only toggle missing');
assert.equal(readOnly.props['aria-pressed'], 'true', 'read-only must start on from the summary');
readOnly.props.onClick();
tree = renderRoot(root, state);
readOnly = readOnlyToggle();
assert.equal(readOnly.props['aria-pressed'], 'false',
  'optimistic read-only off must show immediately even while config.readOnly is stale true');
await settle();
tree = renderRoot(root, state);
assert.equal(serverReadOnly, false, 'the read_only action must have reached the fake server');
assert.deepEqual(actionRequests.at(-1), { kind: 'read_only', readOnly: false });
readOnly = readOnlyToggle();
assert.equal(readOnly.props['aria-pressed'], 'false',
  'a stale config.readOnly=true must not flip the switch back on after refresh');
assert.equal(readOnly.props.title, '只读观察模式已关闭，点击开启只读');

// The same detail-page component receives the host's lifecycle, not a guessed healthy status.
assert(textOf(tree).includes('操控内核：存在冲突'));
assert(textOf(tree).includes('测试提供者正在使用内核'));
assert(!textOf(tree).includes('关闭官方 CUA 设置中的电脑操控'), 'foreign provider must not show unrelated official switch guidance');
// The same actual component updates the in-page preview immediately and sends only
// the existing settings RPC. Its local acting/stopped controls must never call host RPC.
const lookStart = actionRequests.length;
const stage = () => byClass(tree, 'dsh-uia-stage');
const lookAction = async (button, expected, verify) => {
  const before = actionRequests.length;
  assert(button, 'appearance control missing');
  button.props.onClick(); tree = renderRoot(root,state);
  verify();
  await settle(); tree = renderRoot(root,state);
  verify();
  assert.deepEqual(actionRequests.slice(before), [expected]);
};
await lookAction(buttonByText(tree,'反白'), {kind:'style',style:'inverse'}, () => assert.equal(stage().props['data-surface'],'paper'));
assert.match(byClass(tree,'dsh-uia-pill-inner').props.style.background,/255,255,255/);
await lookAction(buttonByText(tree,'深黑'), {kind:'style',style:'orb'}, () => assert.equal(stage().props['data-surface'],'dark'));
await lookAction(findNode(tree,n=>n.type==='button'&&n.props['aria-label']===`氛围光：${THEMES.find(t=>t.id==='graphite').name}`),
  {kind:'theme',theme:'graphite'}, () => assert.match(byClass(tree,'dsh-uia-atmo').props.style.background,new RegExp(THEMES.find(t=>t.id==='graphite').ringFrom,'i')));
const toggleTitle = title=>findNode(tree,n=>n.type==='button'&&n.props.title===title);
assert.equal(toggleTitle('品牌署名已关闭，点击开启').props['aria-pressed'],'false','omitted summary must never opt into brand signature');
await lookAction(toggleTitle('屏幕边缘氛围光已开启，点击关闭'), {kind:'ring',ring:false}, () => assert(!byClass(stage(),'dsh-uia-stage-ring')));
await lookAction(toggleTitle('底缘薄云正在显示，点击关闭'), {kind:'mist',mist:false}, () => assert.equal(byClass(stage(),'dsh-uia-pill-floor').props['data-on'],undefined));
await lookAction(toggleTitle('顶部控制胶囊已开启，点击关闭'), {kind:'pill',pill:false}, () => assert(byClass(stage(),'dsh-uia-pill-off')));
await lookAction(toggleTitle('顶部控制胶囊已关闭，点击开启'), {kind:'pill',pill:true}, () => assert(byClass(stage(),'dsh-uia-pill-inner')));
const afterAppearance = actionRequests.length;
buttonByText(tree,'已停止').props.onClick();tree=renderRoot(root,state);
assert.equal(textOf(byClass(stage(),'dsh-uia-pill-state')),'已停止');
buttonByText(tree,'接管态').props.onClick();tree=renderRoot(root,state);
assert.equal(stage().props['data-takeover'],'true');
assert.equal(textOf(byClass(stage(),'dsh-uia-tk-state')),'正在操作');
assert.equal(byClass(stage(),'dsh-uia-tk-signature'),null,'default off must not leave a detached-brand placeholder');
buttonByText(tree,'暂停态').props.onClick();tree=renderRoot(root,state);
assert.equal(textOf(byClass(stage(),'dsh-uia-tk-state')),'已暂停');
buttonByText(tree,'重播').props.onClick();tree=renderRoot(root,state);
assert.equal(textOf(byClass(stage(),'dsh-uia-tk-state')),'正在操作');
buttonByText(tree,'操控态').props.onClick();tree=renderRoot(root,state);
assert.equal(stage().props['data-takeover'],undefined);
assert.equal(textOf(byClass(stage(),'dsh-uia-pill-state')),'正在操控电脑');
await settle();
assert.equal(actionRequests.length,afterAppearance,'in-page preview state is purely local');
assert.equal(actionRequests.slice(lookStart).length,7);

// Brand is a separate visual preference, not a new takeover/replay or a capture/privacy write.
const brandWrites = actionRequests.length;
buttonByText(tree,'接管态').props.onClick();tree=renderRoot(root,state);
buttonByText(tree,'暂停态').props.onClick();tree=renderRoot(root,state);
const takeoverKey = byClass(stage(),'dsh-uia-tk-scene').props.key;
await lookAction(toggleTitle('品牌署名已关闭，点击开启'), {kind:'brandSignature',showBrandSignature:true}, () => {
  assert.equal(toggleTitle('品牌署名已开启，点击关闭').props['aria-pressed'],'true');
  const signature=byClass(stage(),'dsh-uia-tk-signature');
  assert(signature && signature.type==='canvas' && signature.props['aria-label']==='DeepSeek Harness','true must mount actual signature Canvas, not plain text');
  assert.equal(textOf(byClass(stage(),'dsh-uia-tk-state')),'已暂停','signature switch must preserve paused takeover');
  assert.equal(byClass(stage(),'dsh-uia-tk-scene').props.key,takeoverKey,'signature switch must not replay the capsule');
});
assert.equal(buttonByText(tree,'羽翎花体').props['aria-pressed'],'true','default brand signature font is gabriola');
for (const [label, id] of [['典藏斜衬','palatino-italic'],['极简铭标','minimal-sans'],['银毫手写','segoe-script'],['羽翎花体','gabriola']]) {
  await lookAction(buttonByText(tree,label), {kind:'brandSignatureFont',brandSignatureFont:id}, () => {
    assert.equal(buttonByText(tree,label).props['aria-pressed'],'true');
    assert.equal(textOf(byClass(stage(),'dsh-uia-tk-state')),'已暂停','font switch preserves paused takeover');
    assert.equal(byClass(stage(),'dsh-uia-tk-scene').props.key,takeoverKey,'font switch must not replay the capsule');
  });
}
await lookAction(toggleTitle('品牌署名已开启，点击关闭'), {kind:'brandSignature',showBrandSignature:false}, () => {
  assert.equal(toggleTitle('品牌署名已关闭，点击开启').props['aria-pressed'],'false');
  assert.equal(byClass(stage(),'dsh-uia-tk-signature'),null,'off removes Canvas entirely');
  assert.equal(textOf(byClass(stage(),'dsh-uia-tk-state')),'已暂停');
  assert.equal(byClass(stage(),'dsh-uia-tk-scene').props.key,takeoverKey);
});
serverBrandSignature=true;await refreshDetail();
assert.equal(toggleTitle('品牌署名已开启，点击关闭').props['aria-pressed'],'true','summary refresh must reflect explicit true');
assert(byClass(stage(),'dsh-uia-tk-signature'));
serverBrandSignature=false;await refreshDetail();
assert.equal(toggleTitle('品牌署名已关闭，点击开启').props['aria-pressed'],'false','summary refresh must reflect explicit false');
assert.equal(byClass(stage(),'dsh-uia-tk-signature'),null);
assert.equal(actionRequests.length,brandWrites+6,'only the two signature switches and four font switches may leave the preview');
// Takeover motion switch: default clean fade, droplet preserved and selectable via RPC.
assert.equal(buttonByText(tree,'简洁渐隐').props['aria-pressed'],'true');
assert.equal(buttonByText(tree,'水滴形变').props['aria-pressed'],'false');
await lookAction(buttonByText(tree,'水滴形变'), {kind:'takeoverMotion',takeoverMotion:'droplet'}, () => {
  assert.equal(buttonByText(tree,'水滴形变').props['aria-pressed'],'true');
  assert.equal(buttonByText(tree,'简洁渐隐').props['aria-pressed'],'false');
});
await lookAction(buttonByText(tree,'简洁渐隐'), {kind:'takeoverMotion',takeoverMotion:'fade'}, () => {
  assert.equal(buttonByText(tree,'简洁渐隐').props['aria-pressed'],'true');
  assert.equal(buttonByText(tree,'水滴形变').props['aria-pressed'],'false');
});
buttonByText(tree,'操控态').props.onClick();tree=renderRoot(root,state);
assert.equal(stage().props['data-takeover'],undefined);
// Turning brand signature ON or clicking a takeover motion button from 操控态 focuses 接管态 preview.
assert.equal(toggleTitle('品牌署名已关闭，点击开启').props['aria-pressed'],'false');
await lookAction(toggleTitle('品牌署名已关闭，点击开启'), {kind:'brandSignature',showBrandSignature:true}, () => {
  assert.equal(stage().props['data-takeover'],'true','enabling brand signature from 操控态 must focus 接管态 preview');
  assert(byClass(stage(),'dsh-uia-tk-signature'),'signature Canvas mounts immediately in focused 接管态 preview');
});
buttonByText(tree,'操控态').props.onClick();tree=renderRoot(root,state);
assert.equal(stage().props['data-takeover'],undefined);
await lookAction(toggleTitle('品牌署名已开启，点击关闭'), {kind:'brandSignature',showBrandSignature:false}, () => {
  assert.equal(stage().props['data-takeover'],undefined,'turning brand signature OFF must not jump into 接管态');
});
const motionPreviewWrites = actionRequests.length;
buttonByText(tree,'简洁渐隐').props.onClick();tree=renderRoot(root,state);
assert.equal(stage().props['data-takeover'],'true','clicking selected 简洁渐隐 from 操控态 must focus 接管态 preview');
await settle();
assert.equal(actionRequests.length,motionPreviewWrites,'clicking already-selected takeover motion sends zero extra RPC');
buttonByText(tree,'操控态').props.onClick();tree=renderRoot(root,state);
assert.equal(stage().props['data-takeover'],undefined);
let releaseSummaryGate;
summaryGate = new Promise((resolve) => { releaseSummaryGate = resolve; });
emitDocumentEvent('visibilitychange', {});
const duringSummary = summaryRequests.length;
emitDocumentEvent('visibilitychange', {});
emitDocumentEvent('visibilitychange', {});
assert.equal(summaryRequests.length, duringSummary, 'forced refreshes must not overlap an in-flight summary poll');
releaseSummaryGate();
await settle();
assert.equal(summaryRequests.length, duringSummary + 1, 'multiple refreshes during an in-flight poll must coalesce into one follow-up');
assert.equal(maxConcurrentSummaries, 1, 'summary polls must never overlap concurrently');
// A summary RPC that ignores AbortSignal and never settles must time out, retrigger exactly once,
// and recover when the next attempt succeeds. Compress the 8s watchdog only in this test.
accelerateSummaryTimeout = true;
const beforeHungSummary = summaryRequests.length;
summaryHang = true;
emitDocumentEvent('visibilitychange', {});
await new Promise((resolve) => originalSetTimeout(resolve, 5));
assert.equal(summaryRequests.length, beforeHungSummary + 1);
emitDocumentEvent('visibilitychange', {});
assert.equal(summaryRequests.length, beforeHungSummary + 1, 'a hung summary poll must remain single-flight');
await new Promise((resolve) => originalSetTimeout(resolve, 60));
await settle();
assert.equal(summaryRequests.length, beforeHungSummary + 2, 'summary watchdog must clear inFlight and retry once');
tree = renderRoot(root, state);
assert(!textOf(tree).includes('御屏状态请求超时'), 'a successful retry must clear the timeout error');
accelerateSummaryTimeout = false;
const writesBeforeReconnect = actionRequests.length;
const staleToggle = readOnlyToggle();
const reloadReads = summaryRequests.length;
uiGeneration = 'b'.repeat(48);
emitDocumentEvent('visibilitychange', {});
await settle();
tree = renderRoot(root, state);
assert(!textOf(tree).includes('测试提供者正在使用内核'), 'stale instance details are dropped');
staleToggle.props.onClick();
await settle();
assert.equal(actionRequests.length, writesBeforeReconnect, 'a stale page must not dispatch to the replacement');
tree = renderRoot(root,state);
await settle();
tree = renderRoot(root,state);
assert.equal(summaryRequests.length,reloadReads+2,'a replacement must fetch its own new summary exactly once');
assert.equal(readOnlyToggle().props['aria-pressed'],String(serverReadOnly));
assert(!textOf(tree).includes('状态未确认'), 'new panel must reconnect without navigation');

for (const inst of instances.values()) cleanupInstance(inst);
for (const timer of timers) originalClearTimeout(timer);
assert.equal(timers.size, 0, 'test left timers behind');
console.log('capture exclusion UI: default off, warning dialog, cancel paths and confirm all OK; healthy detail cards removed, exceptions and single-view recipe navigation verified; in-page appearance controls, explicit opt-in signature and local-only phase preview verified');
