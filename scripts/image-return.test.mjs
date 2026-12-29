// Functional checks for multimodal image return (projectContent + attachment store).
// Stubs only @deepseek-ai/dsh-tools so the module imports without a running DSH profile.
import { registerHooks } from 'node:module';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

registerHooks({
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

const { registerYupingTools } = await import('./tool-catalog-fixture.mjs');
const { createImageReturn } = await import('../src/image-return.js');

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log(`  ✅ ${name}`); } catch (e) { failures += 1; console.error(`  ❌ ${name}: ${e.message}`); }
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const cap = { ok: true, method: 'wgc', width: 800, height: 600, imageWidth: 800, imageHeight: 600, pngBase64: PNG.toString('base64'), ms: 2 };
const ocrOk = { ok: true, lang: 'auto', lines: [{ text: 'Hello', x: 10, y: 10, w: 60, h: 20, cx: 40, cy: 20 }], ms: 3 };

function makeCtx({ images = true, store } = {}) {
  const defs = {};
  let saved = [];
  let lookups = 0;
  const attachments = store ?? {
    imageLimits: { mediaTypes: ['image/png'], maxImageBytes: 4 * 1024 * 1024, maxImageDimension: 4096, maxImagePixels: 16 * 1024 * 1024 },
    saveImage: async (input) => {
      saved.push(input);
      return { attachmentId: `att-${saved.length}`, mediaType: 'image/png', bytes: input.data.byteLength, width: 800, height: 600, name: input.name };
    },
  };
  const ident={id:'app',name:'Notepad'}, binding=Symbol(), signal=new AbortController().signal;
  const allow=(sid,h,w)=>sid==='s1' && h==='h' && w==='42';
  const grant={authorizeWindowRead:async(...a)=>allow(...a)?ident:undefined,authorizeObservationBinding:async(...a)=>allow(...a)?{identity:ident,binding,signal,current:()=>!signal.aborted}:undefined};
  const ctx = {
    get: (name) => {
      if (name === 'cuaAccess') return grant;
      if (name === 'attachments' && images) return attachments;
      if (name === 'llm' && images) {
        return { resolveModelInfo: async (provider, model) => {
          lookups++;
          return { inputModalities: model.includes('vision') ? ['text', 'image'] : ['text'] };
        } };
      }
      return undefined;
    },
    tools: { register: (def) => { defs[def.name] = def; return () => {}; } },
  };
  const dataDir = mkdtempSync(join(tmpdir(), 'yuping-image-return-'));
  const vision = {
    frameVersion:()=>'0:0',
    captureWindow: async () => ({ ...cap }),
    ocrBase64: async () => ({ ...ocrOk }),
    captureAndOcr: async () => ({ ok: true, cap, ocr: ocrOk, cached: false }),
    annotateBase64: async (_png, outPath) => {
      writeFileSync(outPath, PNG);
      return { ...ocrOk, annotated: true };
    },
    screenCapture: async ({ outPath }) => {
      writeFileSync(outPath, PNG);
      return { ok: true, path: outPath, monitor: 'all', width: 1920, height: 1080, imageWidth: 1280, imageHeight: 720, bounds: { x: 0, y: 0 }, ms: 5 };
    },
  };
  const dispose = registerYupingTools(ctx, { vision, store: { step: () => {} }, dataDir });
  return { defs, ctx, dispose, dataDir, saved: () => saved, lookups: () => lookups };
}

const exec = (callId = 'call-1', provider = 'p', model = 'vision-1') => ({
  callId,
  agent: { id: 's1', options: { provider, model }, session: { requestHeader: () => ({ config: { provider, model } }) } },
});

// 1) annotate: model supports images -> text unchanged + image block appended.
{
  const env = makeCtx();
  try {
    const execution = exec('call-annotate');
    const text = await env.defs.computer_annotate.execute({ appHandle: 'h', windowId: '42' }, execution);
    assert(text.includes('Set-of-Mark'), 'text must still describe the annotated capture');
    assert(text.includes('已附标注图'), 'text should tell the model the image is attached');
    assert.equal(env.lookups(), 1);
    const blocks = env.defs.computer_annotate.projectContent(execution, { isError: false, content: [{ type: 'text', text }] });
    assert(Array.isArray(blocks) && blocks.length === 2, 'expected text + image blocks');
    assert.equal(blocks[0].type, 'text');
    assert.equal(blocks[1].type, 'image');
    assert(blocks[1].attachment && String(blocks[1].attachment.attachmentId).startsWith('att-'), 'image block must reference saved attachment');
    assert(env.saved().length === 1, 'exactly one image must be saved');
    // Second projection for same execution must not attach twice.
    const again = env.defs.computer_screen.projectContent(execution, { isError: false, content: [{ type: 'text', text: 'x' }] });
    assert.equal(again, undefined, 'an image must not leak into a later projection');
  } finally { env.dispose(); rmSync(env.dataDir, { recursive: true, force: true }); }
}

// 2) text-only model -> no image saved, no image block, text has no image note.
{
  const env = makeCtx();
  try {
    const execution = exec('call-text-only', 'p', 'text-model');
    const text = await env.defs.computer_annotate.execute({ appHandle: 'h', windowId: '42' }, execution);
    assert(!text.includes('已附标注图'), 'text-only model must not get the image note');
    assert(!text.includes('已附'), 'no attachment hint for text-only model');
    assert.equal(env.saved().length, 0, 'text-only model must not save an image');
    assert.equal(env.defs.computer_annotate.projectContent(execution, { isError: false, content: [{ type: 'text', text }] }), undefined);
  } finally { env.dispose(); rmSync(env.dataDir, { recursive: true, force: true }); }
}

// 3) saveImage failure -> capture still succeeds, text is intact, no throw.
{
  const env = makeCtx({ store: { imageLimits: { mediaTypes: ['image/png'] }, saveImage: async () => { throw new Error('disk full'); } } });
  try {
    const execution = exec('call-fail');
    const text = await env.defs.computer_annotate.execute({ appHandle: 'h', windowId: '42' }, execution);
    assert(text.includes('Set-of-Mark'), 'tool must still return its normal text when saveImage fails');
    assert(!text.includes('已附标注图'), 'failed save must not claim an attached image');
    assert.equal(env.defs.computer_annotate.projectContent(execution, { isError: false, content: [{ type: 'text', text }] }), undefined);
  } finally { env.dispose(); rmSync(env.dataDir, { recursive: true, force: true }); }
}

// 4) host without attachments/llm -> identical legacy behavior.
{
  const env = makeCtx({ images: false });
  try {
    const execution = exec('call-no-services');
    const text = await env.defs.computer_annotate.execute({ appHandle: 'h', windowId: '42' }, execution);
    assert(text.includes('Set-of-Mark'), 'no-services host must still capture');
    assert(!text.includes('已附标注图'), 'no-services host must not claim an image');
    assert.equal(env.defs.computer_annotate.projectContent(execution, { isError: false, content: [{ type: 'text', text }] }), undefined);
  } finally { env.dispose(); rmSync(env.dataDir, { recursive: true, force: true }); }
}

// 5) computer_screen: image attached for image-capable model when file exists.
{
  const env = makeCtx();
  try {
    const execution = exec('call-screen');
    const text = await env.defs.computer_screen.execute({ includeImage: true }, execution);
    assert(text.includes('整屏截图') && text.includes('已附整屏图像'), 'screen text must mention attached image');
    const blocks = env.defs.computer_screen.projectContent(execution, { isError: false, content: [{ type: 'text', text }] });
    assert(blocks && blocks.length === 2 && blocks[1].type === 'image', 'screen must append an image block');
  } finally { env.dispose(); rmSync(env.dataDir, { recursive: true, force: true }); }
}

// 6) computer_parse: default no image; includeImage:true attaches for image-capable model.
{
  const env = makeCtx();
  try {
    assert.equal(env.defs.computer_parse.parameters.includeImage?.type, 'boolean', 'computer_parse must declare includeImage');
    const plain = exec('call-parse-plain');
    const t1 = await env.defs.computer_parse.execute({ appHandle: 'h', windowId: '42' }, plain);
    assert.equal(env.saved().length, 0, 'default computer_parse must not save an image');
    assert.equal(env.defs.computer_parse.projectContent(plain, { isError: false, content: [{ type: 'text', text: t1 }] }), undefined);
    const withImg = exec('call-parse-image');
    const t2 = await env.defs.computer_parse.execute({ appHandle: 'h', windowId: '42', includeImage: true }, withImg);
    assert.equal(env.saved().length, 1, 'includeImage:true must save one image');
    assert(t2.includes('本次结果附带窗口截图'), 'includeImage:true must mention the image');
    const blocks = env.defs.computer_parse.projectContent(withImg, { isError: false, content: [{ type: 'text', text: t2 }] });
    assert(blocks && blocks.length === 2 && blocks[1].type === 'image', 'includeImage:true must append image block');
    // Text-only model with includeImage:true -> no image, no note.
    const notVision = exec('call-parse-text-only', 'p', 'text-model');
    const t3 = await env.defs.computer_parse.execute({ appHandle: 'h', windowId: '42', includeImage: true }, notVision);
    assert.equal(env.saved().length, 1, 'text-only model must not add another attachment');
    assert(!t3.includes('本次结果附带窗口截图'), 'text-only model must not get the image note');
  } finally { env.dispose(); rmSync(env.dataDir, { recursive: true, force: true }); }
}

// 7) Only the original execution may consume its image, even on same-agent ID reuse.
{
  const ctx = { get: (n) => n === 'llm' ? { resolveModelInfo: async () => ({ inputModalities: ['image'] }) } : n === 'attachments' ? { imageLimits: { mediaTypes: ['image/png'] }, saveImage: async (i) => ({ attachmentId: 'A1', mediaType: 'image/png', bytes: i.data.byteLength }) } : undefined };
  const ir = createImageReturn(ctx);
  const execution = { callId: 'c-1', agent: { options: { provider: 'p', model: 'vision' } } };
  const ok = await ir.attachBase64(execution, PNG.toString('base64'), { width: 1, height: 1 });
  assert.equal(ok, true, 'attachBase64 must succeed with image-capable route');
  assert.equal(ir.project({...execution}, {content:[]}),undefined);
  const first = ir.project(execution, { isError: false, content: [{ type: 'text', text: 't' }] });
  assert(first && first.length === 2 && first[1].type === 'image');
  const second = ir.project(execution, { isError: false, content: [{ type: 'text', text: 't' }] });
  assert.equal(second, undefined, 'pending image must be consumed exactly once');
  // Error result must not receive an image and must clear pending state.
  const failedExec = { callId: 'c-2', agent: execution.agent };
  await ir.attachBase64(failedExec, PNG.toString('base64'));
  assert.equal(ir.project(failedExec, { isError: true, content: [] }), undefined);
  assert.equal(ir.project(failedExec, { isError: false, content: [] }), undefined);
  const deadline=new AbortController();
  const publish=await ir.attachBase64(execution,PNG.toString('base64'),{signal:deadline.signal,deferPublish:true});
  deadline.abort();
  assert.equal(publish(),false);
  assert.equal(ir.project(execution,{content:[]}),undefined);
}

// 8) oversized image is refused before saveImage, and tool text stays normal.
{
  const env = makeCtx({ store: { imageLimits: { mediaTypes: ['image/png'], maxImageBytes: 4 }, saveImage: async () => { throw new Error('should not be called'); } } });
  try {
    const execution = exec('call-too-big');
    const text = await env.defs.computer_annotate.execute({ appHandle: 'h', windowId: '42' }, execution);
    assert(text.includes('Set-of-Mark'), 'text must still succeed for oversized image');
    assert(!text.includes('已附标注图'), 'oversized image must not be claimed as attached');
  } finally { env.dispose(); rmSync(env.dataDir, { recursive: true, force: true }); }
}

if (failures > 0) {
  console.error(`\n❌ ${failures} image-return checks failed`);
  process.exit(1);
}
console.log('\n🎉 image-return checks passed');
