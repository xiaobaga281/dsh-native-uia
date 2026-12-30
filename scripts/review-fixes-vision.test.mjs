import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { deflateSync } from 'node:zlib';

const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') return { shortCircuit: true, url: 'dsh-stub://tools' };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'dsh-stub://tools') return { format: 'module', shortCircuit: true, source: 'export const defineTool = (def) => def;' };
    return nextLoad(url, context);
  },
});

const { createImageReturn } = await import('../src/image-return.js');
const { registerOcrTools } = await import('../src/toolkit/ocr-tools.js');
const { registerScreenTools } = await import('../src/toolkit/screen-tools.js');
const { registerPopupTools } = await import('../src/toolkit/popup-tools.js');
const { formatOcrRows, parseOcrLines } = await import('../src/vision-format.js');
const { enrichSparseState } = await import('../src/vision-enrich.js');
const { windowImage } = await import('../src/window-image.js');
const { VisionDaemon } = await import('../src/vision-daemon.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS ${name}`);
}

function makePng(width, height, r = 0x20, g = 0x60, b = 0xa0) {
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
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 4);
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 4] = r; raw[row + 2 + x * 4] = g; raw[row + 3 + x * 4] = b; raw[row + 4 + x * 4] = 255;
    }
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const ID = 'a'.repeat(64);
const IDENTITY = { id: ID, name: 'Fixture', executablePath: 'C:\\Windows\\System32\\notepad.exe' };
function makeProvider() {
  const ac = new AbortController();
  const binding = Symbol('binding');
  const provider = {
    authorizeObservationBinding: async () => ({ binding, identity: IDENTITY, signal: ac.signal, current: () => !ac.signal.aborted }),
    authorizeWindowRead: async () => IDENTITY,
  };
  return { provider, ac };
}
function makeCtx(provider) {
  return { get: (name) => name === 'cuaAccess' ? provider : undefined, on() { return () => {}; } };
}
function exec() {
  return { agent: { id: 'a1' }, signal: new AbortController().signal };
}
function collectTools(ctx, deps) {
  const tools = new Map();
  registerOcrTools(ctx, deps, (tool) => { tools.set(tool.name, tool); return () => {}; });
  return tools;
}
const noopImages = { project: (_a, content) => content, attachBase64: async () => true, attachFile: async () => () => true, protect: () => {}, finalize: () => {} };
const noopStore = { step() {}, pointerMode: 'background' };

console.log('=== Review fixes: vision / wait / screen / popup / format / enrich ===');

await test('formatOcrRows: screen-space wordCandidate region uses image pixels; window space still scales', () => {
  const lines = [{ text: 'Save As', x: 180, y: 150, w: 120, h: 20, cx: 240, cy: 160,
    wordBoxes: [[0, 4, 0, 0, 40, 20], [5, 7, 50, 0, 30, 20]], markIndex: 4 }];
  const region = { x: 100, y: 100, w: 300, h: 200, relative: false };
  const scaledScreen = { width: 2000, height: 1000, imageWidth: 1000, imageHeight: 500, bounds: { x: -1920, y: 0, w: 2000, h: 1000 } };
  const screen = formatOcrRows(lines, scaledScreen, { query: 'Save', region, space: 'screen', locateWords: true, rowIndexOf: (l) => l.markIndex });
  assert.equal(screen.matchedCount, 1, 'scaled screen region must keep the in-region word hit');
  assert.match(screen.rows[0], /^#4 "Save"/);
  assert.match(screen.rows[0], /px=\(-1520,320\)/);
  const unscaled = formatOcrRows(lines, { ...scaledScreen, width: 1000, height: 500 }, { query: 'Save', region, space: 'screen', locateWords: true });
  assert.equal(unscaled.matchedCount, 1);
  // Window space bounds are physical window pixels, so image word boxes still need sx/sy.
  const winRegion = { x: 300, y: 200, w: 400, h: 300, relative: false };
  const win = formatOcrRows(lines, { width: 2000, height: 1000, imageWidth: 1000, imageHeight: 500 },
    { query: 'Save', region: winRegion, space: 'window', locateWords: true });
  assert.equal(win.matchedCount, 1, 'window-space word hit must compare physical coordinates');
  assert.match(win.rows[0], /px=\(400,320\)/);
});

await test('attachWordBoxes: RTL words in descending x attach correctly; out-of-line words still rejected', () => {
  const rtl = parseOcrLines({
    ok: true, lang: 'ar-SA',
    lines: [{ text: 'مرحبا عالم', x: 10, y: 10, w: 120, h: 24 }],
    words: [
      { t: 'مرحبا', x: 80, y: 10, w: 40, h: 24, lineIndex: 0 },
      { t: 'عالم', x: 20, y: 10, w: 40, h: 24, lineIndex: 0 },
    ],
  });
  assert.ok(Array.isArray(rtl.lines[0].wordBoxes), 'RTL word boxes must be attached');
  assert.equal(rtl.lines[0].wordBoxes.length, 2);
  assert.deepEqual(rtl.lines[0].wordBoxes.map((b) => [b[0], b[1]]), [[0, 5], [6, 10]]);
  const ltr = parseOcrLines({
    ok: true, lang: 'en-US',
    lines: [{ text: 'Open Save', x: 10, y: 10, w: 120, h: 24 }],
    words: [
      { t: 'Open', x: 10, y: 10, w: 40, h: 24, lineIndex: 0 },
      { t: 'Save', x: 60, y: 10, w: 40, h: 24, lineIndex: 0 },
    ],
  });
  assert.equal(ltr.lines[0].wordBoxes.length, 2);
  const bad = parseOcrLines({
    ok: true, lang: 'ar-SA',
    lines: [{ text: 'مرحبا عالم', x: 10, y: 10, w: 120, h: 24 }],
    words: [
      { t: 'مرحبا', x: 80, y: 40, w: 40, h: 24, lineIndex: 0 },
      { t: 'عالم', x: 20, y: 10, w: 40, h: 24, lineIndex: 0 },
    ],
  });
  assert.equal(bad.lines[0].wordBoxes, undefined, 'a word outside its declared line box must be rejected');
});

await test('vision-enrich: pure chrome + Pane still triggers OCR; chrome + OK/Cancel dialog does not', async () => {
  let calls = 0;
  const vision = { async captureAndOcr() { calls += 1; return { ok: true, cap: { method: 'wgc', width: 400, height: 300, imageWidth: 400, imageHeight: 300, ms: 5 }, ocr: { ok: true, ms: 6, lines: [{ text: 'Canvas CTA', x: 50, y: 50, w: 120, h: 24, cx: 110, cy: 62 }] } }; } };
  const chromeTree = ['- [w1] Window "CanvasApp"', '- [t1] TitleBar "CanvasApp"', '- [m1] MenuBar "System"',
    '- [b1] Button "Minimize"', '- [b2] Button "Maximize"', '- [b3] Button "Close"', '- [c1] Pane "Surface"'].join('\n');
  const enriched = await enrichSparseState(vision, { method: 'getState', params: { windowId: '1001' } }, { windowId: '1001', tree: chromeTree, truncated: false }, { enabled: true, minNodes: 5 });
  assert.equal(calls, 1);
  assert.match(enriched.tree, /YuPing Auto-OCR Fallback/);
  const dialogTree = ['- [w1] Window "Confirm"', '- [t1] TitleBar "Confirm"', '- [b1] Button "Minimize"', '- [b2] Button "Maximize"', '- [b3] Button "Close"', '- [b4] Button "OK"', '- [b5] Button "Cancel"'].join('\n');
  const dialog = { windowId: '1002', tree: dialogTree, truncated: false };
  const untouched = await enrichSparseState(vision, { method: 'getState', params: { windowId: '1002' } }, dialog, { enabled: true, minNodes: 5 });
  assert.equal(calls, 1, 'a small dialog with real buttons must not trigger auto-OCR');
  assert.equal(untouched, dialog);
});

await test('computer_annotate: SHMSOM ROI offsets lines, legend keeps original #numbers, query/maxMarks align', async () => {
  const png = makePng(400, 200).toString('base64');
  const tools = new Map();
  let released = 0;
  let seenOpts = null;
  const vision = {
    frameVersion: () => 1,
    ocr: { running: true, readyInfo: { shmSom: true } },
    captureWindow: async () => ({ ok: true, method: 'wgc', width: 400, height: 200, imageWidth: 400, imageHeight: 200, shm: 'shm-1', pngBase64: png, ms: 5 }),
    annotateShm: async (_shm, outPath, opts) => {
      seenOpts = opts;
      writeFileSync(outPath, Buffer.from(png, 'base64'));
      return { ok: true, annotated: true, ms: 4, roi: [40, 20, 200, 100], lines: [
        { text: 'File Edit', x: 2, y: 2, w: 40, h: 12, cx: 22, cy: 8 },
        { text: 'Save', x: 20, y: 20, w: 30, h: 16, cx: 35, cy: 28 },
      ] };
    },
    releaseShm: () => { released += 1; },
  };
  const { provider } = makeProvider();
  const dataDir = mkdtempSync(join(tmpdir(), 'yp-review-ann-'));
  try {
    const ctx = makeCtx(provider);
    const tools2 = collectTools(ctx, { vision, store: noopStore, captureDir: dataDir, images: noopImages });
    const ann = tools2.get('computer_annotate');
    const out = await ann.execute({ appHandle: 'h', windowId: '1001', region: '40,20,200,100', query: 'Save', detail: 'full', includeImage: false }, exec());
    assert.equal(seenOpts.maxMarks, 80);
    assert.deepEqual(seenOpts.roi, [40, 20, 200, 100]);
    assert.match(out, /图上共画 2 框/);
    assert.match(out, /#2 "Save"  px=\(75,48\)/, `legend must keep original #2 and translated coordinates, got: ${out}`);
    assert.doesNotMatch(out, /#1 "Save"/);
    const capped = await ann.execute({ appHandle: 'h', windowId: '1001', region: '40,20,200,100', query: 'Save', detail: 'full', maxMarks: 1, includeImage: false }, exec());
    assert.match(capped, /图上共画 1 框/);
    assert.match(capped, /均未匹配 query "Save"/);
    assert.doesNotMatch(capped, /#2 "Save"/);
    const oob = await ann.execute({ appHandle: 'h', windowId: '1001', region: '900,900,50,50', includeImage: false }, exec());
    assert.match(oob, /超出窗口范围/);
    assert.equal(released, 3, 'all three SHM captures released');
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

await test('computer_annotate: SOM2 and legacy SOM fallback honor maxMarks and explain whole-window drawing', async () => {
  const png = makePng(400, 200).toString('base64');
  const { provider } = makeProvider();
  const dataDir = mkdtempSync(join(tmpdir(), 'yp-review-ann2-'));
  try {
    // SOM2 path: roi applied and lines translated by returned roi.
    let som2Opts = null;
    const modernVision = {
      frameVersion: () => 1,
      ocr: { running: true, readyInfo: { som2: true } },
      captureWindow: async () => ({ ok: true, method: 'wgc', width: 400, height: 200, imageWidth: 400, imageHeight: 200, pngBase64: png, ms: 5 }),
      annotateBase64: async (_b64, outPath, opts) => {
        som2Opts = opts; writeFileSync(outPath, Buffer.from(png, 'base64'));
        return { ok: true, annotated: true, som2: true, roi: [40, 20, 200, 100], lines: [{ text: 'Save', x: 5, y: 6, w: 20, h: 10, cx: 15, cy: 11 }] };
      },
    };
    let tools = collectTools(makeCtx(provider), { vision: modernVision, store: noopStore, captureDir: dataDir, images: noopImages });
    const modernOut = await tools.get('computer_annotate').execute({ appHandle: 'h', windowId: '1001', region: '40,20,200,100', maxMarks: 120, detail: 'full', includeImage: false }, exec());
    assert.equal(som2Opts.maxMarks, 120);
    assert.deepEqual(som2Opts.roi, [40, 20, 200, 100]);
    assert.match(modernOut, /#1 "Save"  px=\(55,31\)/);
    assert.doesNotMatch(modernOut, /按整窗画框/);
    assert.doesNotMatch(modernOut, /最多 80/);

    // Legacy SOM path: maxMarks capped at 80, region ignored for drawing, explicit note.
    let legacyOpts = null;
    const legacyVision = {
      frameVersion: () => 1,
      ocr: { running: true, readyInfo: {} },
      captureWindow: async () => ({ ok: true, method: 'wgc', width: 400, height: 200, imageWidth: 400, imageHeight: 200, pngBase64: png, ms: 5 }),
      annotateBase64: async (_b64, outPath, opts) => {
        legacyOpts = opts; writeFileSync(outPath, Buffer.from(png, 'base64'));
        return { ok: true, annotated: true, som2: false, lines: [
          { text: 'Alpha', x: 10, y: 10, w: 30, h: 12, cx: 25, cy: 16 },
          { text: 'Beta', x: 200, y: 100, w: 30, h: 12, cx: 215, cy: 106 },
        ] };
      },
    };
    tools = collectTools(makeCtx(provider), { vision: legacyVision, store: noopStore, captureDir: dataDir, images: noopImages });
    const legacyOut = await tools.get('computer_annotate').execute({ appHandle: 'h', windowId: '1001', region: '0,0,150,150', maxMarks: 120, detail: 'full', query: 'Beta', includeImage: false }, exec());
    assert.equal(legacyOpts.maxMarks, 120);
    assert.match(legacyOut, /图上共画 2 框/);
    assert.match(legacyOut, /#2 "Beta"  px=\(215,106\)/, 'query must keep the original drawn mark number');
    assert.match(legacyOut, /按整窗画框（未按区域裁剪）/);
    assert.match(legacyOut, /最多 80 个标号/);
    const lower = await tools.get('computer_annotate').execute({ appHandle: 'h', windowId: '1001', maxMarks: 1, query: 'Beta', includeImage: false }, exec());
    assert.match(lower, /图上共画 2 框/);
    assert.match(lower, /#2 "Beta"/);
    assert.match(lower, /不支持自定义 maxMarks/);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

await test('cancelled, invalid and disposed annotations cannot start a cold OCR process', async () => {
  const v = new VisionDaemon();
  try {
    await assert.rejects(v.annotateBase64('B64', 'out.png', { signal: AbortSignal.abort() }), { code: 'OCR_QUEUE_TIMEOUT' });
    await assert.rejects(v.annotateBase64('B64', 'out.png', { lang: 'bad|field' }), { code: 'OCR_INVALID_ARGUMENT' });
    v.dispose();
    await assert.rejects(v.annotateBase64('B64', 'out.png'), { code: 'VISION_DAEMON_DISPOSED' });
    assert.equal(v.ocr.stats.starts, 0);
  } finally { v.dispose(); }
});

function makeWaitEnv({ vision, realImages = true } = {}) {
  const { provider, ac } = makeProvider();
  const saved = [];
  const attachments = { imageLimits: { mediaTypes: ['image/png'] }, saveImage: async (input) => { saved.push(input); return { attachmentId: 'att-' + saved.length, mediaType: 'image/png', bytes: input.data.byteLength }; } };
  const ctx = {
    get(name) {
      if (name === 'cuaAccess') return provider;
      if (name === 'attachments') return attachments;
      if (name === 'llm') return { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) };
      return undefined;
    },
    on() { return () => {}; },
  };
  const images = realImages ? createImageReturn(ctx) : noopImages;
  const dataDir = mkdtempSync(join(tmpdir(), 'yp-review-wait-'));
  const tools = collectTools(ctx, { vision, store: noopStore, captureDir: dataDir, images });
  const runExec = () => ({ agent: { id: 'a1', options: { provider: 'p', model: 'vision' } }, signal: new AbortController().signal });
  return { tools, saved, dataDir, ac, runExec };
}

await test('computer_wait: changed/stable includeImage attach frames (real image-return project)', async () => {
  const png = makePng(64, 48).toString('base64');
  const gen = 'a'.repeat(32);
  // changed (no region): includeImage switches from hash mode to image mode.
  const modes = [];
  let frame = 0;
  const changedVision = {
    frameVersion: () => 1, releaseFreshWindow: () => {}, invalidateCache: () => {},
    async captureWindowFresh(hwnd, opts) {
      modes.push(opts.mode); frame += 1;
      return { ok: true, fresh: true, hwnd: 1001, leaseId: opts.lease.id, hashScheme: 'wgc-bgra-mix64-v1', sessionGeneration: gen,
        sequence: frame, method: 'wgc', width: 64, height: 48, imageWidth: 64, imageHeight: 48,
        hash: frame === 1 ? '1111111111111111' : '2222222222222222', ...(opts.mode === 'hash' ? {} : { pngBase64: png }) };
    },
  };
  let env = makeWaitEnv({ vision: changedVision });
  try {
    let ex = env.runExec();
    let out = await env.tools.get('computer_wait').execute({ appHandle: 'h', windowId: '1001', until: 'changed', includeImage: true, timeoutMs: 2000, intervalMs: 100 }, ex);
    let blocks = env.tools.get('computer_wait').projectContent(ex, { isError: false, content: [{ type: 'text', text: out }] });
    assert.ok(blocks && blocks.length === 2 && blocks[1].type === 'image', 'changed includeImage must project an image block');
    assert.match(out, /附带新帧截图/);
    assert.ok(modes.every((m) => m === 'image'), `wantImage changed must request image mode, got ${modes}`);
    // Without includeImage the zero-PNG hash path must stay.
    modes.length = 0; frame = 0;
    ex = env.runExec();
    out = await env.tools.get('computer_wait').execute({ appHandle: 'h', windowId: '1001', until: 'changed', timeoutMs: 2000, intervalMs: 100 }, ex);
    assert.ok(modes.length > 0 && modes.every((m) => m === 'hash'), `wantImage:false changed must stay hash mode, got ${modes}`);
  } finally { rmSync(env.dataDir, { recursive: true, force: true }); }

  // stable: completing unchanged receipt has no png; cached full frame with matching hash is attached.
  const H = 'abcdef0123456789';
  const stableCalls = [];
  const stableVision = {
    frameVersion: () => 1, releaseFreshWindow: () => {}, invalidateCache: () => {},
    hashWindowRegionFast: async () => ({ ok: true, roiHash: '1234567890abcdef' }),
    async captureWindow(hwnd, opts) {
      stableCalls.push({ ...opts });
      if (opts?.expectedHash) return { ok: true, unchanged: true, method: 'wgc', hash: H, ms: 1 };
      return { ok: true, method: 'wgc', width: 64, height: 48, imageWidth: 64, imageHeight: 48, hash: H, pngBase64: png, ms: 1 };
    },
  };
  env = makeWaitEnv({ vision: stableVision });
  try {
    let ex = env.runExec();
    let out = await env.tools.get('computer_wait').execute({ appHandle: 'h', windowId: '1001', until: 'stable', stableMs: 150, timeoutMs: 1500, intervalMs: 100, includeImage: true }, ex);
    let blocks = env.tools.get('computer_wait').projectContent(ex, { isError: false, content: [{ type: 'text', text: out }] });
    assert.ok(blocks && blocks.length === 2 && blocks[1].type === 'image', 'stable includeImage must attach cached full frame');
    assert.match(out, /附带稳定帧截图/);
    // stable + region attaches a crop and explains the coordinate system.
    ex = env.runExec();
    out = await env.tools.get('computer_wait').execute({ appHandle: 'h', windowId: '1001', until: 'stable', region: '4,4,32,24', stableMs: 150, timeoutMs: 1500, intervalMs: 100, includeImage: true }, ex);
    blocks = env.tools.get('computer_wait').projectContent(ex, { isError: false, content: [{ type: 'text', text: out }] });
    assert.ok(blocks && blocks.length === 2 && blocks[1].type === 'image');
    assert.match(out, /区域裁剪图（区域 \(4,4,32x24\)）/);
    assert.match(out, /坐标仍相对原窗口/);
    const saved = env.saved.at(-1);
    assert.ok(saved && saved.data.length > 0);
  } finally { rmSync(env.dataDir, { recursive: true, force: true }); }

  // stable without any cached pixels: one extra full-frame fetch with matching hash supplies the image.
  let fetchCalls = 0;
  const fetchVision = {
    frameVersion: () => 1, releaseFreshWindow: () => {}, invalidateCache: () => {},
    hashWindowRegionFast: async () => ({ ok: true, roiHash: '1234567890abcdef' }),
    async captureWindow(_hwnd, opts) {
      if (opts?.expectedHash) return { ok: true, unchanged: true, method: 'wgc', hash: H, ms: 1 };
      fetchCalls += 1;
      return { ok: true, method: 'wgc', width: 64, height: 48, imageWidth: 64, imageHeight: 48, hash: H, ms: 1,
        ...(fetchCalls >= 2 ? { pngBase64: png } : {}) };
    },
  };
  env = makeWaitEnv({ vision: fetchVision });
  try {
    const ex = env.runExec();
    const out = await env.tools.get('computer_wait').execute({ appHandle: 'h', windowId: '1001', until: 'stable', stableMs: 150, timeoutMs: 1500, intervalMs: 100, includeImage: true }, ex);
    const blocks = env.tools.get('computer_wait').projectContent(ex, { isError: false, content: [{ type: 'text', text: out }] });
    assert.ok(blocks && blocks.length === 2 && blocks[1].type === 'image', 'stable must fetch a matching frame when no cached PNG exists');
    assert.match(out, /附带稳定帧截图/);
    assert.ok(fetchCalls >= 2);
  } finally { rmSync(env.dataDir, { recursive: true, force: true }); }
});

await test('computer_wait: static text_gone clears stale rect when the window moved but pixels match', async () => {
  const png = makePng(64, 48).toString('base64');
  const H = '1122334455667788';
  const gen = 'b'.repeat(32);
  let fresh = 0;
  let seeded = null;
  const vision = {
    frameVersion: () => 1, releaseFreshWindow: () => {}, invalidateCache: () => {},
    async captureWindowFresh(hwnd, opts) {
      fresh += 1;
      if (fresh === 1) return { ok: true, fresh: true, hwnd: 1001, leaseId: opts.lease.id, hashScheme: 'wgc-bgra-mix64-v1', sessionGeneration: gen,
        sequence: 1, method: 'wgc', width: 64, height: 48, imageWidth: 64, imageHeight: 48, hash: H, rect: { x: 10, y: 20, w: 64, h: 48 }, pngBase64: png };
      return { ok: false, code: 'no_fresh_frame', error: 'static' };
    },
    async captureWindow(_hwnd, opts) {
      // Native hash matches, but the window moved: no rect is returned by the fast path.
      assert.equal(opts.expectedHash, H);
      return { ok: true, unchanged: true, method: 'wgc', hash: H, ms: 1 };
    },
    async ocrBase64() { return { ok: true, ms: 1, lines: [{ text: 'Ready', x: 5, y: 5, w: 30, h: 12, cx: 20, cy: 11 }] }; },
    seedScopedFrame: (_scope, _hwnd, data) => { seeded = data; return true; },
  };
  const env = makeWaitEnv({ vision, realImages: false });
  try {
    const ex = env.runExec();
    const out = await env.tools.get('computer_wait').execute({ appHandle: 'h', windowId: '1001', until: 'text_gone', text: 'Spinner', timeoutMs: 1500, intervalMs: 100 }, ex);
    assert.match(out, /静态画面哈希核对一致/);
    assert.ok(seeded, 'text_gone hit must seed the scoped cache');
    assert.equal(seeded.cap.rect, null, 'stale rect must not be carried into the confirmed frame');
  } finally { rmSync(env.dataDir, { recursive: true, force: true }); }
});

await test('computer_screen: padded FILER ROI, OOB fallback, edge fallback, region crop note, restart-safe filename', async () => {
  const { provider } = makeProvider();
  const dataDir = mkdtempSync(join(tmpdir(), 'yp-review-screen-'));
  const png = makePng(400, 200).toString('base64');
  const pngBuf = Buffer.from(png, 'base64');
  try {
    let filerCalls = [], fileCalls = 0, mode = 'ok';
    let attached = null;
    const vision = {
      screenCapture: async (opts) => {
        writeFileSync(opts.outPath, pngBuf);
        return { ok: true, path: opts.outPath, width: 400, height: 200, imageWidth: 400, imageHeight: 200, bounds: { x: -1920, y: 0, w: 400, h: 200 }, monitors: [{ index: 0, primary: true, bounds: { x: -1920, y: 0, w: 400, h: 200 } }], ms: 5 };
      },
      ocrFileRegion: async (_p, roi) => {
        filerCalls.push(roi);
        if (mode === 'edge') return { ok: true, ms: 2, roiApplied: true, lines: [{ text: 'Cut', x: roi[0] + 1, y: roi[1] + 20, w: 30, h: 12, cx: roi[0] + 16, cy: roi[1] + 26 }] };
        return { ok: true, ms: 2, roiApplied: true, lines: [
          { text: 'Inside', x: 150, y: 70, w: 40, h: 14, cx: 170, cy: 77 },
          { text: 'PaddingNeighbor', x: 80, y: 30, w: 50, h: 14, cx: 105, cy: 37 },
        ] };
      },
      ocrFile: async () => { fileCalls += 1; return { ok: true, ms: 2, lines: [{ text: 'FullScan', x: 150, y: 70, w: 40, h: 14, cx: 170, cy: 77 }] }; },
    };
    const images = { project: (_a, c) => c, protect: () => {}, attachBase64: async (_e, _b, meta) => { attached = meta; return true; }, attachFile: async () => false };
    const tools = new Map();
    registerScreenTools(makeCtx(provider), { vision, store: noopStore, captureDir: dataDir, images }, (t) => { tools.set(t.name, t); return () => {}; });
    const scr = tools.get('computer_screen');
    let out = await scr.execute({ region: '100,50,120,60', includeImage: true }, exec());
    assert.deepEqual(filerCalls[0], [72, 22, 176, 116], 'FILER ROI must include 28px context padding clamped to image');
    assert.equal(fileCalls, 0);
    assert.match(out, /Inside/);
    assert.doesNotMatch(out, /PaddingNeighbor/, 'padding neighbour outside the requested region must not be reported');
    assert.ok(attached && attached.width === 120 && attached.height === 60);
    assert.match(out, /裁剪自捕获图左上角 \(100,50\)/);
    assert.match(out, /rel 仍相对整张捕获图/);
    // Edge-clipped crop falls back to one full OCR.
    mode = 'edge'; filerCalls = []; fileCalls = 0;
    out = await scr.execute({ region: '100,50,120,60' }, exec());
    assert.equal(fileCalls, 1);
    assert.match(out, /FullScan/);
    // Region completely outside image falls back to full OCR instead of sending an invalid crop.
    mode = 'ok'; filerCalls = []; fileCalls = 0;
    out = await scr.execute({ region: '900,50,100,50' }, exec());
    assert.equal(filerCalls.length, 0);
    assert.equal(fileCalls, 1);
    assert.match(out, /区域内 0 行/);
    assert.doesNotMatch(out, /OCR：失败/);
    // Restart-safe numeric filename: a fresh module instance must continue above existing files.
    const old = join(dataDir, 'screen-9999999999999.png');
    writeFileSync(old, pngBuf);
    const fresh = await import(new URL('../src/toolkit/screen-tools.js?restart=' + Date.now(), import.meta.url));
    const freshTools = new Map();
    const paths = [];
    const vision2 = {
      screenCapture: async (opts) => { paths.push(opts.outPath); writeFileSync(opts.outPath, pngBuf); return { ok: true, path: opts.outPath, width: 400, height: 200, imageWidth: 400, imageHeight: 200, bounds: { x: 0, y: 0 }, ms: 1 }; },
      ocrFile: async () => ({ ok: true, lines: [], ms: 1 }),
    };
    fresh.registerScreenTools(makeCtx(provider), { vision: vision2, store: noopStore, captureDir: dataDir, images: { project: (_a, c) => c, protect: () => {}, attachFile: async () => false } }, (t) => { freshTools.set(t.name, t); return () => {}; });
    await freshTools.get('computer_screen').execute({ ocr: false }, exec());
    const num = Number(/^screen-(\d+)\.png$/.exec(basename(paths[0]))[1]);
    assert.ok(num > 9999999999999, `restart filename must not collide with existing screenshots, got ${paths[0]}`);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

await test('computer_popup: waitClose default/audit and old resident helper protocol gating', async () => {
  const { provider } = makeProvider();
  const dataDir = mkdtempSync(join(tmpdir(), 'yp-review-popup-'));
  const audits = [];
  const calls = [];
  const listing = { ok: true, pid: 123, windows: [{ hwnd: '2002', title: 'Pop', class: 'Menu', width: 40, height: 30, client: { x: 0, y: 0, w: 40, h: 30 }, dpi: 96, surface: 'child' }] };
  let popupCallImpl = async (payload, opts) => {
    if (payload.cmd === 'list') { calls.push(payload); return listing; }
    if (payload.cmd === 'inspect') { calls.push(payload); return { ok: true, pid: 123, window: listing.windows[0] }; }
    opts.beforeSend?.();
    calls.push(payload);
    return { ok: true, hwnd: payload.hwnd, x: payload.x, y: payload.y, count: payload.count ?? 1, closed: true };
  };
  const vision = {
    frameVersion: () => 1,
    popup: { running: true, readyInfo: {} },
    popupCall: (payload, opts) => popupCallImpl(payload, opts),
    invalidateCache: () => {},
  };
  const audit = { record: (entry) => audits.push(entry) };
  const store = { step() { return {}; }, pointerMode: 'background', readOnly: false };
  const tools = new Map();
  registerPopupTools(makeCtx(provider), { vision, store, captureDir: dataDir, images: noopImages, audit }, (t) => { tools.set(t.name, t); return () => {}; });
  const pop = tools.get('computer_popup');
  try {
    assert.match(pop.parameters.waitClose.description, /child/);
    assert.match(pop.parameters.waitClose.description, /false/);
    // Old daemon: drag and modifiers are refused before dispatch, with no helper input call.
    let out = await pop.execute({ action: 'drag', appHandle: 'h', windowId: '1001', popupWindowId: '2002', fromX: 1, fromY: 2, toX: 10, toY: 20 }, exec());
    assert.match(out, /未派发/);
    assert.match(out, /不支持拖拽/);
    assert.equal(calls.some((c) => c.cmd === 'drag'), false);
    out = await pop.execute({ action: 'click', appHandle: 'h', windowId: '1001', popupWindowId: '2002', x: 5, y: 6, modifiers: ['ctrl'] }, exec());
    assert.match(out, /未派发/);
    assert.match(out, /不支持修饰键/);
    assert.equal(calls.some((c) => c.cmd === 'click'), false);
    // Foreground drag is rejected before any target read/write.
    store.pointerMode = 'foreground';
    const before = calls.length;
    out = await pop.execute({ action: 'drag', appHandle: 'h', windowId: '1001', popupWindowId: '2002', fromX: 1, fromY: 2, toX: 10, toY: 20 }, exec());
    assert.match(out, /仅支持后台窗口消息模式/);
    assert.equal(calls.length, before);
    store.pointerMode = 'background';
    // New daemon: capabilities advertised -> dispatch; drag reports message transport.
    vision.popup.readyInfo = { drag: true, modifiers: true, inspect: true };
    calls.length = 0;
    out = await pop.execute({ action: 'drag', appHandle: 'h', windowId: '1001', popupWindowId: '2002', fromX: 1, fromY: 2, toX: 10, toY: 20 }, exec());
    assert.match(out, /发送拖拽/);
    assert.match(out, /仅窗口消息/);
    assert.doesNotMatch(out, /真实系统鼠标/);
    assert.ok(calls.some((c) => c.cmd === 'drag' && c.fromX === 1 && c.toY === 20));
    calls.length = 0;
    out = await pop.execute({ action: 'click', appHandle: 'h', windowId: '1001', popupWindowId: '2002', x: 5, y: 6, modifiers: ['ctrl'] }, exec());
    assert.match(out, /发送单击/);
    assert.match(out, /仅窗口消息/);
    const clickCall = calls.find((c) => c.cmd === 'click');
    assert.ok(clickCall && Array.isArray(clickCall.modifiers) && clickCall.modifiers[0] === 'ctrl');
    // Child surface default waitClose is false in transport, but not fabricated in audit params.
    audits.length = 0; calls.length = 0;
    await pop.execute({ action: 'click', appHandle: 'h', windowId: '1001', popupWindowId: '2002', x: 5, y: 6 }, exec());
    const defaultClick = calls.find((c) => c.cmd === 'click');
    assert.equal(defaultClick.waitClose, false, 'child surface defaults to no close poll');
    const auditEntry = audits.at(-1);
    assert.equal(Object.prototype.hasOwnProperty.call(auditEntry.params, 'waitClose'), false, 'audit must not invent waitClose for the user');
    audits.length = 0; calls.length = 0;
    await pop.execute({ action: 'click', appHandle: 'h', windowId: '1001', popupWindowId: '2002', x: 5, y: 6, waitClose: true }, exec());
    assert.equal(audits.at(-1).params.waitClose, true);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }

  // Injected runner stays ungated even if vision.popup advertises an old helper.
  const runnerCalls = [];
  const tools2 = new Map();
  registerPopupTools(makeCtx(provider), {
    vision: { frameVersion: () => 1, popup: { running: true, readyInfo: {} } },
    store: noopStore, captureDir: dataDir, images: noopImages, audit: { record() {} },
    popupRunner: async (args) => { runnerCalls.push(args); if (args[0] === 'list') return listing; return { ok: true, hwnd: '2002', x: 1, y: 2 }; },
  }, (t) => { tools2.set(t.name, t); return () => {}; });
  try {
    const out = await tools2.get('computer_popup').execute({ action: 'drag', appHandle: 'h', windowId: '1001', popupWindowId: '2002', fromX: 1, fromY: 2, toX: 10, toY: 20 }, exec());
    assert.match(out, /发送拖拽/);
    assert.ok(runnerCalls.some((a) => a[0] === 'drag-bound'));
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

await test('vision-daemon: SOM2 wire format, annotateBase64 fallback/roi, annotateShm roi, ocrFileRegion shift, scoped oversize, screen abort', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 5000 });
  try {
    const shm = { name: 'Local\\yp_bgra_1_1_' + 'a'.repeat(16), width: 10, height: 10, stride: 40, bytes: 16 + 400 };
    const som2Line = v.ocr.encode({ base64: 'B64', lang: 'auto', upscale: 2, somOut: 'o.png', maxMarks: 25, roi: [10, 20, 30, 40], som2: true });
    assert.equal(som2Line, 'SOM2|auto|2|25|10,20,30,40|o.png|B64');
    const som2NoRoi = v.ocr.encode({ base64: 'B64', lang: 'auto', upscale: 2, somOut: 'o.png', maxMarks: 25, som2: true });
    assert.equal(som2NoRoi, 'SOM2|auto|2|25|-|o.png|B64');
    const legacyLine = v.ocr.encode({ base64: 'B64', lang: 'auto', upscale: 2, somOut: 'o.png', maxMarks: 25, roi: [1, 2, 3, 4], som2: false });
    assert.equal(legacyLine, 'SOM|auto|2|o.png|B64', 'legacy SOM must not gain trailing fields');
    assert.equal(v.ocr.encode({ shm, lang: 'auto', upscale: 2, somOut: 'o.png', maxMarks: 25, roi: [1, 2, 3, 4] }),
      `SHMSOM|auto|2|o.png|${shm.name}|10|10|40|416|25|1,2,3,4`);

    const calls = [];
    v.ocr.readyInfo = { ready: true, som2: true };
    v.ocr.call = async (payload) => {
      calls.push(payload);
      if (payload.shm && payload.somOut) return { ok: true, annotated: true, roi: [5, 6, 7, 8], lines: [{ text: 'Shm', x: 1, y: 1, w: 5, h: 5 }] };
      if (payload.somOut && payload.som2 === true) {
        if (payload.base64 === 'FALLBACK') return { ok: false, error: 'unknown mode' };
        return { ok: true, annotated: true, roi: payload.roi, lines: [{ text: 'Save', x: 2, y: 3, w: 10, h: 8 }] };
      }
      if (payload.somOut) return { ok: true, annotated: true, lines: [{ text: 'Old', x: 1, y: 1, w: 10, h: 8 }] };
      if (payload.roi && payload.path) {
        if (payload.path === 'bad.png') return { ok: false, error: 'invalid OCR crop' };
        return { ok: true, roi: payload.roi, lines: [{ text: 'Crop', x: 2, y: 3, w: 10, h: 8 }] };
      }
      if (payload.path) return { ok: true, lines: [{ text: 'Full', x: 20, y: 30, w: 10, h: 8 }] };
      return { ok: true, lines: [] };
    };
    const modern = await v.annotateBase64('B64', 'o.png', { maxMarks: 25, roi: [10, 20, 30, 40] });
    assert.equal(calls.at(-1).som2, true);
    assert.equal(calls.at(-1).maxMarks, 25);
    assert.deepEqual(calls.at(-1).roi, [10, 20, 30, 40]);
    assert.deepEqual(modern.roi, [10, 20, 30, 40]);
    assert.equal(modern.som2, true);

    calls.length = 0;
    const fallback = await v.annotateBase64('FALLBACK', 'o.png', { maxMarks: 25, roi: [10, 20, 30, 40] });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].som2, true);
    assert.equal(calls[1].som2, false);
    assert.equal(fallback.som2, false);
    assert.equal(fallback.roi, undefined);
    assert.equal(fallback.lines[0].text, 'Old');

    calls.length = 0;
    const shmAnn = await v.annotateShm(shm, 'o.png', { maxMarks: 25, roi: [5, 6, 7, 8] });
    assert.deepEqual(shmAnn.roi, [5, 6, 7, 8]);

    calls.length = 0;
    const region = await v.ocrFileRegion('x.png', [72, 22, 176, 116]);
    assert.deepEqual(calls.at(-1).roi, [72, 22, 176, 116]);
    assert.equal(region.roiApplied, true);
    assert.equal(region.lines[0].x, 74);
    assert.equal(region.lines[0].y, 25);
    calls.length = 0;
    const bad = await v.ocrFileRegion('bad.png', [72, 22, 176, 116]);
    assert.equal(calls.length, 2, 'invalid crop falls back to full file OCR once');
    assert.equal(bad.roiApplied, false);
    assert.equal(bad.lines[0].text, 'Full');

    // Oversize single scoped frame is not cached.
    const ac = new AbortController();
    const scope = { agent: {}, provider: {}, app: ID, handle: 'h', window: '42', version: v.frameVersion(42), binding: Symbol('big'), signal: ac.signal, current: () => true };
    const huge = 'x'.repeat(32 * 1024 * 1024 + 1);
    const seeded = v.seedScopedFrame(scope, 42, { lang: 'auto', cap: { ok: true, width: 10, height: 10, imageWidth: 10, imageHeight: 10, pngBase64: huge, hash: 'a'.repeat(16) }, ocr: { ok: true, lines: [{ text: 'X', x: 1, y: 1, w: 2, h: 2, cx: 2, cy: 2 }] } });
    assert.equal(seeded, false);
    assert.equal(v.scopedFrames.size, 0);
  } finally { await v.dispose(); }

  // screenCapture fast path abort returns promptly and removes the late file.
  const dir = mkdtempSync(join(tmpdir(), 'yp-review-screenabort-'));
  const v2 = new VisionDaemon({ ocrConcurrency: 1 });
  let unhandled = null;
  const onUnhandled = (err) => { unhandled = err; };
  process.once('unhandledRejection', onUnhandled);
  try {
    const target = join(dir, 'screen-abort.png');
    v2.popup = {
      available: true, running: true, readyInfo: { screen: true }, stats: { readyFailures: 0 }, stop() {},
      call: async (payload) => { await sleep(100); writeFileSync(payload.outPath, 'PNG'); return { ok: true, path: payload.outPath, width: 10, height: 10, imageWidth: 10, imageHeight: 10, bounds: { x: 0, y: 0 }, ms: 90 }; },
    };
    const ac = new AbortController();
    const started = Date.now();
    const pending = v2.screenCapture({ outPath: target, monitor: 'all', maxDim: 1000, signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    const result = await pending;
    const elapsed = Date.now() - started;
    assert.equal(result.ok, false);
    assert.match(result.error, /cancelled/);
    assert.ok(elapsed < 90, `abort must win before the slow capture finishes, elapsed=${elapsed}`);
    await sleep(140);
    assert.equal(existsSync(target), false, 'late capture file must be removed');
    await sleep(10);
    assert.equal(unhandled, null);

    // Resident PowerShell path: abort wins promptly and its late output file is removed too.
    const target2 = join(dir, 'screen-abort-resident.png');
    const v3 = new VisionDaemon({ ocrConcurrency: 1 });
    try {
      v3.popup = { available: false, running: false, readyInfo: null, stats: { readyFailures: 0 }, stop() {} };
      v3.screen = {
        available: true, running: true, stats: { readyFailures: 0 }, stop() {},
        call: async (payload) => { await sleep(100); writeFileSync(payload.outPath, 'PNG'); return { ok: true, path: payload.outPath, width: 10, height: 10, imageWidth: 10, imageHeight: 10, bounds: { x: 0, y: 0 }, ms: 90 }; },
      };
      const ac2 = new AbortController();
      const started2 = Date.now();
      const pending2 = v3.screenCapture({ outPath: target2, monitor: 'all', maxDim: 1000, signal: ac2.signal });
      setTimeout(() => ac2.abort(), 30);
      const result2 = await pending2;
      assert.equal(result2.ok, false);
      assert.match(result2.error, /cancelled/);
      assert.ok(Date.now() - started2 < 90, 'resident abort must win before the slow capture finishes');
      await sleep(140);
      assert.equal(existsSync(target2), false, 'late resident capture file must be removed');
    } finally { await v3.dispose(); }
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    await v2.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

await test('window-image: persistent worker still crops and invalid input recovers', async () => {
  const png = makePng(80, 60).toString('base64');
  const cap = { pngBase64: png, width: 80, height: 60, imageWidth: 80, imageHeight: 60 };
  const bad = await windowImage({ ...cap, pngBase64: Buffer.from('not a png').toString('base64') }, { x: 0, y: 0, w: 10, h: 10, relative: false });
  assert.equal(bad, null);
  const ok = await windowImage(cap, { x: 10, y: 10, w: 40, h: 30, relative: false });
  assert.ok(ok && ok.width === 40 && ok.height === 30);
  assert.deepEqual(ok.box, [10, 10, 40, 30]);
});

console.log(`\nPASS review-fixes-vision: ${passed} passed`);
hook.deregister();
