/**
 * Regression + behavioral tests for the gain-layer `computer_popup` tool
 * (`src/toolkit/popup-tools.js`) and its native helper contract.
 *
 * Run: node scripts/popup.test.mjs
 *
 * Mocked windows plus headless native protocol/binding fixtures; no desktop capture or input.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { PopupDaemon } from '../src/line-daemon.js';
import { VisionDaemon } from '../src/vision-daemon.js';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
let failures = 0;
let passed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`  ❌ ${name}: ${error?.message ?? error}`);
  }
}

// Stub the host-only tool definition package so the module can be imported in plain Node.
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') return { shortCircuit: true, url: 'dsh-stub://tools' };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'dsh-stub://tools') {
      return { shortCircuit: true, format: 'module', source: 'export function defineTool(def) { return def; }' };
    }
    return nextLoad(url, context);
  },
});

const mod = await import('../src/toolkit/popup-tools.js');
const {
  popupOcrRows, choosePanelPopup, formatPopupWindowLine, registerPopupTools,
  popupPayload, popupTargetBinding, popupFailure, clickEffect, POPUP_ERROR_HINTS,
} = mod;

const LISTING = {
  ok: true,
  pid: 22308,
  anchor: '854186',
  windows: [
    { hwnd: '5310158', title: 'Weixin', class: 'Qt51514QWindowToolSaveBits', rect: { x: 729, y: 467, w: 771, h: 771 }, client: { x: 729, y: 467, w: 771, h: 771 }, dpi: 144, owner: '0' },
    { hwnd: '3804040', title: 'Weixin', class: 'Qt51514QWindowToolSaveBits', rect: { x: 1302, y: 842, w: 216, h: 252 }, client: { x: 1302, y: 842, w: 216, h: 252 }, dpi: 144, owner: '5310158' },
    { hwnd: '854186', title: '微信', class: 'Qt51514QWindowIcon', rect: { x: 609, y: 320, w: 1342, h: 971 }, client: { x: 620, y: 320, w: 1320, h: 960 }, dpi: 144, owner: '0' },
  ],
};

const BINDING = createHash('sha256').update(['5310158', '22308', 'Qt51514QWindowToolSaveBits', 'Weixin', '729', '467', '771', '771'].join(String.fromCharCode(0))).digest('hex');

// A tiny valid PNG (1x1) is enough for the tool to write and attach.
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function makeEnv(overrides = {}) {
  const defs = {};
  const dataDir = mkdtempSync(join(tmpdir(), 'yuping-popup-test-'));
  const calls = { runner: [], audits: [], steps: [], ask: [], attach: 0, actionsDone: 0 };
  const runner = overrides.runner ?? (async (args) => {
    calls.runner.push(args);
    if (args[0] === 'list') return LISTING;
    if (args[0] === 'capture-bound') return { ok: true, width: 771, height: 771, imageWidth: 771, imageHeight: 771, scale: 1, origin: { x: 729, y: 467 }, dpi: 144, pngBase64: PNG_B64 };
    if (args[0] === 'move-bound') return { ok: true, hwnd: args[1], x: Number(args[2]), y: Number(args[3]), messages: 1 };
    if (args[0] === 'click-bound') return { ok: true, hwnd: args[1], x: Number(args[2]), y: Number(args[3]), count: Number(args[4]), button: args[7] || 'left' };
    if (args[0] === 'scroll-bound') return { ok: true, hwnd: args[1], x: Number(args[2]), y: Number(args[3]), deltaLinesX: Number(args[4]), deltaLinesY: Number(args[5]), messages: 2 };
    return { ok: false, error: 'unexpected' };
  });
  const cuaAccess = {
    authorizeWindowRead: async (sid, handle, windowId) => (
      sid === 's1' && handle === 'h' && String(windowId) === '854186'
        ? { id: 'a'.repeat(64), name: overrides.wechat?'Weixin':'PopupFixture', executablePath: overrides.wechat?'C:\\Weixin\\Weixin.exe':'C:\\Fixture.exe' }
        : undefined
    ),
  };
  const ctx = {
    get: (name) => (name === 'yupingSceneMutation' ? overrides.sceneService?.()
      : name === 'cuaAccess' ? cuaAccess
      : name === 'userQuestions' && overrides.userQuestions ? overrides.userQuestions : undefined),
    tools: { register: (def) => { defs[def.name] = def; return () => {}; } },
  };
  const vision = overrides.vision ?? {
    ocrFile: async (filePath, opts) => {
      calls.ocrFile = { filePath, opts };
      return { ok: true, lines: [{ text: '最近使用', x: 60, y: 70, w: 100, h: 20, cx: 110, cy: 80 }], ms: 7 };
    },
  };
  const store = {
    pointerMode: overrides.pointerMode ?? 'background',
    readOnly: overrides.readOnly === true,
    killed: overrides.killed === true,
    customApps: overrides.customApps ?? [],
    customKeywords: overrides.customKeywords ?? [],
    target: { appName: '微信' },
    step: (s) => { const row = { at: Date.now(), ...s }; calls.steps.push(row); return row; },
    actionDone: (n) => { calls.actionsDone += n; },
  };
  const audit = { record: (entry) => calls.audits.push(entry) };
  const images = { project: () => undefined, attachFile: async () => { calls.attach += 1; return true; } };
  const disposers = registerPopupTools(ctx, {
    vision,
    store,
    audit,
    pointers: overrides.pointers,
    captureDir: join(dataDir, 'captures'),
    images,
    // `useDaemon` exercises the resident-helper path: no injected runner, so the tool must reach
    // `vision.popupCall` exactly as it does in production.
    pickerProbe: overrides.pickerProbe,
    popupRunner: overrides.useDaemon === true ? undefined : runner,
    popupOneShot: overrides.useDaemon === true ? runner : undefined,
  });
  const dispose = () => { for (const off of disposers) { try { off(); } catch { } } };
  const execution = { agent: { id: 's1' } };
  return { defs, calls, store, dataDir, dispose, execution, tool: defs.computer_popup };
}

await test('click holds a global scene receipt through uncertain popup dispatch; listing and denied clicks do not reserve', async () => {
  const seen = [], enter = Promise.withResolvers(), release = Promise.withResolvers();
  const { createSceneMutationLedger } = await import('../src/scene-fence.js');
  const ledger = createSceneMutationLedger();
  const unrelatedApp = 'b'.repeat(64);
  const proof = ledger.stamp('9999', unrelatedApp);
  assert.ok(proof);
  let service = (hwnd, scope) => {
    assert.equal(hwnd, undefined); assert.deepEqual(scope, { global: true });
    seen.push('reserve');
    const finish = ledger.beginExternal(hwnd, scope);
    return (result) => { seen.push('old-finish'); seen.result = result; finish(result); };
  };
  const env = makeEnv({ sceneService: () => service, runner: async (argv) => {
    if (argv[0] === 'list') return LISTING;
    assert.equal(argv[0], 'click-bound');
    seen.push('native');
    enter.resolve();
    await release.promise;
    return { ok: false, code: 'OUTCOME_UNKNOWN' };
  } });
  const args = { appHandle: 'h', windowId: '854186', popupWindowId: '5310158', x: 15, y: 10 };
  try {
    await env.tool.execute({ ...args, action: 'list' }, env.execution);
    env.store.readOnly = true;
    await env.tool.execute({ ...args, action: 'click' }, env.execution);
    env.store.readOnly = false;
    assert.deepEqual(seen, []);
    const click = env.tool.execute({ ...args, action: 'click' }, env.execution);
    let timeout;
    try {
      await Promise.race([enter.promise, new Promise((_, reject) => {
        timeout = setTimeout(() => reject(Error('native sink not reached')), 500);
      })]);
      assert.deepEqual([...seen], ['reserve', 'native']);
      assert.equal(ledger.stillObserved(proof), false);
      assert.equal(ledger.stamp('9999', unrelatedApp), null);
      service = () => { throw Error('wrong receipt'); };
    } finally { clearTimeout(timeout); release.resolve(); }
    assert.match(await click, /结果未知/);
    assert.deepEqual([...seen], ['reserve', 'native', 'old-finish']);
    assert.deepEqual(seen.result, { uncertain: true });
    assert.equal(ledger.needsRecovery('9999', unrelatedApp), true);
    assert.equal(ledger.stamp('9999', unrelatedApp), null);
  } finally { env.dispose(); rmSync(env.dataDir, { recursive: true, force: true }); }
});

await test('popup tool separates partial release evidence, confirmed no-send, and unknown replies regardless of cancellation labels', async () => {
  const args = { action: 'click', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', x: 5, y: 6 };
  for (const [reply, outcome, uncertain, hint] of [
    [{ phase:'terminal', dispatched:false }, 'not-dispatched', false, /确认未派发/],
    [{ phase:'terminal', completedClicks:1, releasePosted:true }, 'partial', false, /部分执行/],
    [{ phase:'terminal', completedClicks:1, releasePosted:false }, 'unknown', true, /结果未知.*|抬起/],
    [{ phase:'terminal' }, 'unknown', false, /结果未知/],
    [{ phase:'unknown', code:'LINE_TIMEOUT' }, 'unknown', true, /结果未知/],
    [{ phase:'unknown', code:'LINE_STOPPED' }, 'unknown', true, /结果未知/],
  ]) {
    let finish, clicks = 0;
    const env = makeEnv({ sceneService: () => () => (result) => { finish = result; },
      runner: async argv => {
        if (argv[0] === 'list') return LISTING;
        clicks++;
        return { ok:false, code:'CANCELLED', ...reply };
      } });
    try {
      assert.match(await env.tool.execute(args, env.execution), hint);
      assert.equal(clicks, 1); assert.equal(env.calls.actionsDone, 0);
      assert.equal(env.calls.steps.at(-1).status, outcome);
      assert.equal(env.calls.audits.at(-1).outcome, outcome);
      assert.deepEqual(finish, { uncertain });
    } finally { env.dispose(); rmSync(env.dataDir, { recursive: true, force: true }); }
  }
});

await test('结构：computer_popup 注册、平台禁用开关与危险动作回退提示', async () => {
  const src = readFileSync(join(ROOT, 'src/toolkit/popup-tools.js'), 'utf8');
  for (const needle of [
    "name: 'computer_popup'",
    'DSH_NATIVE_UIA_POPUP',
    'authorizeVisionWindow',
    'confirmPointerRisk',
    'prunePopupCaptures',
    'WM_MOUSEMOVE',
  ]) {
    assert(src.includes(needle), `popup-tools.js missing: ${needle}`);
  }
  const prompt = readFileSync(join(ROOT, 'src/toolkit/prompt.js'), 'utf8');
  assert(prompt.includes('computer_popup('), 'system prompt should advertise computer_popup');
  const helperSrc = readFileSync(join(ROOT, 'worker/bin/popup.cs'), 'utf8');
  for (const needle of ['EnumWindows', 'IsWindowVisible', 'GetWindowThreadProcessId', 'GetClientRect', 'CopyFromScreen', 'WM_MOUSEMOVE', '0x0200', '0x0201', '0x0202', 'SendMessage', 'GetDpiForWindow']) {
    assert(helperSrc.includes(needle), `popup.cs missing primitive: ${needle}`);
  }
  assert(helperSrc.includes('SetCursorPos') && helperSrc.includes('SendInput') && helperSrc.includes('a[5] == "system"'), 'foreground system click path must exist');
  const toolSrc = readFileSync(join(ROOT, 'src/toolkit/popup-tools.js'), 'utf8');
  assert(toolSrc.includes("pointerMode === 'foreground'"), 'system click must be gated by pointerMode foreground');
  // The --system branch is the only place allowed to move the cursor; message branch must not.
  const msgBranch = helperSrc.slice(helperSrc.indexOf('static string ClickInner('), helperSrc.indexOf('static string Handle('));
  const sysIdx = msgBranch.indexOf('if (system) {');
  const msgIdx = msgBranch.indexOf('IntPtr lp = new IntPtr');
  assert(sysIdx > 0 && msgIdx > sysIdx, 'message branch must stay separate from the system branch');
  assert(!/SetCursorPos|SendInput|mouse_event/.test(msgBranch.slice(msgIdx)), 'message-mode click must never touch the system cursor/buttons');
  assert(helperSrc.includes('PopupForeground(h, anchor, pid)') && !helperSrc.includes('SetForegroundWindow') && helperSrc.includes('WindowFromPoint(point)'), 'foreground checks the exact popup and hit point');
  assert(msgBranch.includes('StillForegroundPoint(h, anchor, pid, x, y, gx, gy, true, binding)')
    && msgBranch.includes('SendInput(2, new INPUT[] { down, up }'), 'foreground down/up are paired only after recheck');
  assert(msgBranch.includes('if (!PostMessage(h, WM_LBUTTONDOWN') && msgBranch.includes('if (!PostMessage(h, WM_LBUTTONUP'),
    'each native background post is checked');
});

await test('纯函数：choosePanelPopup 拒绝锚点主窗口，未知句柄返回可操作错误', async () => {
  // The anchor is the app's own main window. Returning it as a "popup" would let a caller
  // capture or click the whole authorized application through the popup tool.
  const anchorAsPopup = choosePanelPopup(LISTING.windows, '854186', '854186');
  assert.equal(anchorAsPopup.ok, false);
  assert.match(anchorAsPopup.error, /锚点主窗口/);

  for (const missing of ['999', 'abc', '']) {
    const result = choosePanelPopup(LISTING.windows, missing, '854186');
    assert.equal(result.ok, false, `unknown id ${JSON.stringify(missing)} must not resolve`);
    assert.match(result.error, /当前不可见|不属于已授权应用/);
  }

  const ok = choosePanelPopup(LISTING.windows, '5310158', '854186');
  assert.equal(ok.ok, true);
  assert.equal(ok.popup.class, 'Qt51514QWindowToolSaveBits');
  assert.equal(ok.redirected, false);
});

await test('OCR text-only/out-of-range rows do not become coordinates on any surface', async () => {
  const { formatOcrRows,parseOcrLines } = await import('../src/vision-format.js');
  const cap={ width:101, height:81, imageWidth:50, imageHeight:40, bounds:{x:-1200,y:50} };
  const { lines,partial }=parseOcrLines({ok:true,lines:[
    {text:'Missing'}, {text:'Partial',x:0,y:0,w:2}, {text:'NullBox',x:null,y:0,w:2,h:2},
    {text:'Beyond',x:509,y:409,w:4,h:4}, {text:'Valid',x:10,y:20,w:4,h:8},
    {text:'Valid',x:12,y:20,w:4,h:8},
  ]});
  assert.equal(partial,true);
  for(const space of ['window','popup','screen']){
    const result=formatOcrRows(lines,cap,{space});
    assert.equal(result.rows.length,6);
    for(const row of result.rows.slice(0,4)) { assert.match(row,/无可用坐标/);assert.doesNotMatch(row,/px=|rel=/); }
    assert.deepEqual(result.rows.slice(4).map(s=>s.match(/px=.*$/)[0]),space==='screen'
      ? ['px=(-1176,99)  rel=(240,600)','px=(-1172,99)  rel=(280,600)']
      : space==='popup' ? ['px=(24,49)  rel=(240,600)','px=(28,49)  rel=(280,600)']
      : ['px=(24,49)  rel=(238,605)','px=(28,49)  rel=(277,605)']);
    assert.equal(formatOcrRows(lines,cap,{space,query:'Valid',limit:1}).exactPoint,null);
    assert.equal(formatOcrRows(lines,cap,{space,region:{x:0,y:0,w:101,h:81}}).regionCount,2);
  }
  assert.deepEqual(popupOcrRows(lines,cap).rows,formatOcrRows(lines,cap,{space:'popup'}).rows);
});

await test('纯函数：popupOcrRows 将 OCR 图像坐标换算到客户区像素并保留 rel', async () => {
  const rows = popupOcrRows([{ text: '最近使用', cx: 100, cy: 200 }], { width: 1000, height: 800, imageWidth: 500, imageHeight: 400 });
  assert.equal(rows.rows[0], '#1 "最近使用"  px=(200,400)  rel=(200,500)');
  const filtered = popupOcrRows([{ text: '最近使用', cx: 100, cy: 200 }, { text: '发送', cx: 400, cy: 300 }], { width: 1000, height: 800, imageWidth: 500, imageHeight: 400 }, { query: '发送' });
  assert.equal(filtered.matchedCount, 1);
  assert(filtered.rows[0].includes('px=(800,600)'));
});

await test('纯函数：choosePanelPopup 在悬停提示与主弹窗并存时始终保持原目标', async () => {
  // The exact requested target never becomes a larger panel.
  const fromTooltip = choosePanelPopup(LISTING.windows, '3804040', '854186');
  assert.equal(fromTooltip.ok, true);
  assert.equal(fromTooltip.popup.hwnd, '3804040');
  assert.equal(fromTooltip.redirected, false);
  const fromPanel = choosePanelPopup(LISTING.windows, '5310158', '854186');
  assert.equal(fromPanel.popup.hwnd, '5310158');
  assert.equal(fromPanel.redirected, false);
  // Anchor itself never becomes a popup target: it is the app's main window, and this tool
  // must not capture or click it.
  const anchorAsPopup = choosePanelPopup(LISTING.windows, '854186', '854186');
  assert.equal(anchorAsPopup.ok, false);
  assert.match(anchorAsPopup.error, /锚点主窗口/);
  assert.equal(choosePanelPopup(LISTING.windows, '999', '854186').ok, false);
  // Only the small tooltip is present -> stay on the requested tooltip rather than guessing.
  const onlyTooltip = choosePanelPopup([LISTING.windows[1], LISTING.windows[2]], '3804040', '854186');
  assert.equal(onlyTooltip.ok, true);
  assert.equal(onlyTooltip.popup.hwnd, '3804040');
});

await test('行为：list → capture → click 全链路（授权、OCR 缩放、PNG 留存、审计与点击后不移动光标）', async () => {
  const env = makeEnv();
  try {
    assert(env.tool, 'computer_popup not registered');
    const list = await env.tool.execute({ action: 'list', appHandle: 'h', windowId: '854186' }, env.execution);
    assert.match(list,/pointerMode=background.*窗口消息/);
    assert(list.includes('同进程窗口'), `list output should mark popups: ${list}`);
    assert(list.includes('5310158') && list.includes('854186'), 'list should show popup and anchor');
    assert(list.includes('可作 popupWindowId'), 'list should teach popupWindowId');
    assert(!list.includes('主弹窗建议') && !list.includes('勿作点击目标'), list);
    assert.equal(env.calls.audits.at(-1).decision, 'allowed');
    assert.equal(env.calls.audits.at(-1).method, 'computer_popup');

    // capture with a maxDim that downscales: OCR coordinates must map back to client pixels.
    const captureRunner = async (args) => {
      env2.calls.runner.push(args);
      if (args[0] === 'list') return LISTING;
      if (args[0] === 'capture-bound') {
        assert.deepEqual(args, ['capture-bound', '5310158', '500', '22308', BINDING]);
        return { ok: true, width: 771, height: 771, imageWidth: 500, imageHeight: 500, scale: 500 / 771, origin: { x: 729, y: 467 }, dpi: 144, pngBase64: PNG_B64 };
      }
      return { ok: true };
    };
    env.dispose();
    const env2 = makeEnv({ runner: captureRunner });
    try {
      const cap = await env2.tool.execute({ action: 'capture', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', maxDim: 500, includeImage:true }, env2.execution);
      assert.match(cap,/pointerMode=background.*窗口消息/);
      assert(cap.includes('弹窗截图'), `capture output: ${cap}`);
      assert(env2.calls.ocrFile, 'OCR should have been called');
      assert.equal(env2.calls.ocrFile.opts.upscale, 2);
      // image cx=110 * (771/500) = 169.62 -> 170
      assert(cap.includes('px=(170,123)'), `OCR row should be mapped back to 771px client pixels: ${cap}`);
      assert(cap.includes('本次结果已附弹窗裁剪图'), 'capture should report attached image');
      assert.equal(env2.calls.attach, 1);
      const files = readdirSync(join(env2.dataDir, 'captures')).filter((f) => f.startsWith('popup-') && f.endsWith('.png'));
      assert.equal(files.length, 1, 'capture should save popup-*.png');
      assert.equal(env2.calls.audits.at(-1).windowId, '5310158', 'capture audit uses the popup HWND');

      // element not in listing is rejected before capture
      const missing = await env2.tool.execute({ action: 'capture', appHandle: 'h', windowId: '854186', popupWindowId: '111' }, env2.execution);
      assert(missing.includes('当前不可见'), `unlisted popup should be rejected: ${missing}`);
      const anchor = await env2.tool.execute({ action: 'click', appHandle: 'h', windowId: '854186', popupWindowId: '854186', x: 1, y: 1 }, env2.execution);
      assert(anchor.includes('不能是锚点主窗口'), `anchor as popup should be rejected: ${anchor}`);

      const click = await env2.tool.execute({ action: 'click', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', x: 170, y: 123 }, env2.execution);
      assert(click.includes('窗口消息') && click.includes('(170,123)'), `click output: ${click}`);
      const clickCall = env2.calls.runner.find((c) => c[0] === 'click-bound');
      assert.deepEqual(clickCall, ['click-bound', '5310158', '170', '123', '1', 'message', BINDING], `background-mode helper click args: ${JSON.stringify(clickCall)}`);
      assert(click.includes('仅窗口消息'), 'background click must say it did not move the real cursor');
      // Pointer mode foreground: same call must request the real system mouse branch (matching official CUA).
      const fgEnv = makeEnv({ pointerMode: 'foreground' });
      try {
        const fgList = await fgEnv.tool.execute({action:'list',appHandle:'h',windowId:'854186'},fgEnv.execution);
        assert.match(fgList,/pointerMode=foreground.*真实系统鼠标/);
        assert.equal(fgEnv.calls.runner.some(c=>c[0]==='click-bound'),false);
        const fgOut = await fgEnv.tool.execute({ action: 'click', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', x: 170, y: 123 }, fgEnv.execution);
        const fgCall = fgEnv.calls.runner.find((c) => c[0] === 'click-bound');
      assert.deepEqual(fgCall, ['click-bound', '5310158', '170', '123', '1', 'system', BINDING], `foreground helper click args: ${JSON.stringify(fgCall)}`);
      assert(fgOut.includes('真实系统鼠标'), fgOut);
      // Background mode must never add --system
        assert(clickCall[5] === 'message', 'background click must not request system input');
      } finally { fgEnv.dispose(); rmSync(fgEnv.dataDir, { recursive: true, force: true }); }

      // Even a small requested popup must be dispatched to exactly that popup.
      const actionsBeforeRedirect = env2.calls.actionsDone;
      const clicksBeforeRedirect = env2.calls.runner.filter((c) => c[0] === 'click-bound').length;
      const stepsBeforeRedirect = env2.calls.steps.length;
      assert.equal(actionsBeforeRedirect, 1, 'first click counts as one action');
      const tip = await env2.tool.execute({ action: 'click', appHandle: 'h', windowId: '854186', popupWindowId: '3804040', x: 86, y: 148 }, env2.execution);
      assert(tip.includes('hwnd=3804040') && !tip.includes('已自动改用'), tip);
      const lastClick = env2.calls.runner.filter((c) => c[0] === 'click-bound').pop();
      assert.equal(lastClick[1], '3804040', 'a larger unrelated popup must not be substituted');
      assert.equal(env2.calls.actionsDone, actionsBeforeRedirect + 1, 'redirected click counts as one action');
      assert.equal(env2.calls.runner.filter((c) => c[0] === 'click-bound').length, clicksBeforeRedirect + 1, 'one helper click per tool click');
      assert(env2.calls.steps.length > stepsBeforeRedirect, 'click records a store step');
      assert(env2.calls.steps.some((s) => s.kind === 'cua' && s.label.includes('弹窗点击')), 'click records a store step');
      assert.equal(env2.calls.audits.at(-1).decision, 'allowed');
      assert.equal(env2.calls.audits.at(-1).windowId, '3804040');
      const bad = await env2.tool.execute({ action: 'click', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', x: -1, y: 2 }, env2.execution);
      assert(bad.includes('非负整数'), `negative coordinates should be rejected: ${bad}`);
      // No click call was made for the rejected coordinate
      assert.equal(env2.calls.runner.filter((c) => c[0] === 'click-bound').length, clicksBeforeRedirect + 1);
    } finally { env2.dispose(); rmSync(env2.dataDir, { recursive: true, force: true }); }
  } finally {
    try { env.dispose(); } catch { }
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

await test('授权：未授权的 appHandle/会话被拒，任何动作都不调用助手', async () => {
  const env = makeEnv();
  try {
    const wrongHandle = await env.tool.execute({ action: 'list', appHandle: 'nope', windowId: '854186' }, env.execution);
    assert(wrongHandle.includes('未获准'), wrongHandle);
    const noAgent = await env.tool.execute({ action: 'list', appHandle: 'h', windowId: '854186' }, {});
    assert(noAgent.includes('无法识别当前会话'), noAgent);
    assert.equal(env.calls.runner.length, 0, 'helper must not run without authorization');
    assert.equal(env.calls.audits.length, 0, 'unauthorized calls should not write allowed audit entries');
  } finally { env.dispose(); rmSync(env.dataDir, { recursive: true, force: true }); }
});

await test('守卫：只读 / Esc 急停 / 自定义敏感应用都会拦截 click，且写入 blocked 审计', async () => {
  const readOnly = makeEnv({ readOnly: true });
  try {
    const out = await readOnly.tool.execute({ action: 'click', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', x: 10, y: 10 }, readOnly.execution);
    assert(out.includes('只读观察模式'), out);
    assert.equal(readOnly.calls.runner.length, 0, 'readOnly click must not reach the helper');
    assert.equal(readOnly.calls.audits.at(-1).decision, 'blocked');
    assert.equal(readOnly.calls.audits.at(-1).code, 'READ_ONLY_MODE');
    // list is still allowed in read-only mode (observation is harmless)
    const list = await readOnly.tool.execute({ action: 'list', appHandle: 'h', windowId: '854186' }, readOnly.execution);
    assert(list.includes('同进程窗口'));
  } finally { readOnly.dispose(); rmSync(readOnly.dataDir, { recursive: true, force: true }); }

  const killed = makeEnv({ killed: true });
  try {
    const out = await killed.tool.execute({ action: 'click', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', x: 10, y: 10 }, killed.execution);
    assert(out.includes('HALTED_BY_USER') || out.includes('终止控制'), out);
    assert.equal(killed.calls.runner.length, 0, 'halted click must not reach the helper');
    assert.equal(killed.calls.audits.at(-1).decision, 'blocked');
  } finally { killed.dispose(); rmSync(killed.dataDir, { recursive: true, force: true }); }

  const sensitive = makeEnv({ customApps: ['PopupFixture'] });
  try {
    const out = await sensitive.tool.execute({ action: 'click', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', x: 10, y: 10 }, sensitive.execution);
    assert(out.includes('敏感应用') && out.includes('USER_DENIED_HIGH_RISK'), out);
    assert.equal(sensitive.calls.runner.filter(([cmd]) => cmd === 'click-bound').length, 0, 'sensitive-app click must not reach the helper without confirmation');
    assert.equal(sensitive.calls.audits.at(-1).decision, 'blocked');
  } finally { sensitive.dispose(); rmSync(sensitive.dataDir, { recursive: true, force: true }); }
});

await test('环境变量 DSH_NATIVE_UIA_POPUP=0 禁用工具；capture 支持 ocr:false', async () => {
  const prev = process.env.DSH_NATIVE_UIA_POPUP;
  const env = makeEnv();
  try {
    process.env.DSH_NATIVE_UIA_POPUP = '0';
    const off = await env.tool.execute({ action: 'list', appHandle: 'h', windowId: '854186' }, env.execution);
    assert(off.includes('环境变量禁用'), off);
    assert.equal(env.calls.runner.length, 0);
    delete process.env.DSH_NATIVE_UIA_POPUP;
    const cap = await env.tool.execute({ action: 'capture', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', ocr: false }, env.execution);
    assert(cap.includes('OCR：已关闭'), cap);
    assert.equal(env.calls.ocrFile, undefined, 'ocr:false must skip OCR');
  } finally {
    if (prev === undefined) delete process.env.DSH_NATIVE_UIA_POPUP; else process.env.DSH_NATIVE_UIA_POPUP = prev;
    env.dispose(); rmSync(env.dataDir, { recursive: true, force: true });
  }
});

await test('纯函数：popupPayload 把 argv 请求翻译成常驻行协议，两种路径语义一致', async () => {
  assert.deepEqual(popupPayload(['list', '854186']), { cmd: 'list', hwnd: '854186' });
  const capArgs = ['capture-bound', '5310158', '1440', '22308', BINDING];
  const capPayload = { cmd: 'cap', hwnd: '5310158', maxDim: 1440, pid: 22308, binding: BINDING };
  assert.deepEqual(popupPayload(capArgs), capPayload);
  for (const bad of [capArgs.slice(0, -1), ['capture', '5310158', '1440'],
    [...capArgs.slice(0, 3), '0', BINDING], [...capArgs.slice(0, 3), '2147483648', BINDING],
    [...capArgs.slice(0, -1), 'invalid'], [...capArgs, 'extra']]) assert.throws(() => popupPayload(bad), /binding/);
  const cli = ['click-bound', '5310158', '86', '148', '1', 'message', BINDING];
  const payload = popupPayload(cli);
  assert.deepEqual(payload, { cmd: 'click', hwnd: '5310158', x: 86, y: 148, count: 1, system: false, binding: BINDING });
  assert.throws(() => popupPayload(cli.slice(0, -1)), /binding/);
  assert.throws(() => popupPayload(['click', ...cli.slice(1)]), /binding/);
  const daemon = new PopupDaemon();
  try {
    assert.equal(daemon.encode(capPayload), `CAP_BOUND|5310158|1440|22308|${BINDING}`);
    for (const bad of [{...capPayload, binding:''}, {...capPayload, pid:undefined}, {...capPayload, pid:0}])
      assert.throws(() => daemon.encode(bad), /binding/);
    assert.equal(daemon.encode(payload), ['CLICK_BOUND', ...cli.slice(1)].join('|'));
    assert.equal(daemon.encode({ ...payload, system: true }), ['CLICK_BOUND', ...cli.slice(1, 5), 'system', BINDING].join('|'));
    assert.throws(() => daemon.encode({ ...payload, binding: '' }), /binding/);
  } finally { daemon.stop(); }
});

await test('身份绑定覆盖原始 HWND、PID、类、完整标题和客户区四维（含 Unicode/负坐标）', async () => {
  const original = LISTING.windows[0];
  assert.equal(popupTargetBinding(original, LISTING.pid), BINDING);
  const unusual = { ...original, title: '测试|标题\n' + 'a'.repeat(512), client: { ...original.client, x: -85 } };
  const originalDigest = popupTargetBinding(unusual, LISTING.pid);
  assert.match(originalDigest, /^[0-9a-f]{64}$/);
  const compare = (changed, pid = LISTING.pid) => assert.notEqual(popupTargetBinding(changed, pid), originalDigest);
  compare(unusual, LISTING.pid + 1);
  for (const key of ['hwnd', 'class', 'title']) compare({ ...unusual, [key]: unusual[key] + '1' });
  for (const key of ['x', 'y', 'w', 'h']) compare({ ...unusual, client: { ...unusual.client, [key]: unusual.client[key] + 1 } });
  assert.throws(() => popupTargetBinding({ ...original, title: null }, LISTING.pid), /不完整/);
  assert.throws(() => popupTargetBinding({ ...original, title: 'a' + String.fromCharCode(0) }, LISTING.pid), /不完整/);
  assert.throws(() => popupTargetBinding(original, undefined), /不完整/);
  assert.doesNotThrow(() => popupTargetBinding({ ...original, title: '' }, LISTING.pid));
});

await test('真实助手的 CLI 与常驻协议在缺失绑定/旧指令时均不派发', async () => {
  if (process.platform !== 'win32') return;
  const exe = join(ROOT, 'worker/bin/popup.exe');
  const options = { encoding: 'utf8', windowsHide: true, timeout: 5000 };
  // Use only an invalid handle. No enumerating, capturing, activating or sending to any window.
  for (const args of [['click', '0', '0', '0', '1'], ['click-bound', '0', '0', '0', '1', 'message'],
         ['click-bound', '0', '0', '0', '1', 'system', 'z'.repeat(64)],
         ['capture','0','1440'], ['capture-bound','0','1440','22308'],
         ['capture-bound','0','1440','0',BINDING], ['capture-bound','0','1440','22308','z'.repeat(64)]]) {
    assert.equal(JSON.parse(execFileSync(exe, args, options)).code, 'ARGS');
  }
  const lines = execFileSync(exe, ['--daemon'], { ...options, input: [
    'CLICK|0|0|0|1|message', 'CLICK_BOUND|0|0|0|1|system', 'CLICK_BOUND|0|0|0|1|message|' + BINDING,
    'CAP|0|1440', 'CAP_BOUND|0|1440|22308', `CAP_BOUND|0|1440|22308|${BINDING}`,
    `CAP_BOUND|0|1440|22308|${BINDING}|extra`, 'QUIT', ''
  ].join('\n') }).trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(lines[0].ready, true);
  assert.deepEqual(lines.slice(1).map((line) => line.code), ['ARGS', 'ARGS', 'NO_WINDOW', 'ARGS', 'ARGS', 'TARGET_CHANGED', 'ARGS']);
  assert(lines.slice(1).every(line=>line.ok===false && !Object.hasOwn(line,'pngBase64')));
   const invalid = JSON.parse(execFileSync(exe, ['capture-bound','0','1440','22308',BINDING], options));
  assert.equal(invalid.code, 'TARGET_CHANGED');
  assert.equal(Object.hasOwn(invalid, 'pngBase64'), false);
});

await test('原生绑定：捕获前拒绝错目标、捕获中身份变化丢弃图片、正常结果保持（无桌面访问）', async () => {
  if (process.platform !== 'win32') return;
  const fw = join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319');
  const dir = mkdtempSync(join(tmpdir(), 'yuping-popup-bound-'));
  const exe = join(dir, 'fixture.exe');
  try {
    execFileSync(join(fw, 'csc.exe'), ['/nologo','/optimize+','/target:exe','/main:PopupCaptureBindingEntry','/out:'+exe,
      '/reference:'+join(fw,'System.Drawing.dll'), '/reference:'+join(fw,'System.Windows.Forms.dll'),
      join(ROOT,'worker/bin/popup.cs'), join(ROOT,'scripts/popup-capture-binding.test.cs')],
      {encoding:'utf8',windowsHide:true,timeout:15000});
    const out = execFileSync(exe, [], {encoding:'utf8',windowsHide:true,timeout:5000});
    assert.match(out, /PASS popup bound capture: 7 headless scenarios/);
  } finally {
    if (existsSync(exe)) rmSync(exe);
    rmdirSync(dir);
  }
});

await test('原生子表面：同进程可见 child HWND 可枚举、捕获、消息悬停点击，几何变化后绑定失效（离屏）', async () => {
  if (process.platform !== 'win32') return;
  const fw = join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319');
  const dir = mkdtempSync(join(tmpdir(), 'yuping-popup-child-'));
  const exe = join(dir, 'fixture.exe');
  try {
    execFileSync(join(fw, 'csc.exe'), ['/nologo', '/optimize+', '/target:exe', '/main:PopupChildSurfaceEntry', '/out:' + exe,
      '/reference:' + join(fw, 'System.Drawing.dll'), '/reference:' + join(fw, 'System.Windows.Forms.dll'),
      join(ROOT, 'worker/bin/popup.cs'), join(ROOT, 'scripts/popup-child-surface.test.cs')],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    const out = execFileSync(exe, [], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    assert.match(out, /PASS popup child surface: listed, captured, message move\/click delivered, stale geometry refused\./);
  } finally {
    if (existsSync(exe)) rmSync(exe);
    rmdirSync(dir);
  }
});

await test('截图绑定：缺少目标元数据或原生 TARGET_CHANGED 时不保存、不 OCR、不附图', async () => {
  for (const changed of ['pid','title','client','native']) {
    const requests=[];
    const env=makeEnv({runner:async args=>{
      requests.push(args);
      if(args[0]==='list') {
        if(changed==='native') return LISTING;
        const listing=structuredClone(LISTING);
        if(changed==='pid') listing.pid=0;
        else if(changed==='title') listing.windows[0].title=null;
        else delete listing.windows[0].client;
        return listing;
      }
      assert.deepEqual(args,['capture-bound','5310158','1440','22308',BINDING]);
      return {ok:false,code:'TARGET_CHANGED',error:'popup identity changed during capture'};
    }});
    try {
      const out=await env.tool.execute({action:'capture',appHandle:'h',windowId:'854186',popupWindowId:'5310158',includeImage:true},env.execution);
      assert.match(out,/TARGET_CHANGED/);
      assert.equal(requests.length,changed==='native'?2:1,changed+' fails without retry');
      assert.equal(existsSync(join(env.dataDir,'captures')),false);
      assert.equal(env.calls.ocrFile,undefined);
      assert.equal(env.calls.attach,0);
      assert.equal(env.calls.audits.length,0);
    } finally {env.dispose();rmSync(env.dataDir,{recursive:true,force:true});}
  }
});

await test('常驻绑定：旧助手拒绝不降级；启动失败的只读回退仍携带完整绑定', async () => {
  if(process.platform!=='win32') return;
  for(const mode of ['old-helper','startup-failure']) {
    const vision=new VisionDaemon();
    const sent=[];
    vision.popup={available:true,stats:{readyFailures:0},stop(){},async call(payload){
      sent.push(payload);
      if(payload.cmd==='list') return LISTING;
      assert.deepEqual(payload,{cmd:'cap',hwnd:'5310158',maxDim:1440,pid:22308,binding:BINDING});
      if(mode==='old-helper') return {ok:false,code:'ARGS',error:'unsupported opcode'};
      throw Object.assign(new Error('could not start'),{notSent:true,startupFailure:true});
    }};
    const env=makeEnv({useDaemon:true,vision});
    try {
      const out=await env.tool.execute({action:'capture',appHandle:'h',windowId:'854186',popupWindowId:'5310158',ocr:false},env.execution);
      assert.equal(sent.length,2);
      if(mode==='old-helper') {
        assert.match(out,/ARGS/);
        assert.deepEqual(env.calls.runner,[],'no unbound or one-shot downgrade on rejected opcode');
        assert.equal(existsSync(join(env.dataDir,'captures')),false);
      } else {
        assert.match(out,/弹窗截图/);
        assert.deepEqual(env.calls.runner,[['capture-bound','5310158','1440','22308',BINDING]]);
      }
    } finally {env.dispose();vision.dispose();rmSync(env.dataDir,{recursive:true,force:true});}
  }
});

await test('错误码：读操作说明原因；未知写操作只投影宿主下一步，不诱导重开', async () => {
  for (const code of ['NO_WINDOW', 'NOT_VISIBLE', 'OUT_OF_BOUNDS', 'NOT_FOREGROUND', 'CURSOR_BLOCKED', 'TIMEOUT', 'GEOMETRY', 'CAPTURE', 'ARGS', 'EXCEPTION']) {
    assert(typeof POPUP_ERROR_HINTS[code] === 'string' && POPUP_ERROR_HINTS[code].length > 8, `missing hint for ${code}`);
  }
  const closed = popupFailure('弹窗点击失败（hwnd=1，x=2，y=3）',
    { ok: false, error: 'popup window is not visible', code: 'NOT_VISIBLE' }, 'unknown');
  assert(closed.includes('NOT_VISIBLE') && !closed.includes('重新打开') && closed.includes('Next: wait_for_confirmation'), closed);
  const fg = popupFailure('弹窗点击失败', { ok: false, error: 'not foreground', code: 'NOT_FOREGROUND' }, 'not-dispatched');
  assert(fg.includes('Next: stop_this_attempt') && !fg.includes('后台模式'), `refusal must not encourage a route switch: ${fg}`);
  // An unknown code still surfaces the raw reason rather than swallowing it.
  const unknown = popupFailure('弹窗枚举失败', { ok: false, error: 'weird', code: 'ZZZ' });
  assert(unknown.includes('weird') && unknown.includes('ZZZ'), unknown);
});

await test('效果信号：点击后弹窗关闭/仍打开/自动置前都会如实写进结果', async () => {
  const closed = clickEffect({ closed: true });
  assert(closed.includes('关闭'), closed);
  const open = clickEffect({ closed: false });
  assert(open.includes('仍然打开'), open);
  const activated = clickEffect({ closed: true, activated: true });
  assert(activated.includes('置前') && activated.includes('关闭'), activated);
  assert(clickEffect({}).includes('Next: verify_expected_effect'), 'verification next comes from the shared outcome policy');
});

await test('常驻优先：有 vision.popupCall 时走常驻，不启动一次性助手', async () => {
  const seen = [];
  const env = makeEnv({
    useDaemon: true,
    vision: {
      popupCall: async (payload, opts) => {
        seen.push({ payload, hasOneShot: typeof opts?.oneShot === 'function' });
        if (payload.cmd === 'list') return LISTING;
        if (payload.cmd === 'cap') return { ok: true, width: 771, height: 771, imageWidth: 771, imageHeight: 771, origin: { x: 729, y: 467 }, pngBase64: PNG_B64, source: 'printwindow' };
        opts.beforeSend();
        return { ok: true, hwnd: payload.hwnd, x: payload.x, y: payload.y, count: payload.count, closed: true };
      },
      ocrFile: async () => ({ ok: true, lines: [], ms: 3 }),
    },
  });
  try {
    const list = await env.tool.execute({ action: 'list', appHandle: 'h', windowId: '854186' }, env.execution);
    assert(list.includes('同进程窗口'), list);
    const cap = await env.tool.execute({ action: 'capture', appHandle: 'h', windowId: '854186', popupWindowId: '5310158' }, env.execution);
    assert(cap.includes('PrintWindow'), `capture must report the occlusion-free source: ${cap}`);
    const click = await env.tool.execute({ action: 'click', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', x: 86, y: 148 }, env.execution);
    assert(click.includes('弹窗已在点击后关闭'), `click must report the observed effect: ${click}`);
    // Each capture/click re-lists first so the target HWND is revalidated against the live window
    // set (a popup that closed mid-turn must fail instead of clicking a recycled handle).
    assert.deepEqual(seen.map((s) => s.payload.cmd), ['list', 'list', 'cap', 'list', 'list', 'click']);
    assert.equal(seen.filter((s) => s.payload.cmd === 'click').length, 1, 'exactly one click request');
    assert.deepEqual(seen.find(s=>s.payload.cmd==='cap').payload,
      {cmd:'cap',hwnd:'5310158',maxDim:1440,pid:LISTING.pid,binding:BINDING});
    assert(seen.every((s) => s.hasOneShot), 'resident calls must carry the one-shot fallback');
    assert.equal(env.calls.runner.length, 0, 'the injected runner must not be used when the daemon answers');
  } finally { env.dispose(); rmSync(env.dataDir, { recursive: true, force: true }); }
});

await test('常驻失败回退：助手启动失败时改用一次性路径，且不重复点击', async () => {
  let daemonCalls = 0;
  const env = makeEnv({
    useDaemon: true,
    vision: {
      popupCall: async (payload, opts) => {
        daemonCalls += 1;
        if (payload.cmd === 'list') return LISTING;
        // A resident generation that cannot start must delegate to the one-shot path once.
        opts.beforeSend();
        return opts.oneShot(payload); // real VisionDaemon forwards the payload, not a CLI argv array.
      },
      ocrFile: async () => ({ ok: true, lines: [], ms: 2 }),
    },
  });
  try {
    const click = await env.tool.execute({ action: 'click', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', x: 5, y: 6 }, env.execution);
    assert(click.includes('已向弹窗'), click);
    assert.equal(daemonCalls, 3, 'two listings bracket consent and only one click request is made');
    assert.deepEqual(env.calls.runner.filter((c) => c[0] === 'click-bound'), [['click-bound', '5310158', '5', '6', '1', 'message', BINDING]]);
  } finally { env.dispose(); rmSync(env.dataDir, { recursive: true, force: true }); }
});

await test('点击等待确认时取消或窗口标题变化，不派发输入', async () => {
  for (const reason of ['cancel', 'title']) {
    const answer = Promise.withResolvers();
    const ready = Promise.withResolvers();
    const control = new AbortController();
    let listing = LISTING;
    let clicks = 0;
    const env = makeEnv({
      customApps: ['PopupFixture'],
      userQuestions: { ask: async () => { ready.resolve(); return answer.promise; } },
      runner: async (args) => {
        if (args[0] === 'list') return listing;
        if (args[0] === 'click-bound') { clicks += 1; return { ok: true }; }
        return { ok: false };
      },
    });
    try {
      env.execution.signal = control.signal;
      const result = env.tool.execute({ action: 'click', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', x: 5, y: 6 }, env.execution);
      await ready.promise;
      if (reason === 'cancel') control.abort();
      else {
        listing = structuredClone(LISTING);
        listing.windows[0].title = 'Unconfirmed changed page';
      }
      answer.resolve({ answers: [{ selected: ['允许本次操作'] }] });
      assert.match(await result, /未执行弹窗点击/);
      assert.equal(clicks, 0);
      assert.equal(env.calls.actionsDone, 0);
      assert.equal(env.calls.audits.at(-1).code, reason === 'cancel' ? 'CANCELLED' : 'TARGET_CHANGED');
    } finally { env.dispose(); rmSync(env.dataDir, { recursive: true, force: true }); }
  }
});

await test('已派发与未派发结果分开，分发窗口与锚点同失效', async () => {
  const seen = [];
  const env = makeEnv({
    runner: async (args) => args[0] === 'list' ? LISTING : ({ ok: false, phase: 'terminal', dispatched: false, code: 'OUT_OF_BOUNDS', error: 'synthetic failure' }),
    vision: { invalidateCache: (hwnd) => seen.push(hwnd) },
  });
  try {
    const result = await env.tool.execute({ action: 'click', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', x: 5, y: 6 }, env.execution);
    assert.match(result, /OUT_OF_BOUNDS/);
    assert.deepEqual(seen, ['854186', '5310158', '854186', '5310158']);
    assert.equal(env.calls.actionsDone, 0);
    assert.equal(env.calls.steps.at(-1).status, 'not-dispatched');
    assert.equal(env.calls.audits.at(-1).outcome, 'not-dispatched');
  } finally { env.dispose(); rmSync(env.dataDir, { recursive: true, force: true }); }
});

await test('保留策略：prunePopupCaptures 仅清理 popup-*.png 并保留最新 N 张', async () => {
  const shared = await import('../src/toolkit/shared.js');
  const dir = mkdtempSync(join(tmpdir(), 'yuping-popup-prune-'));
  try {
    const old = Date.now() - 100000;
    for (let i = 0; i < 6; i++) {
      const p = join(dir, `popup-1-${i}.png`);
      writeFileSync(p, 'x');
      const t = new Date(old + i * 1000);
      const { utimesSync } = await import('node:fs');
      utimesSync(p, t, t);
    }
    writeFileSync(join(dir, 'screen-keep.png'), 'x');
    writeFileSync(join(dir, 'window-keep-som.png'), 'x');
    const removed = shared.prunePopupCaptures(dir, 2);
    assert.equal(removed, 4, `expected 4 removed, got ${removed}`);
    const left = readdirSync(dir).sort();
    assert.deepEqual(left, ['popup-1-4.png', 'popup-1-5.png', 'screen-keep.png', 'window-keep-som.png']);
    assert(shared.prunePopupCaptures(dir) >= 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

await test('泛型扩展：popupPayload/PopupDaemon 支持右键/中键点击与 scroll-bound，实机 helper 校验非法参数且受只读守卫约束', async () => {
  const rightPayload = popupPayload(['click-bound', '5310158', '86', '148', '1', 'message', BINDING, 'right']);
  assert.deepEqual(rightPayload, { cmd: 'click', hwnd: '5310158', x: 86, y: 148, count: 1, system: false, binding: BINDING, button: 'right' });
  const scrollPayload = popupPayload(['scroll-bound', '5310158', '40', '60', '2', '-3', 'message', BINDING]);
  assert.deepEqual(scrollPayload, { cmd: 'scroll', hwnd: '5310158', x: 40, y: 60, deltaLinesX: 2, deltaLinesY: -3, system: false, binding: BINDING });
  assert.throws(() => popupPayload(['click-bound', '5310158', '86', '148', '1', 'message', BINDING, 'side']), /binding/);
  assert.throws(() => popupPayload(['scroll-bound', '5310158', '40', '60', '0', '0', 'message', BINDING]), /binding/);
  const daemon = new PopupDaemon();
  try {
    assert.equal(daemon.encode(rightPayload), `CLICK_BOUND|5310158|86|148|1|message|${BINDING}|right`);
    assert.equal(daemon.encode(scrollPayload), `SCROLL_BOUND|5310158|40|60|2|-3|message|${BINDING}`);
  } finally { daemon.stop(); }

  if (process.platform === 'win32') {
    const exe = join(ROOT, 'worker/bin/popup.exe');
    const lines = execFileSync(exe, ['--daemon'], {
      encoding: 'utf8', windowsHide: true, timeout: 5000,
      input: [
        `CLICK_BOUND|0|0|0|1|message|${BINDING}|bogus`,
        `SCROLL_BOUND|0|0|0|0|0|message|${BINDING}`,
        `SCROLL_BOUND|0|0|0|0|-2|message|${BINDING}`,
        'QUIT', '',
      ].join('\n'),
    }).trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.deepEqual(lines.slice(1).map((l) => l.code), ['ARGS', 'ARGS', 'NO_WINDOW']);
  }

  const env = makeEnv();
  try {
    const rightOut = await env.tool.execute({ action: 'click', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', x: 20, y: 30, button: 'right' }, env.execution);
    assert(rightOut.includes('右键单击'), rightOut);
    assert.deepEqual(env.calls.runner.filter((c) => c[0] === 'click-bound').at(-1), ['click-bound', '5310158', '20', '30', '1', 'message', BINDING, 'right']);
    const scrollOut = await env.tool.execute({ action: 'scroll', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', x: 25, y: 35, deltaLinesY: -4 }, env.execution);
    assert(scrollOut.includes('deltaY=-4'), scrollOut);
    assert.deepEqual(env.calls.runner.filter((c) => c[0] === 'scroll-bound').at(-1), ['scroll-bound', '5310158', '25', '35', '0', '-4', 'message', BINDING]);
    const badDelta = await env.tool.execute({ action: 'scroll', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', x: 25, y: 35 }, env.execution);
    assert(badDelta.includes('非零'), badDelta);
    env.store.readOnly = true;
    const ro = await env.tool.execute({ action: 'scroll', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', x: 25, y: 35, deltaLinesY: -2 }, env.execution);
    assert(ro.includes('只读观察模式'), ro);
    assert.equal(env.calls.audits.at(-1).code, 'READ_ONLY_MODE');
  } finally { env.dispose(); rmSync(env.dataDir, { recursive: true, force: true }); }
});

await test('泛型扩展：move-bound、waitClose:false 与 scroll-bound 协议编码、实机参数校验及守卫约束', async () => {
  const movePayload = popupPayload(['move-bound', '5310158', '86', '148', 'message', BINDING]);
  assert.deepEqual(movePayload, { cmd: 'move', hwnd: '5310158', x: 86, y: 148, system: false, binding: BINDING });
  const fastClickPayload = popupPayload(['click-bound', '5310158', '86', '148', '1', 'message', BINDING, 'left', '0']);
  assert.deepEqual(fastClickPayload, { cmd: 'click', hwnd: '5310158', x: 86, y: 148, count: 1, system: false, binding: BINDING, waitClose: false });
  assert.throws(() => popupPayload(['move-bound', '5310158', '86', '148', 'bogus', BINDING]), /binding/);
  assert.throws(() => popupPayload(['click-bound', '5310158', '86', '148', '1', 'message', BINDING, 'left', '2']), /binding/);
  const daemon = new PopupDaemon();
  try {
    assert.equal(daemon.encode(movePayload), `MOVE_BOUND|5310158|86|148|message|${BINDING}`);
    assert.equal(daemon.encode(fastClickPayload), `CLICK_BOUND|5310158|86|148|1|message|${BINDING}|left|0`);
  } finally { daemon.stop(); }

  if (process.platform === 'win32') {
    const exe = join(ROOT, 'worker/bin/popup.exe');
    const lines = execFileSync(exe, ['--daemon'], {
      encoding: 'utf8', windowsHide: true, timeout: 5000,
      input: [
        `MOVE_BOUND|0|0|0|bogus|${BINDING}`,
        `MOVE_BOUND|0|0|0|message|${BINDING}`,
        `CLICK_BOUND|0|0|0|1|message|${BINDING}|left|2`,
        `CLICK_BOUND|0|0|0|1|message|${BINDING}|left|0`,
        'QUIT', '',
      ].join('\n'),
    }).trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.deepEqual(lines.slice(1).map((l) => l.code), ['ARGS', 'NO_WINDOW', 'ARGS', 'NO_WINDOW']);
  }

  const env = makeEnv();
  try {
    const moveOut = await env.tool.execute({ action: 'move', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', x: 18, y: 28 }, env.execution);
    assert(moveOut.includes('悬停移动'), moveOut);
    assert.deepEqual(env.calls.runner.filter((c) => c[0] === 'move-bound').at(-1), ['move-bound', '5310158', '18', '28', 'message', BINDING]);
    const fastOut = await env.tool.execute({ action: 'click', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', x: 20, y: 30, button: 'right', waitClose: false }, env.execution);
    assert(fastOut.includes('右键单击'), fastOut);
    assert.deepEqual(env.calls.runner.filter((c) => c[0] === 'click-bound').at(-1), ['click-bound', '5310158', '20', '30', '1', 'message', BINDING, 'right', '0']);
    env.store.readOnly = true;
    const roMove = await env.tool.execute({ action: 'move', appHandle: 'h', windowId: '854186', popupWindowId: '5310158', x: 18, y: 28 }, env.execution);
    assert(roMove.includes('只读观察模式'), roMove);
  } finally { env.dispose(); rmSync(env.dataDir, { recursive: true, force: true }); }
});


await test('generic popup list: small owned menu, nested submenu, and a large independent same-process window', async () => {
  const mk=(hwnd, owner, w, h, title)=>({hwnd,owner,title,class:'SyntheticTopLevel',rect:{x:20,y:20,w,h},client:{x:20,y:20,w,h},dpi:96});
  const menu=mk('222','854186',180,120,'Menu');
  const submenu=mk('223','222',120,100,'Submenu');
  const large=mk('888','0',1600,1000,'Independent document');
  const anchor=mk('854186','0',500,400,'Anchor');
  const orphan=mk('224','555',111,91,'Owner not in visible list');
  const rest=Array.from({length:8},(_,i)=>mk(String(900+i),'0',400,300,'Other document '+i));
  const listing={ok:true,pid:22308,anchor:anchor.hwnd,windows:[large,...rest,submenu,menu,orphan,anchor]};
  const env=makeEnv({runner:async argv=>{
    env.calls.runner.push(argv);
    if(argv[0]==='list')return listing;
    if(argv[0]==='capture-bound')return {ok:true,width:120,height:100,imageWidth:120,imageHeight:100,scale:1,origin:{x:20,y:20},dpi:96,pngBase64:PNG_B64};
    if(argv[0]==='click-bound')return {ok:true,hwnd:argv[1],x:Number(argv[2]),y:Number(argv[3]),count:1};
    throw Error('Unexpected helper command '+argv[0]);
  }});
  try {
    const args={appHandle:'h',windowId:anchor.hwnd};
    const compact=await env.tool.execute({...args,action:'list'},env.execution);
    const lines=compact.split('\n');
    const line=id=>lines.find(l=>l.startsWith('- hwnd='+id+'（'));
    assert(line('222')?.includes('锚点关联弹窗') && line('223')?.includes('锚点关联弹窗'),compact);
    assert(!compact.includes('勿作点击目标') && !compact.includes('主弹窗建议'),compact);
    assert(lines.indexOf(line('222'))<lines.indexOf(line('888')) && lines.indexOf(line('223'))<lines.indexOf(line('888')),compact);
    assert(line('888')?.includes('同进程窗口') && !line('888')?.includes('锚点关联弹窗'),compact);
    const full=await env.tool.execute({...args,action:'list',detail:'full'},env.execution);
    assert(full.includes('hwnd=224（同进程窗口') && full.includes('owner=555'),full);
    assert(!full.includes('面积最大') && !full.includes('点击它只会关闭提示'),full);
    const wanted=await env.tool.execute({...args,action:'list',popupWindowId:'907'},env.execution);
    assert(wanted.split('\n')[1].startsWith('- hwnd=907（'),wanted);
    await env.tool.execute({...args,action:'capture',popupWindowId:submenu.hwnd,ocr:false},env.execution);
    await env.tool.execute({...args,action:'click',popupWindowId:submenu.hwnd,x:12,y:15},env.execution);
    const sent=env.calls.runner.filter(a=>a[0]==='click-bound');
    assert.equal(sent.length,1);
    assert.equal(sent[0][1],submenu.hwnd);
    assert.equal(sent[0][5],'message');
    const denied=await env.tool.execute({...args,action:'click',popupWindowId:'999',x:12,y:15},env.execution);
    assert(denied.includes('当前不可见'),denied);
    assert.equal(env.calls.runner.filter(a=>a[0]==='click-bound').length,1);
  } finally {env.dispose();rmSync(env.dataDir,{recursive:true,force:true});}
});


await test('same-app identical popup labels: explicit owned target + independent receipt and non-target value, ten synthetic attempts',async()=>{
  const make=(hwnd,owner,title='Identical choices')=>({hwnd,owner,title,class:'SyntheticTopLevel',rect:{x:20,y:20,w:160,h:120},client:{x:20,y:20,w:160,h:120},dpi:96});
  const anchor=make('854186','0','Identical document'), other=make('8888','0','Identical document');
  const a=make('341',anchor.hwnd), b=make('342',other.hwnd);
  const baseArgs={appHandle:'h',windowId:anchor.hwnd,popupWindowId:a.hwnd};
  for(let trial=0;trial<10;trial++){
    let writes=0;const business={341:{value:'initial',commits:0},342:{value:'initial',commits:0}};
    const env=makeEnv({runner:async args=>{
      if(args[0]==='list') return {ok:true,pid:22308,anchor:anchor.hwnd,windows:[b,other,a,anchor]};
      if(args[0]==='capture-bound') {assert.equal(args[1],a.hwnd);return {ok:true,width:160,height:120,imageWidth:160,imageHeight:120,scale:1,origin:{x:20,y:20},dpi:96,pngBase64:PNG_B64};}
      if(args[0]==='click-bound'){
        ++writes;assert.equal(args[1],a.hwnd);
        const receiver=business[args[1]];receiver.value='key-B';receiver.commits++;
        return {ok:true,hwnd:args[1],x:Number(args[2]),y:Number(args[3]),count:1};
      }
      throw Error('unexpected popup command');
    }});
    try{
      const visible=await env.tool.execute({action:'list',appHandle:'h',windowId:anchor.hwnd},env.execution);
      assert.match(visible, /hwnd=341（锚点关联弹窗/);
      assert.match(visible, /hwnd=342（同进程窗口/);
      await env.tool.execute({...baseArgs,action:'capture',ocr:false},env.execution);
      const dispatched=await env.tool.execute({...baseArgs,action:'click',x:15,y:20,waitClose:false},env.execution);
      assert(dispatched.includes('已向弹窗'),dispatched);
      // A returned dispatch is not the proof of the mock business outcome.
      assert.equal(writes,1);
      assert.deepEqual(business[341],{value:'key-B',commits:1});
      assert.deepEqual(business[342],{value:'initial',commits:0});
    }finally{env.dispose();rmSync(env.dataDir,{recursive:true,force:true});}
  }
});
await test('same-name popup replaced after capture: old explicit id is not substituted; synthetic receiver gets zero writes',async()=>{
  const make=(hwnd,owner,title='Identical choices')=>({hwnd,owner,title,class:'SyntheticTopLevel',rect:{x:20,y:20,w:160,h:120},client:{x:20,y:20,w:160,h:120},dpi:96});
  const anchor=make('854186','0','Identical document'), a=make('341',anchor.hwnd), next=make('343',anchor.hwnd);
  let captured=false,writes=0;
  const args={appHandle:'h',windowId:anchor.hwnd,popupWindowId:a.hwnd};
  const env=makeEnv({runner:async input=>{
    if(input[0]==='list')return {ok:true,pid:22308,anchor:anchor.hwnd,windows:[captured?next:a,anchor]};
    if(input[0]==='capture-bound'){captured=true;return {ok:true,width:160,height:120,imageWidth:160,imageHeight:120,scale:1,origin:{x:20,y:20},dpi:96,pngBase64:PNG_B64};}
    if(input[0]==='click-bound'){++writes;throw Error('must not dispatch using replaced target');}
    throw Error('unexpected');
  }});
  try{
    await env.tool.execute({...args,action:'capture',ocr:false},env.execution);
    const out=await env.tool.execute({...args,action:'click',x:15,y:20,waitClose:false},env.execution);
    assert(out.includes('当前不可见'),out);assert.equal(writes,0);
  }finally{env.dispose();rmSync(env.dataDir,{recursive:true,force:true});}
});

await test('same-window popup writes serialize; second click re-lists after first closes popup and never dispatches', async () => {
  const firstClickGate = Promise.withResolvers();
  const events = [];
  let popupOpen = true;
  let clicks = 0;
  const env = makeEnv({
    runner: async (args) => {
      if (args[0] === 'list') {
        events.push('list:' + (popupOpen ? 'open' : 'closed'));
        return {
          ...LISTING,
          windows: popupOpen ? LISTING.windows : LISTING.windows.filter((w) => w.hwnd !== '5310158'),
        };
      }
      if (args[0] === 'click-bound') {
        clicks += 1;
        events.push('click:' + clicks);
        if (clicks === 1) await firstClickGate.promise;
        popupOpen = false;
        return { ok: true, hwnd: args[1], x: Number(args[2]), y: Number(args[3]), count: 1, button: 'left', closed: true };
      }
      return { ok: false, error: 'unexpected' };
    },
  });
  const base = { appHandle: 'h', windowId: '854186', popupWindowId: '5310158', action: 'click', x: 10, y: 10 };
  try {
    const p1 = env.tool.execute(base, env.execution);
    const p2 = env.tool.execute(base, env.execution);
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(events, ['list:open', 'list:open', 'click:1'], 'second click must wait behind first before its own list');
    firstClickGate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.match(r1, /已向弹窗/);
    assert.match(r2, /当前不可见/);
    assert.equal(clicks, 1);
    assert.equal(env.calls.audits.at(-1).code, 'INVALID_TARGET');
  } finally { env.dispose(); rmSync(env.dataDir, { recursive: true, force: true }); }
});

await test('computer_popup shares PointerHub same-HWND lane (including 0-prefixed alias) and keeps multiPointer:false / foreground working', async () => {
  const { PointerHub } = await import('../src/pointers/hub.js');
  const listeners = new Map();
  let halted = false;
  const hostOps = [];
  let active = 0;
  let maxActive = 0;
  const order = [];
  const popupGate = Promise.withResolvers();
  const host = {
    running: true,
    scopedCancellation: true,
    ensureReady: async () => {},
    stop: async () => {},
    request: async (op) => {
      hostOps.push(op);
      if (op === 'pointer.create') return { ok: true };
      if (op === 'pointer.inspect') return { ok: true, windowTitle: 'Weixin', width: 771, height: 771 };
      if (op === 'pointer.click') {
        active += 1; maxActive = Math.max(maxActive, active);
        order.push('mouse');
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        return { ok: true, posted: true };
      }
      return { ok: true };
    },
  };
  const sharedStore = {
    multiPointer: true, pointerMode: 'background', readOnly: false, winAnimOn: false,
    customApps: [], customKeywords: [], step: () => ({ at: Date.now() }), actionDone: () => {},
  };
  const hubCuaAccess = {
    authorizeWindowRead: async (sid, handle, wid) => (
      sid === 's1' && handle === 'h' && ['854186', '5310158', '05310158'].includes(String(wid))
        ? { id: 'a'.repeat(64), name: 'Weixin', executablePath: 'C:\\Weixin\\Weixin.exe' }
        : undefined
    ),
  };
  const hubCtx = {
    get: (name) => (name === 'cuaAccess' ? hubCuaAccess : undefined),
    on: (name, fn) => {
      const set = listeners.get(name) ?? new Set();
      set.add(fn); listeners.set(name, set);
      return () => set.delete(fn);
    },
  };
  const hub = new PointerHub(hubCtx, { store: sharedStore, isHalted: () => halted, host, officialWaitMs: 500 });
  hub.attach();
  const env = makeEnv({
    pointers: hub,
    runner: async (args) => {
      if (args[0] === 'list') return LISTING;
      if (args[0] === 'click-bound') {
        active += 1; maxActive = Math.max(maxActive, active);
        order.push('popup');
        await popupGate.promise;
        active -= 1;
        return { ok: true, hwnd: args[1], x: Number(args[2]), y: Number(args[3]), count: 1, button: 'left' };
      }
      return { ok: false, error: 'unexpected' };
    },
  });
  Object.assign(env.store, sharedStore);
  try {
    const created = await hub.perform('create', { appHandle: 'h', windowId: '05310158' }, env.execution);
    assert.equal(created.ok, true);
    const pPopup = env.tool.execute({ appHandle: 'h', windowId: '854186', popupWindowId: '5310158', action: 'click', x: 12, y: 12 }, env.execution);
    await new Promise((r) => setTimeout(r, 20));
    const pMouse = hub.perform('click', { pointerId: created.pointer.pointerId, x: 20, y: 20 }, env.execution);
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(order, ['popup'], 'computer_mouse on 0-prefixed HWND alias must wait behind popup write');
    popupGate.resolve();
    const [rPopup, rMouse] = await Promise.all([pPopup, pMouse]);
    assert.match(rPopup, /已向弹窗/);
    assert.equal(rMouse.ok, true);
    assert.equal(maxActive, 1, 'popup and mouse writes on the same HWND must never overlap');
    assert.deepEqual(order, ['popup', 'mouse']);

    // multiPointer:false + pointerMode:foreground still lets computer_popup run without calling pointerhost.
    sharedStore.multiPointer = false;
    sharedStore.pointerMode = 'foreground';
    Object.assign(env.store, sharedStore);
    const beforeHost = hostOps.length;
    const fgOut = await env.tool.execute({ appHandle: 'h', windowId: '854186', popupWindowId: '5310158', action: 'click', x: 12, y: 12 }, env.execution);
    assert.match(fgOut, /已向弹窗/);
    assert.deepEqual(hostOps.slice(beforeHost).filter((op) => !op.startsWith('overlay.')), [], 'popup foreground click must not invoke pointer.* input');
  } finally {
    await hub.dispose();
    env.dispose();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

await test('computer_popup waits for in-flight official CUA write and times out cleanly with OFFICIAL_IN_FLIGHT', async () => {
  const { PointerHub } = await import('../src/pointers/hub.js');
  const listeners = new Map();
  const emit = (name, ev) => { for (const fn of listeners.get(name) ?? []) fn(ev); };
  const host = { running: false, ensureReady: async () => {}, stop: async () => {}, request: async () => ({ ok: true }) };
  const hub = new PointerHub({
    get: () => undefined,
    on: (name, fn) => {
      const set = listeners.get(name) ?? new Set();
      set.add(fn); listeners.set(name, set);
      return () => set.delete(fn);
    },
  }, { store: { multiPointer: false, pointerMode: 'background' }, isHalted: () => false, host, officialWaitMs: 60 });
  hub.attach();
  const events = [];
  const env = makeEnv({
    pointers: hub,
    runner: async (args) => {
      events.push(args[0]);
      if (args[0] === 'list') return LISTING;
      if (args[0] === 'click-bound') return { ok: true, hwnd: args[1], x: 10, y: 10, count: 1, button: 'left' };
      return { ok: false, error: 'unexpected' };
    },
  });
  const base = { appHandle: 'h', windowId: '854186', popupWindowId: '5310158', action: 'click', x: 10, y: 10 };
  try {
    const op1 = Promise.withResolvers();
    emit('cua/operation-submit', { method: 'click', target: { windowId: '854186' }, finished: op1.promise });
    const p1 = env.tool.execute(base, env.execution);
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(events, [], 'popup write must not list/dispatch while official write is in flight');
    op1.resolve();
    assert.match(await p1, /已向弹窗/);
    assert(events.includes('click-bound'));

    events.length = 0;
    const op2 = Promise.withResolvers();
    emit('cua/operation-submit', { method: 'click', target: { windowId: '854186' }, finished: op2.promise });
    const out = await env.tool.execute(base, env.execution);
    op2.resolve();
    assert.doesNotMatch(out, /已向弹窗/);
    assert.equal(events.includes('click-bound'), false);
    assert.equal(env.calls.audits.at(-1).code, 'OFFICIAL_IN_FLIGHT');
  } finally {
    await hub.dispose();
    env.dispose();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

await test('PointerHub abortAll(disabled) preserves popup write while abortAll(esc) cancels queued popup write', async () => {
  const { PointerHub } = await import('../src/pointers/hub.js');
  const gate = Promise.withResolvers();
  let clicks = 0;
  const host = { running: false, ensureReady: async () => {}, stop: async () => {}, request: async () => ({ ok: true }) };
  const hub = new PointerHub({ get: () => undefined, on: () => () => {} }, {
    store: { multiPointer: false, pointerMode: 'background' }, isHalted: () => false, host, officialWaitMs: 500,
  });
  const env = makeEnv({
    pointers: hub,
    runner: async (args) => {
      if (args[0] === 'list') return LISTING;
      if (args[0] === 'click-bound') {
        clicks += 1;
        await gate.promise;
        return { ok: true, hwnd: args[1], x: 10, y: 10, count: 1, button: 'left' };
      }
      return { ok: false, error: 'unexpected' };
    },
  });
  const base = { appHandle: 'h', windowId: '854186', popupWindowId: '5310158', action: 'click', x: 10, y: 10 };
  try {
    const first = env.tool.execute(base, env.execution);
    const second = env.tool.execute(base, env.execution);
    await new Promise((r) => setTimeout(r, 25));
    await hub.abortAll('disabled');
    const esc = hub.abortAll('esc');
    await new Promise((r) => setTimeout(r, 20));
    gate.resolve();
    const [r1, r2] = await Promise.all([first, second, esc]);
    assert.match(r1, /已向弹窗/, 'abortAll(disabled) and active popup write must not be aborted mid-flight');
    assert.doesNotMatch(r2, /已向弹窗/, 'queued popup write must be aborted by abortAll(esc)');
    assert.equal(clicks, 1);
    assert(env.calls.audits.some((entry) => entry.code === 'HALTED_BY_USER'), 'queued popup write aborted by esc must audit HALTED_BY_USER');
  } finally {
    await hub.dispose();
    env.dispose();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

await test('popup confirmation and queued cancellation follow the shared lane signal and pending accounting', async () => {
  const { PointerHub } = await import('../src/pointers/hub.js');
  const hub = new PointerHub({ get: () => undefined, on: () => () => {} }, {
    isHalted: () => false,
    host: { running: false, ensureReady: async () => {}, stop: async () => {}, request: async () => ({ ok: true }) },
    officialWaitMs: 500,
  });
  let clicks = 0;
  const asked = [];
  const userQuestions = {
    ask(card) {
      return new Promise((resolve) => {
        asked.push(card);
        card.signal?.addEventListener('abort', () => resolve({ answers: [{ selected: ['允许本次操作'] }] }), { once: true });
      });
    },
  };
  const env = makeEnv({
    pointers: hub, customKeywords: ['Weixin'], userQuestions,
    runner: async (args) => {
      if (args[0] === 'list') return LISTING;
      if (args[0] === 'click-bound') { clicks += 1; return { ok: true, hwnd: args[1], x: Number(args[2]), y: Number(args[3]), count: 1, button: 'left' }; }
      return { ok: false, error: 'unexpected' };
    },
  });
  const args = { appHandle: 'h', windowId: '854186', popupWindowId: '5310158', action: 'click', x: 10, y: 10 };
  try {
    const first = env.tool.execute(args, env.execution);
    for (let i = 0; i < 50 && asked.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(asked.length, 1, 'the high-risk popup click must ask for confirmation');
    assert.equal(asked[0].signal?.aborted, false);
    assert.equal(hub.pendingCount(), 1, 'a popup write in its lane must be counted as pending');
    await hub.abortAll('esc');
    const abortedResult = await first;
    assert.equal(asked[0].signal?.aborted, true, 'lane abort must cancel the confirmation card signal');
    assert.equal(clicks, 0, 'aborted confirmation must not dispatch a click');
    assert(!abortedResult.includes('已向弹窗'), 'aborted confirmation must not report success');
    assert.equal(hub.pendingCount(), 0, 'lane and pending count must be released after cancellation');
    env.store.customKeywords = [];
    const next = await env.tool.execute(args, env.execution);
    assert.match(next, /已向弹窗/, 'the lane must remain usable after the aborted confirmation');
    assert.equal(clicks, 1);
    assert.equal(hub.pendingCount(), 0);

    // A queued popup write cancelled by its caller must report a stable CANCELLED code, not
    // DOMException.code (20), and must leave the active writer unaffected.
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const cancelEnv = makeEnv({
      pointers: hub,
      runner: async (args) => {
        if (args[0] === 'list') return LISTING;
        if (args[0] === 'click-bound') { entered.resolve(); await gate.promise; return { ok: true, hwnd: args[1], x: Number(args[2]), y: Number(args[3]), count: 1, button: 'left' }; }
        return { ok: false, error: 'unexpected' };
      },
    });
    try {
      const active = cancelEnv.tool.execute(args, cancelEnv.execution);
      await entered.promise;
      const controller = new AbortController();
      const queuedExecution = { ...cancelEnv.execution, signal: controller.signal };
      const queued = cancelEnv.tool.execute(args, queuedExecution);
      await new Promise((resolve) => setTimeout(resolve, 15));
      controller.abort();
      const out = await queued;
      assert(cancelEnv.calls.audits.some((entry) => entry.code === 'CANCELLED'), 'cancelled queued popup must audit code=CANCELLED');
      assert(!cancelEnv.calls.audits.some((entry) => entry.code === 20), 'DOMException numeric code must not leak into audit');
      assert.doesNotMatch(out, /已向弹窗/);
      gate.resolve();
      await active;
    } finally {
      gate.resolve();
      cancelEnv.dispose();
      rmSync(cancelEnv.dataDir, { recursive: true, force: true });
    }
  } finally {
    await hub.dispose().catch(() => {});
    env.dispose();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

hook.deregister();
await test('generic child surfaces: same-process visible child HWND is listed, bound, captured and operated through computer_popup', async () => {
  const child = { hwnd: '5310199', title: '', class: 'SyntheticRenderSurface', rect: { x: 900, y: 480, w: 360, h: 420 }, client: { x: 900, y: 480, w: 360, h: 420 }, dpi: 144, owner: '0', surface: 'child', parent: '854186', root: '854186' };
  const listing = { ...LISTING, windows: [...LISTING.windows, child] };
  const seen = [];
  const env = makeEnv({ runner: async (args) => {
    seen.push(args);
    if (args[0] === 'list') return listing;
    if (args[0] === 'capture-bound') return { ok: true, width: 360, height: 420, imageWidth: 360, imageHeight: 420, scale: 1, origin: { x: 900, y: 480 }, dpi: 144, source: 'printwindow', clippedByAncestors: true, pngBase64: PNG_B64 };
    if (args[0] === 'click-bound') return { ok: true, hwnd: args[1], x: Number(args[2]), y: Number(args[3]), count: 1, button: 'left', closed: false };
    if (args[0] === 'move-bound') return { ok: true, hwnd: args[1], x: Number(args[2]), y: Number(args[3]), messages: 1 };
    if (args[0] === 'scroll-bound') return { ok: true, hwnd: args[1], x: Number(args[2]), y: Number(args[3]), messages: 2 };
    return { ok: false, error: 'unexpected' };
  } });
  try {
    const base = { appHandle: 'h', windowId: '854186' };
    const list = await env.tool.execute({ ...base, action: 'list' }, env.execution);
    assert.match(list, /可见顶层窗口 3 个，内嵌子表面 1 个/);
    assert(list.includes('hwnd=5310199（内嵌子表面，可作 popupWindowId）'), list);
    assert(list.includes('parent=854186 root=854186'), list);
    const hidden = await env.tool.execute({ ...base, action: 'list', includeChildren: false }, env.execution);
    assert(!hidden.includes('5310199') && !hidden.includes('内嵌子表面'), hidden);
    const full = await env.tool.execute({ ...base, action: 'list', detail: 'full' }, env.execution);
    assert(full.includes('hwnd=5310199（内嵌子表面') && full.includes('可见内嵌子表面'), full);
    const binding = popupTargetBinding(child, listing.pid);
    const cap = await env.tool.execute({ ...base, action: 'capture', popupWindowId: child.hwnd, ocr: false }, env.execution);
    assert.match(cap, /弹窗截图（hwnd=5310199/);
    assert(cap.includes('PrintWindow') && cap.includes('父窗口裁剪'), cap);
    assert.deepEqual(seen.filter((x) => x[0] === 'capture-bound').pop(), ['capture-bound', child.hwnd, '1440', String(listing.pid), binding]);
    const click = await env.tool.execute({ ...base, action: 'click', popupWindowId: child.hwnd, x: 20, y: 30, waitClose: false }, env.execution);
    assert.match(click, /已向弹窗 hwnd=5310199/);
    assert.deepEqual(seen.filter((x) => x[0] === 'click-bound').pop().slice(0, 7), ['click-bound', child.hwnd, '20', '30', '1', 'message', binding]);
    const move = await env.tool.execute({ ...base, action: 'move', popupWindowId: child.hwnd, x: 20, y: 30, hoverMs: 10 }, env.execution);
    assert.match(move, /已停留 10ms/, move);
    assert.deepEqual(seen.filter((x) => x[0] === 'move-bound').pop(), ['move-bound', child.hwnd, '20', '30', 'message', binding]);
    assert.equal(env.calls.audits.at(-1).params.hoverMs, 10);
    const scroll = await env.tool.execute({ ...base, action: 'scroll', popupWindowId: child.hwnd, x: 20, y: 30, deltaLinesY: -3 }, env.execution);
    assert.match(scroll, /已向弹窗 hwnd=5310199/);
    const bad = await env.tool.execute({ ...base, action: 'click', popupWindowId: child.hwnd, x: 20, y: 30, hoverMs: 10 }, env.execution);
    assert(bad.includes('hoverMs 仅用于 move'), bad);
    const badMs = await env.tool.execute({ ...base, action: 'move', popupWindowId: child.hwnd, x: 20, y: 30, hoverMs: 5001 }, env.execution);
    assert(badMs.includes('hoverMs 仅用于 move'), badMs);
    const formatted = formatPopupWindowLine(child, '854186', true);
    assert(formatted.includes('内嵌子表面') && formatted.includes('parent=854186'), formatted);
    assert.equal(choosePanelPopup(listing.windows, child.hwnd, '854186').ok, true, 'child surface is selectable by exact HWND');
    assert.equal(choosePanelPopup(listing.windows, '854186', '854186').ok, false, 'anchor is still rejected');
  } finally { env.dispose(); rmSync(env.dataDir, { recursive: true, force: true }); }
});

await test('popup hoverMs dwell is bounded and cancellable after the move was dispatched', async () => {
  const entered = Promise.withResolvers();
  const env = makeEnv({ runner: async (args) => {
    if (args[0] === 'list') return LISTING;
    if (args[0] === 'move-bound') { entered.resolve(); return { ok: true, hwnd: args[1], x: Number(args[2]), y: Number(args[3]), messages: 1 }; }
    return { ok: false, error: 'unexpected' };
  } });
  try {
    const controller = new AbortController();
    const execution = { ...env.execution, signal: controller.signal };
    const started = Date.now();
    const pending = env.tool.execute({ appHandle: 'h', windowId: '854186', action: 'move', popupWindowId: '5310158', x: 5, y: 6, hoverMs: 400 }, execution);
    await entered.promise;
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    const out = await pending;
    assert(Date.now() - started < 300, 'hover dwell must stop promptly when the execution is aborted');
    assert(out.includes('已请求停留 400ms，但等待被取消') && out.includes('发送悬停移动'), out);
    assert.equal(env.calls.audits.at(-1).params.hoverMs, 400);
  } finally { env.dispose(); rmSync(env.dataDir, { recursive: true, force: true }); }
});

hook.deregister();
console.log(`\n${passed} passed, ${failures} failed`);
process.exitCode = failures === 0 ? 0 : 1;
