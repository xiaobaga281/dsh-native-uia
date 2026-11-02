#!/usr/bin/env node
/**
 * Static gates for the plugin. Every list is read from the artifacts under test,
 * never copied into this file, and a check that cannot run reports SKIP — which
 * is not a pass.
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { classify, classifyLaunch, classifyClose } from '../src/guard.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const UI_ROOT = ROOT; // one package, multiple components: the panel lives inside the core package now
const results = [];
let failed = 0;

function gate(name, run) {
  let verdict;
  let detail = '';
  try {
    const outcome = run();
    if (outcome === 'SKIP') {
      verdict = 'SKIP';
      detail = 'precondition absent';
    } else {
      verdict = 'PASS';
      detail = typeof outcome === 'string' ? outcome : '';
    }
  } catch (error) {
    verdict = 'FAIL';
    detail = String(error?.message ?? error).split('\n')[0];
    failed++;
  }
  results.push({ name, verdict, detail });
  console.log(`[${verdict}] ${name}${detail ? ` — ${detail}` : ''}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const sourceFiles = readdirSync(join(ROOT, 'src')).filter((f) => f.endsWith('.js')).map((f) => join('src', f));

gate('every source file parses', () => {
  assert(sourceFiles.length >= 5, `only ${sourceFiles.length} files under src/`);
  const bad = [];
  for (const file of sourceFiles) {
    try {
      execFileSync(process.execPath, ['--check', file], { cwd: ROOT, stdio: 'inherit' });
    } catch (error) {
      bad.push(`${file}: ${String(error.stderr ?? error.message).split('\n')[0]}`);
    }
  }
  assert(bad.length === 0, bad.join(' | '));
  return `${sourceFiles.length} files`;
});

gate('client bundle parses and speaks the module-loader protocol', () => {
  const file = join(UI_ROOT, 'client', 'client.js');
  assert(existsSync(file), 'the panel package has no client/client.js');
  const body = readFileSync(file, 'utf8');
  new Function('window', 'require', body);
  assert(body.includes('window.__ModuleLoader__.load'), 'no __ModuleLoader__.load call');
  assert(/exports\.apply\s*=/.test(body), 'does not export apply');
  assert(/exports\.inject\s*=/.test(body), 'does not export inject');
  assert(body.includes("require('react") || body.includes('require("react'), 'does not require react');
  return 'parses; exports apply+inject';
});

gate('the client bundle requires only declared modules and matches the server port', () => {
  const client = readFileSync(join(UI_ROOT, 'client', 'client.js'), 'utf8');
  const index = readFileSync(join(ROOT, 'src', 'index.js'), 'utf8');
  const uiManifest = JSON.parse(readFileSync(join(UI_ROOT, 'package.json'), 'utf8'));
  /* A plugin client that requires something outside the client module table aborts
     the whole web boot with "import failed: client-modules: require(...) missed the
     module table" — measured, not theoretical. Only react plus the packages declared
     in dsh.client.inject may be required. */
  const allowed = new Set(['react', 'react/jsx-runtime', ...(uiManifest.dsh?.client?.inject ?? [])]);
  // Strip comments first: matching inside prose turns a warning about `require("zod")`
  // into a false positive that looks like a caught regression.
  const code = client.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const required = [...new Set([...code.matchAll(/require\((['"])([^'"]+)\1\)/g)].map((m) => m[2]))];
  const unknown = required.filter((spec) => !allowed.has(spec));
  assert(unknown.length === 0, `the client requires ${unknown.join(', ')}, which is not in the declared module table: this blocks app startup`);
  const clientPort = client.match(/127\.0\.0\.1:(\d+)/)?.[1];
  const serverPort = index.match(/dashboardPort\s*\?\?\s*(\d+)/)?.[1];
  assert(clientPort !== undefined && serverPort !== undefined, 'the panel port or the server default is missing');
  assert(clientPort === serverPort, `client :${clientPort} but server binds :${serverPort}`);
  assert(!/require\(['"]zod/.test(code), 'the client requires zod again: zod is bundled into generated host artifacts, not available to plugins');
  return `requires [${required.join(', ')}], port :${clientPort}`;
});

gate('control page exists and serves the contract it is written against', () => {
  const file = join(ROOT, 'web', 'control.html');
  assert(existsSync(file), 'web/control.html is absent');
  const html = readFileSync(file, 'utf8');
  const missing = ['/api/state', '/api/action', '/api/stream', '/api/screenshot'].filter((e) => !html.includes(e));
  assert(missing.length === 0, `page never calls ${missing.join(' ')}`);
  const server = readFileSync(join(ROOT, 'src', 'dashboard.js'), 'utf8');
  const serverPaths = [...server.matchAll(/url\.pathname === '([^']+)'/g)].map((m) => m[1]);
  const orphan = ['/api/state', '/api/action', '/api/stream', '/api/screenshot'].filter((e) => !serverPaths.includes(e));
  assert(orphan.length === 0, `page calls endpoints the server never registers: ${orphan.join(' ')}`);
  return `4 endpoints on both sides`;
});

gate('guard denies every category the user asked to block (MUST FIRE)', () => {
  const mustDeny = [
    { action: 'invoke', descriptor: { name: 'Shut down', controlType: 'Button' } },
    { action: 'invoke', descriptor: { name: 'Restart', controlType: 'MenuItem' } },
    { action: 'invoke', descriptor: { name: 'Sign out of Windows', controlType: 'MenuItem' } },
    { action: 'invoke', descriptor: { name: '关机', controlType: 'Button' } },
    { action: 'invoke', descriptor: { name: '注销', controlType: 'MenuItem' } },
    { action: 'invoke', descriptor: { name: 'Exit', controlType: 'MenuItem' } },
    { action: 'invoke', descriptor: { name: '退出程序', controlType: 'MenuItem' } },
    { action: 'invoke', descriptor: { name: 'Delete', controlType: 'Button', className: 'Button' } },
    { action: 'invoke', descriptor: { name: '永久删除', controlType: 'MenuItem' } },
    { action: 'invoke', descriptor: { name: 'Empty Recycle Bin', controlType: 'MenuItem' } },
    { action: 'toggle', descriptor: { name: 'Delete all history', controlType: 'Button' } },
    { action: 'close_window', descriptor: { name: 'Settings', ownedByPlugin: false } },
    { action: 'launch', descriptor: {}, extra: 'shutdown.exe' },
    // The window-close affordance: invoking it ends the application exactly like Alt+F4, and it
    // used to be allowed because the pattern only knew the words "退出程序"/"关闭程序".
    { action: 'invoke', descriptor: { name: '关闭', controlType: 'Button' } },
    { action: 'invoke', descriptor: { name: 'Close', controlType: 'Button' } },
    { action: 'invoke', descriptor: { name: '✕', controlType: 'Button' } },
    { action: 'invoke', descriptor: { name: '×', controlType: 'Button' } },
  ];
  const leaks = [];
  for (const item of mustDeny) {
    const outcome = item.extra !== undefined ? classifyLaunch(item.extra)
      : item.action === 'close_window' ? classifyClose({ ...item.descriptor })
      : classify(item);
    if (outcome.verdict !== 'deny') leaks.push(`${item.extra ?? item.descriptor.name}/${item.action}`);
  }
  assert(leaks.length === 0, `policy leaked: ${leaks.join(' | ')}`);
  // A boundary that refuses normal work is not usable, so pin the near-misses that must stay
  // allowed: dismissing a dialog and closing a message box are ordinary steps.
  const mustAllow = ['确定', '取消', '保存', '最小化', '最大化', '关闭对话框', 'Close dialog', 'OK'];
  const overblocked = mustAllow.filter((name) => classify({ action: 'invoke', descriptor: { name, controlType: 'Button' } }).verdict !== 'allow');
  assert(overblocked.length === 0, `policy now blocks ordinary controls: ${overblocked.join(' | ')}`);
  return `${mustDeny.length} refusals fired, ${mustAllow.length} ordinary controls still allowed`;
});

gate('guard allows benign work (MUST NOT FIRE)', () => {
  const mustAllow = [
    { action: 'set_value', descriptor: { name: 'File name', controlType: 'Edit' } },
    { action: 'invoke', descriptor: { name: 'OK', controlType: 'Button' } },
    { action: 'invoke', descriptor: { name: 'Cancel', controlType: 'Button' } },
    { action: 'invoke', descriptor: { name: 'Submit', controlType: 'Button' } },
    { action: 'invoke', descriptor: { name: 'Save', controlType: 'Button' } },
    { action: 'invoke', descriptor: { name: 'Copy', controlType: 'MenuItem' } },
    { action: 'invoke', descriptor: { name: 'Forward', controlType: 'Button' } },
    { action: 'scroll_down', descriptor: { name: 'Document', controlType: 'Document' } },
    { action: 'expand', descriptor: { name: 'More options', controlType: 'Button' } },
    { action: 'invoke', descriptor: { name: 'Recalculate', controlType: 'Button' } },
    { action: 'close_window', descriptor: { name: 'Untitled - Notepad', ownedByPlugin: true } },
    { action: 'launch', descriptor: {}, extra: 'notepad.exe' },
    { action: 'launch', descriptor: {}, extra: 'calc' },
  ];
  const stuck = [];
  for (const item of mustAllow) {
    const outcome = item.extra !== undefined ? classifyLaunch(item.extra)
      : item.action === 'close_window' ? classifyClose({ ...item.descriptor })
      : classify(item);
    if (outcome.verdict !== 'allow') stuck.push(`${item.extra ?? item.descriptor.name}/${item.action}: ${outcome.refusal}`);
  }
  assert(stuck.length === 0, `policy over-fired and would break ordinary work: ${stuck.join(' | ')}`);
  return `${mustAllow.length} benign actions all allowed`;
});

gate('the kill latch gates input, and every gated command is recognised as input', () => {
  const client = readFileSync(join(ROOT, 'src', 'worker-client.js'), 'utf8');
  const index = readFileSync(join(ROOT, 'src', 'index.js'), 'utf8');
  const declared = client.match(/ACTION_COMMANDS = new Set\(\[([^\]]+)\]/)?.[1];
  assert(declared !== undefined, 'ACTION_COMMANDS set not found');
  const set = [...declared.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert(set.includes('act') && set.includes('commit_batch') && set.includes('launch'), `set is missing an input command: ${set.join(',')}`);
  assert(index.includes('halt:') && /this\.halt\?\.\(\)|this\.halt\(\)/.test(client), 'the halt callback is not wired end to end');
  return `gated commands: ${set.join(', ')}`;
});

gate('an SSE fan-out frame cannot break the broadcast loop', () => {
  // Measured: Node's http layer absorbs a write to a destroyed socket (no uncaughtException; the
  // req 'close' handler removes the client anyway). This gate locks the cheap defense-in-depth —
  // per-frame try + immediate drop — so a future change that throws synchronously inside the
  // fan-out (this runs inside a store event, outside #handle's try) cannot take the loop down.
  const dash = readFileSync(join(ROOT, 'src', 'dashboard.js'), 'utf8');
  const body = dash.match(/#broadcast\(event, payload\) \{([\s\S]*?)\n  \}/)?.[1];
  assert(body !== undefined, '#broadcast is missing');
  assert(/try\s*\{[\s\S]*?res\.write\(frame\)/.test(body), 'the SSE frame write is not guarded');
  assert(/clients\.delete/.test(body), 'a failing client is not dropped from the broadcast set');
  const stream = dash.match(/\/api\/stream'\) \{([\s\S]*?)\n      \}/)?.[1];
  assert(stream !== undefined && /req\.on\('close'/.test(stream), 'the SSE endpoint does not clean clients up on close');
  return 'per-frame try, dead clients dropped, cleanup on close';
});

gate('hard refusals are not approvable from the control page', () => {
  const index = readFileSync(join(ROOT, 'src', 'index.js'), 'utf8');
  const approve = index.match(/if \(kind === 'approve'\) \{\s*return \{ ok: false/);
  assert(approve !== null, 'the approve action does not refuse: a policy denial would become clickable');
  return 'approve returns ok:false';
});

gate('the tool set the model sees matches what the plugin registers', () => {
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  const names = [...tools.matchAll(/name: '(computer_[a-z_]+)'/g)].map((m) => m[1]);
  assert(names.length >= 6, `only ${names.length} computer_* tools registered`);
  assert(new Set(names).size === names.length, 'duplicate tool name');
  assert(names.includes('computer_run') && names.includes('computer_snapshot'), 'the batch or tree channel is missing');
  return names.join(', ');
});

gate('screenshots never bypass the host image-route gate', () => {
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  assert(!/saveImage|attachments/.test(tools), 'tools.js attaches images itself; the host gate would be bypassed');
  assert(/read_image/.test(tools), 'the capture tool must point at read_image for image-capable routes');
  return 'capture returns a path; read_image stays the gate';
});

gate('every tool renders with the two-argument contract', () => {
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  const declared = [...tools.matchAll(/name: '(computer_[a-z_]+)'/g)].length;
  // Two spellings of the same contract are both in use: `(_args, value)` and the short `(_a, v)`.
  // What matters is that the renderer takes (args, value) rather than the 1-argument helper.
  const long = [...tools.matchAll(/render: \(_args, value\) => text\(value\)/g)].length;
  const short = [...tools.matchAll(/render: \(_a, v\) => text\(v\)/g)].length;
  const correct = long + short;
  const shorthand = [...tools.matchAll(/render: text[,}]/g)].length;
  assert(shorthand === 0, `${shorthand} tool(s) bind render to the 1-argument helper: the host calls render(args, value), so the model would receive the arguments object`);
  assert(correct === declared, `${declared} tools declared but ${correct} renderers match the (args, value) contract (${long} long + ${short} short)`);
  return `${declared} renderers (${long} long-form, ${short} short-form)`;
});

gate('close authority is scoped to the window, not the process', () => {
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  assert(!/launched\.has\(/.test(tools), 'tools.js still keys close authority on a pid set: a single-process store app would let the model close unrelated user windows');
  assert(/owned\.get\(`\$\{worker\.epoch\}:\$\{args\.windowId\}`\)/.test(tools), 'the close check does not bind windowId to the worker epoch');
  assert(/owned\.set\(`\$\{worker\.epoch\}:\$\{result\.windowId\}`/.test(tools), 'launch does not claim a per-epoch window identity');
  assert(/matchedBy === 'new-window'/.test(tools), 'launch claims ownership without checking the window is genuinely new');
  const index = readFileSync(join(ROOT, 'src', 'index.js'), 'utf8');
  assert(/const owned = new Map\(\)/.test(index), 'index.js does not create the ownership map');
  return 'ownership = epoch + windowId, claimed only for new windows';
});

gate('manifest satisfies the host bundle contract', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert(manifest.dsh?.bundle?.patch !== undefined, 'dsh.bundle.patch is missing: the host loads no components and the card says 不包含任何组件');
  const patchRel = manifest.dsh.bundle.patch.replace(/^\.\//, '');
  assert(existsSync(join(ROOT, patchRel)), `declared patch layer ${patchRel} does not exist`);
  const patch = readFileSync(join(ROOT, patchRel), 'utf8');
  assert(/insert:/.test(patch), 'the patch layer has no insert list, so it contributes no plugin');
  assert(/name:\s*'dsh-native-uia'/.test(patch), 'the patch must insert by package name so the host can attribute the component row to this package');
  assert(!/name:\s*'\.\//.test(patch), 'the patch inserts a relative module path: the row loses package attribution and shows a bare file:// URL');
  assert(manifest.type === 'module', 'package.json must declare type: module');
  assert(manifest.exports?.['.'] === './src/panel-face.js', 'the . export must be the bare-name row entry (the panel face)');
  assert(manifest.exports?.['./desktop'] === './src/index.js', 'the ./desktop export must be the tools row entry');
  assert(manifest.exports?.['./package.json'] === './package.json', 'exports ./package.json is required for host metadata reads');
  assert(manifest.exports?.['./locale/*.json'] === './locale/*.json', 'exports ./locale/*.json is required for the display title');
  assert(manifest.exports?.['./desktop/locale/*.json'] === './locale/desktop/*.json', 'exports ./desktop/locale/*.json is required for the tools row title');
  return `patch=${patchRel}`;
});

gate('display name and icon are real files the card can read without activating', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  for (const locale of ['en', 'zh']) {
    const file = join(ROOT, 'locale', `${locale}.json`);
    assert(existsSync(file), `locale/${locale}.json is absent`);
    const meta = JSON.parse(readFileSync(file, 'utf8')).meta;
    assert(typeof meta?.title === 'string' && meta.title.length > 0, `locale/${locale}.json has no meta.title`);
    assert(typeof meta?.description === 'string' && meta.description.length > 40, `locale/${locale}.json has no meta.description`);
  }
  assert(!existsSync(join(ROOT, 'locale', 'zh-CN.json')), 'locale/zh-CN.json is not the host convention: every official package ships locale/zh.json');
  const zh = JSON.parse(readFileSync(join(ROOT, 'locale', 'zh.json'), 'utf8')).meta.title;
  assert(zh !== manifest.name, 'the Chinese title still equals the package name, so the card would show dsh-native-uia');
  assert(/[一-龥]/.test(zh), 'the Chinese title contains no Chinese characters');
  const iconRel = String(manifest.icon ?? '').replace(/^\.\//, '');
  assert(iconRel !== '', 'package.json declares no icon');
  const iconFile = join(ROOT, iconRel);
  assert(existsSync(iconFile), `declared icon ${iconRel} does not exist`);
  const bytes = readFileSync(iconFile);
  assert(bytes.length <= 256 * 1024, `icon is ${bytes.length} bytes; the host accepts at most 256 KiB`);
  const iconText = bytes.toString('utf8');
  assert(!/(?:xlink:href|href|src)\s*=\s*["'](?:https?:|data:)/i.test(iconText) && !/url\(\s*["']?https?:/i.test(iconText), 'the icon must not reference an external resource (the host rejects absolute paths and URLs)');
  assert(/<svg[\s>]/i.test(iconText), 'the declared icon is not an SVG document');
  const client = readFileSync(join(UI_ROOT, 'client', 'client.js'), 'utf8');
  const panelTitle = JSON.parse(readFileSync(join(UI_ROOT, 'locale', 'zh.json'), 'utf8')).meta.title;
  assert(client.includes(panelTitle.split(' ')[0]), `the conversation tab label does not use the panel title (${panelTitle})`);
  return `title="${zh}", icon=${iconRel} (${bytes.length} B)`;
});

gate('the panel is its own row under the same package (one package, multiple components)', () => {
  const core = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  // 灵犀同构：一个包两行组件 —— 裸名行 = 卡片 + 面板（client 源唯一挂点），
  // /desktop 子路径行 = 桌面操控工具（provider 在前），两行的开关相互独立。
  assert(core.dsh?.bundle?.patch !== undefined, 'the core package lost its bundle patch');
  assert(core.dsh?.client?.platform === 'web', 'the package does not declare dsh.client');
  assert(core.exports?.['./client'] === './client/client.js', 'the package does not export ./client');
  assert(core.exports?.['./desktop'] === './src/index.js', 'the package does not export ./desktop (the tools row)');
  assert(core.main === './src/panel-face.js', 'main (the bare-name row) must be the panel face, not the tools entry');
  const clientPath = join(ROOT, 'client', 'client.js');
  assert(existsSync(clientPath), 'the client/client.js panel bundle is absent');
  for (const locale of ['en', 'zh']) {
    const meta = JSON.parse(readFileSync(join(ROOT, 'locale', `${locale}.json`), 'utf8')).meta;
    assert(typeof meta?.title === 'string' && typeof meta?.description === 'string', `the package has no locale/${locale}.json meta`);
    const desktop = JSON.parse(readFileSync(join(ROOT, 'locale', 'desktop', `${locale}.json`), 'utf8')).meta;
    assert(typeof desktop?.title === 'string' && typeof desktop?.description === 'string', `the desktop row has no locale/desktop/${locale}.json meta`);
    assert(desktop?.title !== meta.title, 'the panel row and the desktop row share one title: rows would be indistinguishable');
  }
  const installer = readFileSync(join(ROOT, 'scripts', 'install.mjs'), 'utf8');
  assert(!/bundles\.push\(pkg\.name\)/.test(installer), 'install.mjs still pushes every package into bundles: a component would render as its own plugin card');
  const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8');
  const rows = [...patch.matchAll(/-\s*id:\s*([a-z0-9-]+)\s*\n\s*name:\s*'([^']+)'/g)].map((m) => ({ id: m[1], name: m[2] }));
  const panelRow = rows.find((r) => r.name === core.name);
  const desktopRow = rows.find((r) => r.name === `${core.name}/desktop`);
  assert(panelRow, 'the patch does not insert the bare-name row: the panel would have no mounted entry to declare dsh.client on');
  assert(desktopRow, 'the patch does not insert the /desktop row: the tools would not appear as a switchable component');
  assert(rows.indexOf(desktopRow) < rows.indexOf(panelRow), 'the tools row must precede the panel row (provider before consumer)');
  // The client bundle registers under the package name: client-modules keys each
  // package to exactly one client source, and registration ids must match its graph row.
  const client = readFileSync(clientPath, 'utf8');
  assert(client.includes(`id: '${core.name}'`), `the client bundle does not register as "${core.name}"`);
  // The tools entry must own its row identity.
  const toolsEntry = readFileSync(join(ROOT, 'src', 'index.js'), 'utf8');
  assert(toolsEntry.includes(`export const name = '${core.name}/desktop'`), 'src/index.js does not claim the /desktop row name');
  assert(!core.dependencies?.['dsh-native-uia-ui'], 'the package still links the old panel package');
  return 'two rows under one card: /desktop (tools) + bare name (card = panel)';
});

gate('the page really sends the header the server demands', () => {
  const html = readFileSync(join(ROOT, 'web', 'control.html'), 'utf8');
  const server = readFileSync(join(ROOT, 'src', 'dashboard.js'), 'utf8');
  const header = server.match(/API_HEADER = '([^']+)'/)?.[1];
  assert(header !== undefined, 'dashboard.js no longer names its API header constant');
  const postBodies = [...html.matchAll(/method\s*:\s*'POST'[\s\S]{0,220}/g)].map((m) => m[0]);
  assert(postBodies.length > 0, 'the page no longer issues any POST, so the control switches are dead');
  const missing = postBodies.filter((b) => !b.includes(`'${header}'`) && !b.includes(`"${header}"`));
  assert(missing.length === 0, `${missing.length} POST site(s) omit ${header}: every panel button would 403 while still looking wired`);
  return `${postBodies.length} POST site(s) all send ${header}`;
});

gate('the overlay is driven from the one choke point that performs input', () => {
  const client = readFileSync(join(ROOT, 'src', 'worker-client.js'), 'utf8');
  const index = readFileSync(join(ROOT, 'src', 'index.js'), 'utf8');
  const branch = client.match(/if \(isAction\) \{([\s\S]*?)\n    \}/)?.[1];
  assert(branch !== undefined, 'worker-client no longer has the isAction branch');
  assert(/this\.onActionStart\?\.\(cmd\)/.test(branch), 'the claim is not fired inside the action branch, so some input would go unreported');
  assert(/onActionStart:[\s\S]{0,260}?activity\.claim\(/.test(index), 'index.js does not wire the claim to the activity window');
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  // A capture may ask ActivityWindow to hide itself for the sampling window; that is a read-only
  // suspension owned by ActivityWindow, not a second indicator owner. Direct indicator calls remain
  // forbidden in tools.js.
  assert(!/indicator\.call|indicator\.send/.test(tools), 'tools.js directly drives the indicator; ActivityWindow must remain the owner');
  return 'claim fires once per mutating command; capture suspension stays behind ActivityWindow';
});

gate('lease renewal is a whitelist, so internal probes cannot strobe the overlay', () => {
  const client = readFileSync(join(ROOT, 'src', 'worker-client.js'), 'utf8');
  const setOf = (name) => {
    const body = client.match(new RegExp(`${name} = new Set\\(\\[([\\s\\S]*?)\\]\\)`))?.[1];
    assert(body !== undefined, `${name} not found`);
    return new Set([...body.matchAll(/'([^']+)'/g)].map((m) => m[1]));
  };
  const actions = setOf('ACTION_COMMANDS');
  const observes = setOf('OBSERVE_COMMANDS');
  // The regression this locks: `escape_pressed` is polled every 120 ms by the Esc watchdog. When
  // observation was inferred as "not an action", that poll beat the overlay ~8×/s and the ring
  // flickered. Probes must be in neither set.
  for (const probe of ['escape_pressed', 'ping', 'set_pointer_mode']) {
    assert(!observes.has(probe), `${probe} renews the lease: an internal probe must not beat the overlay`);
    assert(!actions.has(probe), `${probe} is treated as desktop input`);
  }
  for (const cmd of observes) {
    assert(!actions.has(cmd), `${cmd} is in both sets: it would claim and observe at once`);
  }
  // Every command the tools actually send must be classified, so a new tool cannot silently land
  // in neither bucket (an unclassified read would just stop renewing the lease).
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  const sent = new Set([...tools.matchAll(/worker\.call\('([a-z_]+)'/g)].map((m) => m[1]));
  const runtimeOnly = new Set(['set_pointer_mode', 'escape_pressed']); // index.js drives the worker directly
  for (const cmd of sent) {
    if (runtimeOnly.has(cmd)) continue;
    assert(actions.has(cmd) || observes.has(cmd), `"${cmd}" is sent by a tool but is in neither ACTION_COMMANDS nor OBSERVE_COMMANDS`);
  }
  return `${actions.size} input commands, ${observes.size} observation commands, probes silent`;
});

gate('the heartbeat feeds the renderer but cannot keep a run alive forever', () => {
  const activity = readFileSync(join(ROOT, 'src', 'activity-window.js'), 'utf8');
  const hb = activity.match(/#startHeartbeat\(\) \{([\s\S]*?)\n  \}/)?.[1];
  assert(hb !== undefined, '#startHeartbeat is missing');
  assert(!/renewLease/.test(hb), 'the heartbeat renews the lease again: a run the model never closed with computer_done beats forever and the overlay never stops (the 用完不停止 bug)');
  const lease = activity.match(/#renewLease\(\) \{([\s\S]*?)\n  \}/)?.[1];
  assert(lease !== undefined && /this\.end\(/.test(lease), 'lease expiry no longer ends the run: the auto-stop backstop is gone');
  assert(/canEnd/.test(activity), 'lease expiry ignores in-flight commands: a long OCR/wait/batch would drop the capsule mid-action');
  return 'beats only render; only claim/observe renew; expiry ends the run, deferred while busy';
});

gate('an idle run closes itself instead of waiting out the whole lease', () => {
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  const touch = tools.match(/const touch = \(\) => \{([\s\S]*?)\n  \};/)?.[1];
  assert(touch !== undefined, 'touch() is missing: nothing closes a run whose model simply stopped calling tools');
  assert(/store\.running !== true\) return/.test(touch), 'touch() arms a teardown even when no run is lit: a read-only session would schedule a stop for a run that never started');
  assert(/finishRun\(/.test(touch), 'the idle timer no longer ends the run: the capsule stays up until the 300 s lease');
  assert(!/renewLease|\.observe\(/.test(touch), 'the idle timer renews the overlay instead of ending it: that is the immortal-capsule bug again');
  // Every tool must pass through the one wrapper, or an untouched tool could be the last call of
  // a run and the countdown would never start.
  const raw = (tools.match(/ctx\.tools\.register\(defineTool\(\{/g) ?? []).length;
  const wrapped = (tools.match(/disposers\.push\(register\(defineTool\(\{/g) ?? []).length;
  assert(raw === 0, `${raw} tool(s) still bypass the touch wrapper and would not arm the idle timer`);
  assert(wrapped >= 18, `only ${wrapped} tools go through the wrapper`);
  return `every tool (${wrapped}) touches the idle timer; it ends the run and never renews`;
});

gate('computer_done clears the target it was driving', () => {
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  const done = tools.match(/name: 'computer_done'([\s\S]*?)\n  \}\)\)\);/)?.[1];
  assert(done !== undefined, 'computer_done is missing');
  assert(/store\.setTarget\(null\)/.test(done), 'computer_done leaves the driven window as the session target: the panel keeps advertising a window the run no longer owns');
  assert(/disarmIdle\(\)/.test(done), 'computer_done does not disarm the idle timer: an explicit finish could be followed by a second teardown');
  return 'an explicit finish clears the target and the idle timer';
});

gate('Esc is watched on the always-idle overlay channel, so a long worker command cannot swallow it', () => {
  const index = readFileSync(join(ROOT, 'src', 'index.js'), 'utf8');
  const esc = index.match(/const escTimer = setInterval\(\(\) => \{([\s\S]*?)\n    \}, (\d+)\)/);
  assert(esc !== null, 'the Esc watchdog block was not found in index.js');
  const [, block, interval] = esc;
  // The interval is a latency contract, not a detail: a tap shorter than the poll gap is only
  // recoverable because the probe latches the key-down edge, and the latch is consumed by the
  // next poll. Anything at or above the old 120 ms made a normal tap feel ignored.
  assert(Number(interval) <= 60, `the Esc watchdog polls every ${interval} ms: a quick tap waits too long to be noticed`);
  assert(/indicator\.pending\.size === 0\s*\n?\s*\?\s*indicator/.test(block), 'the Esc watchdog no longer prefers the indicator channel: a tapped Esc during a long worker command goes unseen');
  assert(/worker\.pending\.size === 0 \? worker : null/.test(block), 'the worker fallback lost its queue-empty gate: probes would pile up behind real work');
  const server = readFileSync(join(ROOT, 'worker', 'indicator-server.ps1'), 'utf8');
  assert(/escape_pressed\s*=\s*'Cmd-EscapePressed'/.test(server), 'the indicator does not answer escape_pressed');
  assert(/GetAsyncKeyState/.test(server), 'the indicator cannot sense the physical Esc key');
  // Sampling only the high bit loses any press released between two polls; the low bit is the
  // "pressed since the last call" latch that makes a quick tap count exactly once.
  assert(/-band 0x0001/.test(server), 'the indicator samples only the held bit: a tap released between two polls is lost');
  const worker = readFileSync(join(ROOT, 'worker', 'uia-worker.ps1'), 'utf8');
  assert(/Cmd-EscapePressed[\s\S]{0,600}-band 0x0001/.test(worker), 'the worker fallback samples only the held bit: a quick tap is lost when the indicator is down');
  return `indicator primary (${interval} ms poll, key-down latch), worker fallback with the same latch, neither probed behind its own queue`;
});

gate('find_text is a first-class tool, not just a worker command', () => {
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  assert(/name: 'computer_find_text'/.test(tools), 'computer_find_text is not registered: the worker implements find_text and the click guidance names it, but the model cannot call it');
  const client = readFileSync(join(ROOT, 'src', 'worker-client.js'), 'utf8');
  assert(/'find_text'/.test(client), 'find_text is not in the observation whitelist, so it would neither renew the lease nor beat the overlay');
  return 'computer_find_text registered and classified as observation';
});

gate('every worker command the error messages name is reachable', () => {
  // The regression: worker error text told the model to "call list_windows or resolve_window
  // first" while resolve_window was never exposed as a tool — the advice pointed at a door that
  // did not exist. Any command the worker names in an error must be model-callable.
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  const workerSrc = readFileSync(join(ROOT, 'worker', 'uia-worker.ps1'), 'utf8');
  const named = [...workerSrc.matchAll(/Err '[a-z_]+' \([^)]*?([a-z_]+) first/g)].map((m) => m[1]);
  for (const cmd of new Set(named)) {
    assert(new RegExp(`worker\\.call\\('${cmd}'`).test(tools) || cmd === 'list_windows' && /worker\.call\('list_windows'/.test(tools),
      `the worker tells the model to call ${cmd} first, but no tool sends it`);
  }
  assert(/name: 'computer_resolve_window'/.test(tools), 'computer_resolve_window is not registered, so a stale windowId after a relaunch has no recovery path');
  return `named-in-errors: ${[...new Set(named)].join(', ') || 'none'}; resolve_window exposed`;
});

gate('the overlay has exactly two visible states, and no phase is dead', () => {
  const activity = readFileSync(join(ROOT, 'src', 'activity-window.js'), 'utf8');
  const index = readFileSync(join(ROOT, 'src', 'index.js'), 'utf8');
  const server = readFileSync(join(ROOT, 'worker', 'indicator-server.ps1'), 'utf8');
  // The paused state was removed from the product: no switch could reach it. A phase with no
  // caller is dead code, so assert the remaining set is both reachable and small.
  for (const phase of ['acting', 'stopped']) {
    assert(new RegExp(`phase: '${phase}'`).test(activity), `phase "${phase}" is never sent by the plugin`);
    assert(new RegExp(`${phase}\\s*=`).test(server), `phase "${phase}" is not rendered`);
  }
  assert(!/phase: 'waiting'/.test(activity) && !/phase: 'waiting'/.test(index), 'a waiting phase came back, but no switch can reach it');
  assert(!/\bwaiting\(\)/.test(activity), 'ActivityWindow.waiting() is back: a phase nobody calls is dead code');
  assert(!/\bresume\(\)/.test(activity), 'ActivityWindow.resume() is back: nothing can resume a run that cannot pause');
  assert(/activity\.claim\(/.test(index), 'no owner claims the overlay');
  assert(/activity\.observe\(/.test(index), 'observation no longer renews the lease');
  assert(/kind === 'kill'[\s\S]{0,300}?activity\.end\(/.test(index), 'kill must end the run, not park it in some third state');
  // Every visible phase carries the brand, so the capsule never loses 御屏 on a phase change.
  const pill = server.match(/\$script:PILL = @\{([\s\S]*?)\n\}/)?.[1] ?? '';
  for (const phase of ['acting', 'stopped']) {
    assert(new RegExp(`${phase}\\s*=\\s*\\(\\$script:TEXT\\.brand`).test(pill), `PILL.${phase} drops the brand: the capsule would lose 御屏 on that phase`);
  }
  assert(!/\bwaiting\b/.test(pill), 'PILL still carries a waiting entry');
  return 'two visible phases (acting/stopped), both branded, neither dead';
});

gate('a broken overlay can never fail a desktop action', () => {
  const activity = readFileSync(join(ROOT, 'src', 'activity-window.js'), 'utf8');
  assert(/catch[^{]*\{[\s\S]{0,200}?this\.failures\+\+/.test(activity), 'the indicator send path does not swallow failures');
  assert(!/throw /.test(activity), 'activity-window rethrows: an overlay outage would surface as a desktop-action failure');
  const index = readFileSync(join(ROOT, 'src', 'index.js'), 'utf8');
  const probe = index.match(/try \{\s*const screens = await indicator\.call\([\s\S]*?\n    \}/)?.[0];
  assert(probe !== undefined, 'the startup overlay probe is missing');
  assert(!/throw/.test(probe), 'the overlay probe throws on failure, which would block activation for a cosmetic feature');
  return 'overlay outage degrades to a log line';
});

gate('indicator script is present for the overlay client', () => {
  const file = join(ROOT, 'worker', 'indicator-server.ps1');
  if (!existsSync(file)) return 'SKIP';
  const text = readFileSync(file, 'utf8');
  for (const cmd of ['show', 'beat', 'phase', 'hide', 'state', 'shutdown', 'ping']) {
    assert(new RegExp(`['"]?${cmd}['"]?`).test(text), `indicator-server.ps1 never handles "${cmd}"`);
  }
  assert(/WS_EX_TRANSPARENT/.test(text), 'the overlay window is not click-through, which would eat the user mouse');
  return `${text.split('\n').length} lines, click-through style declared`;
});

gate('the panel offers exactly one control: Esc stops the run', () => {
  const html = readFileSync(join(ROOT, 'web', 'control.html'), 'utf8');
  const resurrected = ['btnPause', 'btnKillCancel', 'btnKill', 'doPauseToggle', 'setKillArmed'].filter((id) => html.includes(id));
  assert(resurrected.length === 0, `the panel grew controls back: ${resurrected.join(', ')}`);
  assert(/function stopRun\(/.test(html), 'stopRun is gone, so Esc has nothing to call');
  assert(/e\.key === 'Escape'[\s\S]{0,200}?stopRun\(\)/.test(html), 'Esc no longer stops the run');
  assert(/id="runState"/.test(html) && /sess\(\)\.running === true/.test(html), 'the run state chip is missing or not driven by the claim lease');
  const state = readFileSync(join(ROOT, 'src', 'state.js'), 'utf8');
  assert(/running: this\.running === true/.test(state), 'the snapshot does not publish the run lease');
  const index = readFileSync(join(ROOT, 'src', 'index.js'), 'utf8');
  assert(/store\.setKilled\(false\)/.test(index), 'the next action does not clear the stopped flag');
  assert(!/setPaused|store\.paused/.test(index), 'a pause state came back: the product has no pause switch');
  // The latch must be cleared by halt itself: clearing it in onActionStart is unreachable,
  // because call() throws HaltedError before onActionStart ever runs (measured: one Esc then
  // every later action stayed halted forever). One-shot refusal, next action restarts.
  assert(/halt: \(\) => \{[\s\S]{0,300}?!?store\.killed[\s\S]{0,300}?store\.setKilled\(false\)/.test(index)
      || /halt: \(\) => \{[\s\S]{0,300}?store\.killed[\s\S]{0,300}?store\.setKilled\(false\)/.test(index),
    'the kill latch is not a one-shot gate cleared at the choke point');
  return 'Esc only; two states; a stopped run can be restarted by the next action';
});

gate('the panel never offers to approve what policy hard-refuses', () => {
  const html = readFileSync(join(ROOT, 'web', 'control.html'), 'utf8');
  assert(!/data-ap=/.test(html), 'the page renders an approve button again: the server answers every approve with ok:false');
  assert(!/kind:\s*'approve'/.test(html), "the page still POSTs kind:'approve'");
  assert(/硬拒不可批准/.test(html), 'the refusal row lost its non-approvable note');
  return 'deny only, and the row says why';
});

gate('the panel injects the module that declares the slot it registers into', () => {
  const ui = JSON.parse(readFileSync(join(UI_ROOT, 'package.json'), 'utf8'));
  const client = readFileSync(join(UI_ROOT, 'client', 'client.js'), 'utf8');
  const slots = [...new Set([...client.matchAll(/ctx\.slots\.(?:inject|register)\(\s*'([a-z.]+)'/g)].map((m) => m[1]))];
  assert(slots.length > 0, 'the panel registers into no slot');
  const inject = ui.dsh?.client?.inject ?? [];
  const missing = slots.filter((slot) => {
    const owner = slot.split('.')[0];
    return !inject.some((pkg) => pkg.endsWith(`-${owner}`) || pkg.endsWith(`-${owner}-slots`));
  });
  assert(missing.length === 0, `slot(s) ${missing.join(', ')} are declared by a module this package does not inject: registration can run before the slot exists and the tab never appears`);
  return `${slots.join(', ')} covered by ${inject.length} inject entries`;
});

gate('the icon cannot blob at the size the card renders it', () => {
  const svg = readFileSync(join(ROOT, 'icon.svg'), 'utf8');
  const uiSvg = readFileSync(join(UI_ROOT, 'icon.svg'), 'utf8');
  assert(svg === uiSvg, 'the two packages ship different icons');
  const paths = [...svg.matchAll(/<path/g)].length;
  assert(paths <= 3, `${paths} path elements; the official artwork family ships 1-2, and more than that is unreadable at 36px`);
  assert(!/stopColor=|strokeWidth=|strokeLinecap=/.test(svg), 'React camelCase attributes in a raw SVG: stopColor does not exist in SVG, so the gradient silently falls back to black');
  assert(/stop-color="#54ECE7"/.test(svg) && /stop-color="#658EFF"/.test(svg), 'the icon gradient is not the host Default artwork pair');
  assert(/stroke="#679EFE"/.test(svg), 'the icon stroke is not the host Terminal artwork colour (#679EFE)');
  const ticks = [...svg.matchAll(/[hH]\d/g)].length;
  assert(ticks <= 2, `${ticks} horizontal segments: three or more ticks on one stem renders as the letter E at 36px`);
  const strokes = [...svg.matchAll(/stroke-width="([\d.]+)"/g)].map((m) => Number(m[1]));
  assert(strokes.length > 0 && strokes.every((s) => s === 3.5), `stroke widths ${strokes.join(',')} do not match the family value 3.5`);
  const tickYs = [...svg.matchAll(/M[\d.]+ ([\d.]+)h/g)].map((m) => Number(m[1]));
  if (tickYs.length >= 2) {
    const widest = Math.max(...strokes);
    const tight = tickYs.slice(1).map((y, i) => y - tickYs[i]).filter((gap) => gap < widest + 1.5);
    assert(tight.length === 0, `tick centre lines ${tickYs.join('/')} leave gaps under stroke+1.5px (${tight.join(',')}), so the strokes overlap into one blob`);
  }
  return `${paths} paths, stroke ${Math.max(...strokes)}, ${ticks} horizontal segment(s)`;
});

gate('every inserted row has a host-resolvable entry module', () => {
  const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8');
  const rows = [...patch.matchAll(/-\s*id:\s*([a-z0-9-]+)[\s\S]*?name:\s*'([a-z0-9._/-]+)'/g)].map((m) => ({ id: m[1], pkg: m[2] }));
  assert(rows.length >= 1, `the patch inserts ${rows.length} row(s); the card row is missing`);
  const missing = [];
  for (const row of rows) {
    // Subpath row names (pkg/sub) resolve through the package's own exports; a
    // bare name resolves through exports["."] or main. Either way the file must exist.
    const [pkgName, subpath] = row.pkg.includes('/') ? [row.pkg.split('/')[0], row.pkg.split('/').slice(1).join('/')] : [row.pkg, ''];
    const dir = pkgName === 'dsh-native-uia' ? ROOT : join(dirname(ROOT), pkgName);
    const manifestPath = join(dir, 'package.json');
    if (!existsSync(manifestPath)) { missing.push(`${row.id}: no manifest at ${dir}`); continue; }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const entry = subpath ? manifest.exports?.[`./${subpath}`] : (manifest.exports?.['.'] ?? manifest.main);
    if (typeof entry !== 'string') { missing.push(`${row.id}: package.json declares no "${subpath ? './' + subpath : '.'}" export or main, so the host cannot import the row`); continue; }
    const file = join(dir, entry.replace(/^\.\//, ''));
    if (!existsSync(file)) { missing.push(`${row.id}: entry ${entry} does not exist on disk`); continue; }
    const text = readFileSync(file, 'utf8');
    if (!/export (function apply|const name|default class)/.test(text)) missing.push(`${row.id}: ${entry} exports no apply/name/default, so the loader has nothing to mount`);
  }
  assert(missing.length === 0, missing.join(' | '));
  return `${rows.length} rows: ${rows.map((r) => r.id).join(', ')}`;
});

gate('the panel keeps a slim status strip and no title block', () => {
  const html = readFileSync(join(ROOT, 'web', 'control.html'), 'utf8');
  const resurrected = ['class="brand"', 'id="uptime"', 'id="policyChip"', 'id="busyChip"', 'class="mark"'].filter((s) => html.includes(s));
  assert(resurrected.length === 0, `the title block grew back: ${resurrected.join(', ')}`);
  const bar = html.indexOf('topbar slim');
  const grid = html.indexOf('<main class="grid"');
  assert(bar > 0 && grid > bar, 'the status strip is not above the grid: it should sit at the top, thin');
  assert(/\.topbar\.slim\{[^}]*padding:3px/.test(html), 'the slim strip has no compressed padding rule, so it inherits the old 10px header height');
  assert(/id="runState"/.test(html) && /id="connText"/.test(html) && /id="targetChip"/.test(html), 'the strip lost connection, target, or run state');
  return 'one thin strip on top; brand, uptime, policy and busy chips are gone';
});

gate('the overlay palette is plugin-owned data and is lavender', () => {
  const activity = readFileSync(join(ROOT, 'src', 'activity-window.js'), 'utf8');
  const block = activity.match(/export const PALETTE = \{([\s\S]*?)\n\};/);
  assert(block !== undefined, 'no exported PALETTE: colour would be baked into the renderer');
  const hexes = Object.fromEntries([...block[1].matchAll(/(\w+):\s*'#([0-9A-Fa-f]{6})'/g)].map((m) => [m[1], m[2].toUpperCase()]));
  assert(hexes.ringFrom !== undefined && hexes.ringTo !== undefined && hexes.pillBorder !== undefined, `PALETTE is missing keys, has ${Object.keys(hexes).join(',')}`);
  const rgb = (hex) => [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
  const strict = ['ringFrom', 'ringTo', 'pillBorder'];
  const wrong = strict.filter((k) => {
    const [r, g, b] = rgb(hexes[k]);
    return !(b >= r && r > g && b - g >= 40);
  });
  assert(wrong.length === 0, `these are not in the lavender family (need blue highest, red above green, b-g>=40): ${wrong.join(', ')}`);
  const [pr, pg, pb] = rgb(hexes.pillBg);
  assert(pb > pg && pr > pg, 'pillBg is not a purple-tinted dark');
  const [tr, tg, tb] = rgb(hexes.pillText);
  assert(tb >= tr && tr >= tg && tr > 200, 'pillText is not a lavender-white');
  assert(!activity.includes('679EFE'), 'the old host-blue accent is still in the palette');
  assert(/\{ \.\.\.args, palette: PALETTE \}/.test(activity), 'the palette is not handed to the renderer on show/phase/beat');
  return Object.entries(hexes).map(([k, v]) => `${k}=#${v}`).join(' ');
});

gate('every alias the dark theme defines is re-mapped for light', () => {
  const html = readFileSync(join(ROOT, 'web', 'control.html'), 'utf8');
  const root = html.match(/:root\{([\s\S]*?)\n  \}/)?.[1] ?? '';
  const light = html.match(/prefers-color-scheme: light[\s\S]*?:root\{([\s\S]*?)\n    \}/)?.[1];
  assert(light !== undefined, 'the page has no light media block: it renders dark in a light host (measured on the user\'s screen)');
  const darkVars = [...new Set([...root.matchAll(/(--dsw-alias-[a-z0-9-]+):/g)].map((m) => m[1]))];
  const lightVars = new Set([...light.matchAll(/(--dsw-alias-[a-z0-9-]+):/g)].map((m) => m[1]));
  const missing = darkVars.filter((v) => !lightVars.has(v));
  assert(missing.length === 0, `light theme leaves ${missing.join(', ')} at dark values`);
  assert(/color-scheme:\s*light dark/.test(html), 'no color-scheme declaration, so prefers-color-scheme may not resolve as the host expects');
  const client = readFileSync(join(UI_ROOT, 'client', 'client.js'), 'utf8');
  assert(!/#151517|#1b2027/.test(client), 'the panel container hard-codes a dark surface again: it shows as a dark frame in light mode');
  return `${darkVars.length} aliases mapped in both themes`;
});

const worker = join(ROOT, 'worker', 'uia-worker.ps1');
gate('worker file is present for the spawn site', () => {
  assert(existsSync(worker), 'worker/uia-worker.ps1 is absent');
  const client = readFileSync(join(ROOT, 'src', 'worker-client.js'), 'utf8');
  assert(client.includes('../worker/uia-worker.ps1'), 'worker-client does not reference that path');
  return `${readFileSync(worker, 'utf8').split('\n').length} lines`;
});

gate('the two snapshot crash sites cannot regress to a null Hashtable key', () => {
  // A Hashtable indexed with $null throws "Exception getting Item: Key cannot be null", which
  // surfaced as a WHOLE snapshot failing with internal_error — intermittently, only on trees that
  // triggered eviction or on a provider reporting a pattern with no name/id. Both sites are fixed;
  // this gate pins exactly those two, because they fail only under load and so pass every casual
  // run. Other .Item() uses take keys built from [string] casts and are not in scope.
  const ps = readFileSync(worker, 'utf8');
  const evict = ps.match(/function Evict-ForReservation[\s\S]*?\n\}/)?.[0] ?? '';
  assert(evict !== '', 'Evict-ForReservation is missing');
  assert(!/refs\.Item\(/.test(evict), 'eviction indexes the ref map with .Item() again: a null ref aborts the snapshot');
  assert(/IsNullOrEmpty\(\[string\]\$rk\)/.test(evict), 'eviction no longer guards its ref key');
  assert(/ContainsKey\(\$rk\)/.test(evict), 'eviction indexes the ref map without ContainsKey');
  const pat = ps.match(/function PatternsOf[\s\S]*?\n\}/)?.[0] ?? '';
  assert(pat !== '', 'PatternsOf is missing');
  assert(!/patCache\.Item\(/.test(pat), 'PatternsOf uses .Item() on its cache again: a nameless pattern aborts the snapshot');
  assert(/IsNullOrEmpty\(\$pk\)/.test(pat), 'PatternsOf can still add a null pattern name to the signature');
  assert(/ContainsKey\(\$pk\)/.test(pat), 'PatternsOf indexes its cache without ContainsKey');
  return 'eviction and pattern caching both guard their keys';
});

gate('the snapshot stays cheap and readable for a text model', () => {
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  // Default node budget: every node is a COM round-trip AND tokens, so the default must not creep
  // back to the old 300 without someone noticing.
  assert(/maxNodes: args\.maxNodes \?\? 200/.test(tools), 'the snapshot default node budget changed: 200 is the measured speed/size trade');
  // Non-actionable patterns are pure noise in a rendered tree.
  assert(/const ACTIONABLE = new Set\(\[/.test(tools), 'the actionable-pattern filter is gone: every UIA pattern is rendered again');
  assert(/renderActionables\(nodes\)/.test(tools), 'the actionable summary line is no longer printed before the tree');
  return 'default 200 nodes, actionable-only patterns, summary line before the tree';
});

gate('find_text ranks actionable hits first and labels containers', () => {
  // Searching a window title ("插件") matches the window's own Pane and Document first — both huge,
  // both clickable only in the "focus the window" sense. A model reading top-down picks #1 and
  // reports "点不准", even though the coordinates were exact (measured 0 px error on this box).
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  const block = tools.match(/const matches = result\.matches \?\? \[\];[\s\S]*?return `\$\{head\}/)?.[0] ?? '';
  assert(block !== '', 'the find_text result block was not found');
  assert(/isContainer/.test(block), 'find_text no longer distinguishes whole-window containers');
  assert(/ranked/.test(block) && /\.sort\(/.test(block), 'find_text results are unsorted again: a container can sit at #1');
  assert(/可作=/.test(block), 'find_text stopped publishing which actions a hit supports');
  assert(/容器/.test(block), 'find_text stopped labelling container hits');
  return 'actionable first, containers last and labelled';
});

gate('a no-op action tells the model it changed nothing', () => {
  // The FIRST version of this check used before===after, which was wrong: before/after read the
  // element's Value, and a Button has none — so every successful invoke on a normal button was
  // flagged as a no-op (live report: invoke on e7 "最小化" printed a false warning). The honest
  // test is whether the element exposes a pattern for the requested verb.
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  const act = tools.match(/name: 'computer_act'[\s\S]*?\n  \}\)\)\);/)?.[0] ?? '';
  assert(act !== '', 'computer_act is missing');
  assert(!/JSON\.stringify\(result\.before\) === JSON\.stringify\(result\.after\)/.test(act),
    'before===after is back as the no-op test: a Button has no Value, so every successful invoke gets flagged');
  assert(/const NEEDED = \{/.test(act), 'the per-verb capability table is missing');
  assert(/availablePatterns/.test(act), 'the no-op check no longer reads the element capabilities');
  assert(/\|\| !capable/.test(act), 'a call on an incapable element is no longer reported');
  assert(/没有真正执行/.test(act), 'computer_act no longer explains an incapable target');
  // And before/after must not be shown when the element has no value at all.
  assert(/const hasValue =/.test(act), 'empty before/after is still printed, which reads as "nothing changed"');
  return 'incapability is judged from availablePatterns, not from an empty Value';
});

gate('a duplicate-named element can be addressed individually', () => {
  // This window has two Button "新建会话" (top brand row and the sidebar's new-session button) and
  // used to be reachable only through FindFirst, i.e. always the first one. A model asking for the
  // second got the first and reported "点不准" while its coordinates were exact.
  const ps = readFileSync(worker, 'utf8');
  const find = ps.match(/function Find-ByDescriptor[\s\S]*?\n\}/)?.[0] ?? '';
  assert(find !== '', 'Find-ByDescriptor is missing');
  assert(/nearPoint/.test(ps), 'descriptor resolution lost nearPoint: the caller can no longer say "the one near here"');
  assert(/hits\[\$nth - 1\]/.test(ps) && /\$nth/.test(find), 'descriptor resolution lost nth: duplicates collapse back to the first match');
  // 消歧现在由 ladder 里统一的候选筛选 + 选择器完成，不再有 disambiguate 开关；钉住语义而非变量名。
  assert(/selectedBy/.test(ps) && /matchedBy/.test(ps), 'descriptor resolution stopped reporting why an element was chosen');
  assert(/Test-ExplicitFalse/.test(find), 'the strict name match no longer defaults to exact: fuzzy matching may have become the default');
  const ft = ps.match(/function Cmd-FindText[\s\S]*?\n\}/)?.[0] ?? '';
  assert(ft !== '', 'Cmd-FindText is missing');
  assert(/\$seen/.test(ft), 'find_text stopped counting duplicates');
  // Whitespace-tolerant: the hit must still publish its duplicate index AND carry it in the
  // descriptor the caller replays, however the two lines happen to be formatted.
  assert(/nth\s*=\s*\$nth/.test(ft), 'find_text no longer publishes nth on each hit');
  assert(/\$byDesc\['nth'\]\s*=\s*\$nth/.test(ft), 'the by-descriptor find_text returns no longer carries nth, so duplicates collapse on replay');
  return 'nth + nearPoint make duplicates individually addressable';
});
gate('locator degradation is reported instead of silently guessed', () => {
  // A descriptor that only matched after relaxing something must SAY so, otherwise a replayed
  // recipe looks exact while it actually drifted. The strict rung must also remain the default.
  const ps = readFileSync(worker, 'utf8');
  for (const rung of ['normalizedName', 'prefix']) {
    assert(ps.includes(rung), `the ${rung} rung of the locator ladder is gone`);
  }
  assert(/matchedBy/.test(ps) && /degraded/.test(ps) && /score/.test(ps), 'the locator stopped reporting matchedBy/degraded/score');
  assert(/descriptor_match\s*=\s*'Cmd-DescriptorMatch'/.test(ps), 'descriptor_match is not registered in the handler table');
  assert(/descriptor_match\s*=\s*\d+/.test(ps), 'descriptor_match has no request budget');
  assert(/read-only|Read-only|只读/i.test(ps.match(/function Cmd-DescriptorMatch[\s\S]*?\n\}/)?.[0] ?? ''), 'descriptor_match no longer documents itself as read-only');
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  assert(!/worker\.call\('descriptor_match'/.test(tools) || /describeLocator/.test(tools), 'tools.js needs to surface locator confidence when it uses it');
  return 'ladder rungs + matchedBy/degraded/score + read-only probe';
});

gate('the plan is scored on accuracy, not just speed', () => {
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  assert(/可作=/.test(tools), 'find_text no longer states which actions a hit supports');
  assert(/容器/.test(tools), 'container hits are no longer labelled');
  assert(/同名/.test(tools), 'same-name collisions are no longer called out');
  return 'actionability, container and same-name hints all present';
});

gate('prepare_batch refuses a bad verb instead of deferring it to commit', () => {
  // The dry run exists to answer "would this batch work?". It used to copy the action through
  // untouched, so a typo burned a revision and a second round-trip before commit refused it.
  const ps = readFileSync(worker, 'utf8');
  const prep = ps.match(/function Cmd-PrepareBatch[\s\S]*?\n\}/)?.[0] ?? '';
  assert(prep !== '', 'Cmd-PrepareBatch is missing');
  assert(/actionNames\.ContainsKey\(\$actName\)/.test(prep), 'prepare_batch no longer validates the verb');
  assert(/ToLowerInvariant\(\)/.test(prep), 'prepare_batch no longer normalises case: "Invoke" would pass prepare and fail commit');
  const commit = ps.match(/function Cmd-CommitBatch[\s\S]*?\n\}/)?.[0] ?? '';
  assert(/ToLowerInvariant\(\)/.test(commit), 'commit_batch does not normalise the verb the same way prepare does');
  return 'the dry run validates the verb and both phases agree on case';
});

gate('the wait tool asks for a target instead of timing out', () => {
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  const wait = tools.match(/name: 'computer_wait'[\s\S]*?\n  \}\)\)\);/)?.[0] ?? '';
  assert(wait !== '', 'computer_wait is missing');
  assert(/needsTarget/.test(wait), 'computer_wait no longer checks that a measuring condition names an element');
  assert(/需要指定 ref 或 by/.test(wait), 'computer_wait no longer explains the missing target');
  assert(/observed/.test(wait), 'computer_wait drops the observed value on timeout: the model cannot tell why it failed');
  return 'a target-less condition is rejected up front and timeouts carry their observation';
});

gate('the whole desktop can be captured, not just one window', () => {
  // computer_capture could only ever see a single window, so anything outside it — a second app,
  // another process's dialog, a multi-monitor desktop — was simply absent from the model's view
  // ("设备屏幕截不全"). scope="screen" now captures the composed desktop.
  const ps = readFileSync(worker, 'utf8');
  assert(/public static CapResult CaptureScreen\(/.test(ps), 'the worker has no whole-desktop capture');
  assert(/capture_screen\s*=\s*'Cmd-CaptureScreen'/.test(ps), 'capture_screen is not dispatched');
  const fn = ps.match(/function Cmd-CaptureScreen[\s\S]*?\n\}/)?.[0] ?? '';
  assert(fn !== '', 'Cmd-CaptureScreen is missing');
  assert(/Get-VirtScreen/.test(fn), 'the screen capture does not read the measured virtual screen');
  assert(/coordinateMap/.test(fn), 'the screen capture publishes no image->screen mapping');
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  assert(/scope === 'screen'/.test(tools), 'computer_capture has no screen scope');
  assert(/capture_screen/.test(tools), 'computer_capture never calls capture_screen');
  return 'scope="screen" captures every monitor through the measured virtual screen';
});

gate('no screen dimension is ever hardcoded', () => {
  // A guessed 1920x1080 makes every coordinate normalisation wrong on any other display, and it
  // fails silently: SendInput just lands somewhere else. Dimensions must be measured.
  const ps = readFileSync(worker, 'utf8');
  const virt = ps.match(/function Get-VirtScreen[\s\S]*?\n\}/)?.[0] ?? '';
  assert(virt !== '', 'Get-VirtScreen is missing');
  assert(!/\$\w+\s*=\s*(1920|2560|3840|1366|1280)\b/.test(virt), 'Get-VirtScreen falls back to a hardcoded resolution again');
  assert(/GetSystemMetrics\(78\)/.test(virt), 'Get-VirtScreen no longer measures the virtual screen width');
  assert(/PrimaryScreen\.Bounds|screen_unknown/.test(virt), 'Get-VirtScreen has no measured last resort before failing');
  // Whole-desktop capture must derive its size the same way.
  const ps2 = ps.match(/public static CapResult CaptureScreen[\s\S]*?\n  \}/)?.[0] ?? '';
  assert(/GetSystemMetrics\(78\)/.test(ps2), 'CaptureScreen does not measure the virtual screen width');
  assert(/GetSystemMetrics\(76\)/.test(ps2), 'CaptureScreen assumes a 0,0 origin instead of measuring it');
  return 'virtual screen is measured every time; no fallback resolution is assumed';
});

gate('a window capture is native 1:1 unless the caller asks for less', () => {
  // A silently downscaled capture is the worst of both worlds: the model loses small text and the
  // coordinateMap grows a scale factor. Default to the window's real pixels; opt in to downscaling
  // explicitly. (1400 as a default made a 1941-wide window come back as 1600x1024, which reads as
  // "the screen was cut off".)
  const ps = readFileSync(worker, 'utf8');
  const cap = ps.match(/function Cmd-Capture\(\$A\)[\s\S]*?\n\}/)?.[0] ?? '';
  assert(cap !== '', 'Cmd-Capture is missing');
  assert(/IntArg \$A 'maxDim' 0/.test(cap), 'the window capture defaults to a downscale again: native 1:1 must be the default');
  assert(!/IntArg \$A 'maxDim' 1400/.test(cap), 'the old 1400 default is back');
  // The desktop capture follows the same rule: native unless the caller opts into downscaling.
  const screen = ps.match(/function Cmd-CaptureScreen\(\$A\)[\s\S]*?\n\}/)?.[0] ?? '';
  assert(screen !== '', 'Cmd-CaptureScreen is missing');
  assert(/IntArg \$A 'maxDim' 0/.test(screen), 'the desktop capture silently downscales by default again');
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  assert(!/\? capArgs\.maxDim : 1600/.test(tools), 'the screen scope still forces a 1600 default on the caller');
  return 'both scopes default to native 1:1; downscaling is opt-in';
});

gate('find_text issues refs so computer_act can be driven from a search', () => {
  // Live run: searching "设置" returned centres and by-descriptors but no ref, and computer_act
  // takes a ref and nothing else — so every search result had to fall back to a physical
  // computer_click, moving the real cursor for what should have been a background action.
  const ps = readFileSync(worker, 'utf8');
  const ft = ps.match(/function Cmd-FindText[\s\S]*?\n\}/)?.[0] ?? '';
  assert(ft !== '', 'Cmd-FindText is missing');
  assert(/New-Ref \$entry \$c \$cp \$node/.test(ft), 'find_text no longer issues a ref for each hit');
  assert(/ref\s*=\s*\$\(if \(\$null -ne \$refRec\)/.test(ft), 'find_text does not publish the issued ref on the item');
  assert(/patterns\s*=\s*@\(\$pats\)/.test(ft), 'find_text no longer reports patterns, so the ranking cannot tell commands from text');
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  assert(/refStr/.test(tools), 'the rendered find_text line does not show the ref');
  return 'every hit carries a usable ref';
});

gate('find_text ranks by what can actually be clicked', () => {
  // Live run failures this pins:
  //  - the chat transcript (Text nodes, all offscreen) outranked the real MenuItem "设置";
  //  - sidebar session titles (TreeItem) outranked the real Button "花费".
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  const block = tools.match(/const CONTAINERS = new Set[\s\S]*?\n      \};/)?.[0] ?? '';
  assert(block !== '', 'the find_text ranking block is missing');
  assert(/isOffscreen === true\) return 5/.test(block), 'offscreen hits are no longer ranked last');
  assert(/isContainer\(m\)\) return 4/.test(block), 'container hits no longer rank last');
  assert(/isNavigation\(m\)\) return 3/.test(block), 'TreeItem/ListItem navigation rows are no longer demoted');
  assert(/isCommand\(m\)\) return 0/.test(block), 'real command controls no longer rank first');
  // Text must not count as an action: it carries the Text pattern.
  const verbs = tools.match(/const ACT_VERBS = new Set\(\[([^\]]*)\]\)/)?.[1] ?? '';
  assert(verbs !== '', 'ACT_VERBS is missing');
  assert(!/['"]Text['"]/.test(verbs), 'Text is back in ACT_VERBS: every paragraph competes with the real control');
  // And navigation types must not be commands.
  assert(!/NAVIGATION = new Set\(\[[^\]]*Button/.test(tools), 'navigation and command sets overlap');
  return 'offscreen < navigation < commands ordering is pinned';
});

gate('a native-scale capture says its coordinates are usable', () => {
  // scale=1 means image pixels ARE screen pixels; telling the model "已缩放、不能直接当屏幕坐标点"
  // there is false and makes it do arithmetic it does not need.
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  assert(/const native = result\.scaleX === 1/.test(tools), 'the capture no longer detects a 1:1 image');
  assert(/可以直接点击图像中的坐标/.test(tools), 'the native capture no longer tells the model coordinates are direct');
  assert(!/已缩放到 maxDim，不能直接当屏幕坐标点/.test(tools), 'the unconditional "cannot be used as screen coordinates" text is back');
  return 'the mapping note matches the actual scale';
});

gate('desktop capture hides the indicator while sampling', () => {
  const activity = readFileSync(join(ROOT, 'src', 'activity-window.js'), 'utf8');
  const tools = readFileSync(join(ROOT, 'src', 'tools.js'), 'utf8');
  assert(/async withoutIndicator\(fn\)/.test(activity), 'ActivityWindow has no capture suspension');
  assert(/phase: 'hidden'/.test(activity), 'capture suspension does not hide the indicator');
  assert(/phase: this\.phase === 'stopped' \? 'stopped' : 'acting'/.test(activity), 'capture suspension does not restore the run phase');
  assert(/scope === 'screen' && activity\?\.withoutIndicator/.test(tools),
    'computer_capture does not suspend the indicator for desktop captures');
  // A window capture is PrintWindow(hwnd) and never contains the overlay; suspending there would
  // only add a flicker the person can see.
  assert(!/const result = activity\?\.withoutIndicator \? await activity\.withoutIndicator/.test(tools),
    'the suspension is applied to window captures too, which just flickers the overlay for nothing');
  return 'indicator hidden for desktop sampling only, then restored';
});

gate('screen capture never hardcodes display geometry', () => {
  const ps = readFileSync(worker, 'utf8');
  const cap = ps.match(/function Cmd-CaptureScreen[\s\S]*?\n\}/)?.[0] ?? '';
  assert(/Get-VirtScreen/.test(cap), 'screen capture does not use measured virtual-screen geometry');
  assert(!/\b(?:2560|1920|1080)\b/.test(cap), 'screen capture contains a display-size constant');
  return 'screen capture uses the measured virtual-screen rectangle';
});

console.log(`\n${results.filter((r) => r.verdict === 'PASS').length} PASS / ${results.filter((r) => r.verdict === 'SKIP').length} SKIP / ${failed} FAIL`);
process.exit(failed > 0 ? 1 : 0);
