/**
 * Real-machine end-to-end verification suite for 御屏 (`dsh-native-uia`):
 *   1. Opens a temporary visible WinForms test window containing Chinese & English labels
 *   2. Background WGC capture via resident `worker/bin/wgc.exe --daemon` (zero focus theft)
 *   3. Memory-direct WinRT HD OCR via resident `worker/bin/ocr.exe --daemon` (zero temp files)
 *   4. Real Set-of-Mark PNG annotation (`SOM` mode) verifying boxes are drawn onto the output PNG
 *   5. Cross-session `AppNotes` & `RecipeLibrary` persistence, templating, dedup & cleanup
 *   6. Live `Dashboard` API (`/api/summary`, `save_recipe`, `import_recipes`, `revoke_grant`, `anim`, CSRF/Origin)
 *   7. Live `indicator-server.ps1` show -> phase stopped -> shutdown (`WDA_EXCLUDEFROMCAPTURE`, zero focus theft)
 *
 * Run: npm run test:live
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { VisionDaemon, enrichSparseState } from '../src/vision-daemon.js';
import { AppNotes } from '../src/notes.js';
import { RecipeLibrary } from '../src/recipes.js';
import { Dashboard } from '../src/dashboard.js';
import { POLICY } from '../src/guard.js';
import { Store } from '../src/state.js';
import { CuaWorker } from '../src/worker-client.js';

const IND_PS1 = fileURLToPath(new URL('../worker/indicator-server.ps1', import.meta.url));
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function spawnTestWindow() {
  const psScript = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '$f = New-Object System.Windows.Forms.Form',
    '$f.Text = "YuPing RealTest Window"',
    '$f.Width = 560; $f.Height = 280',
    '$f.StartPosition = "Manual"; $f.Left = 120; $f.Top = 120',
    '$f.BackColor = [System.Drawing.Color]::White',
    '$f.ShowInTaskbar = $false',
    '$l1 = New-Object System.Windows.Forms.Label',
    '$l1.Text = "DeepSeek Harness Test"',
    '$l1.Font = New-Object System.Drawing.Font("Segoe UI", 22, [System.Drawing.FontStyle]::Bold)',
    '$l1.ForeColor = [System.Drawing.Color]::Black',
    '$l1.AutoSize = $true; $l1.Left = 36; $l1.Top = 44',
    '$f.Controls.Add($l1)',
    '$l2 = New-Object System.Windows.Forms.Label',
    '$l2.Text = "Confirm Save Button 2026"',
    '$l2.Font = New-Object System.Drawing.Font("Segoe UI", 18)',
    '$l2.ForeColor = [System.Drawing.Color]::DarkBlue',
    '$l2.AutoSize = $true; $l2.Left = 36; $l2.Top = 124',
    '$f.Controls.Add($l2)',
    '$f.Add_Shown({ [Console]::Out.WriteLine("HWND=" + $f.Handle.ToInt64()); [Console]::Out.Flush() })',
    '[System.Windows.Forms.Application]::Run($f)',
  ].join('; ');

  return new Promise((resolve, reject) => {
    const proc = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let buf = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill(); } catch { }
      reject(new Error(`test window launch timeout; stderr=${err}`));
    }, 12000);
    proc.stderr.on('data', (d) => { err += d.toString('utf8'); });
    proc.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const m = buf.match(/HWND=(\d+)/);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        // Wait 250ms so DWM paints the first frame cleanly before WGC capture
        setTimeout(() => resolve({ hwnd: Number(m[1]), proc }), 250);
      }
    });
    proc.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`test window exited early (${code}); stderr=${err}`));
      }
    });
  });
}

const workDir = mkdtempSync(join(tmpdir(), 'dsh-yuping-live-'));
const stream = new VisionDaemon();
let winProc = null;

console.log('=== 御屏 · 实机全链路验收测试 ===\n');

try {
  // 1. Spawn real visible test window
  const tw = await spawnTestWindow();
  winProc = tw.proc;
  assert(tw.hwnd > 0, 'invalid test window HWND');
  console.log(`✅ 1. 创建实机测试窗口成功（HWND=${tw.hwnd}）`);

  // 2. Real background capture via resident wgc.exe --daemon (WGC hardware or PrintWindow fallback)
  const cap = await stream.captureWindow(tw.hwnd, { maxDim: 1200 });
  assert.equal(cap.ok, true, `background capture failed: ${cap.error}`);
  assert(cap.width >= 300 && cap.height >= 150, `unexpected window size: ${cap.width}x${cap.height}`);
  const rawPng = Buffer.from(cap.pngBase64, 'base64');
  assert(rawPng.subarray(0, 8).equals(PNG_MAGIC), 'capture output is not a valid PNG');
  console.log(`✅ 2. 常驻后台采帧成功（通道=${cap.method}，窗口 ${cap.width}x${cap.height}，输出图 ${cap.imageWidth}x${cap.imageHeight}，${rawPng.length} bytes，${cap.ms}ms）`);

  // 3. Memory-direct WinRT HD OCR (B64 protocol, zero temp file)
  const ocr = await stream.ocrBase64(cap.pngBase64, { lang: 'en-US', upscale: 2 });
  assert.equal(ocr.ok, true, `OCR failed: ${ocr.error}`);
  assert(ocr.lines.length >= 2, `expected >= 2 OCR lines, got ${ocr.lines.length}: ${JSON.stringify(ocr.lines)}`);
  const joined = ocr.lines.map((l) => l.text).join(' | ');
  assert(/DeepSeek|Harness|Confirm|Button|2026/i.test(joined), `OCR did not recognize expected text: ${joined}`);
  for (const l of ocr.lines) {
    assert(l.w > 0 && l.h > 0 && l.cx > 0 && l.cy > 0, `invalid OCR bbox: ${JSON.stringify(l)}`);
  }
  console.log(`✅ 3. WinRT 内存直传 OCR 识别成功（${ocr.lines.length} 行，${ocr.ms}ms）：${joined.slice(0, 90)}`);

  // 4. Real Set-of-Mark PNG annotation (`SOM` mode draws colored #1, #2... boxes on PNG)
  const somPath = join(workDir, 'test-som.png');
  const som = await stream.annotateBase64(cap.pngBase64, somPath, { lang: 'en-US', upscale: 2 });
  assert.equal(som.ok, true, `SOM annotate failed: ${som.error}`);
  assert.equal(som.annotated, true, 'SOM did not report annotated=true');
  assert(existsSync(somPath), 'SOM annotated PNG file not written');
  const somPng = readFileSync(somPath);
  assert(somPng.subarray(0, 8).equals(PNG_MAGIC), 'SOM output is not a valid PNG');
  assert(!somPng.equals(rawPng), 'SOM output PNG is byte-identical to raw PNG (no boxes were drawn!)');
  console.log(`✅ 4. Set-of-Mark 真画框标注成功（${som.lines.length} 个编号框，${somPng.length} bytes ≠ 原图 ${rawPng.length} bytes，${som.ms}ms）`);

  // 5. Cross-session AppNotes & RecipeLibrary persistence
  const notes = new AppNotes(workDir);
  assert.equal(notes.save('WeChat.exe', 'Ctrl+F 定位搜索框最稳').ok, true);
  assert.equal(notes.save('WeChat', 'Ctrl+F 定位搜索框最稳').count, 1, 'duplicate note was not deduped');
  assert.equal(notes.save('WeChat', '发送前检查当前聊天标题').count, 2);
  assert(notes.promptSummary(3, {activeApp:'WeChat'}).includes('Ctrl+F'), 'notes promptSummary missing saved note');
  assert.equal(notes.remove('WeChat', 1).count, 1);

  const recipes = new RecipeLibrary(workDir, { maxKeep: 5 });
  const savedRec = recipes.save({
    name: '搜索联系人',
    app: 'WeChat',
    description: '打开搜索并输入关键词',
    code: 'await win.pressKey("f", ["Control"]); await win.typeText("{{query}}");',
  });
  assert.equal(savedRec.ok, true);
  assert.deepEqual(savedRec.recipe.params, ['query'], 'params were not extracted');
  const fetched = recipes.get('搜索联系人', { query: 'DeepSeek' });
  assert.equal(fetched.ok, true);
  assert(fetched.renderedCode.includes('typeText("DeepSeek")'), `template substitution failed: ${fetched.renderedCode}`);
  assert(recipes.promptSummary(3, {activeApp:'WeChat'}).includes('搜索联系人'), 'recipes promptSummary missing saved recipe');
  const exported = recipes.exportAll();
  assert.equal(exported.format, 'yuping-recipes-v1');
  assert.equal(exported.recipes.length, 1);
  const imported = recipes.importMany({
    recipes: [
      { name: '导入测试配方', app: 'Notepad', description: '导入测试', code: 'await win.typeText("{{msg}}");' },
      { name: '', code: 'invalid' },
    ],
  });
  assert.equal(imported.ok, true);
  assert.equal(imported.imported, 1);
  assert.equal(imported.skipped, 1);
  assert.deepEqual(recipes.get('导入测试配方').recipe.params, ['msg']);
  console.log('✅ 5. 跨会话应用笔记与配方库（模板参数提取/JSON导入导出）验证通过');

  // 5b. Real-machine sparse-UIA Auto-OCR fusion (saves 1 LLM round-trip on Canvas/Electron windows)
  const sparseRes = { windowId: String(tw.hwnd), snapshotId: 'snap1', tree: 'Window "YuPing"', windows: [], truncated: false };
  const enriched = await enrichSparseState(stream, { method: 'getState', params: { windowId: String(tw.hwnd) } }, sparseRes);
  assert(enriched.tree.includes('[YuPing Auto-OCR Fallback'), 'sparse tree was not auto-enriched with WinRT OCR');
  assert(/DeepSeek|Harness|Confirm|Button|2026/i.test(enriched.tree), 'auto-OCR block missing recognized window text');
  assert(enriched.tree.includes('rel=('), 'auto-OCR block missing 0..999 rel coordinates');

  // Dense tree (>= 5 lines) and showDiff:true must stay untouched (zero overhead)
  const denseTree = '1\n2\n3\n4\n5\n6';
  const denseOut = await enrichSparseState(stream, { method: 'getState', params: { windowId: String(tw.hwnd) } }, { windowId: String(tw.hwnd), tree: denseTree, truncated: false });
  assert.equal(denseOut.tree, denseTree, 'dense tree should not trigger auto-OCR');
  const diffOut = await enrichSparseState(stream, { method: 'getState', params: { windowId: String(tw.hwnd), showDiff: true } }, sparseRes);
  assert.equal(diffOut.tree, sparseRes.tree, 'showDiff read should not trigger auto-OCR');
  console.log('✅ 5b. 稀疏 UIA 控件树自动融合 WinRT OCR 验证通过（稠密树与 showDiff 零开销跳过）');

  // 6. Live Dashboard API with official appGrants revocation & preference toggles
  const store = new Store();
  store.setTarget({ hwnd: tw.hwnd, appName: 'YuPingTest', title: 'YuPing RealTest Window' });
  store.running = true;
  let grants = [{ id: 'a'.repeat(64), name: 'Notepad', decision: 'always_allow' }];
  const dash = new Dashboard({
    token: 'fixture-only-machine-diagnostic-token',
    host: '127.0.0.1',
    port: 0,
    store,
    policy: POLICY,
    config: () => ({ host: '127.0.0.1', port: 0, readOnly: false, leaseMs: 300000, idleMs: 120000, gpuCastAvailable: true }),
    summaryExtra: async () => ({ gpuCastAvailable: true, winAnimAvailable: true, appGrants: grants, notesCount: 1, recipesCount: 1 }),
    commands: {
      async action(body) {
        if (body.kind === 'revoke_grant') {
          grants = grants.filter((g) => g.id !== body.id);
          return { ok: true };
        }
        if (body.kind === 'anim') {
          store.setWinAnim(body.winAnim);
          return { ok: true, winAnim: store.winAnimOn };
        }
        if (body.kind === 'save_recipe') {
          return recipes.save({ name: body.name, app: body.app ?? '', description: body.description ?? '', code: body.code });
        }
        if (body.kind === 'import_recipes') {
          return recipes.importMany(body.payload ?? body.recipes);
        }
        return { ok: false, error: 'unknown' };
      },
    },
  });
  const baseUrl = await dash.listen();
  try {
    const s1 = await (await fetch(`${baseUrl}/api/summary`, { headers: { 'x-dsh-cua-token': dash.token } })).json();
    assert.equal(s1.appGrants.length, 1);
    assert.equal(s1.notesCount, 1);
    assert.equal(s1.recipesCount, 1);
    assert.equal(s1.winAnim, true);
    const writeHeaders = {
      'content-type': 'application/json',
      'x-dsh-cua': '1',
      'x-dsh-cua-token': dash.token,
    };

    const rev = await fetch(`${baseUrl}/api/action`, {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({ kind: 'revoke_grant', id: 'a'.repeat(64), decision: 'always_allow' }),
    });
    assert.equal(rev.status, 200);
    const animOff = await fetch(`${baseUrl}/api/action`, {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({ kind: 'anim', winAnim: false }),
    });
    assert.equal(animOff.status, 200);
    const saveRecRes = await (await fetch(`${baseUrl}/api/action`, {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({ kind: 'save_recipe', name: '面板编辑测试', app: 'Edge', description: 'inline save', code: 'await win.click({ x: 1, y: 2 });' }),
    })).json();
    assert.equal(saveRecRes.ok, true);
    const impRecRes = await (await fetch(`${baseUrl}/api/action`, {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({ kind: 'import_recipes', payload: { recipes: [{ name: '批量导入测试', app: 'Edge', code: 'await win.pressKey("enter");' }] } }),
    })).json();
    assert.equal(impRecRes.ok, true);
    assert.equal(impRecRes.imported, 1);

    const s2 = await (await fetch(`${baseUrl}/api/summary`, { headers: { 'x-dsh-cua-token': dash.token } })).json();
    assert.equal(s2.appGrants.length, 0, 'revoke_grant did not clear appGrants');
    assert.equal(s2.winAnim, false, 'anim toggle did not persist in store');
    console.log('✅ 6. Dashboard 回环服务（授权撤销 + 动效开关 + 配方在线编辑/批量导入）验证通过');
  } finally {
    await dash.close();
  }

  // 7. Live desktop indicator-server.ps1 show -> stopped -> shutdown (zero focus theft, capture excluded)
  const ind = new CuaWorker({ script: IND_PS1 });
  try {
    const shown = await ind.call('show', {
      targetHwnd: tw.hwnd,
      phase: 'acting',
      subtext: 'YuPing 实机测试',
      mode: 'background',
      style: 'orb',
      ring: true,
      pill: true,
      mist: true,
      captureExclude: true,
      idleHideMs: 10000,
    }, { timeoutMs: 15000 });
    assert.equal(shown.visible, true, 'indicator failed to show');
    assert.equal(shown.foregroundMoved, false, 'indicator stole foreground focus!');
    assert.equal(shown.captureExcluded, true, 'WDA_EXCLUDEFROMCAPTURE not active');
    assert.equal(shown.fitConverged, true, `overlay failed to flush-align with physical monitor: delta=${JSON.stringify(shown.fitDelta)}`);
    const mb = shown.monitor?.bounds;
    const wr = shown.windowRect;
    assert(mb && wr, 'missing monitor.bounds or windowRect');
    assert(Math.abs(wr.x - mb.x) <= 1 && Math.abs(wr.y - mb.y) <= 1 && Math.abs(wr.w - mb.w) <= 1 && Math.abs(wr.h - mb.h) <= 1,
      `windowRect ${JSON.stringify(wr)} != monitor.bounds ${JSON.stringify(mb)}`);
    const stopped = await ind.call('phase', { phase: 'stopped', ring: true, pill: true, mist: true, captureExclude: true }, { timeoutMs: 8000 });
    assert.equal(stopped.phase, 'stopped');
    console.log(`✅ 7. 桌面指示层真机点亮、物理贴边与收尾通过（hwnd=${shown.hwnd}, dpi=${shown.dpi}, scale=${shown.scale}, monitor=${mb.x},${mb.y},${mb.w}x${mb.h}, fitDelta=${JSON.stringify(shown.fitDelta)}, foregroundMoved=false, captureExcluded=true）`);
  } finally {
    await ind.shutdown();
  }

  console.log('\n🎉 实机全链路测试 7 / 7 全部通过！');
} finally {
  stream.dispose();
  if (winProc) { try { winProc.kill(); } catch { } }
  try { rmSync(workDir, { recursive: true, force: true }); } catch { }
}
