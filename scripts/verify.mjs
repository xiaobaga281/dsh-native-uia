/**
 * Verification gate for the clean self-contained 御屏 (`dsh-native-uia`) architecture:
 *   - Syntax checks for every JS module in `src/`, `kernel/`, `client/`, and `scripts/`
 *   - Zero external `@deepseek-ai/dsh-cua*` imports inside `kernel/`
 *   - Upstream MIT licenses & precompiled native binaries (`dsh-cua-windows.exe`, `wgc.exe`, `ocr.exe`)
 *   - High-risk `beforeDispatch` / `yupingGuard` wiring in embedded kernel
 *   - PowerShell 5.1 pure 7-bit ASCII & AST syntax checks on `worker/*.ps1`
 *   - No external WPF preview HWND residue in `worker/indicator-server.ps1`, while preserving
 *     `ringOn`, `pillOn`, `mistOn`, `WDA_EXCLUDEFROMCAPTURE`, `StartParentWatchdog`, and `Canvas` scroll host
 *   - `client/client.js` contract: only `react` required, registers both `plugins.bundle.config`
 *     (ConfigPanel with 1:1 capsule preview + independent switches) AND `plugins.row.config`
 *     (RecipeNotesPanel for `dsh-native-uia#native-uia`)
 *   - Live loopback `Dashboard` security & `/api/summary` + `/api/action` tests
 *   - Package manifest, `cordis.patch.yml`, `market/index.json`, `LICENSE`, and zero legacy files
 *
 * Run: npm run check
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Dashboard, listenDashboardWithRetry } from '../src/dashboard.js';
import { POLICY } from '../src/guard.js';
import { Store } from '../src/state.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const failures = [];
let passed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    failures.push({ name, error: err?.message ?? String(err) });
    console.error(`  ❌ ${name}: ${err?.message ?? err}`);
  }
}

function walkFiles(dir, ext) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkFiles(full, ext));
    else if (full.endsWith(ext)) out.push(full);
  }
  return out;
}

console.log('=== 御屏 · dsh-native-uia 验收闸门 ===\n');

// 1. Cleanliness: zero legacy files
await check('目录洁净：无旧版 PowerShell UIA worker 与废弃模块残留', () => {
  const banned = [
    'worker/uia-worker.ps1',
    'worker/lib',
    'src/tools',
    'src/app-grants.js',
    'src/preview-stream.js',
    'src/tools-ocr.js',
    'kernel/cua/lib/native-schema.js',
    'kernel/cua/lib/remote-types.js',
    'kernel/cua/lib/typert.host.js',
    'kernel/cua/lib/typert.remote-client.js',
    'kernel/cua/lib/api.js',
    'kernel/cua/lib/protocol.js',
    'kernel/cua/locale',
    'kernel/cua-windows/locale',
    'kernel/zod/v4/mini',
    'kernel/zod/v4/index.js',
    'kernel/zod/v4/classic/index.js',
    'kernel/zod/v4/core/standard-schema.js',
    'screenshots.json',
    '.test-output',
  ];
  const found = banned.filter((p) => existsSync(join(ROOT, p)));
  assert.deepEqual(found, [], `found legacy paths: ${found.join(', ')}`);
});

// 2. JS syntax across src/, kernel/, client/, scripts/
const jsFiles = [
  ...walkFiles(join(ROOT, 'src'), '.js'),
  ...walkFiles(join(ROOT, 'kernel'), '.js'),
  ...walkFiles(join(ROOT, 'client'), '.js'),
  ...walkFiles(join(ROOT, 'scripts'), '.mjs'),
];
await check(`JS/MJS 语法全量校验（${jsFiles.length} 个文件）`, () => {
  assert(jsFiles.length >= 15, `expected >= 15 JS/MJS files, got ${jsFiles.length}`);
  for (const file of jsFiles) {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  }
});

// 3. Embedded official kernel self-containment
await check('内置 kernel/ 零外部 @deepseek-ai/dsh-cua* / zod 寄生依赖，且所有宿主包已声明在 peerDependencies', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const peers = new Set(Object.keys(pkg.peerDependencies ?? {}));
  const allCode = [...walkFiles(join(ROOT, 'src'), '.js'), ...walkFiles(join(ROOT, 'kernel'), '.js')];
  assert(allCode.length >= 10, 'code files missing');
  const badCua = [];
  const undeclared = new Set();
  for (const f of allCode) {
    const src = readFileSync(f, 'utf8');
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    for (const m of codeOnly.matchAll(/\b(?:from|import)\s*['"]([^.'"/][^'"]*)['"]/g)) {
      const spec = m[1];
      if (spec.startsWith('node:')) continue;
      const pkgName = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
      if (/^@deepseek-ai\/dsh-(?:cua|computer-use)/.test(pkgName)) badCua.push(`${relative(ROOT, f)} -> ${pkgName}`);
      if (!peers.has(pkgName)) undeclared.add(pkgName);
    }
  }
  assert.deepEqual(badCua, [], `external dsh-cua imports remain: ${badCua.join(', ')}`);
  assert.deepEqual([...undeclared], [], `bare imports missing from package.json peerDependencies: ${[...undeclared].join(', ')}`);
});

await check('内置 kernel/ 保留四份上游 MIT LICENSE 与核心资源', () => {
  for (const p of [
    'kernel/computer-use/LICENSE',
    'kernel/cua/LICENSE',
    'kernel/cua-windows/LICENSE',
    'kernel/zod/LICENSE',
    'kernel/cua/assets/computer-use.md',
  ]) {
    assert(existsSync(join(ROOT, p)), `missing ${p}`);
  }
});

await check('预编译原生二进制齐全（dsh-cua-windows.exe / wgc.exe / ocr.exe）', () => {
  for (const p of [
    'kernel/cua-windows/native/bin/win-x64/dsh-cua-windows.exe',
    'worker/bin/wgc.exe',
    'worker/bin/ocr.exe',
  ]) {
    const full = join(ROOT, p);
    assert(existsSync(full), `missing binary ${p}`);
    assert(statSync(full).size > 4096, `binary unexpectedly tiny: ${p}`);
  }
});

await check('高危守卫（beforeDispatch/yupingGuard）与稀疏树自动OCR（afterDispatch/yupingEnrich）已接入内核', () => {
  const cuaIdx = readFileSync(join(ROOT, 'kernel/cua/lib/index.js'), 'utf8');
  const winIdx = readFileSync(join(ROOT, 'kernel/cua-windows/lib/index.js'), 'utf8');
  assert(cuaIdx.includes('beforeDispatch'), 'kernel/cua/lib/index.js missing beforeDispatch hook');
  assert(cuaIdx.includes('afterDispatch'), 'kernel/cua/lib/index.js missing afterDispatch hook');
  assert(winIdx.includes('yupingGuard'), 'kernel/cua-windows/lib/index.js missing yupingGuard lookup');
  assert(winIdx.includes('yupingEnrich'), 'kernel/cua-windows/lib/index.js missing yupingEnrich lookup');
});

// 4. PowerShell 5.1 pure ASCII & AST check + no external WPF preview
await check('worker/*.ps1 编码安全（纯 ASCII 或带 UTF-8 BOM）且 PowerShell AST 无语法错误', () => {
  const psFiles = walkFiles(join(ROOT, 'worker'), '.ps1');
  assert(psFiles.length >= 2, 'missing worker/*.ps1');
  for (const f of psFiles) {
    const buf = readFileSync(f);
    const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    if (!hasBom) {
      const raw = buf.toString('utf8');
      for (let i = 0; i < raw.length; i += 1) {
        assert(raw.charCodeAt(i) <= 127, `non-ASCII char without UTF-8 BOM at offset ${i} in ${relative(ROOT, f)}`);
      }
    }
    const psCheck = `$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${f.replace(/'/g, "''")}',[ref]$null,[ref]$e);if($e -and $e.Count -gt 0){$e|%{$_.Message};exit 1}`;
    execFileSync('powershell.exe', ['-NoProfile', '-Command', psCheck], { stdio: 'pipe' });
  }
});

await check('indicator-server.ps1 已彻底移除外部 WPF 小屏与旧光标描边，并保留多屏物理贴边/独立开关/薄云/截屏排除', () => {
  const src = readFileSync(join(ROOT, 'worker/indicator-server.ps1'), 'utf8');
  for (const banned of ['DwmRegisterThumbnail', 'Ensure-PreviewWindow', 'IndPreviewHook', 'Cmd-LivePreview', '$script:PV', 'TeardownPreviewHwnd', 'Start-HaloLoop', 'New-CursorGlowSource', 'Position-Halo']) {
    assert(!src.includes(banned), `stale symbol still present: ${banned}`);
  }
  for (const required of ['ringOn', 'pillOn', 'mistOn', 'SetWindowDisplayAffinity', 'StartParentWatchdog', 'Cmd-EscapePressed', '$scrollHost = New-Object System.Windows.Controls.Canvas', 'MoveWindowPhysical', 'ListMonitors']) {
    assert(src.includes(required), `required indicator feature missing: ${required}`);
  }
});

// 5. Frontend client/client.js checks
await check('client/client.js 仅 require("react")，主面板与组件行面板职责分离（无重复小屏实现）', () => {
  const src = readFileSync(join(ROOT, 'client/client.js'), 'utf8');
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const reqs = [...codeOnly.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
  assert.deepEqual(reqs, ['react'], `unexpected client requires: ${JSON.stringify(reqs)}`);
  assert(src.includes("ctx.slots.inject('plugins.bundle.config'"), 'missing plugins.bundle.config registration');
  assert(src.includes("ctx.slots.inject('plugins.row.config'"), 'missing plugins.row.config registration');
  assert(src.includes('dsh-native-uia#native-uia'), 'missing ROW_KEY for native-uia component');
  assert(src.includes('function RecipeNotesPanel'), 'missing RecipeNotesPanel component');
  assert(!src.includes('function LivePreviewFloat'), 'duplicate LivePreviewFloat must be removed (dsh-app-cast owns preview)');
  assert(!src.includes('/api/preview-frame'), 'stale /api/preview-frame polling left in client.js');
  assert(src.includes('function CapsulePreview'), 'missing 1:1 CapsulePreview');
  assert(src.includes('revoke_grant'), 'missing official cuaAccess grant revocation UI in client.js');
  assert(src.includes('delete_recipe') && src.includes('save_recipe') && src.includes('import_recipes') && src.includes('delete_note') && src.includes('save_note'), 'missing full notes & recipes management UI in client.js');
  assert(src.includes('read_only') && src.includes('custom_guard') && src.includes('resume'), 'missing runtime readOnly/customGuard/resume controls in client.js');
  assert(!src.includes('元素动作投递'), 'stale legacy mode label left in client.js');
  const iLook = src.indexOf("'外观'");
  const iBehave = src.indexOf("'行为'");
  const iStatus = src.indexOf("'运行与能力状态'");
  assert(iLook > 0 && iBehave > iLook && iStatus > iBehave, 'config panel section order drifted');
});

// 6. Manifest, cordis patch, market index, license
await check('package.json / cordis.patch.yml / market/index.json / LICENSE 一致性', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'dsh-native-uia');
  assert.equal(pkg.displayName, '御屏');
  assert.equal(pkg.main, './src/index.js');
  assert.equal(pkg.exports['./client'], './client/client.js');
  for (const entry of ['src', 'kernel', 'worker', 'client']) {
    assert(pkg.files.includes(entry), `package.json files missing "${entry}"`);
  }
  const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8');
  assert(patch.includes('dsh-native-uia'), 'cordis.patch.yml missing plugin entry');
  assert(patch.includes('@deepseek-ai/dsh-cua'), 'cordis.patch.yml missing ui-cua entry');
  assert(patch.includes('@deepseek-ai/dsh-app-cast'), 'cordis.patch.yml missing app-cast entry');
  assert(patch.includes('@deepseek-ai/dsh-cua-animations'), 'cordis.patch.yml missing cua-animations entry');
  // 不得再插入 frame-forwarding 行：宿主 office 组合包已提供同名行，御屏再插一份会变成第二个
  // @deepseek-ai/dsh-frame-forwarding 实例，重复注册 frameForwarding 服务 → 启用失败；
  // 同时 DSH 卸载前按 "id + name 同时相同" 判定"别的配置仍在使用"，会拒绝卸载御屏。
  assert(!/name:\s*['"]?@deepseek-ai\/dsh-frame-forwarding['"]?/.test(patch), 'cordis.patch.yml 不得插入 frame-forwarding 行（宿主已提供，重复插入会导致启用失败且无法卸载）');
  // 传输层只能走"宿主提供 + 御屏运行时兜底"：补丁里不声明，御屏在确认宿主没有时才自己挂一份。
  const indexSrc = readFileSync(join(ROOT, 'src/index.js'), 'utf8');
  assert(indexSrc.includes('ensureFrameForwarding'), 'src/index.js 缺少 frame-forwarding 运行时兜底（宿主没提供时投屏会不可用）');
  assert(indexSrc.includes("'@deepseek-ai/dsh-frame-forwarding'"), 'src/index.js 兜底未引用宿主传输层模块');
  const market = JSON.parse(readFileSync(join(ROOT, 'market/index.json'), 'utf8'));
  assert(Array.isArray(market.plugins) && market.plugins.length > 0, 'invalid market/index.json');
  assert.equal(market.plugins[0].versions?.[0]?.version, pkg.version, `market latest version != package.json version (${pkg.version})`);
  const lic = readFileSync(join(ROOT, 'LICENSE'), 'utf8');
  assert(lic.includes('Third-Party Notice'), 'LICENSE missing third-party kernel MIT attribution');
});

// 7. Live Dashboard loopback security & API contract
await check('Dashboard 回环服务：/api/summary、Origin/令牌校验、外源拦截与状态写入', async () => {
  const store = new Store();
  store.setTarget({ hwnd: 12345, appName: 'Notepad', title: 'demo.txt' });
  store.running = true;
  const allowedOrigin = 'http://127.0.0.1:60086';
  const dash = new Dashboard({
    host: '127.0.0.1',
    port: 0,
    store,
    policy: POLICY,
    allowedOrigins: [allowedOrigin, 'dsh-app://app'],
    token: 'test-token-0123456789abcdef',
    config: () => ({ host: '127.0.0.1', port: 0, readOnly: false, leaseMs: 300000, idleMs: 120000 }),
    summaryExtra: async () => ({ gpuCastAvailable: true, winAnimAvailable: true, appGrants: [] }),
    commands: {
      async action(body) {
        if (body.kind === 'ring') { store.setRing(body.ring); return { ok: true, ring: store.ringOn }; }
        if (body.kind === 'pill') { store.setPill(body.pill); return { ok: true, pill: store.pillOn }; }
        if (body.kind === 'anim') { store.setWinAnim(body.winAnim); return { ok: true, winAnim: store.winAnimOn }; }
        return { ok: false, error: 'unknown' };
      },
    },
  });
  const base = await dash.listen();
  try {
    const sumRes = await fetch(`${base}/api/summary`);
    assert.equal(sumRes.status, 200);
    const sum = await sumRes.json();
    assert.equal(sum.running, true);
    assert.equal(sum.ring, true);
    assert.equal(sum.pill, true);
    assert.equal(sum.livePreview, true);
    assert.equal(sum.winAnim, true);
    assert.equal(sum.gpuCastAvailable, true);
    assert.equal(sum.apiToken, dash.token);

    const allowedRes = await fetch(`${base}/api/summary`, { headers: { origin: allowedOrigin } });
    assert.equal(allowedRes.status, 200);
    assert.equal(allowedRes.headers.get('access-control-allow-origin'), allowedOrigin);
    const desktopRes = await fetch(`${base}/api/summary`, { headers: { origin: 'dsh-app://app' } });
    assert.equal(desktopRes.status, 200, 'DSH Desktop dsh-app://app renderer origin must be allowed');
    assert.equal(desktopRes.headers.get('access-control-allow-origin'), 'dsh-app://app');
    const desktopWrite = await fetch(`${base}/api/action`, {
      method: 'POST',
      headers: { origin: 'dsh-app://app', 'content-type': 'application/json', 'x-dsh-cua': '1', 'x-dsh-cua-token': dash.token },
      body: JSON.stringify({ kind: 'pill', pill: true }),
    });
    assert.equal(desktopWrite.status, 200);

    // Missing CSRF header -> 403
    const noCsrf = await fetch(`${base}/api/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'ring', ring: false }),
    });
    assert.equal(noCsrf.status, 403);

    // Missing/wrong per-launch token -> 403 even with the CSRF marker.
    const noToken = await fetch(`${base}/api/action`, {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/json', 'x-dsh-cua': '1' },
      body: JSON.stringify({ kind: 'ring', ring: false }),
    });
    assert.equal(noToken.status, 403);
    const wrongToken = await fetch(`${base}/api/action`, {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/json', 'x-dsh-cua': '1', 'x-dsh-cua-token': 'wrong-token-0123456789' },
      body: JSON.stringify({ kind: 'ring', ring: false }),
    });
    assert.equal(wrongToken.status, 403);

    // Sandboxed iframe / file page origin: null must never be echoed or accepted.
    const nullOrigin = await fetch(`${base}/api/summary`, { headers: { origin: 'null' } });
    assert.equal(nullOrigin.status, 403);
    assert.equal(nullOrigin.headers.get('access-control-allow-origin'), null);
    const nullAction = await fetch(`${base}/api/action`, {
      method: 'POST',
      headers: { origin: 'null', 'content-type': 'application/json', 'x-dsh-cua': '1', 'x-dsh-cua-token': dash.token },
      body: JSON.stringify({ kind: 'ring', ring: false }),
    });
    assert.equal(nullAction.status, 403);

    // Foreign Origin -> 403
    const badOrigin = await fetch(`${base}/api/summary`, {
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(badOrigin.status, 403);

    // Valid CSRF write -> 200 and mutates store
    const okWrite = await fetch(`${base}/api/action`, {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/json', 'x-dsh-cua': '1', 'x-dsh-cua-token': dash.token },
      body: JSON.stringify({ kind: 'pill', pill: false }),
    });
    assert.equal(okWrite.status, 200);
    assert.equal(store.pillOn, false);
  } finally {
    await dash.close();
  }
});

await check('Dashboard 端口短暂占用后自动重试（DSH 快速重启场景）', async () => {
  const { createServer } = await import('node:http');
  const blocker = createServer((_req, res) => { res.statusCode = 503; res.end('busy'); });
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(0, '127.0.0.1', resolve);
  });
  const port = blocker.address().port;
  const store = new Store();
  const dash = new Dashboard({
    host: '127.0.0.1',
    port,
    store,
    policy: POLICY,
    config: () => ({}),
    summaryExtra: async () => ({}),
    commands: { async action() { return { ok: true }; } },
  });
  const logs = [];
  const pending = listenDashboardWithRetry(dash, {
    retries: 5,
    baseDelayMs: 40,
    maxDelayMs: 100,
    logger: (message, level) => logs.push({ message, level }),
  });
  setTimeout(() => { blocker.close(); }, 60);
  try {
    const ready = await pending;
    assert.equal(ready, true, `retry listener did not recover: ${JSON.stringify(logs)}`);
    assert.equal(dash.url, `http://127.0.0.1:${port}`);
    assert(logs.some((entry) => entry.level === 'warn'), 'port contention should be logged as a warning');
  } finally {
    dash.close();
    await new Promise((resolve) => blocker.close(resolve));
  }
});

// 7b. The vendored rc.2 kernel must not silently load on a different DSH release.
await check('engines.dsh 精确锁定 0.3.0-rc.2，peerDependencies 不使用通配符', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.engines?.dsh, '0.3.0-rc.2', 'engines.dsh must pin the supported DSH release');
  const peers = Object.entries(pkg.peerDependencies ?? {});
  assert(peers.length > 0, 'peerDependencies missing');
  const wildcard = peers.filter(([, range]) => typeof range !== 'string' || range.trim() === '' || range.trim() === '*');
  assert.deepEqual(wildcard, [], `wildcard peer ranges remain: ${wildcard.map(([name]) => name).join(', ')}`);
});

await check('工具面与治理契约：computer_find / computer_wait / 配方回滚 / 自检入口', () => {
  const toolsSrc = readFileSync(join(ROOT, 'src/yuping-tools.js'), 'utf8');
  for (const needle of [
    "name: 'computer_find'",
    "name: 'computer_wait'",
    'authorizeVisionWindow',
    "action === 'rollback'",
    'includeScore: true',
  ]) assert(toolsSrc.includes(needle), `missing capability: ${needle}`);
  const clientSrc = readFileSync(join(ROOT, 'client/client.js'), 'utf8');
  assert(clientSrc.includes('环境自检'), 'missing doctor button in client');
  assert(clientSrc.includes('最近操作审计'), 'missing audit tail section in client');
  const recipesSrc = readFileSync(join(ROOT, 'src/recipes.js'), 'utf8');
  assert(recipesSrc.includes("mode === 'json'") && recipesSrc.includes("mode === 'str'"), 'missing safe template modes');
  assert(recipesSrc.includes('rollback('), 'missing recipe rollback');
});

// 8. System prompt template brace safety (must never emit {{var}} / }} in systemPrompt.section)
await check('systemPrompt 段落不包含未注册双大括号模板变量（避免 unknown prompt variable 报错）', async () => {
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
  let disposeTools;
  try {
    const { registerYupingTools, sanitizeSystemPromptText } = await import(`../src/yuping-tools.js?t=${Date.now()}`);
    const sanitized = sanitizeSystemPromptText('a {{param}} {{{nested}}} b');
    assert(!sanitized.includes('{{') && !sanitized.includes('}}'), `sanitizeSystemPromptText leaked braces: ${sanitized}`);

    const sections = [];
    const mockCtx = {
      tools: { register: () => () => {} },
      systemPrompt: {
        section(sec) {
          sections.push(sec);
          return () => {};
        },
      },
    };
    const stubStore = { step: () => {} };
    const stubVision = {};
    const mockNotes = { promptSummary: () => '- App: try {{secret}} and {{{triple}}}' };
    const mockRecipes = { promptSummary: () => '- "Demo" [App]: uses {{contact}} / {{{raw}}}' };
    disposeTools = registerYupingTools(mockCtx, {
      vision: stubVision,
      store: stubStore,
      notes: mockNotes,
      recipes: mockRecipes,
    });
    const sec = sections.find((s) => s.name === 'computer-use:yuping-enhancements');
    assert(sec, 'missing computer-use:yuping-enhancements prompt section');
    const rendered = sec.text();
    assert(!rendered.includes('{{'), `systemPrompt text still contains "{{": ${rendered}`);
    assert(!rendered.includes('}}'), `systemPrompt text still contains "}}": ${rendered}`);
  } finally {
    try { disposeTools?.(); } catch { }
    hook.deregister();
  }
});

console.log(`\n结果：${passed} 项通过，${failures.length} 项失败`);
if (failures.length > 0) process.exit(1);
