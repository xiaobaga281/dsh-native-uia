import { writeFile, readdir, readFile, mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { classify, classifyClose, classifyLaunch, POLICY } from './guard.js';

const STR = { type: 'string' };
const INT = { type: 'integer' };
const BOOL = { type: 'boolean' };
const JSON_ARR = { type: 'array', items: { type: 'json' } };

function text(value) {
  return [{ type: 'text', text: value }];
}

function str(value, max = 60) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}~` : s;
}

function windowOf(store, windowId) {
  return store.windows.find((w) => w.windowId === String(windowId)) ?? null;
}

function renderWindows(windows) {
  if (windows.length === 0) return '当前没有可见窗口';
  return windows
    .map((w) => `${w.windowId}  pid=${w.pid}  ${str(w.appName, 20)}  "${str(w.title, 60)}"  ${Math.round(w.rect?.w ?? 0)}x${Math.round(w.rect?.h ?? 0)}${w.isForeground ? '  [foreground]' : ''}`)
    .join('\n');
}

// Only the patterns that change what the model can DO with the node. The full UIA list is noise:
// "ScrollItem,Transform,ItemContainer,Window" appears on hundreds of rows and no decision depends
// on it, while Invoke/Value/Toggle/SelectionItem/ExpandCollapse/RangeValue/Scroll are exactly the
// verbs computer_act accepts. Dropping the rest cut the rendered tree by roughly a third without
// removing a single actionable fact — the model reads a smaller tree and finds the control faster.
const ACTIONABLE = new Set([
  'Invoke', 'Value', 'Toggle', 'SelectionItem', 'ExpandCollapse', 'RangeValue', 'Scroll', 'Text',
  'GridItem', 'Selection', 'ItemContainer',
]);

// The verbs a model can actually put in computer_act; narrower than ACTIONABLE, which also carries
// read-only patterns. A node listed here is one the model can act on without a second look.
const ACT_VERBS = new Set(['Invoke', 'Value', 'Toggle', 'SelectionItem', 'ExpandCollapse', 'RangeValue', 'Scroll']);

/**
 * A one-line map of what is actionable, printed before the tree.
 *
 * In a 200-node snapshot only ~22% of nodes accept an action, and they are scattered through
 * chrome the model has to read past. Naming them up front (ref + type + name) means the model can
 * often pick its target from this line and go straight to computer_act, instead of scanning the
 * whole tree — fewer tokens spent and fewer wrong-element guesses. Capped so it cannot become its
 * own wall of text.
 */
function renderActionables(nodes, max = 24) {
  const acts = nodes.filter((n) => (n.patterns ?? []).some((p) => ACT_VERBS.has(p)));
  if (acts.length === 0) return '';
  const shown = acts.slice(0, max).map((n) => `${n.ref}${n.name && n.name.trim() ? ` "${str(n.name, 24)}"` : ''}`);
  const rest = acts.length > shown.length ? ` …另 ${acts.length - shown.length} 个` : '';
  return `可操作元素 ${acts.length} 个：${shown.join('、')}${rest}\n`;
}

function renderTree(nodes, { compact = false, elide = true } = {}) {
  if (nodes.length === 0) return '快照返回 0 个元素';
  const shown = elide ? elideRedundantContainers(nodes) : nodes;
  const lines = shown.length > 0 ? shown : nodes;
  return lines
    .map((n) => {
      const pad = '  '.repeat(Math.min(n.depth ?? 0, 10));
      const acts = (n.patterns ?? []).filter((p) => ACTIONABLE.has(p));
      // `disabled` and `offscreen` are the two flags that change whether acting makes sense; the
      // compact form still carries them because they are decision-relevant, unlike class names.
      const flags = [n.enabled === false ? 'disabled' : '', n.isOffscreen === true ? 'offscreen' : ''].filter(Boolean).join(' ');
      const value = n.value === undefined || n.value === '' ? '' : ` val="${str(n.value, compact ? 24 : 40)}"`;
      const pat = acts.length === 0 ? '' : ` [${acts.join(',')}]`;
      const name = str(n.name, compact ? 32 : 48);
      return `${pad}${n.ref} ${n.controlType} "${name}"${value}${pat}${flags ? ` ${flags}` : ''}`;
    })
    .join('\n');
}

/**
 * Say what the action demonstrably changed, instead of letting "no error" read as "it worked".
 * Act-effect verification is the load-bearing idea in recent GUI-agent work (verify the effect
 * rather than trust the click). We only claim what the worker actually observed: a verify matcher
 * fired, the element's value changed, or nothing observable changed — the last case is a hint to
 * re-observe, not a failure, because most buttons legitimately change no element property.
 */
function renderEffect(r) {
  if (r.performed !== true) return '';
  if (r.verify) return r.verify.matched === true ? ' 效果=校验命中' : ' 效果=校验未命中';
  const hasValue = (r.before ?? '') !== '' || (r.after ?? '') !== '';
  if (!hasValue) return ' 效果=无可观测属性变化（已送达；请再快照确认界面）';
  return r.before === r.after ? ' 效果=属性未变（已送达；请再快照确认界面）' : ' 效果=属性已变';
}

function renderResults(results, performed) {
  const lines = results.map((r) => {
    const mark = r.status === 'passed' ? '通过' : r.status;
    const verify = r.verify ? ` 校验=${r.verify.matched === true ? '命中' : '未命中'}(${r.verify.type ?? '?'})` : '';
    const delivered = r.performed === true && r.status !== 'passed' ? '（动作已执行，勿直接重试）' : '';
    return `${mark} 第 ${r.index} 步 ${r.action ?? ''} ${r.ref ?? ''}${delivered} 耗时 ${r.ms ?? '?'}ms${verify}${renderEffect(r)}${r.detail ? ` ${str(r.detail, 90)}` : ''}`;
  });
  const unverified = results.filter((r) => r.performed === true && !r.verify).length;
  const tail = unverified > 0
    ? `\nperformedCount=${performed}（其中 ${unverified} 步没有校验条件：结果只代表已送达，不代表界面已按预期改变）`
    : `\nperformedCount=${performed}`;
  return `${lines.join('\n')}${tail}`;
}

function preparationFailure(prepared, stepCount) {
  const descriptors = prepared.descriptors ?? [];
  const errors = descriptors.filter((d) => d.error || d.code);
  if (prepared.allResolved === true && descriptors.length === stepCount && errors.length === 0) return '';
  return `批量预检失败，尚未执行任何动作（performedCount=0）。\n${errors.map((d) => `第 ${d.index} 步：${d.code ?? 'unresolved'} ${d.error ?? ''}`).join('\n') || '预检未完整返回所有步骤。'}\n先用 find_text / snapshot 更新定位。后续目标若由前一步才生成，请拆成两批执行；动态名称可使用稳定片段和 nameExact:false。`;
}

/**
 * A descriptor that only resolved by relaxing the match is not a failure — it is a warning that
 * the UI text moved. Saying so turns a silent drift (the classic "回放点错还报成功") into an
 * explicit instruction to re-check with find_text before trusting the batch.
 */
function locatorNotes(descriptors) {
  const drifted = (descriptors ?? []).filter((d) => d && d.degraded === true);
  if (drifted.length === 0) return '';
  const parts = drifted.map((d) => `第 ${d.index} 步 ${d.matchedBy ?? '降级'}(${Math.round((Number(d.score) || 0) * 100)}%)`);
  return `\n⚠ 定位降级 ${drifted.length} 步：${parts.join('、')}。这些步骤的文字与配方不一致，只按归一化/ID 命中；执行前用 find_text 复核。`;
}

function snapshotNotes(snap) {
  const notes = [];
  if (snap.truncated) notes.push('元素树已截断，可收紧过滤条件或提高 maxNodes。');
  if (snap.partialReason) notes.push(`元素树仅部分可读：${Array.isArray(snap.partialReason) ? snap.partialReason.join('；') : snap.partialReason}`);
  return notes.length ? `\n⚠ ${notes.join(' ')}` : '';
}

const CJK = /[\u2e80-\u9fff\uff00-\uffef\u3000-\u303f]/;
const isCjk = (ch) => ch !== undefined && ch !== '' && CJK.test(ch);

/**
 * Windows OCR emits one "word" per CJK character. Rendered raw, a single line of Chinese prose
 * became dozens of one-character click targets — 542 words / 409 targets on one measured window —
 * and each target is meaningless to click or to read. Rebuild visual lines from the bounding boxes
 * so one target is one phrase.
 *
 * Grouping is deliberately conservative: same line (>=60% vertical overlap), horizontal gap no
 * larger than 1.6 character widths (so separate columns never merge), and only the few recent
 * lines are considered (so interleaved baselines cannot chain unrelated rows together).
 */
function groupOcrWords(words, { maxGapFactor = 2.0, lineOverlap = 0.6 } = {}) {
  const usable = (words ?? []).filter((w) => w
    && Number.isFinite(w.cx) && Number.isFinite(w.cy)
    && w.rect && w.rect.w > 0 && w.rect.h > 0
    && String(w.text ?? '').trim() !== '');
  const sorted = usable.slice().sort((a, b) => (a.rect.y - b.rect.y) || (a.rect.x - b.rect.x));
  const lines = [];
  for (const w of sorted) {
    const unit = Math.max(4, Math.min(w.rect.h, w.rect.w));
    let best = null;
    for (let i = lines.length - 1; i >= 0 && i >= lines.length - 4; i--) {
      const candidate = lines[i];
      const overlap = Math.min(candidate.rect.y + candidate.rect.h, w.rect.y + w.rect.h) - Math.max(candidate.rect.y, w.rect.y);
      const minH = Math.min(candidate.rect.h, w.rect.h);
      if (minH <= 0 || overlap / minH < lineOverlap) continue;
      const gap = w.rect.x - (candidate.rect.x + candidate.rect.w);
      if (gap > unit * maxGapFactor || gap < -unit * 2) continue;
      best = candidate; break;
    }
    if (best === null) {
      lines.push({ text: String(w.text), rect: { ...w.rect }, members: [{ cx: w.cx, cy: w.cy }] });
      continue;
    }
    const prev = best.text;
    const prevChar = prev.slice(-1);
    const nextChar = String(w.text)[0];
    const needsSpace = !isCjk(prevChar) && !isCjk(nextChar) && !/\s$/.test(prev);
    best.text = prev + (needsSpace ? ' ' : '') + String(w.text);
    best.members.push({ cx: w.cx, cy: w.cy });
    const right = Math.max(best.rect.x + best.rect.w, w.rect.x + w.rect.w);
    const bottom = Math.max(best.rect.y + best.rect.h, w.rect.y + w.rect.h);
    best.rect.x = Math.min(best.rect.x, w.rect.x);
    best.rect.y = Math.min(best.rect.y, w.rect.y);
    best.rect.w = right - best.rect.x;
    best.rect.h = bottom - best.rect.y;
  }
  return lines.map((l) => ({
    text: l.text,
    words: l.members.length,
    members: l.members,
    rect: l.rect,
    cx: Math.round(l.rect.x + l.rect.w / 2),
    cy: Math.round(l.rect.y + l.rect.h / 2),
  }));
}

/**
 * Drop pass-through containers from the RENDERED view only (refs stay valid: they were minted
 * worker-side). A chain of unnamed Pane/Group/Document nodes exists to carry layout, not to be
 * acted on, and it costs indentation on every child. Measured motivation: accessibility-tree
 * redundancy is the dominant cost for GUI agents, and removing it raised success while cutting
 * tokens sharply (A11y-Compressor, ACL 2026). Only nodes with no name AND no actionable verb are
 * removed, so nothing the model can act on disappears.
 */
const PASS_THROUGH = new Set(['Pane', 'Group', 'Document', 'Custom', 'Window']);
function elideRedundantContainers(nodes) {
  const out = [];
  const effByDepth = [];
  for (const node of nodes) {
    const depth = Math.max(0, Math.min(20, Number(node.depth ?? 0)));
    const parentEff = depth === 0 ? -1 : (effByDepth[depth - 1] ?? depth - 1);
    const unnamed = String(node.name ?? '').trim() === '';
    const acts = (node.patterns ?? []).filter((p) => ACT_VERBS.has(p));
    const redundant = unnamed && acts.length === 0 && PASS_THROUGH.has(String(node.controlType));
    effByDepth[depth] = parentEff + (redundant ? 0 : 1);
    if (!redundant) out.push({ ...node, depth: Math.max(0, effByDepth[depth]) });
  }
  return out;
}

/**
 * Decide which OCR text is NOT already addressable through the element tree, and where to click.
 * Exported as a pure function so the same rule is used by the tool, the unit tests and the live
 * A/B measurement — a rule that only exists inside a tool handler cannot be tested or compared.
 */
const OCR_COVER = new Set(['Button', 'Edit', 'Text', 'Hyperlink', 'ListItem', 'MenuItem', 'CheckBox', 'RadioButton', 'TabItem', 'ComboBox', 'Slider', 'Spinner', 'TreeItem', 'DataItem', 'HeaderItem', 'Link']);
function ocrCoverers(nodes) {
  return (nodes ?? []).filter((n) => OCR_COVER.has(String(n.controlType))
    && String(n.name ?? '').trim() !== ''
    && n.rect && n.rect.w > 0 && n.rect.h > 0
    && n.isOffscreen !== true);
}
function ocrTargets(nodes, words) {
  const coverers = ocrCoverers(nodes);
  const inRect = (r, x, y) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
  const covered = (x, y) => coverers.some((n) => inRect(n.rect, x, y));
  const grouped = groupOcrWords(words);
  const targets = [];
  for (const ln of grouped) {
    const open = (ln.members ?? []).filter((m) => !covered(m.cx, m.cy));
    if (open.length === 0) continue;
    targets.push({ text: ln.text, words: ln.words, openWords: open.length, cx: open[0].cx, cy: open[0].cy, rect: ln.rect });
  }
  return { grouped, targets, coverers };
}

async function aborted(signal) {
  if (signal?.aborted === true) {
    const error = new Error('cancelled by the caller; any action already delivered to the desktop is not rolled back');
    error.code = 'cancelled';
    throw error;
  }
}

export function registerTools(ctx, { worker, store, dataDir, owned, finishRun, activity }) {
  const recipeDir = join(dataDir, 'recipes');
  const disposers = [];

  /**
   * Turn-end without a turn hook.
   *
   * The host exposes no public "the agent finished this turn" event a plugin can subscribe to
   * (afterResponse is ACP-internal), so the run cannot be closed from a callback. What IS
   * observable is the thing that actually matters: whether the model is still driving the
   * desktop. Every tool call in this file goes through `touch()`, so a model that stops calling
   * tools starts a countdown instead of leaving the capsule up until the 300 s lease expires —
   * the "agent 用完御屏后不会主动关闭" complaint. The lease stays the outer backstop; this is the
   * faster inner one, and it fires only while a run is actually lit.
   *
   * Deliberately NOT a heartbeat: it never renews anything. It is armed by work and disarmed by
   * finishing, so an idle session cannot keep the overlay alive.
   */
  const idleMs = Number(process.env.DSH_NATIVE_UIA_IDLE_MS ?? 20000);
  let idleTimer = null;
  const disarmIdle = () => {
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = null;
  };
  const touch = () => {
    disarmIdle();
    // Only arm while the overlay is lit: a read-only session that never started a run must not
    // schedule a teardown for a run that does not exist.
    if (store.running !== true) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (store.running !== true) return;
      store.line(`工具调用已静默 ${Math.round(idleMs / 1000)} 秒，自动收尾本轮`, 'info');
      void finishRun({ summary: '' });
    }, idleMs);
    idleTimer.unref?.();
  };

  const refuse = (outcome, extra) => {
    store.counters.refused++;
    const entry = store.block({
      reason: `策略拒绝：${outcome.refusal}`,
      raw: extra ?? null,
    });
    return `[已拦截 ${entry.id}] ${outcome.refusal} 被本插件策略禁止。${outcome.advice}`;
  };

  /**
   * One registration point, so "did the model touch the desktop?" is answered once for all
   * eighteen tools instead of in every execute(). The wrapper keeps the original `this`, the
   * marker that `defineTool` puts on the definition, and the return value; it only observes.
   */
  const register = (definition) => {
    const execute = definition.execute;
    if (typeof execute === 'function') {
      definition.execute = async function wrapped(args, exec) {
        touch();
        try {
          return await execute.call(this, args, exec);
        } finally {
          touch();
        }
      };
    }
    return ctx.tools.register(definition);
  };

  disposers.push(register(defineTool({
    name: 'computer_windows',
    description: 'List the visible top-level windows on this desktop with their windowId, process and title. Call this before any other desktop work.',
    parameters: {
      app: { ...STR, description: 'Optional case-insensitive filter on process name or title' },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    isConcurrencySafe: true,
    async execute(args, exec) {
      await aborted(exec.signal);
      const result = await worker.call('list_windows', {});
      let windows = result.windows ?? result ?? [];
      if (args.app) {
        const needle = String(args.app).toLowerCase();
        windows = windows.filter((w) => `${w.appName} ${w.title}`.toLowerCase().includes(needle));
      }
      store.setWindows(windows);
      return renderWindows(windows);
    },
  })));

  disposers.push(register(defineTool({
    name: 'computer_snapshot',
    description: 'Read a window UI Automation tree and return its interactive elements with short refs (e1, e2, ...). Refs belong to one revision of one window: a newer snapshot invalidates the older refs. This is the primary observation channel and needs no vision model.',
    parameters: {
      windowId: { ...STR, required: true, description: 'windowId from computer_windows' },
      controlType: { ...STR, description: 'Keep only these control types, e.g. "Button,Edit,MenuItem"' },
      nameContains: { ...STR, description: 'Keep only elements whose name contains this text' },
      includeOffscreen: { ...BOOL, description: 'Include offscreen elements (default false)' },
      maxNodes: { ...INT, description: 'Node budget for one snapshot (default 200). Raise it only when a truncated tree actually hid the control you need.' },
      compact: { ...BOOL, description: 'Tighter rendering: shorter names and values. Use on large trees you are only scanning.' },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    isConcurrencySafe: true,
    async execute(args, exec) {
      await aborted(exec.signal);
      // 200, not 300: every node costs a COM round-trip (~5-18 ms) AND tokens, and the tail of a
      // big tree is usually chrome the model never acts on. A truncated tree says so and names the
      // two ways out (tighter filter or a higher maxNodes), so the default trades a rare extra call
      // for a materially faster, smaller snapshot on the common case.
      const result = await worker.call('snapshot', {
        windowId: args.windowId,
        maxNodes: args.maxNodes ?? 200,
        filter: {
          controlType: args.controlType,
          nameContains: args.nameContains,
          includeOffscreen: args.includeOffscreen,
        },
      });
      const nodes = result.nodes ?? [];
      store.setTree(nodes, { windowId: args.windowId, revision: result.revision });
      store.setTarget(windowOf(store, args.windowId) ?? { windowId: args.windowId });
      const head = `窗口 ${args.windowId} 第 ${result.revision} 版：${nodes.length} 个元素${result.truncated === true ? '（已截断——收紧过滤条件、用 find_text 定位，或提高 maxNodes）' : ''}`;
      return `${head}${snapshotNotes(result)}\n${renderActionables(nodes)}${renderTree(nodes, { compact: args.compact === true })}`;
    },
  })));

  disposers.push(register(defineTool({
    name: 'computer_find_text',
    description: 'Find elements by visible text in one window WITHOUT pulling the whole tree: returns each match with its clickable screen center and a `by` descriptor. Use it to locate one control in a big window (a full snapshot would be huge), to get coordinates for computer_click, or to build computer_run steps whose `by` survives layout drift. This is the named command the click guidance refers to ("find_text center").',
    parameters: {
      windowId: { ...STR, required: true, description: 'windowId from computer_windows' },
      text: { ...STR, required: true, description: 'text to look for in element names/values' },
      exact: { ...BOOL, description: 'exact match instead of substring (default false)' },
      max: { ...INT, description: 'max matches to return (default 60)' },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    isConcurrencySafe: true,
    async execute(args, exec) {
      await aborted(exec.signal);
      const text0 = String(args.text ?? '');
      if (text0 === '') return 'computer_find_text 需要非空 text';
      const result = await worker.call('find_text', {
        windowId: args.windowId,
        text: text0,
        exact: args.exact === true,
        max: args.max,
      });
      const matches = result.matches ?? [];
      if (matches.length === 0) {
        return `窗口 ${args.windowId}（第 ${result.revision ?? '?'} 版）扫描 ${result.scanned ?? '?'} 个元素：没有包含 "${str(text0, 40)}" 的元素${args.exact === true ? '（精确匹配模式）' : ''}`;
      }
      // Ranking, not just filtering. Searching "插件" in this very window returns the window's own
      // Pane and Document first — both carry the title, both are 1941x1243, and clicking either just
      // focuses the window. The real Button was third. A model reading top-down picks match #1 and
      // "misses the click" even though the coordinates were perfect.
      //
      // The ranking is a small explicit cost, most important first:
      //   1. offscreen last — a hit outside the viewport cannot be clicked without scrolling, so it
      //      must never outrank something already visible;
      //   2. containers (Pane/Document/Window/Group) last — clicking them only focuses the window;
      //   3. TreeItem/ListItem demoted — a sidebar session title carries SelectionItem and so
      //      "looks actionable", but it is navigation, not the control the model is after;
      //   4. real commands (Button/MenuItem/Tab/CheckBox/...) first.
      // Text is deliberately NOT actionable: it carries the Text pattern, and treating that as an
      // action made every paragraph of the chat log compete with the menu item being searched for.
      const CONTAINERS = new Set(['Pane', 'Document', 'Window', 'Group', 'Custom']);
      const NAVIGATION = new Set(['TreeItem', 'ListItem', 'DataItem']);
      const COMMANDS = new Set(['Button', 'MenuItem', 'Tab', 'TabItem', 'CheckBox', 'RadioButton', 'ComboBox', 'Edit', 'SplitButton', 'Hyperlink', 'Slider', 'Spinner']);
      const isContainer = (m) => CONTAINERS.has(m.controlType);
      const isCommand = (m) => COMMANDS.has(m.controlType) && (m.patterns ?? []).some((p) => ACT_VERBS.has(p));
      const isNavigation = (m) => NAVIGATION.has(m.controlType);
      const actionable = (m) => (m.patterns ?? []).some((p) => ACT_VERBS.has(p));
      const rank = (m) => {
        if (m.isOffscreen === true) return 5;   // unreachable without scrolling
        if (isContainer(m)) return 4;
        if (isNavigation(m)) return 3;          // sidebar/list rows: navigation, not the target
        if (isCommand(m)) return 0;             // a real command with a working pattern
        if (actionable(m)) return 1;            // actionable but an unusual control type
        return 2;                               // plain Text: readable, not clickable
      };
      const ranked = [...matches].map((m, i) => ({ m, i }))
        .sort((a, b) => {
          const d = rank(a.m) - rank(b.m);
          return d !== 0 ? d : a.i - b.i;   // stable: keep the scan order inside a tier
        })
        .map((x) => x.m);
      const lines = ranked.map((m, i) => {
        const flags = [m.enabled === false ? 'disabled' : '', m.isOffscreen === true ? 'offscreen' : ''].filter(Boolean).join(' ');
        // Say out loud when a hit is a container: "这个点了只是聚焦窗口" is exactly the mistake the
        // ranking is trying to prevent, and a label survives whatever order the model reads in.
        const hint = isContainer(m) && !actionable(m) ? ' ←容器，click 只会聚焦窗口' : '';
        const acts = (m.patterns ?? []).filter((p) => ACT_VERBS.has(p));
        const actStr = acts.length === 0 ? '' : ` 可作=${acts.join(',')}`;
        // Same-name collisions are the other half of "点不准": this window has both a Button "插件"
        // and a Text "插件", and clicking the Text does nothing visible. When other hits share this
        // exact name, name the count and say which one to take.
        const twins = ranked.filter((o) => o !== m && o.name === m.name).length;
        const twinHint = twins > 0
          ? (actionable(m) ? ` (同名 ${twins + 1} 个，这个可操作)` : ` (同名 ${twins + 1} 个，这个不可操作——别选它)`)
          : '';
        const refStr = m.ref ? ` ref=${m.ref}` : '';
        return `${i + 1}. ${m.controlType} "${str(m.name, 48)}" 中心=(${m.center?.x},${m.center?.y})${refStr}${actStr}${m.className ? ` class=${str(m.className, 24)}` : ''}${flags ? ` ${flags}` : ''}${hint}${twinHint} by=${JSON.stringify(m.by)}`;
      });
      const head = `窗口 ${args.windowId}（第 ${result.revision ?? '?'} 版）扫描 ${result.scanned ?? '?'} 个元素，命中 ${matches.length} 个"${str(text0, 40)}"${args.exact === true ? '（精确）' : ''}（可见命令元素在前，容器/侧栏行/屏外元素在后）：`;
      return `${head}\n${lines.join('\n')}\n带 ref 的项可直接用 computer_act；没有 ref 的用 computer_click 传中心坐标；by 描述符可放进 computer_run/computer_replay 的 steps。`;
    },
  })));

  disposers.push(register(defineTool({
    name: 'computer_parse',
    description: 'One fused, actionable view of a window for a model that cannot see the screen: the UIA tree PLUS OCR of the rendered pixels. Text that Windows OCR reads but no named UIA element already covers is appended as clickable pseudo-targets (screen x,y). This is how you drive self-drawn / UIA-hostile apps (canvas UIs, custom toolkits, some Electron/Qt/Java apps, games) where computer_snapshot returns almost nothing. Use the listed x,y with computer_click; use a ref with computer_act for real UIA elements. Adds no model — OCR is the OS component, the shim is ~7 KB.',
    parameters: {
      windowId: { ...STR, required: true, description: 'windowId from computer_windows' },
      maxNodes: { ...INT, description: 'UIA node budget (default 300)' },
      includeUia: { ...BOOL, description: 'also list the UIA interactive elements (default true)' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 45000,
    async execute(args, exec) {
      await aborted(exec.signal);
      const winId = String(args.windowId);
      const snap = await worker.call('snapshot', { windowId: winId, maxNodes: args.maxNodes });
      store.setTree(snap.nodes ?? [], { windowId: winId, revision: snap.revision });
      store.setTarget(windowOf(store, winId) ?? { windowId: winId });
      let ocr = null;
      let ocrError = '';
      try {
        ocr = await worker.call('ocr', { windowId: winId }, { timeoutMs: 40000 });
      } catch (error) {
        await aborted(exec.signal);
        ocrError = `${error.code ?? 'ocr_failed'}: ${error.message ?? error}`;
      }
      const nodes = snap.nodes ?? [];
      const words = ocr?.words ?? [];
      // Only a real control or label "covers" text. A big container (Window/Pane/Document/Group)
      // merely encloses the whole client area — if it counted, OCR would be suppressed on exactly
      const { grouped, targets: gapLines } = ocrTargets(nodes, words);
      const lines = [];
      lines.push(`窗口 ${winId}（第 ${snap.revision ?? '?'} 版）：UIA ${nodes.length} 元素 / OCR ${words.length} 词合并为 ${grouped.length} 行，其中 ${gapLines.length} 行有 UIA 没读到的可点文字。${snapshotNotes(snap)}`);
      if (ocrError) lines.push(`⚠ OCR 不可用（${str(ocrError, 240)}），以下 UIA 结果仍然可用。`);
      if (gapLines.length > 0) {
        lines.push('— OCR 可点击目标（computer_click 传这些 x,y；一行一个目标，点是没被 UIA 覆盖的那部分）—');
        for (const g of gapLines.slice(0, 120)) {
          const partial = g.openWords < g.words ? ` (${g.words - g.openWords}/${g.words} 字已被 UIA 覆盖)` : '';
          lines.push(`  "${str(g.text, 60)}"  (${g.cx},${g.cy})${partial}`);
        }
        if (gapLines.length > 120) lines.push(`  …另 ${gapLines.length - 120} 行省略`);
      }
      if (args.includeUia !== false) {
        const inter = nodes
          .filter((n) => Array.isArray(n.patterns) && n.patterns.length > 0)
          .sort((a, b) => Number(a.isOffscreen === true) - Number(b.isOffscreen === true));
        const off = inter.filter((n) => n.isOffscreen === true).length;
        lines.push(`— UIA 可操作元素 ${inter.length} 个${off > 0 ? `（其中 ${off} 个屏外，坐标不可直接点，需先滚动或调整窗口）` : ''}（computer_act 传 ref）—`);
        for (const n of inter.slice(0, 80)) {
          const c = n.rect ? `(${Math.round(n.rect.x + n.rect.w / 2)},${Math.round(n.rect.y + n.rect.h / 2)})` : '';
          const off = n.isOffscreen === true ? ' 屏外' : '';
          lines.push(`  ${n.ref ?? '-'} ${n.controlType} "${str(n.name, 40)}" ${c}${off}`);
        }
        if (inter.length > 80) lines.push(`  …另 ${inter.length - 80} 个省略`);
      }
      return lines.join('\n');
    },
  })));

  disposers.push(register(defineTool({
    name: 'computer_act',
    description: 'Perform one UI Automation action on one element by its ref from a current snapshot: invoke | set_value | toggle | select | expand | collapse | scroll_up | scroll_down | focus | text_append. Delivered in the background: the cursor does not move and focus is not stolen.',
    parameters: {
      windowId: { ...STR, required: true },
      ref: { ...STR, required: true, description: 'Element ref from the newest snapshot of this window' },
      action: { type: 'string', enum: ['invoke', 'set_value', 'toggle', 'select', 'expand', 'collapse', 'scroll_up', 'scroll_down', 'focus', 'text_append'], required: true },
      value: { ...STR, description: 'Text for set_value / text_append' },
      revision: { ...INT, description: 'The revision the ref came from; omit to use the newest snapshot' },
      verify: { type: 'json', description: 'Optional {type, expect, timeoutMs} check run locally right after the action' },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    timeoutMs: 60000,
    async execute(args, exec) {
      await aborted(exec.signal);
      const label = `${args.action} ${args.ref}${args.value ? ` "${str(args.value, 30)}"` : ''}`;
      const described = await worker.call('describe', { ref: args.ref });
      const outcome = classify({ action: args.action, descriptor: described });
      if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_act', ...args, descriptor: described });
      const result = await worker.call('act', {
        ref: args.ref,
        action: args.action,
        value: args.value,
        revision: args.revision,
        verify: args.verify,
        mode: store.pointerMode,
      });
      store.actionDone(1);
      store.step({ label, status: result.status ?? (result.applied === false ? 'failed' : 'passed'), ms: result.ms, verify: result.verify?.type ? `${result.verify.type}:${result.verify.matched === true ? 'matched' : 'unmatched'}` : null, detail: result.detail });
      // Only show before/after when the element actually has a value to show. A Button reports an
      // empty Value, and printing before="" after="" invites the reader to think "nothing changed".
      const hasValue = (v) => v !== undefined && v !== null && String(v) !== '';
      const state = (hasValue(result.before) || hasValue(result.after))
        ? ` before=${JSON.stringify(result.before ?? null)} after=${JSON.stringify(result.after ?? null)}`
        : '';
      // A warning must name a real failure. before===after is NOT one: `before`/`after` read the
      // element's Value, and a Button has no Value at all — so every successful invoke on a normal
      // button reported before="" after="" and got flagged as "no state change". The honest test is
      // the element's own capabilities: if it exposes no pattern for this verb, the call could not
      // have done anything; if it does, the pattern ran and the caller should verify with `verify`
      // (or a fresh snapshot) rather than be told its action was a no-op.
      const NEEDED = {
        invoke: ['Invoke', 'LegacyIAccessible'],
        set_value: ['Value', 'LegacyIAccessible'],
        text_append: ['Value'],
        toggle: ['Toggle'],
        select: ['SelectionItem'],
        expand: ['ExpandCollapse'],
        collapse: ['ExpandCollapse'],
        scroll_up: ['Scroll', 'ScrollItem'],
        scroll_down: ['Scroll', 'ScrollItem'],
        focus: ['Invoke', 'SelectionItem', 'ExpandCollapse', 'Value', 'Text', 'Scroll', 'ScrollItem'],
      };
      const have = Array.isArray(described?.availablePatterns) ? described.availablePatterns : [];
      const need = NEEDED[String(args.action)] ?? [];
      const capable = need.length === 0 || need.some((p) => have.includes(p));
      const noop = result.applied === false || !capable;
      const warn = noop
        ? `\n⚠ 这一步没有真正执行：${args.ref}（${described?.controlType ?? '未知类型'}）不支持 ${args.action}。`
          + `它支持的是 [${have.join(',') || '无'}]。`
          + `改用支持该动作的元素，或换一个动作（例如这类元素通常用 focus 或直接 click 坐标）。`
        : '';
      return `${result.applied === false ? '未执行' : '已执行'} ${label}，耗时 ${result.ms ?? '?'}ms${state}${result.detail ? ` ${str(result.detail, 160)}` : ''}${warn}`;
    },
  })));

  disposers.push(register(defineTool({
    name: 'computer_run',
    description: 'Execute a planned batch of desktop actions in one call. All targets must already exist before the batch starts; split a menu-opening action from actions on its newly created items. Use refs or by descriptors with name, nameExact (default true), controlType, className, automationId, nth or nearPoint. For changing labels, use a stable substring with nameExact:false. Every step is policy-checked; performedCount counts delivered actions even if their verification fails.',
    parameters: {
      windowId: { ...STR, required: true },
      goal: { ...STR, required: true, description: 'One sentence describing the outcome this batch produces; stored with the recipe' },
      steps: { ...JSON_ARR, required: true, description: '[{ref|by, action, value?, verify?, timeoutMs?}]' },
      saveRecipe: { ...BOOL, description: 'Save a replayable recipe when every step passes (default true)' },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    timeoutMs: 180000,
    async execute(args, exec) {
      await aborted(exec.signal);
      const steps = Array.isArray(args.steps) ? args.steps : [];
      if (steps.length === 0) return 'computer_run 需要非空的 steps 数组';
      const prepared = await worker.call('prepare_batch', { steps, windowId: args.windowId });
      const prepError = preparationFailure(prepared, steps.length);
      if (prepError) {
        store.step({ label: `批量「${str(args.goal, 40)}」`, kind: 'batch', status: 'failed', detail: prepError });
        return prepError;
      }
      const descriptors = prepared.descriptors ?? [];
      for (let i = 0; i < steps.length; i++) {
        const outcome = classify({ action: String(steps[i]?.action ?? ''), descriptor: descriptors[i] });
        if (outcome.verdict === 'deny') {
          store.step({ label: `批量「${str(args.goal, 40)}」`, kind: 'batch', status: 'blocked', detail: `第 ${i} 步：${outcome.refusal}` });
          return `${refuse(outcome, { tool: 'computer_run', goal: args.goal, stepIndex: i, step: steps[i], descriptor: descriptors[i] ?? null })}\n这一批一个动作都没执行（performedCount=0）。`
            + '\n去掉或替换被拒的那一步，再重新提交整批。';
        }
      }
      const committed = await worker.call('commit_batch', { revision: prepared.revision, steps, windowId: args.windowId, mode: store.pointerMode });
      const results = committed.results ?? [];
      for (const r of results) {
        store.step({ label: `第 ${r.index} 步 ${r.action} ${r.ref ?? ''}`, status: r.status, ms: r.ms, verify: r.verify, detail: r.detail });
      }
      store.actionDone(committed.performedCount ?? results.filter((r) => r.performed === true).length);
      const allPassed = committed.stoppedAt === null && results.length === steps.length && results.every((r) => r.status === 'passed');
      let recipeNote = '';
      if (allPassed && args.saveRecipe !== false) {
        const name = await saveRecipe(recipeDir, {
          goal: args.goal,
          window: descriptors[0]?.ownerWindow ?? windowOf(store, args.windowId),
          revision: prepared.revision,
          steps: steps.map((step, i) => ({
            action: step.action,
            value: step.value,
            verify: step.verify,
            by: step.by ? structuredClone(step.by) : (descriptors[i] ? {
              name: descriptors[i].name,
              controlType: descriptors[i].controlType,
              className: descriptors[i].className,
              automationId: descriptors[i].automationId,
            } : null),
          })),
        });
        recipeNote = `\n已存配方：${name}（之后用 computer_replay 回放）`;
      }
      const stopped = committed.stoppedAt === null ? '' : `\n在第 ${committed.stoppedAt} 步停下：先重新 computer_snapshot 再继续，桌面状态可能已经和你规划时不一样了。`;
      return `${renderResults(results, committed.performedCount ?? 0)}${stopped}${recipeNote}${locatorNotes(descriptors)}`;
    },
  })));

  disposers.push(register(defineTool({
    name: 'computer_capture',
    description: 'Capture the screen as a PNG while it stays in the background: scope="window" (default) captures one window, scope="screen" captures the whole desktop across every monitor. Pixels are a fallback channel for canvas-drawn or accessibility-hostile surfaces; prefer computer_snapshot. The PNG is downscaled to maxDim, so the result includes a coordinateMap to convert image pixels to screen pixels for computer_click. Pass maxDim=0 for native 1:1 physical pixels.',
    parameters: {
      windowId: { ...STR, description: 'windowId for scope="window" (required there); ignored for scope="screen"' },
      scope: { type: 'string', enum: ['window', 'screen'], description: 'window (default) = one window; screen = the whole desktop, all monitors' },
      maxDim: { ...INT, description: 'cap the LONGER edge in px to bound tokens; not a target width. Omitted = native 1:1 (scale 1, real pixels) for both scopes. Pass a number to trade size for tokens; 0 means native 1:1 explicitly.' },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    timeoutMs: 60000,
    async execute(args, exec) {
      await aborted(exec.signal);
      const scope = args.scope === 'screen' ? 'screen' : 'window';
      const capArgs = {};
      // Both scopes default to native 1:1: a silently downscaled capture reads as "the screen was
      // cut off" and forces the model to do scale arithmetic. Passing maxDim opts into downscaling.
      if (typeof args.maxDim === 'number' && Number.isFinite(args.maxDim)) capArgs.maxDim = args.maxDim;
      if (scope === 'screen') {
        // nothing else to prepare; the worker measures the virtual screen itself
      } else {
        if (args.windowId === undefined || String(args.windowId) === '') {
          return 'scope="window" 需要 windowId；要截整个桌面请传 scope="screen"。';
        }
        capArgs.windowId = String(args.windowId);
      }
      // A DESKTOP capture samples the composited screen, so it would contain our own topmost
      // indicator (and, when the preview is open, a recursive screenshot of itself). Hide it for
      // exactly the GDI sampling window, then restore the same run phase.
      // A WINDOW capture uses PrintWindow(hwnd), which renders that window alone and therefore
      // never contains the overlay — suspending there would only add a visible flicker for nothing.
      const capture = () => worker.call(scope === 'screen' ? 'capture_screen' : 'capture', capArgs, { timeoutMs: 45000 });
      const result = scope === 'screen' && activity?.withoutIndicator
        ? await activity.withoutIndicator(capture)
        : await capture();
      const png = Buffer.from(result.pngBase64 ?? '', 'base64');
      const file = join(dataDir, `${scope === 'screen' ? 'screen' : 'capture'}-${Date.now()}.png`);
      await mkdir(dataDir, { recursive: true });
      await writeFile(file, png);
      store.setScreenshot({ path: file, windowId: args.windowId, scope, width: result.width, height: result.height, method: result.method, blank: result.blank === true, bytes: png.length });
      // Captures are throwaway observations, but each call wrote a new timestamped file with no
      // cleanup — unbounded growth on a tight disk. Prune to the newest few (best-effort: a failed
      // delete must never fail the capture the user asked for).
      try {
        const names = (await readdir(dataDir)).filter((n) => /^(capture|screen)-\d+\.png$/.test(n)).sort();
        for (const stale of names.slice(0, Math.max(0, names.length - 12))) {
          try { await unlink(join(dataDir, stale)); } catch { /* gone already */ }
        }
      } catch { /* readdir failed; leave captures as-is */ }
      // Say what the mapping MEANS, not what it usually means. At scale 1 the image pixels ARE
      // screen pixels, so "已缩放、不能直接当屏幕坐标点" was flatly wrong and pushed the model to
      // do arithmetic it did not need (or to distrust a perfect coordinate).
      const native = result.scaleX === 1 && result.scaleY === 1;
      const mapLine = result.coordinateMap
        ? (native
          ? `\n截图像素 = 屏幕像素（scale 1，原生 1:1）：${result.coordinateMap}。可以直接点击图像中的坐标。`
          : `\n截图像素→屏幕坐标（给 computer_click 用）：${result.coordinateMap}。截图 ${result.imageWidth}x${result.imageHeight} 已缩放，需按地图换算。`)
        : '';
      // A blank capture used to be reported as a success with a tiny image, which reads as "the
      // screen is small" instead of "this surface could not be painted". Say which it is.
      const blank = result.blank === true
        ? '\n⚠ 截图是空白的：这个表面没法用当前方式绘制（窗口最小化/被遮挡，或会话已锁屏）。元素树仍是可信通道；整屏可用 scope="screen"。'
        : '';
      const sizeNote = result.screenRect
        ? `\n屏幕实际尺寸（实测，非硬编码）：${result.screenRect.w}x${result.screenRect.h}，原点 (${result.screenRect.x},${result.screenRect.y})。`
        : '';
      return `已截取 ${scope === 'screen' ? '整个桌面' : `窗口 ${args.windowId}`} ${result.width}x${result.height}，方式 ${result.method}（${png.length} 字节）\n路径：${file}${sizeNote}${mapLine}${blank}\n如果你的模型路由声明了 image 输入，对这个路径调用 read_image 就能看像素；元素树仍然是主通道。`;
    },
  })));

  disposers.push(register(defineTool({
    name: 'computer_launch',
    description: 'Start an application and wait until its window appears (polled). Returns its windowId.',
    parameters: {
      app: { ...STR, required: true, description: 'Executable, store alias (notepad, calc, mspaint), URI, or absolute path' },
      args: { ...JSON_ARR, description: 'Argument list' },
      timeoutMs: { ...INT },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    timeoutMs: 60000,
    async execute(args, exec) {
      await aborted(exec.signal);
      const outcome = classifyLaunch(args.app);
      if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_launch', app: args.app });
      const result = await worker.call('launch', { app: args.app, args: args.args, timeoutMs: args.timeoutMs });
      // Close authority is claimed per window identity inside one worker session.
      // A Win11 store app can fold a new document into a window the user already
      // owns under the same process, so a pid-keyed claim would hand the model
      // permission to close unrelated user documents.
      if (result.matchedBy === 'new-window' && result.windowId !== undefined) {
        owned.set(`${worker.epoch}:${result.windowId}`, { hwnd: result.hwnd, pid: result.ownerPid ?? result.pid });
      }
      store.step({ label: `启动 ${str(args.app, 24)}`, kind: 'lifecycle', status: 'passed', ms: result.appearedMs, detail: `pid=${result.pid} window=${result.windowId}` });
      return `已启动 ${args.app}：pid=${result.pid} windowId=${result.windowId} 窗口出现耗时=${result.appearedMs}ms`;
    },
  })));

  disposers.push(register(defineTool({
    name: 'computer_close',
    description: 'Close a window you opened in this session. Application exit is blocked by policy, so a window the plugin did not launch cannot be closed.',
    parameters: {
      windowId: { ...STR, required: true },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    timeoutMs: 30000,
    async execute(args) {
      const win = windowOf(store, args.windowId);
      const claim = owned.get(`${worker.epoch}:${args.windowId}`);
      const ownedNow = win !== null && claim !== undefined && (claim.hwnd === undefined || win.hwnd === claim.hwnd);
      const outcome = classifyClose({ ...win, ownedByPlugin: ownedNow });
      if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_close', windowId: args.windowId, window: win });
      const result = await worker.call('close_window', { windowId: args.windowId });
      store.step({ label: `关闭窗口 ${args.windowId}`, kind: 'lifecycle', status: 'passed', ms: result.ms, detail: result.method });
      return `已关闭窗口 ${args.windowId}，方式 ${result.method ?? 'WM_CLOSE'}`;
    },
  })));

  disposers.push(register(defineTool({
    name: 'computer_wait',
    description: 'Wait for a desktop condition instead of guessing sleeps: {type:"element_appears"|"element_gone"|"name_contains"|"value_equals"|"value_changed"|"enabled_is", by|ref, expect}. element_appears/element_gone take a `by` descriptor and need no ref; every other type must name its target with `ref` or `by`, otherwise the wait has nothing to measure and fails with "target missing". Resolves locally inside the worker.',
    parameters: {
      windowId: { ...STR, required: true },
      condition: { type: 'json', required: true, description: '{type, expect?, by?, ref?} — see the tool description for which types need a target' },
      timeoutMs: { ...INT },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    timeoutMs: 90000,
    async execute(args) {
      const cond = args.condition ?? {};
      const type = String(cond.type ?? '');
      // Catch the mistake before the worker burns its whole timeout: the four measurement types
      // read a property of ONE element, so without ref/by there is nothing to measure. The old
      // path returned "matched:false, error:element_gone" after waiting the full budget, which
      // reads as "the element disappeared" rather than "you never named one".
      const needsTarget = ['name_contains', 'value_equals', 'value_changed', 'no_change', 'enabled_is'].includes(type);
      const hasTarget = [cond.ref, cond.by].some((v) => v !== undefined && v !== null && (typeof v === 'string' ? v !== '' : true));
      if (needsTarget && !hasTarget) {
        return `条件 type="${type}" 需要指定 ref 或 by（它要读某个元素的属性来判定）。
例如：{type:"name_contains", by:{controlType:"Button", name:"确定"}, expect:"确定"}
或先 snapshot 拿到 ref，再用 {type:"value_equals", ref:"e12", expect:"..."}。
如果只是想等元素出现/消失，用 type:"element_appears" 或 "element_gone"（它们只需要 by）。`;
      }
      const result = await worker.call('wait', { windowId: args.windowId, condition: cond, timeoutMs: args.timeoutMs ?? 10000 });
      const detail = [];
      if (result.observed !== undefined) detail.push(`observed=${JSON.stringify(result.observed)}`);
      if (result.error !== undefined) detail.push(`error=${result.error}`);
      if (result.observedName !== undefined) detail.push(`name=${JSON.stringify(result.observedName)}`);
      const tail = detail.length === 0 ? '' : `（${detail.join(' ')}）`;
      const verdict = result.matched === true ? '条件命中' : '等待超时';
      // A timeout with "target missing" means the target was never resolvable, not that it was slow.
      const shape = result.matched !== true && result.error === 'element_gone'
        ? '：目标元素始终没解析到——检查 by 描述符是否与元素实际的名字/类型一致'
        : '';
      return `${verdict}，耗时 ${result.ms}ms${tail}${shape}`;
    },
  })));

  disposers.push(register(defineTool({
    name: 'computer_resolve_window',
    description: 'Resolve (or wait for) a window by pid, title, class, or titleRegex and get its current windowId. Use it after a window restarts, retitles, or when a snapshot-era windowId went stale: windowIds are per-worker-generation, so a relaunched app gets a new one. This is the lookup the worker error messages refer to.',
    parameters: {
      windowId: { ...STR, description: 'a known windowId to re-resolve (e.g. "w1")' },
      pid: { ...INT, description: 'process id to match' },
      title: { ...STR, description: 'window title substring (case-insensitive)' },
      titleRegex: { ...STR, description: 'regular expression to match the title against' },
      class: { ...STR, description: 'window class name substring' },
      titleExact: { ...BOOL, description: 'title must equal the given string instead of containing it' },
      timeoutMs: { ...INT, description: 'how long to keep polling for the window to appear (default 4000, max bounded by the tool budget)' },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    isConcurrencySafe: true,
    async execute(args, exec) {
      await aborted(exec.signal);
      const given = [args.windowId, args.pid, args.title, args.titleRegex, args.class].some((v) => v !== undefined && String(v) !== '');
      if (!given) return 'computer_resolve_window 需要 windowId / pid / title / titleRegex / class 之一';
      const result = await worker.call('resolve_window', {
        windowId: args.windowId ? String(args.windowId) : '',
        pid: args.pid,
        title: args.title,
        titleRegex: args.titleRegex,
        class: args.class,
        titleExact: args.titleExact === true,
        timeoutMs: args.timeoutMs,
      });
      store.setTarget(result);
      return `已解析窗口 ${result.windowId}：pid=${result.pid} "${str(result.title, 50)}" ${Math.round(result.rect?.w ?? 0)}x${Math.round(result.rect?.h ?? 0)}`;
    },
  })));

  disposers.push(register(defineTool({
    name: 'computer_replay',
    description: 'Re-run a saved recipe from a previous successful batch. Element identity is resolved by descriptor, so it survives layout drift; every step still passes the same policy check.',
    parameters: {
      name: { ...STR, required: true, description: 'Recipe name from computer_run output, or list them with names="list"' },
      params: { type: 'json', description: 'Values substituted for {{placeholders}} in the recipe step values' },
      names: { ...STR, description: 'Pass "list" to see the saved recipes instead of running one' },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    timeoutMs: 180000,
    async execute(args, exec) {
      await aborted(exec.signal);
      if (args.names === 'list') {
        const names = await listRecipes(recipeDir);
        return names.length === 0 ? '还没有保存任何配方' : names.join('\n');
      }
      if (!args.name) return 'computer_replay 需要 name，或者用 names="list" 先看清单';
      const recipe = await loadRecipe(recipeDir, args.name);
      if (recipe === null) return `没有名为 "${args.name}" 的配方（用 names="list" 查看）`;
      const steps = recipe.steps.map((step) => ({
        action: step.action,
        value: substitute(step.value, args.params ?? {}),
        verify: step.verify,
        by: step.by,
      }));
      const windowId = recipe.window?.windowId ?? null;
      const prepared = await worker.call('prepare_batch', { steps, windowId, rebindBy: true });
      const prepError = preparationFailure(prepared, steps.length);
      if (prepError) return prepError;
      const descriptors = prepared.descriptors ?? [];
      for (let i = 0; i < steps.length; i++) {
        const outcome = classify({ action: String(steps[i].action ?? ''), descriptor: descriptors[i] });
        if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_replay', recipe: args.name, stepIndex: i, descriptor: descriptors[i] ?? null });
      }
      const committed = await worker.call('commit_batch', { revision: prepared.revision, steps, windowId });
      for (const r of committed.results ?? []) {
        store.step({ label: `回放 ${args.name} 第 ${r.index} 步 ${r.action}`, status: r.status, ms: r.ms, verify: r.verify, detail: r.detail });
      }
      store.actionDone(committed.performedCount ?? 0);
      return `回放「${args.name}」（目标：${str(recipe.goal, 70)}）\n${renderResults(committed.results ?? [], committed.performedCount ?? 0)}${locatorNotes(descriptors)}`;
    },
  })));

  // ---- physical (foreground) action tools: the human-action set -------------------------------
  // These drive the real cursor/keyboard and are visible. Coordinates are physical screen pixels, the
  // same space snapshot rects and find_text centers use. Every click/drag/scroll MUST name the window
  // it lands in (expect.windowId) so it can never click blind across the whole desktop, and the point
  // is run through the same destructive-text guard by resolving what is actually under it first.
  const classifyPoint = async (x, y) => {
    const t = await worker.call('pointer_target', { x, y });
    const under = t?.under ?? t;
    return classify({ action: 'invoke', descriptor: { title: under?.title, className: under?.class ?? under?.hitClass, name: under?.app } });
  };
  const pointArgs = (args) => ({ x: Number(args.x), y: Number(args.y) });
  const needPoint = (args) => (typeof args.x !== 'number' || typeof args.y !== 'number' ? '需要数值坐标 x、y（物理像素，和快照 rect / find_text center 同一坐标空间）' : null);

  disposers.push(register(defineTool({
    name: 'computer_click',
    description: 'Move the real cursor to a physical (x,y) and click. Use for apps whose controls are not in the UIA tree (self-drawn UIs like WeChat) or when you want the action to be visible. Coordinates come from a snapshot element rect center, find_text center, or a screenshot you can see. windowId is required and the click is refused if that window is not actually under the point.',
    parameters: {
      windowId: { ...STR, required: true, description: 'The window you expect to be under (x,y); used as the target gate' },
      x: { ...INT, required: true }, y: { ...INT, required: true },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'default left' },
      double: { ...BOOL, description: 'double-click' },
      durationMs: { ...INT, description: 'cursor glide time (default auto by distance)' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 30000,
    async execute(args, exec) {
      await aborted(exec.signal);
      const bad = needPoint(args); if (bad) return bad;
      const { x, y } = pointArgs(args);
      const outcome = await classifyPoint(x, y);
      if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_click', ...args });
      const r = await worker.call('pointer_click', { x, y, button: args.button, double: args.double, durationMs: args.durationMs, expect: { windowId: String(args.windowId) } });
      store.actionDone(1);
      store.step({ label: `点击 (${x},${y})`, kind: 'pointer', status: 'passed', ms: r.ms, detail: `via=${r.via} under=${str(r.under?.title ?? r.under?.class, 40)}` });
      return `已点击 (${x},${y}) ${args.button || 'left'}${args.double ? ' 双击' : ''}，耗时 ${r.ms}ms，落点窗口 "${str(r.under?.title ?? '', 50)}"`;
    },
  })));

  disposers.push(register(defineTool({
    name: 'computer_drag',
    description: 'Press at (fromX,fromY), move to (toX,toY), release — for sliders, repositioning, marquee-select. Both endpoints must be inside windowId.',
    parameters: {
      windowId: { ...STR, required: true },
      fromX: { ...INT, required: true }, fromY: { ...INT, required: true },
      toX: { ...INT, required: true }, toY: { ...INT, required: true },
      button: { type: 'string', enum: ['left', 'right', 'middle'] },
      durationMs: { ...INT },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 30000,
    async execute(args, exec) {
      await aborted(exec.signal);
      const nums = [args.fromX, args.fromY, args.toX, args.toY];
      if (nums.some((n) => typeof n !== 'number')) return '需要数值 fromX/fromY/toX/toY';
      const outcome = await classifyPoint(args.fromX, args.fromY);
      if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_drag', ...args });
      const r = await worker.call('pointer_drag', { from: { x: args.fromX, y: args.fromY }, to: { x: args.toX, y: args.toY }, button: args.button, durationMs: args.durationMs, expect: { windowId: String(args.windowId) } });
      store.actionDone(1);
      store.step({ label: `拖拽 (${args.fromX},${args.fromY})→(${args.toX},${args.toY})`, kind: 'pointer', status: 'passed', ms: r.ms });
      return `已拖拽 (${args.fromX},${args.fromY}) → (${args.toX},${args.toY})，耗时 ${r.ms ?? '?'}ms`;
    },
  })));

  disposers.push(register(defineTool({
    name: 'computer_scroll',
    description: 'Scroll the mouse wheel at a physical (x,y): direction up|down|left|right, clicks = notches (default 3). windowId gates the point.',
    parameters: {
      windowId: { ...STR, required: true },
      x: { ...INT, required: true }, y: { ...INT, required: true },
      direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
      clicks: { ...INT, description: 'wheel notches, 1..50' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 20000,
    async execute(args, exec) {
      await aborted(exec.signal);
      const bad = needPoint(args); if (bad) return bad;
      const { x, y } = pointArgs(args);
      const outcome = await classifyPoint(x, y);
      if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_scroll', ...args });
      const r = await worker.call('pointer_scroll', { x, y, direction: args.direction, clicks: args.clicks, expect: { windowId: String(args.windowId) } });
      store.actionDone(1);
      store.step({ label: `滚动 ${args.direction || 'down'} @(${x},${y})`, kind: 'pointer', status: 'passed', ms: r.ms });
      return `已在 (${x},${y}) ${args.direction || 'down'} 滚动 ${r.clicks} 格，耗时 ${r.ms}ms`;
    },
  })));

  disposers.push(register(defineTool({
    name: 'computer_type',
    description: 'Type text into the focused control via the physical keyboard (Unicode, so Chinese/Japanese/etc. work). Click the input first (computer_click) or pass windowId to focus it. Does not touch the clipboard.',
    parameters: {
      text: { ...STR, required: true, description: 'text to type, up to 4000 chars' },
      windowId: { ...STR, description: 'optional: raise+focus this window before typing' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 20000,
    async execute(args, exec) {
      await aborted(exec.signal);
      const t = String(args.text ?? '');
      if (t === '') return 'text 为空';
      const r = await worker.call('type_text', { text: t, windowId: args.windowId ? String(args.windowId) : '' });
      store.actionDone(1);
      store.step({ label: `输入 ${str(t, 24)} (${t.length} 字)`, kind: 'pointer', status: 'passed', ms: r.ms });
      return `已输入 ${t.length} 个字符，耗时 ${r.ms}ms（SendInput 接受 ${r.sent} 个按键事件）`;
    },
  })));

  disposers.push(register(defineTool({
    name: 'computer_key',
    description: 'Press one key or a hotkey combo on the physical keyboard: "enter", "tab", "esc", "f5", "down", "ctrl+c", "ctrl+shift+s", "alt+tab". Letters/digits and named keys (see worker) supported.',
    parameters: {
      keys: { ...STR, required: true, description: 'single key or modifiers joined by +, e.g. "ctrl+c"' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 15000,
    async execute(args, exec) {
      await aborted(exec.signal);
      const combo = String(args.keys ?? '').trim().toLowerCase();
      if (combo === '') return 'keys 为空';
      // alt+f4 closes the focused app (exit); win+l locks the session — refuse the same way the
      // element path refuses exit/shutdown, since a raw hotkey has no descriptor to classify.
      if (/(^|\+)alt\+f4(\+|$)/.test(combo) || /(^|\+)win\+l(\+|$)/.test(combo)) {
        return refuse({ refusal: '退出应用或锁定会话的热键', advice: '不要按 Alt+F4 / Win+L 关闭程序或锁屏；让用户自己退出。' }, { tool: 'computer_key', keys: combo });
      }
      const r = await worker.call('key', { keys: combo });
      store.actionDone(1);
      store.step({ label: `按键 ${combo}`, kind: 'pointer', status: 'passed', ms: r.ms });
      return `已按下 ${combo}，耗时 ${r.ms ?? '?'}ms`;
    },
  })));

  disposers.push(register(defineTool({
    name: 'computer_done',
    description: 'Call this as your FINAL step when the desktop task is finished (or if you decide to stop). It dismisses the on-screen control overlay immediately instead of leaving it up until the idle lease expires. Do not rely on the overlay timing out on its own.',
    parameters: {
      summary: { ...STR, description: 'optional one-line summary of what was accomplished' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 10000,
    async execute(args) {
      const summary = str(args.summary ?? '', 80);
      // The overlay belongs to index.js (one owner). This tool only declares the run finished and
      // lets the owner collapse it, so this file holds no reference to the on-screen capsule.
      disarmIdle();
      if (typeof finishRun === 'function') {
        await finishRun({ summary });
      }
      // A finished run must not keep advertising the window it was driving: the panel read
      // `target` forever after the run ended, so the next session opened showing a stale
      // "目标窗口". Clearing it here is what makes "done" mean done in the state snapshot too.
      store.setTarget(null);
      store.step({ label: '任务完成，收起指示层', kind: 'lifecycle', status: 'passed', detail: summary });
      return `已完成并收起御屏指示层${summary ? `（${summary}）` : ''}。`;
    },
  })));

  return () => {
    for (const dispose of disposers) dispose();
    disposers.length = 0;
  };
}

function substitute(value, params) {
  if (typeof value !== 'string') return value;
  return value.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (all, key) => (params[key] === undefined ? all : String(params[key])));
}

async function saveRecipe(dir, recipe) {
  await mkdir(dir, { recursive: true });
  const slug = String(recipe.goal).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'recipe';
  const name = `${slug}-${Date.now()}`;
  await writeFile(join(dir, `${name}.json`), JSON.stringify({ ...recipe, createdAt: new Date().toISOString() }, null, 2), 'utf8');
  // Recipes are the one directory here that only ever grew: every passing batch adds one, nothing
  // removed them, and each carries the full step list. Captures were already pruned to the newest
  // twelve; do the same for recipes so a long-lived install cannot fill the disk. Best-effort:
  // a failed prune must never fail the batch the user asked for.
  try {
    const names = (await readdir(dir)).filter((n) => n.endsWith('.json')).sort();
    const keep = Math.max(1, Number(process.env.DSH_NATIVE_UIA_RECIPE_KEEP ?? 50));
    for (const stale of names.slice(0, Math.max(0, names.length - keep))) {
      try { await unlink(join(dir, stale)); } catch { /* already gone */ }
    }
  } catch { /* readdir/unlink failed; the recipe is still saved */ }
  return name;
}

async function listRecipes(dir) {
  try {
    const names = await readdir(dir);
    return names.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5));
  } catch {
    return [];
  }
}

async function loadRecipe(dir, name) {
  try {
    return JSON.parse(await readFile(join(dir, `${name}.json`), 'utf8'));
  } catch {
    return null;
  }
}

export { POLICY };
