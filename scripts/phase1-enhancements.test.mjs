import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') return { shortCircuit: true, url: 'dsh-stub://tools' };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'dsh-stub://tools') {
      return { format: 'module', shortCircuit: true, source: 'export const defineTool = (def) => def;' };
    }
    return nextLoad(url, context);
  },
});

const { stageCuaHelper } = await import('../src/cua-helper-stage.js');
const { bindInputProvider, isParallelInputWindow, parallelInput } = await import('../src/parallel-input.js');
const { revealListItem } = await import('../src/virtual-list.js');
const { enrichSparseState } = await import('../src/vision-enrich.js');
const { formatOcrRows, parseOcrLines } = await import('../src/vision-format.js');
const { windowImage } = await import('../src/window-image.js');
const { VisionDaemon } = await import('../src/vision-daemon.js');
const { registerOcrTools } = await import('../src/toolkit/ocr-tools.js');
const { registerScreenTools } = await import('../src/toolkit/screen-tools.js');
const { popupPayload, registerPopupTools } = await import('../src/toolkit/popup-tools.js');
const { parseRegionSpec } = await import('../src/toolkit/shared.js');
const { isPopupWrite } = await import('../src/dispatch-classification.js');
const { PointerHub } = await import('../src/pointers/hub.js');
const { BorderRelay } = await import('../src/pointers/border-relay.js');

const ROOT = fileURLToPath(new URL('..', import.meta.url));
let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS ${name}`);
}

function makeSolidPng(width, height, r = 0x20, g = 0x60, b = 0xa0) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 3);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 3] = r;
      raw[row + 2 + x * 3] = g;
      raw[row + 3 + x * 3] = b;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function probeDaemonFirstLine(exeRelPath, args = ['--daemon'], inputLine = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(join(ROOT, exeRelPath), args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* ignore */ }
      fn(val);
    };
    const timer = setTimeout(() => finish(reject, new Error(`${exeRelPath} probe timed out; buf=${buf}`)), 8000);
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        try { finish(resolve, JSON.parse(buf.slice(0, nl).trim())); }
        catch (err) { finish(reject, err); }
      }
    });
    child.on('error', (err) => finish(reject, err));
    child.on('exit', (code) => { if (!settled) finish(reject, new Error(`${exeRelPath} exited ${code}: ${buf}`)); });
    if (inputLine) child.stdin.write(inputLine + '\n');
  });
}

function makeMockCtx() {
  const binding = Symbol('mock-binding');
  const ac = new AbortController();
  const identity = { id: 'a'.repeat(64), name: 'Fixture', executablePath: 'C:\\Windows\\System32\\notepad.exe' };
  const provider = {
    authorizeWindowRead: async () => identity,
    authorizeObservationBinding: async () => ({
      binding,
      identity,
      signal: ac.signal,
      current: () => !ac.signal.aborted,
    }),
  };
  return {
    get(name) {
      if (name === 'cuaAccess') return provider;
      return undefined;
    },
    on() { return () => {}; },
  };
}

const noopImages = {
  project: (_args, content) => content,
  finalize: undefined,
  attachBase64: async () => true,
  protect: () => {},
};
const noopStore = { step() {}, pointerMode: 'background' };

console.log('=== Phase 1 Enhancement Regressions ===');

await test('cua-helper-stage: omitted runtimeTemp falls back to ASCII while explicit non-ASCII throws', async () => {
  const base = mkdtempSync(join(tmpdir(), 'yuping-p1-中文-'));
  try {
    const nonAsciiTemp = join(base, '临时目录');
    await assert.rejects(
      () => stageCuaHelper(join(base, 'data'), { runtimeTemp: nonAsciiTemp }),
      (err) => err?.code === 'CUA_HELPER_ASCII_PATH',
    );
    const staged = await stageCuaHelper(join(base, 'data-auto'));
    assert.match(staged, /^[\x20-\x7e]+$/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test('parallel-input: rejects official disabled/valueWritable=false rows and accepts 4096 UTF-16 chars', async () => {
  const mkTool = (flagFor) => {
    const vals = new Map([['1001', ''], ['1002', '']]);
    const barriers = new Map();
    const tool = {
      async execute({ method, params }, exec) {
        if (method === 'getState') {
          const wid = params.windowId;
          const flag = flagFor(wid);
          return {
            appHandle: params.appHandle, windowId: wid, snapshotId: `s-${wid}-${vals.get(wid).length}`,
            truncated: false, hasUnreadableElements: false, superseded: false, diffRequested: false,
            tree: `- [42/0] Window "W${wid}"\n  - [42/1] Edit ${flag} "Body" = ${JSON.stringify(vals.get(wid))}`,
          };
        }
        if (method === 'setValue') {
          const gate = barriers.get(exec.callId.split('-').slice(0, 3).join('-')) ?? barriers.get(params.windowId);
          if (gate) await gate(() => {});
          vals.set(params.windowId, params.value);
          return { dispatched: true, effectStatus: 'dispatched_unverified' };
        }
        throw new Error(`unexpected method ${method}`);
      },
    };
    const scene = { finishProgram() {} };
    bindInputProvider(tool, scene, (_exec, target, before) => {
      barriers.set(target.windowId, before);
      return {
        application: `app-${target.windowId}`,
        current: () => true,
        close: () => {},
      };
    });
    return tool;
  };
  const ac = new AbortController();
  const makeDeps = (tool) => ({
    store: { multiPointer: true, parallelWindows: true, readOnly: false },
    pointers: { inputSignal: ac.signal },
    resolve: () => tool,
  });
  const makeExec = () => ({ agent: { id: 'a1' }, signal: ac.signal, callId: 'c1' });
  const twoInputs = (text = 'ok') => [
    { appHandle: 'h1', windowId: '1001', elementId: '42/1', name: 'Body', text },
    { appHandle: 'h2', windowId: '1002', elementId: '42/1', name: 'Body', text },
  ];
  for (const flag of ['disabled valueWritable=true', 'focused disabled valueWritable=true', 'selected=false expanded=false valueWritable=false', 'valueWritable=unknown']) {
    const tool = mkTool((w) => w === '1001' ? flag : 'valueWritable=true');
    const out = await parallelInput(twoInputs(), makeExec(), makeDeps(tool));
    assert.equal(out.ok, false, `must reject ${flag}`);
    assert.equal(out.posted, false, `must not post when rejecting ${flag}`);
  }
  const okTool = mkTool(() => 'valueWritable=true');
  const longText = 'x'.repeat(4096);
  const okOut = await parallelInput(twoInputs(longText), makeExec(), makeDeps(okTool));
  assert.equal(okOut.ok, true, `4096 UTF-16 char text must be accepted, got ${JSON.stringify(okOut)}`);
  assert.equal(okOut.results.every((r) => r.status === 'verified_value'), true);
  const tooLong = await parallelInput(twoInputs('x'.repeat(4097)), makeExec(), makeDeps(okTool));
  assert.equal(tooLong.ok, false, '4097 UTF-16 chars must still be rejected');
  assert.equal(tooLong.code, 'INVALID_ARGUMENT');
  assert.equal(isParallelInputWindow('999999'), false);
});

await test('virtual-list: forwards deltaLinesX/maxDepth/maxElements and descends ComboBox -> List -> ListItem', async () => {
  const readOpts = [];
  const scrollCalls = [];
  let reads = 0;
  const comboTree = [
    '- [c1] ComboBox "Fruit" bounds=[10,10,200,30]',
    '  - [l1] List "Popup" patterns=["Scroll"] bounds=[10,40,200,120]',
    '    - [i1] ListItem "Apple" bounds=[10,40,200,30]',
    '    - [i2] ListItem "Pear" bounds=[10,70,200,30]',
  ].join('\n');
  const win = {
    async scroll(args) { scrollCalls.push(args); return { dispatched: true, effectStatus: 'dispatched_unverified' }; },
  };
  const readTree = async (opts) => {
    readOpts.push(opts);
    reads += 1;
    return {
      snapshotId: `s${reads}`,
      windowId: '1001',
      windows: [{ windowId: '1001', bounds: { x: 0, y: 0, width: 400, height: 300 } }],
      truncated: false, hasUnreadableElements: false, superseded: false,
      tree: comboTree,
    };
  };
  const waitForObs = async (readFn, pred, timeoutMs) => {
    const start = Date.now();
    let v = await readFn();
    while (!pred(v) && Date.now() - start < timeoutMs) {
      await new Promise((r) => setTimeout(r, 40));
      v = await readFn();
    }
    return { matched: pred(v), value: v };
  };
  const found = await revealListItem(win, {
    container: { role: 'ComboBox', name: 'Fruit' },
    role: 'ListItem',
    name: 'Pear',
    x: 100, y: 200,
    deltaLinesX: 1, deltaLinesY: 0,
    maxDepth: 25, maxElements: 1500,
  }, readTree, waitForObs);
  assert.equal(found.status, 'found');
  assert.equal(found.elementId, 'i2');
  assert.equal(readOpts[0].maxDepth, 25);
  assert.equal(readOpts[0].maxElements, 1500);
  // Also ensure deltaLinesX passes validation and reaches scroll when item isn't initially visible.
  let stepReads = 0;
  const scrollResult = await revealListItem(win, {
    container: { role: 'List', name: 'Items' },
    role: 'ListItem',
    name: 'Zed',
    x: 100, y: 200,
    deltaLinesX: 2, deltaLinesY: 0, maxSteps: 1,
  }, async () => {
    stepReads += 1;
    return {
      snapshotId: `x${stepReads}`,
      windowId: '1001',
      windows: [{ windowId: '1001', bounds: { x: 0, y: 0, width: 400, height: 300 } }],
      truncated: false, hasUnreadableElements: false, superseded: false,
      tree: stepReads === 1
        ? '- [l1] List "Items" patterns=["Scroll"] bounds=[0,0,300,200]\n  - [a] ListItem "A" bounds=[0,0,100,30]'
        : '- [l1] List "Items" patterns=["Scroll"] bounds=[0,0,300,200]\n  - [a] ListItem "Zed" bounds=[10,10,100,30]',
    };
  }, waitForObs);
  assert.equal(scrollCalls.length, 1);
  assert.equal(scrollCalls[0].deltaLinesX, 2);
  assert.equal(scrollCalls[0].deltaLinesY, 0);
  assert.equal(scrollResult.status, 'found');
});

await test('vision-enrich: excludes pure window chrome lines from minNodes=5 count', async () => {
  let ocrCalls = 0;
  const vision = {
    async captureAndOcr() {
      ocrCalls += 1;
      return {
        ok: true,
        cap: { method: 'wgc', width: 400, height: 300, imageWidth: 400, imageHeight: 300, ms: 5 },
        ocr: { ok: true, ms: 6, lines: [{ text: 'Canvas CTA', x: 50, y: 50, w: 120, h: 24, cx: 110, cy: 62 }] },
      };
    },
  };
  const chromeTree = [
    '- [w1] Window "CanvasApp"',
    '- [t1] TitleBar "CanvasApp"',
    '- [m1] MenuBar "System"',
    '- [b1] Button "Minimize"',
    '- [b2] Button "Maximize"',
    '- [b3] Button "Close"',
    '- [c1] Pane "Surface"',
  ].join('\n');
  const enriched = await enrichSparseState(
    vision,
    { method: 'getState', params: { windowId: '1001' } },
    { windowId: '1001', tree: chromeTree, truncated: false },
    { enabled: true, minNodes: 5 },
  );
  assert.equal(ocrCalls, 1, 'pure chrome lines must not suppress auto-OCR fallback');
  assert.match(enriched.tree, /YuPing Auto-OCR Fallback/);
  assert.match(enriched.tree, /Canvas CTA/);
});

await test('vision-format: groups words by lineIndex and supports locateWords on popup/screen', () => {
  const parsed = parseOcrLines({
    ok: true,
    lang: 'en-US',
    lines: [
      { text: 'OK Cancel', x: 10, y: 10, w: 120, h: 24 },
      { text: 'Help', x: 10, y: 50, w: 50, h: 24 },
    ],
    words: [
      { text: 'OK', x: 10, y: 10, w: 30, h: 24, lineIndex: 0 },
      { text: 'Cancel', x: 50, y: 10, w: 80, h: 24, lineIndex: 0 },
      { text: 'Help', x: 10, y: 50, w: 50, h: 24, lineIndex: 1 },
    ],
  });
  assert.equal(parsed.ok, true);
  assert.ok(Array.isArray(parsed.lines[0].wordBoxes) && parsed.lines[0].wordBoxes.length === 2);
  const formatted = formatOcrRows(parsed.lines, { width: 400, height: 300, imageWidth: 400, imageHeight: 300 }, {
    query: 'Cancel',
    locateWords: true,
  });
  assert.equal(formatted.matchedCount, 1);
  assert.match(formatted.rows[0], /Cancel/);
});

await test('window-image: persistent worker crops twice and returns valid PNG base64', async () => {
  const png = makeSolidPng(80, 60, 0x33, 0x77, 0xbb).toString('base64');
  const cap = { pngBase64: png, width: 80, height: 60, imageWidth: 80, imageHeight: 60 };
  const r1 = await windowImage(cap, parseRegionSpec('10,10,40,30'));
  const r2 = await windowImage(cap, parseRegionSpec('0,0,30,20'));
  assert.ok(r1?.base64 && r1.width === 40 && r1.height === 30);
  assert.ok(r2?.base64 && r2.width === 30 && r2.height === 20);
  const header = Buffer.from(r1.base64, 'base64').subarray(0, 8);
  assert.deepEqual(header, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
});

await test('vision-daemon: scopedFrames honors requireRevalidate and aborts on scope signal; ocrWindowFrame guards NaN/blank', async () => {
  const vd = new VisionDaemon();
  try {
    const ac = new AbortController();
    const scope = {
      binding: Symbol('s'),
      agent: 'a1', provider: 'p1', handle: 'h1', window: '1001',
      identity: { id: 'app-1', name: 'Fixture' },
      version: vd.frameVersion(1001),
      signal: ac.signal,
      current: () => !ac.signal.aborted,
      grantCurrent: () => !ac.signal.aborted,
    };
    const seeded = vd.seedScopedFrame(scope, 1001, {
      lang: 'auto', maxDim: 1440, upscale: 2, requireRevalidate: true,
      cap: { ok: true, method: 'wgc', width: 100, height: 100, imageWidth: 100, imageHeight: 100, hash: '0123456789abcdef', pngBase64: 'AA==' },
      ocr: { ok: true, lines: [{ text: 'Seed', x: 1, y: 1, w: 10, h: 10, cx: 6, cy: 6 }], ms: 1 },
    });
    assert.equal(seeded, true, 'seedScopedFrame should accept valid scope');
    assert.equal(vd.scopedFrame(scope, 1001, { lang: 'auto', maxDim: 1440, upscale: 2 }), null, 'requireRevalidate seed must not be returned without hash validation');
    assert.ok(vd.scopedStaleFrame(scope, 1001, { lang: 'auto', maxDim: 1440, upscale: 2 }) !== null, 'requireRevalidate seed must stay available for hash revalidation');
    ac.abort();
    assert.equal(vd.scopedFrames.size, 0, 'aborting scope signal must drop scopedFrame entry');

    // Stub ocrBase64 so invalid NaN region falls back cleanly without spawning ocr.exe on dummy bytes.
    vd.ocrBase64 = async () => ({ ok: false, error: 'stubbed invalid image' });
    const nanRes = await vd.ocrWindowFrame(
      { ok: true, width: 100, height: 100, imageWidth: 100, imageHeight: 100, pngBase64: 'AA==' },
      { region: { mode: 'px', x: Number.NaN, y: 0, w: 50, h: 50 } },
    );
    assert.equal(nanRes.ok, false);
  } finally {
    await vd.dispose();
  }
});

await test('computer_wait: anyTexts, text_changed, includeImage, dual-hash stable region, static text_gone', async () => {
  const tools = new Map();
  let frameSeq = 0;
  let ocrStep = 0;
  const png = makeSolidPng(64, 48).toString('base64');
  const gen = '0123456789abcdef0123456789abcdef';
  const freshCap = (hwnd, opts, hashHex, withPng = true) => {
    frameSeq += 1;
    return {
      ok: true, fresh: true, hwnd: Number(hwnd), leaseId: opts.lease.id,
      hashScheme: 'wgc-bgra-mix64-v1', sessionGeneration: gen, sequence: frameSeq,
      method: 'wgc', width: 64, height: 48, imageWidth: 64, imageHeight: 48,
      hash: hashHex, ...(withPng ? { pngBase64: png } : {}),
    };
  };
  const vision = {
    frameVersion: () => 1,
    releaseFreshWindow: () => {},
    invalidateCache: () => {},
    async captureWindowFresh(hwnd, opts) {
      const hex = (0xbbbb000000000000n + BigInt(frameSeq + 1)).toString(16).padStart(16, '0');
      return freshCap(hwnd, opts, hex, opts?.mode !== 'hash');
    },
    async captureWindow() {
      return { ok: true, method: 'wgc', width: 64, height: 48, imageWidth: 64, imageHeight: 48, hash: 'aaaa000000000001', unchanged: true, pngBase64: png };
    },
    async hashWindowRegionFast() { return { ok: true, roiHash: '1234567890abcdef' }; },
    async ocrBase64() {
      ocrStep += 1;
      const text = ocrStep === 1 ? 'Loading' : 'Done';
      return { ok: true, ms: 2, lines: [{ text, x: 4, y: 4, w: 40, h: 16, cx: 24, cy: 12 }] };
    },
  };
  let attachedCount = 0;
  const images = {
    project: (_a, c) => c,
    attachBase64: async (_e, _b, opts) => { attachedCount += 1; return () => { opts?.canPublish?.(); return true; }; },
    protect: () => {},
  };
  const dataDir = mkdtempSync(join(tmpdir(), 'yuping-p1-wait-'));
  try {
    registerOcrTools(makeMockCtx(), { vision, store: noopStore, captureDir: dataDir, images }, (t) => { tools.set(t.name, t); return () => {}; });
    const waitTool = tools.get('computer_wait');
    assert.ok(waitTool.parameters.anyTexts && waitTool.parameters.includeImage);

    // 1) anyTexts + includeImage
    ocrStep = 0;
    const anyRes = await waitTool.execute({ appHandle: 'h1', windowId: '1001', until: 'text', anyTexts: ['Nope', 'Done'], timeoutMs: 2000, intervalMs: 100, includeImage: true }, { agent: { id: 'a1' } });
    assert.match(anyRes, /Done/);
    assert.ok(attachedCount >= 1, 'includeImage should attach matched frame');

    // 2) text_changed
    ocrStep = 0;
    const chgRes = await waitTool.execute({ appHandle: 'h1', windowId: '1001', until: 'text_changed', timeoutMs: 2000, intervalMs: 100 }, { agent: { id: 'a1' } });
    assert.match(chgRes, /变化|text_changed|已变/);

    // 3) stable + region dual-hash short-circuit
    let roiCalls = 0;
    let stableCall = 0;
    vision.hashWindowRegionFast = async () => { roiCalls += 1; return { ok: true, roiHash: 'fedcba0987654321' }; };
    vision.captureWindow = async (_h, opts) => {
      stableCall += 1;
      const unchanged = stableCall > 1 && opts.expectedHash === 'aaaa000000000001';
      return { ok: true, method: 'wgc', width: 64, height: 48, imageWidth: 64, imageHeight: 48, hash: 'aaaa000000000001', unchanged };
    };
    const stableRes = await waitTool.execute({ appHandle: 'h1', windowId: '1001', until: 'stable', region: '0,0,32,24', stableMs: 150, timeoutMs: 1500, intervalMs: 100 }, { agent: { id: 'a1' } });
    assert.match(stableRes, /稳定|未再变化/);
    assert.equal(roiCalls, 1, 'unchanged full-frame hash must short-circuit region re-hash');

    // 4) static window text_gone confirmation
    let goneStep = 0;
    vision.captureWindowFresh = async (hwnd, opts) => {
      goneStep += 1;
      if (goneStep === 1) return freshCap(hwnd, opts, 'bbbb000000000001', true);
      return { ok: false, stage: 'capture', code: 'no_fresh_frame', error: 'no fresh frame' };
    };
    vision.ocrBase64 = async () => ({ ok: true, ms: 1, lines: [{ text: 'Ready', x: 2, y: 2, w: 30, h: 12, cx: 17, cy: 8 }] });
    vision.captureWindow = async (_h, opts) => ({ ok: true, method: 'wgc', unchanged: true, hash: opts.expectedHash, width: 64, height: 48, imageWidth: 64, imageHeight: 48 });
    const goneRes = await waitTool.execute({ appHandle: 'h1', windowId: '1001', until: 'text_gone', text: 'Spinner', timeoutMs: 2000, intervalMs: 100 }, { agent: { id: 'a1' } });
    assert.match(goneRes, /未识别到文字.*静态画面哈希核对一致/);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

await test('computer_annotate: supports region, query, maxMarks and SHMSOM', async () => {
  const tools = new Map();
  let somArgs = null;
  const png = makeSolidPng(100, 80).toString('base64');
  const vision = {
    frameVersion: () => 1,
    ocr: { running: true, readyInfo: { shmSom: true } },
    captureWindow: async () => ({ ok: true, method: 'wgc', width: 100, height: 80, imageWidth: 100, imageHeight: 80, shm: 'shm-1', pngBase64: png, ms: 5 }),
    annotateShm: async (_shm, outPath, opts) => {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(outPath, Buffer.from(png, 'base64'));
      somArgs = opts;
      return { ok: true, annotated: true, ms: 4, lines: [
        { text: 'Save', x: 10, y: 10, w: 30, h: 16, cx: 25, cy: 18 },
        { text: 'Delete', x: 10, y: 40, w: 40, h: 16, cx: 30, cy: 48 },
      ] };
    },
    releaseShm: () => {},
  };
  const dataDir = mkdtempSync(join(tmpdir(), 'yuping-p1-ann-'));
  try {
    registerOcrTools(makeMockCtx(), { vision, store: noopStore, captureDir: dataDir, images: noopImages }, (t) => { tools.set(t.name, t); return () => {}; });
    const ann = tools.get('computer_annotate');
    assert.ok(ann.parameters.region && ann.parameters.query && ann.parameters.maxMarks);
    const out = await ann.execute({ appHandle: 'h1', windowId: '1001', region: '0,0,80,40', query: 'Save', maxMarks: 25, includeImage: false }, { agent: { id: 'a1' } });
    assert.match(out, /Save/);
    assert.equal(somArgs?.maxMarks, 25);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

await test('computer_screen: monotonic numeric filename, FILER region OCR, region includeImage crop', async () => {
  const tools = new Map();
  let filerCalls = 0;
  const png = makeSolidPng(100, 60).toString('base64');
  const outPaths = [];
  const dataDir = mkdtempSync(join(tmpdir(), 'yuping-p1-scr-'));
  try {
    const vision = {
      screenCapture: async (opts) => {
        outPaths.push(opts.outPath);
        return {
          ok: true, path: opts.outPath, width: 100, height: 60, imageWidth: 100, imageHeight: 60,
          bounds: { x: 0, y: 0, width: 100, height: 60 },
          monitors: [{ index: 1, primary: true, x: 0, y: 0, width: 100, height: 60 }],
          ms: 5,
        };
      },
      ocrFileRegion: async (_p, roi) => {
        filerCalls += 1;
        assert.deepEqual(roi, [0, 0, 78, 60]);
        return { ok: true, ms: 2, roiApplied: true, lines: [{ text: 'CropHit', x: 20, y: 20, w: 20, h: 10, cx: 30, cy: 25 }] };
      },
      ocrFile: async () => ({ ok: true, ms: 2, lines: [{ text: 'Full', x: 5, y: 5, w: 20, h: 10, cx: 15, cy: 10 }] }),
    };
    const fs = await import('node:fs');
    const origScreenCapture = vision.screenCapture;
    vision.screenCapture = async (opts) => {
      fs.writeFileSync(opts.outPath, Buffer.from(png, 'base64'));
      return origScreenCapture(opts);
    };
    let attached = null;
    const images = {
      project: (_a, c) => c,
      attachBase64: async (_e, b64, meta) => { attached = { b64, meta }; return true; },
    };
    registerScreenTools(makeMockCtx(), { vision, store: noopStore, captureDir: dataDir, images }, (t) => { tools.set(t.name, t); return () => {}; });
    const scr = tools.get('computer_screen');
    const r1 = await scr.execute({ region: '10,10,40,30', includeImage: true }, { agent: { id: 'a1' } });
    await scr.execute({ ocr: false }, { agent: { id: 'a1' } });
    assert.equal(filerCalls, 1);
    assert.match(r1, /CropHit/);
    assert.ok(attached && attached.meta.width === 40 && attached.meta.height === 30, 'includeImage with region attaches cropped PNG');
    for (const p of outPaths) assert.match(p.split(/[\\/]/).pop(), /^screen-\d+\.png$/);
    assert.notEqual(outPaths[0], outPaths[1], 'rapid back-to-back captures must get unique numeric names');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

await test('computer_popup: popupPayload encodes inspect/drag/modifiers/hoverMs', () => {
  assert.deepEqual(popupPayload(['inspect', '1001', '2002']), { cmd: 'inspect', hwnd: '1001', popupHwnd: '2002' });
  const drag = popupPayload(['drag-bound', '2002', '1', '2', '30', '40', '200', 'message', 'a'.repeat(64), 'left', 'ctrl+shift']);
  assert.equal(drag.cmd, 'drag');
  assert.equal(drag.fromX, 1);
  assert.equal(drag.toY, 40);
  assert.deepEqual(drag.modifiers, ['ctrl', 'shift']);
  const tools = new Map();
  registerPopupTools(makeMockCtx(), { store: noopStore, captureDir: tmpdir(), images: noopImages }, (t) => { tools.set(t.name, t); return () => {}; });
  assert.ok(tools.get('computer_popup').parameters.modifiers);
  assert.match(tools.get('computer_popup').parameters.action.description, /drag/);
});

await test('compiled C# helpers advertise Phase 1 daemon capability flags', async () => {
  const [wgc, ocr, popup, ptr] = await Promise.all([
    probeDaemonFirstLine('worker/bin/wgc.exe'),
    probeDaemonFirstLine('worker/bin/ocr.exe'),
    probeDaemonFirstLine('worker/bin/popup.exe'),
    probeDaemonFirstLine('worker/bin/pointerhost.exe', ['--daemon'], JSON.stringify({ id: 1, op: 'hello', protocol: 1 })),
  ]);
  assert.equal(wgc.ready, true);
  assert.equal(wgc.capV2Shm, true);
  assert.equal(wgc.wgcRoiHash, true);
  assert.equal(ocr.ready, true);
  assert.equal(ocr.shmSom, true);
  assert.equal(ocr.shmRoiHash, true);
  assert.equal(ocr.fileRoi, true);
  assert.equal(ocr.lineWords, true);
  assert.equal(popup.ready, true);
  assert.equal(popup.inspect, true);
  assert.equal(popup.drag, true);
  assert.equal(popup.modifiers, true);
  assert.equal(popup.moveHover, true);
  assert.equal(popup.screen, true);
  assert.equal(ptr.ok, true);
  assert.equal(ptr.dragModifiers, true);
  assert.equal(ptr.batchScroll, true);
  assert.equal(ptr.independentHold, true);
});

await test('regression: isPopupWrite includes drag and popupCall never replays drag on malformed reply', async () => {
  assert.equal(isPopupWrite('drag'), true);
  assert.equal(isPopupWrite('DRAG'), true);
  let oneShotCalls = 0;
  const v = new VisionDaemon({ screenSpawnImpl: () => { throw new Error('unused'); } });
  v.popup.call = async () => ({ notOk: true });
  try {
    const out = await v.popupCall(
      { cmd: 'drag', hwnd: '1001', fromX: 1, fromY: 2, toX: 30, toY: 40, durationMs: 200, binding: 'a'.repeat(64) },
      { oneShot: async () => { oneShotCalls += 1; return { ok: true }; } },
    );
    assert.equal(out.ok, false);
    assert.equal(out.phase, 'unknown');
    assert.equal(out.code, 'OUTCOME_UNKNOWN');
    assert.equal(oneShotCalls, 0);
  } finally {
    await v.dispose();
  }
});

await test('regression: PointerHub decrements officialGlobalUnknown when windowless useSystemInput op rejects', async () => {
  const listeners = new Map();
  const ctx = {
    on(evt, fn) {
      if (!listeners.has(evt)) listeners.set(evt, []);
      listeners.get(evt).push(fn);
      return () => {};
    },
    emit(evt, payload) { for (const fn of listeners.get(evt) ?? []) fn(payload); },
    get() { return undefined; },
  };
  const hub = new PointerHub(ctx, { store: { readOnly: false }, host: { running: false, dispose: async () => {} } });
  hub.attach();
  try {
    let rejectOp;
    const finished = new Promise((_res, rej) => { rejectOp = rej; });
    ctx.emit('cua/operation-submit', {
      sessionId: 's1', method: 'click', useSystemInput: true,
      target: { appId: 'app-a' }, finished,
    });
    assert.equal(hub.officialPending('9999', 'app-b'), 1);
    rejectOp(new Error('boom'));
    await new Promise((r) => setImmediate(r));
    assert.equal(hub.officialPending('9999', 'app-b'), 0, 'global unknown counter must return to 0 after rejection');
    assert.equal(hub.officialPending('9999', 'app-a'), 0);
  } finally {
    await hub.dispose();
  }
});

await test('regression: BorderRelay delivers complete lines before discarding oversized partial stdout', () => {
  const warnings = [];
  const published = [];
  const stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
  const stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
  const stdin = Object.assign(new EventEmitter(), { writable: true, write() {}, end() {} });
  const proc = Object.assign(new EventEmitter(), { stdout, stderr, stdin, kill() {} });
  const relay = new BorderRelay({
    exePath: 'C:\\fake\\anim.exe',
    privateProtocol: true,
    logger: (m, lvl) => { if (lvl === 'warn') warnings.push(m); },
    onPresence: (p) => published.push(p),
    spawn: () => proc,
  });
  relay.settle('s1', '1001', 'app1');
  const validLine = JSON.stringify({ event: 'presence', revision: relay.sequence, windows: [{ window: '1001', pid: 42, owners: ['s1'], phase: 'running' }] });
  stdout.emit('data', validLine + '\n' + 'x'.repeat(1024 * 1024 + 16));
  assert.equal(published.length, 1, 'complete line before oversized partial must still be delivered');
  assert.equal(published[0].windows[0].window, '1001');
  assert.equal(relay.partial, '', 'oversized trailing partial must be cleared');
  assert.equal(warnings.length, 1);
  relay.dispose();
});

await test('regression: computer_wait static text_gone refuses confirmation after frameVersion changes', async () => {
  const tools = new Map();
  let version = 1;
  let freshCalls = 0;
  let staticCalls = 0;
  const hash = '1122334455667788';
  const gen = 'a'.repeat(32);
  const png = makeSolidPng(64, 48).toString('base64');
  const vision = {
    frameVersion: () => version,
    ocr: { running: false, readyInfo: {} },
    captureWindowFresh: async (_h, opts) => {
      freshCalls += 1;
      if (freshCalls === 1) {
        return {
          ok: true, fresh: true, hwnd: 1001, leaseId: opts.lease.id, hashScheme: 'wgc-bgra-mix64-v1',
          sessionGeneration: gen, sequence: 1, hash, width: 64, height: 48, imageWidth: 64, imageHeight: 48,
          rect: { x: 0, y: 0, w: 64, h: 48 }, pngBase64: png,
        };
      }
      return { ok: false, code: 'no_fresh_frame', error: 'static' };
    },
    captureWindow: async () => {
      staticCalls += 1;
      version = 2;
      return { ok: true, unchanged: true, hash, method: 'wgc', hwnd: 1001, ms: 1 };
    },
    ocrBase64: async () => ({ ok: true, ms: 1, lines: [{ text: 'Ready', x: 5, y: 5, w: 30, h: 12, cx: 20, cy: 11 }] }),
    releaseFreshWindow: () => {},
  };
  const dataDir = mkdtempSync(join(tmpdir(), 'yuping-p1-static-'));
  try {
    registerOcrTools(makeMockCtx(), { vision, store: noopStore, captureDir: dataDir, images: noopImages }, (t) => { tools.set(t.name, t); return () => {}; });
    const out = await tools.get('computer_wait').execute(
      { appHandle: 'h1', windowId: '1001', until: 'text_gone', text: 'Missing', timeoutMs: 600, intervalMs: 100 },
      { agent: { id: 'a1' } },
    );
    assert.ok(staticCalls >= 1, 'static confirmation path must have been exercised');
    assert.doesNotMatch(out, /未识别到文字/, `must NOT falsely confirm text_gone across a frameVersion change, got: ${out}`);
    assert.match(out, /超时|重新观察/, `expected safe non-confirmation, got: ${out}`);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

await test('regression: computer_popup capture handles writeFile failure during OCR without unhandledRejection', async () => {
  const tools = new Map();
  const base = mkdtempSync(join(tmpdir(), 'yuping-p1-poperr-'));
  const fileAsDir = join(base, 'not-a-dir');
  writeFileSync(fileAsDir, 'x');
  let unhandled = null;
  const onUnhandled = (err) => { unhandled = err; };
  process.once('unhandledRejection', onUnhandled);
  try {
    const png = makeSolidPng(40, 30).toString('base64');
    const vision = {
      frameVersion: () => 1,
      popup: { running: false, readyInfo: {} },
      ocrBase64: async () => {
        await new Promise((r) => setTimeout(r, 40));
        return { ok: true, ms: 1, lines: [{ text: 'Hi', x: 2, y: 2, w: 10, h: 10, cx: 7, cy: 7 }] };
      },
    };
    const runner = async (args) => {
      if (args[0] === 'list') return { ok: true, pid: 123, windows: [{ hwnd: '2002', title: 'Pop', class: 'Menu', width: 40, height: 30, client: { x: 0, y: 0, w: 40, h: 30 }, dpi: 96, surface: 'top' }] };
      return { ok: true, width: 40, height: 30, imageWidth: 40, imageHeight: 30, scale: 1, origin: { x: 0, y: 0 }, dpi: 96, method: 'printwindow', pngBase64: png };
    };
    registerPopupTools(makeMockCtx(), { vision, store: noopStore, captureDir: fileAsDir, images: noopImages, popupRunner: runner }, (t) => { tools.set(t.name, t); return () => {}; });
    const out = await tools.get('computer_popup').execute(
      { action: 'capture', appHandle: 'h1', windowId: '1001', popupWindowId: '2002', includeImage: false },
      { agent: { id: 'a1' } },
    );
    assert.match(out, /保存失败/);
    assert.equal(unhandled, null);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    rmSync(base, { recursive: true, force: true });
  }
});

await test('regression: attachWordBoxes rejects indexed words outside their declared line box', () => {
  const parsed = parseOcrLines({
    ok: true, lang: 'en',
    lines: [
      { text: 'Hello World', x: 10, y: 10, w: 100, h: 20 },
      { text: 'Other Line', x: 10, y: 50, w: 100, h: 20 },
    ],
    words: [
      { t: 'Hello', x: 10, y: 50, w: 40, h: 20, lineIndex: 0 },
      { t: 'World', x: 60, y: 10, w: 40, h: 20, lineIndex: 0 },
      { t: 'Other', x: 10, y: 50, w: 40, h: 20, lineIndex: 1 },
    ],
  });
  assert.equal(parsed.lines[0].wordBoxes, undefined, 'word outside lineIndex box must be rejected');
});

await test('regression: computer_annotate rejects out-of-bounds SHM region and releases shm', async () => {
  const tools = new Map();
  let released = 0;
  let annotateCalled = 0;
  const shm = { name: 'Local\\yp_bgra_1_1_' + 'a'.repeat(16), id: 'a'.repeat(16), width: 100, height: 60, stride: 400, bytes: 16 + 400 * 60 };
  const vision = {
    ocr: { running: true, readyInfo: { shmSom: true } },
    frameVersion: () => '0:0',
    captureWindow: async () => ({ ok: true, method: 'wgc', width: 100, height: 60, imageWidth: 100, imageHeight: 60, ms: 1, shm }),
    releaseShm: () => { released += 1; },
    annotateShm: async () => { annotateCalled += 1; return { ok: true, annotated: true, lines: [] }; },
  };
  const dataDir = mkdtempSync(join(tmpdir(), 'yuping-p1-oob-'));
  try {
    registerOcrTools(makeMockCtx(), { vision, store: noopStore, captureDir: dataDir, images: noopImages }, (t) => { tools.set(t.name, t); return () => {}; });
    const out = await tools.get('computer_annotate').execute({ appHandle: 'h1', windowId: '1001', region: '200,200,40,40', includeImage: false }, { agent: { id: 'a1' } });
    assert.match(out, /超出窗口范围/);
    assert.equal(annotateCalled, 0);
    assert.equal(released, 1);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

await test('regression: wgc.exe accepts 5-field CAPROIH and ocr.exe rejects non-numeric SHMSOM maxMarks', async () => {
  const runLines = (exeRel, lines) => new Promise((resolve, reject) => {
    const child = spawn(join(ROOT, exeRel), ['--daemon'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    const t = setTimeout(() => { child.kill(); reject(new Error(`${exeRel} timed out: ${buf}`)); }, 8000);
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const got = buf.split(/\r?\n/).filter(Boolean);
      if (got.length >= lines.length) {
        clearTimeout(t);
        try { child.stdin.end(); child.kill(); } catch { /* ignore */ }
        resolve(got.map((l) => JSON.parse(l)));
      }
    });
    child.on('error', (err) => { clearTimeout(t); reject(err); });
    for (const l of lines) child.stdin.write(l + '\n');
  });
  const wgcReplies = await runLines('worker/bin/wgc.exe', ['CAPROIH|999999999|1440|500|0,0,10,10', 'QUIT']);
  assert.equal(wgcReplies[1].code, 'window_not_found');
  const wgcBadHash = await runLines('worker/bin/wgc.exe', ['CAPROIH|999999999|1440|500|0,0,10,10|zzz', 'QUIT']);
  assert.equal(wgcBadHash[1].code, 'bad_arg');
  const ocrReplies = await runLines('worker/bin/ocr.exe', ['SHMSOM|auto|1|x.png|Local\\yp_bgra_1_1_0000000000000000|10|10|40|1616|abc', 'QUIT']);
  assert.equal(ocrReplies[1].ok, false);
  assert.match(ocrReplies[1].error, /maxMarks/);
});

await test('cold-start computer_annotate completes ocr/wgc handshake before choosing SHMSOM/SOM2', async () => {
  const tools = new Map();
  let ocrStarted = false, wgcStarted = false, shmCalls = 0, base64Calls = 0;
  const shm = { name: 'Local\\yp_bgra_1_1_' + 'a'.repeat(16), id: 'a'.repeat(16), width: 100, height: 60, stride: 400, bytes: 16 + 400 * 60 };
  const png = makeSolidPng(100, 60).toString('base64');
  const vision = {
    frameVersion: () => '0:0',
    ocr: { running: false, readyInfo: null, available: true, async start() { ocrStarted = true; this.running = true; this.readyInfo = { shmSom: true, som2: true }; return this.readyInfo; } },
    wgc: { running: false, readyInfo: null, available: true, async start() { wgcStarted = true; this.running = true; this.readyInfo = { capRaw: true }; return this.readyInfo; } },
    async captureWindow() {
      assert.ok(wgcStarted, 'wgc must be started before capture so preferRaw can negotiate SHM');
      return { ok: true, method: 'wgc', width: 100, height: 60, imageWidth: 100, imageHeight: 60, shm, pngBase64: png, ms: 1 };
    },
    async annotateShm(_shm, outPath, opts) {
      assert.ok(ocrStarted);
      shmCalls += 1;
      writeFileSync(outPath, Buffer.from(png, 'base64'));
      return { ok: true, annotated: true, ms: 1, roi: opts.roi, lines: [{ text: 'Save', x: 5, y: 6, w: 20, h: 10, cx: 15, cy: 11 }] };
    },
    async annotateBase64() { base64Calls += 1; return { ok: false }; },
    releaseShm: () => {},
  };
  const dataDir = mkdtempSync(join(tmpdir(), 'yuping-cold-'));
  try {
    registerOcrTools(makeMockCtx(), { vision, store: noopStore, captureDir: dataDir, images: noopImages }, (t) => { tools.set(t.name, t); return () => {}; });
    const out = await tools.get('computer_annotate').execute({ appHandle: 'h1', windowId: '1001', region: '20,20,50,30', query: 'Save', includeImage: false }, { agent: { id: 'a1' } });
    assert.equal(ocrStarted, true);
    assert.equal(wgcStarted, true);
    assert.equal(shmCalls, 1);
    assert.equal(base64Calls, 0);
    assert.doesNotMatch(out, /未按区域裁剪/);
    assert.match(out, /#1 "Save"\s+px=\(35,31\)/, `ROI offset must be applied on cold-start first call, got: ${out}`);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

await test('annotateBase64 starts cold ocr worker before reading som2 readyInfo', async () => {
  let worker;
  const vd = new VisionDaemon({ ocrWorkerFactory: () => (worker = {
    running: false, readyInfo: null, available: true, stats: { readyFailures: 0 },
    async start() { this.running = true; this.readyInfo = { som2: true }; return this.readyInfo; },
    async call() { return { ok: true, lang: 'en', annotated: true, roi: [10, 20, 30, 40], lines: [] }; },
    stop() {}, dispose() {},
  }) });
  try {
    vd.ocr = vd.makeOcrWorker('ocr');
    const r = await vd.annotateBase64(makeSolidPng(40, 30).toString('base64'), join(tmpdir(), 'cold-som2-' + process.pid + '.png'), { roi: [10, 20, 30, 40], maxMarks: 12 });
    assert.equal(worker.readyInfo?.som2, true);
    assert.equal(r.som2, true);
    assert.deepEqual(r.roi, [10, 20, 30, 40]);
  } finally {
    await vd.dispose();
  }
});

console.log(`\nPASS phase1-enhancements: ${passed} passed`);
hook.deregister();
