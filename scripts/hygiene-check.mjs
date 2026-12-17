#!/usr/bin/env node
/**
 * 御屏 · 卫生闸门（可重复运行，只读文件系统）。
 *
 * 运行：node scripts/hygiene-check.mjs
 * 退出码：全部通过为 0；任一项失败时 process.exitCode = 1。
 *
 * 检查项：
 *   1. 工作区没有 *.bak-* / *.orig / *.tmp / *.tgz / *.zip 残留（含被 .gitignore 隐藏的）。
 *   2. `git ls-files` 不包含 node_modules 内容。
 *   3. `src/**\/*.js` 每个文件都能从入口（src/index.js、client/client.js、scripts/*.mjs、
 *      package.json 的 exports/main）沿静态相对 import/export 图 BFS 到达。
 *   4. `src/**\/*.js` 没有 TODO( / FIXME / XXX / HACK 遗留标记。
 *   5. `src/**\/*.js` 的注释没有历史叙述型关键词（这里只扫注释，字符串字面量不算）。
 *   6. `promo/` 只包含 README 声明的资源：5 张主图、7 个被源稿引用的素材、源稿与渲染脚本
 *      （以及可选的 out-compare/ 对比图生成物）。
 *
 * 白名单常量集中在下方；每一条都必须写明原因。不要为了通过而添加无理由的豁免。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC_DIR = join(ROOT, 'src');

const failures = [];
let passed = 0;

function relOf(file) {
  return relative(ROOT, file).split(sep).join('/');
}

function check(name, fn) {
  try {
    const detail = fn();
    passed += 1;
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (error) {
    failures.push({ name, message: String(error?.message ?? error) });
    console.log(`FAIL  ${name}`);
    for (const line of String(error?.message ?? error).split('\n')) console.log(`      ${line}`);
  }
}

/* ---------------------------------------------------------------------------------------------
 * 白名单（全部显式列出原因）
 * ------------------------------------------------------------------------------------------- */

/**
 * 扫描临时文件时跳过的目录。它们是被 `.gitignore` 明确允许的本地运行态/测试草稿空间，
 * 不属于发布内容，也不是仓库根或 src/scripts/promo 下的源码：
 *   - `.git`：版本库内部文件（含压缩对象，不是仓库残留）。
 *   - `node_modules`：依赖安装目录（由“git 跟踪 node_modules”一项单独把关）。
 *   - `.test-output`：`.gitignore` 的 Harness scratch space（测试临时输出）。
 *   - `promo/.edge-profile`：`.gitignore` 的临时浏览器 profile（promo/render_posters.mjs 使用）。
 * 真正要抓的 *.bak-* / *.orig / *.tmp / *.tgz / *.zip 在这里没有任何豁免。
 */
const SKIP_DIR_NAMES = new Set(['.git', 'node_modules']);
const SKIP_DIR_PATHS = new Set(['.test-output', 'promo/.edge-profile']);

/** 允许的备份/临时/打包文件（仓库相对路径）。目前为空：上述后缀一个也不允许留在工作区。 */
const TEMP_ARTIFACT_WHITELIST = new Set([]);
const TEMP_ARTIFACT_RE = /(?:\.bak(?:-.+)?|\.orig|\.tmp|\.tgz|\.zip|\.ptc-repl-.*\.js)$/i;

/** 允许的 TODO(/FIXME/XXX/HACK 命中：{ file, marker, reason }。目前没有需要保留的标记。 */
const LEGACY_MARKER_WHITELIST = [];
const LEGACY_MARKER_RE = /\bTODO\s*\(|\bFIXME\b|\bXXX\b|\bHACK\b/;

/**
 * 历史叙述型注释的豁免：`{ file, pattern, reason }`，pattern 对注释全文做匹配。
 * 目前为空——vision-daemon.js 的注释已经改为现在时，其余源码没有豁免。
 */
const HISTORY_COMMENT_WHITELIST = [];

/* ---------------------------------------------------------------------------------------------
 * 通用小工具
 * ------------------------------------------------------------------------------------------- */

function walkFiles(dir, filter = () => true, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, filter, out);
    else if (entry.isFile() && filter(full)) out.push(full);
  }
  return out;
}

function walkRepoFiles(dir = ROOT, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = relOf(full);
    if (SKIP_DIR_NAMES.has(entry.name) || SKIP_DIR_PATHS.has(rel)) continue;
    if (entry.isDirectory()) walkRepoFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function srcJsFiles() {
  return walkFiles(SRC_DIR, (file) => file.endsWith('.js')).sort();
}

function gitTrackedFiles() {
  let output;
  try {
    output = execFileSync('git', ['ls-files', '-z'], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return null; // not a git checkout (e.g. an installed npm copy): the check is skipped
  }
  return output.split('\0').filter(Boolean);
}

/* ---------------------------------------------------------------------------------------------
 * JS 注释提取（只认真正的注释；字符串/模板/正则字面量里的文字不算）
 * ------------------------------------------------------------------------------------------- */

/**
 * 扫描 JS 源码并返回所有 // 行注释与 /* ... *\/ 块注释：
 * `{ start, end, line, text }`（start/end 是 0 基 UTF-16 下标，line 从 1 开始）。
 *
 * 这是为卫生检查写的轻量词法扫描：跳过单/双引号字符串、模板字面量（含 ${} 插值）与正则
 * 字面量；正则只用“上一个有意义 token”的启发式判断，对本仓库的纯 JS 模块足够。
 */
function extractComments(source) {
  const comments = [];
  let i = 0;
  let line = 1;
  let lastToken = '';

  const regexAllowed = () => {
    if (lastToken === '') return true;
    if (/^(return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/.test(lastToken)) return true;
    return /^[([{,;:=!?&|+\-*%^~<>]$/.test(lastToken);
  };

  if (source.startsWith('#!')) {
    while (i < source.length && source[i] !== '\n') i += 1;
  }

  while (i < source.length) {
    const c = source[i];
    const d = source[i + 1];
    if (c === '\n') { line += 1; i += 1; continue; }
    if (c === '/' && d === '/') {
      const start = i;
      const startLine = line;
      let j = i + 2;
      while (j < source.length && source[j] !== '\n') j += 1;
      comments.push({ start, end: j, line: startLine, text: source.slice(i, j) });
      i = j;
      continue;
    }
    if (c === '/' && d === '*') {
      const start = i;
      const startLine = line;
      let j = i + 2;
      while (j < source.length && !(source[j] === '*' && source[j + 1] === '/')) {
        if (source[j] === '\n') line += 1;
        j += 1;
      }
      const end = Math.min(source.length, j + 2);
      comments.push({ start, end, line: startLine, text: source.slice(start, end) });
      i = end;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === '\\') {
          if (source[j + 1] === '\n') line += 1;
          j += 2;
          continue;
        }
        if (source[j] === '\n') line += 1;
        if (source[j] === c) { j += 1; break; }
        j += 1;
      }
      lastToken = 'str';
      i = j;
      continue;
    }
    if (c === '`') {
      let j = i + 1;
      const stack = [];
      while (j < source.length) {
        const ch = source[j];
        if (ch === '\\') {
          if (source[j + 1] === '\n') line += 1;
          j += 2;
          continue;
        }
        if (ch === '\n') { line += 1; j += 1; continue; }
        if (ch === '$' && source[j + 1] === '{') { stack.push(0); j += 2; continue; }
        if (stack.length > 0) {
          if (ch === '{') stack[stack.length - 1] += 1;
          else if (ch === '}') {
            if (stack[stack.length - 1] === 0) { stack.pop(); j += 1; continue; }
            stack[stack.length - 1] -= 1;
          }
          if (ch === "'" || ch === '"' || ch === '`') {
            const quote = ch;
            j += 1;
            while (j < source.length) {
              if (source[j] === '\\') { j += 2; continue; }
              if (source[j] === '\n') line += 1;
              if (source[j] === quote) { j += 1; break; }
              j += 1;
            }
            continue;
          }
          if (ch === '/' && source[j + 1] === '/') {
            while (j < source.length && source[j] !== '\n') j += 1;
            continue;
          }
          j += 1;
          continue;
        }
        if (ch === '`') { j += 1; break; }
        j += 1;
      }
      lastToken = 'str';
      i = j;
      continue;
    }
    if (c === '/' && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      while (j < source.length) {
        const ch = source[j];
        if (ch === '\\') { j += 2; continue; }
        if (ch === '\n') break;
        if (ch === '[') inClass = true;
        else if (ch === ']') inClass = false;
        else if (ch === '/' && !inClass) { j += 1; break; }
        j += 1;
      }
      while (j < source.length && /[a-z]/i.test(source[j])) j += 1;
      lastToken = 'regex';
      i = j;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i;
      while (j < source.length && /[A-Za-z0-9_$]/.test(source[j])) j += 1;
      lastToken = source.slice(i, j);
      i = j;
      continue;
    }
    if (/\s/.test(c)) { i += 1; continue; }
    if (/\d/.test(c)) {
      let j = i;
      while (j < source.length && /[0-9a-fx_.]/i.test(source[j])) j += 1;
      lastToken = 'num';
      i = j;
      continue;
    }
    if ((c === '+' || c === '-') && d === c) { lastToken = '++'; i += 2; continue; }
    lastToken = c;
    i += 1;
  }
  return comments;
}

/** 用空格替换注释内容（保留换行），便于按“代码”解析 import 与括号而不会被注释干扰。 */
function stripComments(source) {
  const chars = source.split('');
  for (const comment of extractComments(source)) {
    for (let i = comment.start; i < comment.end; i += 1) {
      if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
    }
  }
  return chars.join('');
}

/* ---------------------------------------------------------------------------------------------
 * 检查 1：临时/备份/打包残留
 * ------------------------------------------------------------------------------------------- */

check('工作区无 *.bak-* / *.orig / *.tmp / *.tgz / *.zip / .ptc-repl-*.js 残留', () => {
  const files = walkRepoFiles();
  const hits = files.filter((file) => {
    const rel = relOf(file);
    if (TEMP_ARTIFACT_WHITELIST.has(rel)) return false;
    return TEMP_ARTIFACT_RE.test(basename(file));
  });
  if (hits.length > 0) {
    throw new Error(`发现 ${hits.length} 个残留：\n${hits.map((file) => `  ${relOf(file)}`).join('\n')}`);
  }
  return `扫描 ${files.length} 个文件，0 个残留（白名单 ${TEMP_ARTIFACT_WHITELIST.size} 项；跳过 ${[...SKIP_DIR_PATHS].join(', ')} 等 .gitignore 允许的本地目录）`;
});

/* ---------------------------------------------------------------------------------------------
 * 检查 2：git 跟踪内容不含 node_modules
 * ------------------------------------------------------------------------------------------- */

check('git 跟踪内容不含 node_modules', () => {
  const tracked = gitTrackedFiles();
  if (tracked === null) return '非 git 检出（例如已安装的 npm 副本），跳过此检查';
  const hits = tracked.filter((file) => file.split('/').includes('node_modules'));
  if (hits.length > 0) throw new Error(`被 git 跟踪的 node_modules 内容：\n${hits.map((file) => `  ${file}`).join('\n')}`);
  return `git ls-files 共 ${tracked.length} 个跟踪文件，0 个 node_modules 路径`;
});

/* ---------------------------------------------------------------------------------------------
 * 检查 3：src 模块可达性（BFS）
 * ------------------------------------------------------------------------------------------- */

function packageEntryFiles() {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const out = [];
  const visit = (value) => {
    if (typeof value === 'string') {
      if (!value.startsWith('./') || value.includes('*') || !/\.m?js$/.test(value)) return;
      out.push(join(ROOT, value));
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item);
    } else if (value && typeof value === 'object') {
      for (const item of Object.values(value)) visit(item);
    }
  };
  visit(pkg.exports);
  if (typeof pkg.main === 'string') visit(pkg.main.startsWith('./') ? pkg.main : `./${pkg.main}`);
  return out;
}

function entryFiles() {
  const scripts = readdirSync(join(ROOT, 'scripts'))
    .filter((name) => name.endsWith('.mjs'))
    .sort()
    .map((name) => join(ROOT, 'scripts', name));
  const candidates = [
    join(ROOT, 'src', 'index.js'),
    join(ROOT, 'client', 'client.js'),
    ...scripts,
    ...packageEntryFiles(),
  ];
  return [...new Set(candidates.filter((file) => existsSync(file)))].sort();
}

function relativeImportSpecifiers(file) {
  const code = stripComments(readFileSync(file, 'utf8'));
  const specs = [];
  for (const m of code.matchAll(/\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.{1,2}\/[^'"]+)['"]/g)) specs.push(m[1]);
  for (const m of code.matchAll(/\bimport\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) specs.push(m[1]);
  return specs;
}

function resolveRelativeImport(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec.split('?')[0]);
  for (const candidate of [base, `${base}.js`, `${base}.mjs`, join(base, 'index.js')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

check('src/**/*.js 全部可从入口沿 import/export 图到达', () => {
  const entries = entryFiles();
  const seen = new Set();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file) || !existsSync(file) || !statSync(file).isFile()) continue;
    seen.add(file);
    if (!/\.m?js$/.test(file)) continue;
    for (const spec of relativeImportSpecifiers(file)) {
      const target = resolveRelativeImport(file, spec);
      if (target !== null && !seen.has(target)) queue.push(target);
    }
  }
  const all = srcJsFiles();
  const unreachable = all.filter((file) => !seen.has(file));
  if (unreachable.length > 0) {
    throw new Error(`从入口不可达的 src 模块（${unreachable.length}）：\n${unreachable.map((file) => `  ${relOf(file)}`).join('\n')}\n入口：${entries.map(relOf).join(', ')}`);
  }
  return `${all.length}/${all.length} 个 src/**/*.js 可达；BFS 入口 ${entries.length} 个（src/index.js、client/client.js、scripts/*.mjs、package.json exports/main）`;
});

/* ---------------------------------------------------------------------------------------------
 * 检查 4：遗留标记
 * ------------------------------------------------------------------------------------------- */

check('src/**/*.js 无 TODO( / FIXME / XXX / HACK 遗留标记', () => {
  const hits = [];
  for (const file of srcJsFiles()) {
    const rel = relOf(file);
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const match = lines[index].match(LEGACY_MARKER_RE);
      if (!match) continue;
      const allowed = LEGACY_MARKER_WHITELIST.some((item) => item.file === rel && item.marker === match[0]);
      if (!allowed) hits.push(`${rel}:${index + 1}: ${match[0]} — ${lines[index].trim().slice(0, 140)}`);
    }
  }
  if (hits.length > 0) throw new Error(`发现 ${hits.length} 个遗留标记：\n${hits.map((hit) => `  ${hit}`).join('\n')}`);
  return `扫描 ${srcJsFiles().length} 个 src 文件，0 个标记（白名单 ${LEGACY_MARKER_WHITELIST.length} 项）`;
});

/* ---------------------------------------------------------------------------------------------
 * 检查 5：历史叙述型注释（只看注释）
 * ------------------------------------------------------------------------------------------- */

/**
 * 历史叙述型关键词：描述“以前怎样、后来改了”的注释都命中。这里刻意不检查字符串/工具描述，
 * 因为那里的 "used to filter OCR lines" 等是功能说明，不是历史叙述。
 */
const HISTORY_PATTERNS = [
  ['used to', /\bused to\b/i],
  ['formerly', /\bformerly\b/i],
  ['previously', /\bpreviously\b/i],
  ['historically', /\bhistorically\b/i],
  ['historical', /\bhistorical\b/i],
  ['old implementation', /\bold implementation\b/i],
  ['before this module existed', /\bbefore this module existed\b/i],
  ['pre-dedup', /\bpre-dedup\b/i],
  ['before the split', /\bbefore the split\b/i],
  ['original inline', /\boriginal inline\b/i],
  ['was hard-coded', /\bwas hard-coded\b/i],
  ['no longer', /\bno longer\b/i],
  ['the original ...', /\bthe original (?:inline|implementation|code|behaviou?r|one-shot|path)\b/i],
  ['中文历史词', /曾用于|曾经|此前|原先|旧实现|旧版|旧路径/],
];

check('src/**/*.js 注释无历史叙述型关键词', () => {
  const hits = [];
  let whitelisted = 0;
  let comments = 0;
  for (const file of srcJsFiles()) {
    const rel = relOf(file);
    for (const comment of extractComments(readFileSync(file, 'utf8'))) {
      comments += 1;
      for (const [label, pattern] of HISTORY_PATTERNS) {
        if (!pattern.test(comment.text)) continue;
        const allowed = HISTORY_COMMENT_WHITELIST.some((item) => item.file === rel && item.pattern.test(comment.text));
        if (allowed) { whitelisted += 1; continue; }
        const excerpt = comment.text.replace(/\s+/g, ' ').trim().slice(0, 180);
        hits.push(`${rel}:${comment.line}: [${label}] ${excerpt}`);
      }
    }
  }
  if (hits.length > 0) throw new Error(`发现 ${hits.length} 处历史叙述型注释：\n${hits.map((hit) => `  ${hit}`).join('\n')}`);
  return `扫描 ${comments} 条注释，0 处命中（白名单豁免 ${whitelisted} 处）；命中只按注释文本判断`;
});

/* ---------------------------------------------------------------------------------------------
 * 检查 6：promo 目录清单
 * ------------------------------------------------------------------------------------------- */

const PROMO_PNGS = ['00-hero.png', '01-cover.png', '02-vision.png', '03-guard-memory.png', '04-indicator.png'];
const PROMO_ASSETS = ['mist-far.png', 'mist-near.png', 'mist-nearb.png', 'mist-far-stopped.png', 'mist-near-stopped.png', 'mist-nearb-stopped.png', 'whale-silver.svg'];
const PROMO_SRC = [
  '00-hero.html',
  '01-cover.html',
  '02-vision.html',
  '03-guard-memory.html',
  '04-indicator.html',
  'pill.css',
  'poster.css',
];
/** `promo/out-compare/` 是可选的性能对比图生成目录（scripts/bench-compare.mjs 产物，不进 npm 包）。 */
const PROMO_GENERATED_DIRS = ['out-compare'];

check('promo/ 只保留 README 声明的 5 张 PNG + 被引用素材 + 源稿与渲染脚本', () => {
  const promoDir = join(ROOT, 'promo');
  if (!existsSync(promoDir)) throw new Error('缺少 promo/ 目录');
  const top = readdirSync(promoDir, { withFileTypes: true });
  const topFiles = top.filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  const topDirs = top.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const expectedFiles = [...PROMO_PNGS, 'render_posters.mjs'].sort();
  if (JSON.stringify(topFiles) !== JSON.stringify(expectedFiles)) {
    throw new Error(`promo/ 顶层文件不符：\n  期望: ${expectedFiles.join(', ')}\n  实际: ${topFiles.join(', ')}`);
  }
  // The comparison output directory is produced locally by the benchmark scripts and is not
  // required in a fresh checkout: only directories that are actually present are expected.
  const optionalDirsPresent = PROMO_GENERATED_DIRS.filter((dir) => existsSync(join(promoDir, dir)));
  const expectedDirs = ['assets', 'src', ...optionalDirsPresent].sort();
  if (JSON.stringify(topDirs) !== JSON.stringify(expectedDirs)) {
    throw new Error(`promo/ 顶层目录不符：\n  期望: ${expectedDirs.join(', ')}\n  实际: ${topDirs.join(', ')}`);
  }

  const assetFiles = readdirSync(join(promoDir, 'assets')).sort();
  if (JSON.stringify(assetFiles) !== JSON.stringify([...PROMO_ASSETS].sort())) {
    throw new Error(`promo/assets 不符：\n  期望: ${[...PROMO_ASSETS].sort().join(', ')}\n  实际: ${assetFiles.join(', ')}`);
  }
  const srcFiles = readdirSync(join(promoDir, 'src')).sort();
  if (JSON.stringify(srcFiles) !== JSON.stringify([...PROMO_SRC].sort())) {
    throw new Error(`promo/src 不符：\n  期望: ${[...PROMO_SRC].sort().join(', ')}\n  实际: ${srcFiles.join(', ')}`);
  }

  // 素材必须与 HTML/CSS 的实际引用一一对应：多出来的没人用，少了源稿会坏图。
  const referenced = new Set();
  for (const file of srcFiles.map((name) => join(promoDir, 'src', name))) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/assets\/([A-Za-z0-9._-]+)/g)) referenced.add(m[1]);
  }
  for (const name of PROMO_ASSETS) {
    if (!referenced.has(name)) throw new Error(`promo/assets/${name} 没有被 promo/src 的任何 HTML/CSS 引用`);
  }
  const extraRefs = [...referenced].filter((name) => !PROMO_ASSETS.includes(name));
  if (extraRefs.length > 0) throw new Error(`promo/src 引用了不存在的素材：${extraRefs.join(', ')}`);

  // README 必须声明 5 张主图（当前链接形如 .../v<version>/promo/<name>.png）。
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const missingInReadme = PROMO_PNGS.filter((name) => !readme.includes(`promo/${name}`));
  if (missingInReadme.length > 0) throw new Error(`README 未引用 promo 主图：${missingInReadme.join(', ')}`);

  const generated = PROMO_GENERATED_DIRS.filter((dir) => existsSync(join(promoDir, dir)));
  const generatedCount = generated.length === 0
    ? 0
    : walkFiles(join(promoDir, generated[0])).length;
  return `5 张 PNG + ${PROMO_ASSETS.length} 个被引用素材 + ${PROMO_SRC.length} 个源稿/样式 + render_posters.mjs；README 引用全部主图；out-compare 生成物 ${generatedCount} 个`;
});

/* ---------------------------------------------------------------------------------------------
 * 汇总
 * ------------------------------------------------------------------------------------------- */

console.log(`\n结果：${passed} 项通过，${failures.length} 项失败`);
if (failures.length > 0) process.exitCode = 1;
