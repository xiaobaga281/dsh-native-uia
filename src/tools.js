import { writeFile, readdir, readFile, mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { classify, classifyBatch, classifyClose, classifyLaunch, classifyKeys, POLICY } from './guard.js';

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
  // Each entry is a complete "ref + controlType + name" metadata row: two same-named buttons used
  // to render byte-identical, and a model reading only this line could not tell them apart. The
  // center coordinate doubles as the by.nearPoint input, so same-name disambiguation no longer
  // needs a second find_text pass over the whole tree.
  const shown = acts.slice(0, max).map((n) => {
    const c = n.rect && n.rect.w > 0 ? ` @(${Math.round(n.rect.x + n.rect.w / 2)},${Math.round(n.rect.y + n.rect.h / 2)})` : '';
    return `${n.ref} ${n.controlType}${n.name && n.name.trim() ? ` "${str(n.name, 24)}"` : ''}${c}`;
  });
  const rest = acts.length > shown.length ? ` …另 ${acts.length - shown.length} 个` : '';
  return `可操作元素 ${acts.length} 个（@=中心坐标，同名时可直接填进 by.nearPoint 消歧）：${shown.join('、')}${rest}\n`;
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
 * Per-verb inline verify suggestions for the "nothing observable changed" branches of
 * renderEffect. The type set is aligned with the worker's verify evaluator (Eval-Once — the same
 * evaluator serves act's verify channel and wait), and a verb only gets the types whose effect it
 * can actually make observable: set_value/text_append end in the element's reading, toggle shows
 * up as a reading change or in IsEnabled. Button verbs (invoke/expand/collapse/...) have no
 * assertable reading, so suggesting value_changed for them would only produce verify checks that
 * never match — those keep the plain re-observe advice.
 */
const VERIFY_HINT = {
  set_value: ['value_equals'],
  text_append: ['value_equals'],
  toggle: ['value_changed', 'enabled_is'],
};

/**
 * Say what the action demonstrably changed, instead of letting "no error" read as "it worked".
 * Act-effect verification is the load-bearing idea in recent GUI-agent work (verify the effect
 * rather than trust the click). We only claim what the worker actually observed: a verify matcher
 * fired, the element's value changed, or nothing observable changed — the last case is a hint to
 * add a verify condition (for verbs with an observable effect, one call settles it) or re-observe,
 * not a failure, because most buttons legitimately change no element property.
 */
function renderEffect(r) {
  if (r.performed !== true) return '';
  if (r.verify) return r.verify.matched === true ? ' 效果=校验命中' : ' 效果=校验未命中';
  const hint = VERIFY_HINT[String(r.action ?? '')];
  const tip = hint
    ? `；如需确定性判据，加 verify:{type:"${hint[0]}"}${hint[1] ? `（或 ${hint[1]}）` : ''}`
    : '';
  const hasValue = (r.before ?? '') !== '' || (r.after ?? '') !== '';
  if (!hasValue) return ` 效果=无可观测属性变化（已送达${tip}）`;
  return r.before === r.after ? ` 效果=属性未变（已送达${tip}）` : ' 效果=属性已变';
}

// Single source for the not_executed wording: the worker only ships the status (uia-worker.ps1
// keeps an English placeholder because this file is parsed as ANSI there), and BOTH batch tools
// render the tail through renderResults — one constant here keeps computer_run and computer_replay
// from drifting apart.
export const NOT_EXECUTED_TEXT = '未执行：前序步骤失败/被取消';

function renderResults(results, performed) {
  const lines = results.map((r) => {
    // 'not_executed' is the worker's placeholder for steps a stop/cancel never reached: every
    // planned step must appear in the reply with the same fixed wording, so the model can see
    // WHICH tail was skipped instead of inferring it from performedCount alone.
    const notExecuted = r.status === 'not_executed';
    const mark = r.status === 'passed' ? '通过' : notExecuted ? '未执行' : r.status;
    const verify = r.verify ? ` 校验=${r.verify.matched === true ? '命中' : '未命中'}(${r.verify.type ?? '?'})` : '';
    const delivered = r.performed === true && r.status !== 'passed' ? '（动作已执行，勿直接重试）' : '';
    // commit re-resolves every by-step right before acting, so this per-step verdict is the
    // truth closest to the moment of the action — render it inline instead of dropping it.
    const locator = r.degraded === true ? ` 定位=${r.matchedBy ?? '?'}(${Math.round((Number(r.score) || 0) * 100)}%)` : '';
    const detail = notExecuted ? NOT_EXECUTED_TEXT : r.detail;
    return `${mark} 第 ${r.index} 步 ${r.action ?? ''} ${r.ref ?? ''}${delivered} 耗时 ${r.ms ?? '?'}ms${verify}${locator}${renderEffect(r)}${detail ? ` ${str(detail, 90)}` : ''}`;
  });
  const unverified = results.filter((r) => r.performed === true && !r.verify).length;
  const tail = unverified > 0
    ? `\nperformedCount=${performed}（其中 ${unverified} 步没有校验条件：结果只代表已送达，不代表界面已按预期改变）`
    : `\nperformedCount=${performed}`;
  // Four-state tally so the model does not re-count the lines itself: a batch reply used to give
  // only performedCount, and 成功/失败/校验未命中/未执行 had to be inferred per row. '校验未命中'
  // keeps the existing contract wording: the action WAS delivered — do not blindly retry it.
  const passedCount = results.filter((r) => r.status === 'passed').length;
  const verifyMissedCount = results.filter((r) => r.status === 'verify_failed').length;
  const notExecutedCount = results.filter((r) => r.status === 'not_executed').length;
  const failedResults = results.filter((r) => r.status !== 'passed' && r.status !== 'verify_failed' && r.status !== 'not_executed');
  const firstFail = failedResults[0];
  const firstReason = firstFail ? `（首条原因：第 ${firstFail.index} 步 ${str(firstFail.detail, 60)}）` : '';
  const tally = `批次汇总：通过 ${passedCount} / 失败 ${failedResults.length}${firstReason} / 校验未命中 ${verifyMissedCount} / 未执行 ${notExecutedCount}`;
  return `${lines.join('\n')}${tail}\n${tally}`;
}

/**
 * One line per stop, and the wording must MATCH THE REASON. A failed/verify_failed stop means
 * "the desktop drifted: re-observe and continue". status='cancelled' is the opposite instruction —
 * the user pressed Esc to STOP, so the model must pause and ask, not auto-resume. The worker
 * always reported that status; the run path just dropped it on the floor and printed the
 * "continue" wording for both.
 */
function stoppedNote(committed) {
  const stoppedAt = committed?.stoppedAt;
  if (stoppedAt === null || stoppedAt === undefined) return '';
  if (committed.status === 'cancelled') {
    return `\n用户按 Esc 终止了本轮（第 ${stoppedAt} 步及其后的步骤未执行）：请暂停并向用户确认是否继续，不要自动续跑。`;
  }
  return `\n在第 ${stoppedAt} 步停下：先重新 computer_snapshot 再继续，桌面状态可能已经和你规划时不一样了。`;
}

/**
 * One observation-metadata line for snapshot/find_text heads: where the desktop foreground is,
 * where the UIA focus sits, and whether that focus lives in the observed window (pid comparison,
 * advisory — a multi-process host can misreport). The next observation after a click/type carries
 * free proof of whether the action took effect: the focus moved into (or out of) the window. Every
 * field is advisory — the worker omits any of them when its probe fails, and this renders only
 * what arrived. A focus outside the target window gets the one-line fix. Everything goes through
 * str() so a long window title cannot blow the line. Deliberately NOT exported: the
 * regression harness (scripts/lib/load-tools-source.mjs) strips only known exports, so an export
 * here would break every loader consumer — it picks these up through its return expression.
 */
function observationLine(result) {
  const fg = result?.foreground;
  const focus = result?.focus;
  const parts = [];
  if (fg && (String(fg.title ?? '').trim() !== '' || String(fg.class ?? '').trim() !== '')) {
    parts.push(`前台="${str(fg.title ?? fg.class, 40)}"${fg.isTarget === false ? '（非目标窗）' : ''}`);
  }
  if (focus && (String(focus.name ?? '').trim() !== '' || String(focus.controlType ?? '').trim() !== '')) {
    const where = result.focusInWindow === true ? '（在本窗）' : result.focusInWindow === false ? '（不在本窗）' : '';
    const advice = result.focusInWindow === false ? '——焦点不在目标窗，需要输入/焦点类动作时先 resolve_window 或带 windowId 聚焦' : '';
    parts.push(`焦点=${focus.controlType ?? '?'} "${str(focus.name ?? '', 24)}"${where}${advice}`);
  }
  if (parts.length === 0) return '';
  const ms = Number(result?.ms);
  const msPart = Number.isFinite(ms) && ms > 0 ? ` 采集 ${Math.round(ms)}ms` : '';
  return `\n${parts.join('  ')}${msPart}`;
}

/**
 * The batch-window diff note: newWindows is the worker's before/after top-level hwnd diff
 * around phase 2. The indicator overlay's own pid is filtered here as well as worker-side — a
 * worker that never learned the pid can still report our own capsule (it lights asynchronously at
 * activity.claim), and a self-report of the overlay would be exactly the noise this warning exists
 * to prevent; the fixed overlay window title is excluded too. Empty input renders '' — no diff,
 * no line. Not exported (see observationLine): the harness takes it via its return expression.
 */
function newWindowNote(newWindows, indicatorPid) {
  const rows = (Array.isArray(newWindows) ? newWindows : [])
    .filter((w) => w && !(indicatorPid !== undefined && indicatorPid !== null && Number(w.pid) === Number(indicatorPid)))
    .filter((w) => String(w.title ?? '') !== 'dsh-yuping-indicator');
  if (rows.length === 0) return '';
  const listed = rows.slice(0, 5).map((w) => `"${str(w.title ?? w.class ?? '?', 40)}"（pid=${w.pid ?? '?'}）`).join('、');
  const rest = rows.length > 5 ? ` …另 ${rows.length - 5} 个` : '';
  return `\n⚠ 批次期间出现新窗口：${listed}${rest}——先确认是否弹窗/对话框并处理，避免它的按钮文本混进下一次定位。`;
}

function preparationFailure(prepared, stepCount) {
  const descriptors = prepared.descriptors ?? [];
  const errors = descriptors.filter((d) => d.error || d.code);
  if (prepared.allResolved === true && descriptors.length === stepCount && errors.length === 0) return '';
  return `批量预检失败，尚未执行任何动作（performedCount=0）。\n${errors.map((d) => `第 ${d.index} 步：${d.code ?? 'unresolved'} ${d.error ?? ''}`).join('\n') || '预检未完整返回所有步骤。'}\n先用 find_text / snapshot 更新定位。后续目标若由前一步才生成，请拆成两批执行；动态名称可使用稳定片段和 nameExact:false。`;
}

/**
 * Rebuild a replayable `by` descriptor from a resolved element descriptor, using the SAME selector
 * quality rules find_text already applies (worker: name >200 chars → 200-char prefix +
 * nameExact:false, automationId carried as the stable anchor). The old rebuild used the display
 * name, which the worker truncates at 160 chars and suffixes with '~' — such a name can never
 * satisfy strict equality or normalized matching, so a recipe for any long-named element without
 * an automationId could save "successfully" and only fail on replay.
 */
function recipeBy(d) {
  if (!d) return null;
  const by = {};
  // fullName is the UNtruncated element name the worker attaches only when truncation happened;
  // otherwise name is already the exact name (TruncStr never touches ≤160).
  const full = String(d.fullName ?? d.name ?? '').trim();
  if (full !== '') {
    if (full.length > 200) {
      by.name = full.slice(0, 200);
      by.nameExact = false;
    } else {
      by.name = full;
    }
  }
  if (d.controlType) by.controlType = String(d.controlType);
  if (d.className) by.className = String(d.className);
  if (d.automationId) by.automationId = String(d.automationId);
  return Object.keys(by).length > 0 ? by : null;
}

/**
 * A descriptor that only resolved by relaxing the match is not a failure — it is a warning that
 * the UI text moved. Saying so turns a silent drift (the classic "回放点错还报成功") into an
 * explicit instruction to re-check with find_text before trusting the batch.
 *
 * Two stages report drift: prepare_batch resolves once (its descriptors), and commit_batch
 * re-resolves every by-step right before acting (its per-step locator fields). The commit verdict
 * is the one closest to the moment of the action, so it wins; prepare-only drift is still reported
 * with its stage named, instead of the caller reading a stale prepare judgement after commit.
 */
function locatorNotes(descriptors, results = []) {
  const fmt = (d) => `第 ${d.index} 步 ${d.matchedBy ?? '降级'}(${Math.round((Number(d.score) || 0) * 100)}%)`;
  const drift = (rows) => (rows ?? []).filter((d) => d && d.degraded === true);
  const commitDrift = drift(results);
  const prepDrift = drift(descriptors).filter((d) => !commitDrift.some((r) => r.index === d.index));
  const parts = [];
  if (commitDrift.length > 0) parts.push(`动作时重解析 ${commitDrift.map(fmt).join('、')}`);
  if (prepDrift.length > 0) parts.push(`预检时 ${prepDrift.map(fmt).join('、')}`);
  if (parts.length === 0) return '';
  const total = commitDrift.length + prepDrift.length;
  return `\n⚠ 定位降级 ${total} 步：${parts.join('；')}。这些步骤的文字与配方不一致，只按归一化/ID 命中；执行前用 find_text 复核。`;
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
// Exported so the find_text ladder and any consumer share ONE definition of "a container whose
// click only focuses the window" — a second copy had already drifted into a different order.
export const PASS_THROUGH = new Set(['Pane', 'Group', 'Document', 'Custom', 'Window']);

// Navigation rows and real commands, shared by find_text ranking and computer_parse's operable
// list, so the two observation channels cannot drift into disagreeing about what counts as
// clickable. NAVIGATION rows carry SelectionItem and so "look" actionable, but they are sidebar
// navigation, not the control a model is after.
const NAVIGATION = new Set(['TreeItem', 'ListItem', 'DataItem']);
const COMMANDS = new Set(['Button', 'MenuItem', 'Tab', 'TabItem', 'CheckBox', 'RadioButton', 'ComboBox', 'Edit', 'SplitButton', 'Hyperlink', 'Slider', 'Spinner']);

/**
 * One ranking for both channels that list clickable things (5 = least clickable):
 * find_text sorts its hits by it and computer_parse sorts its operable list by it. Kept as one
 * function because the tiers used to exist twice and had already started to diverge.
 */
function rankMatch(m) {
  if (m.isOffscreen === true) return 5;   // unreachable without scrolling
  if (PASS_THROUGH.has(String(m.controlType))) return 4;  // containers: clicking only focuses the window
  if (NAVIGATION.has(String(m.controlType))) return 3;    // sidebar/list rows: navigation, not the target
  if (COMMANDS.has(String(m.controlType)) && (m.patterns ?? []).some((p) => ACT_VERBS.has(p))) return 0;  // a real command with a working pattern
  if ((m.patterns ?? []).some((p) => ACT_VERBS.has(p))) return 1;  // actionable but an unusual control type
  return 2;                               // plain Text: readable, not clickable
}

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
// Exported so the measurement script compares against the SAME cover set the tool uses — a
// second copy in scripts/ had already become a divergence risk (measure-parse used to duplicate
// this list verbatim).
export const OCR_COVER = new Set(['Button', 'Edit', 'Text', 'Hyperlink', 'ListItem', 'MenuItem', 'CheckBox', 'RadioButton', 'TabItem', 'ComboBox', 'Slider', 'Spinner', 'TreeItem', 'DataItem', 'HeaderItem', 'Link']);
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

/**
 * The idle self-close window, in ms. One definition because two readers need the same number: the
 * countdown itself, and the config block on the plugin page that reports what is in force.
 */
export function idleTimeoutMs() {
  return Math.max(1000, Number(process.env.DSH_NATIVE_UIA_IDLE_MS ?? 20000) || 20000);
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
  // `|| 20000` keeps a malformed env value (NaN) from making setTimeout fire immediately and tear
  // down a run the moment it starts; the floor keeps negative values from doing the same.
  const idleMs = idleTimeoutMs();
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
    idleTimer = setTimeout(fireIdle, idleMs);
    idleTimer.unref?.();
  };
  const fireIdle = () => {
    idleTimer = null;
    if (store.running !== true) return;
    // A command still in flight (40 s OCR, a long run) is not silence: without this guard the
    // timer fired under a live action, finished the run out from under it, and the next action
    // re-claimed — the capsule visibly flickered. Re-arm once; the wrapper's touch() after the
    // command returns re-arms it properly anyway.
    if (store.busy === true) {
      idleTimer = setTimeout(fireIdle, idleMs);
      idleTimer.unref?.();
      return;
    }
    store.line(`工具调用已静默 ${Math.round(idleMs / 1000)} 秒，自动收尾本轮`, 'info');
    void finishRun({ summary: '', reason: 'idle' });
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
    description: 'Read a window UI Automation tree and return its interactive elements with short refs (e1, e2, ...). Refs belong to one revision of one window: a newer snapshot invalidates the older refs. This is the primary observation channel and needs no vision model. Rhythm on large windows: take a shallow pass first (depth=4-5) to see the structural skeleton, locate the target container, then either computer_find_text into it or dig deeper with a higher depth/maxNodes — a deep pass over a big tree burns both latency and tokens.',
    parameters: {
      windowId: { ...STR, required: true, description: 'windowId from computer_windows' },
      controlType: { ...STR, description: 'Keep only these control types, e.g. "Button,Edit,MenuItem"' },
      nameContains: { ...STR, description: 'Keep only elements whose name contains this text' },
      includeOffscreen: { ...BOOL, description: 'Include offscreen elements (default false)' },
      depth: { ...INT, description: 'Max tree depth to walk. Omit = worker default 30 (near-full depth, not infinite). Recommended rhythm: depth=4-5 for a skeleton pass on a large window, then find_text into the located container or raise depth/maxNodes to dig into it.' },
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
        // Pass-through: JSON.stringify drops the key when depth is omitted, so the worker keeps
        // its own default (maxDepth=30) — an omitted argument changes nothing downstream.
        maxDepth: args.depth,
        filter: {
          controlType: args.controlType,
          nameContains: args.nameContains,
          includeOffscreen: args.includeOffscreen,
        },
      });
      const nodes = result.nodes ?? [];
      store.setTree(nodes, { windowId: args.windowId, revision: result.revision });
      store.setTarget(windowOf(store, args.windowId) ?? { windowId: args.windowId });
      const head = `窗口 ${args.windowId} 第 ${result.revision} 版：${nodes.length} 个元素${result.truncated === true ? '（已截断——收紧过滤条件、用 find_text 定位、提高 maxNodes，或先浅 depth=4-5 看骨架再局部深挖）' : ''}`;
      // 位置元数据（前台/焦点/采集耗时）：动作后下一次观察的焦点变化即零成本「动作生效证据」，
      // 焦点不在目标窗时附一句修正指引。全部为 advisory 字段，worker 探测失败时不渲染。
      return `${head}${observationLine(result)}${snapshotNotes(result)}\n${renderActionables(nodes)}${renderTree(nodes, { compact: args.compact === true })}`;
    },
  })));

  disposers.push(register(defineTool({
    name: 'computer_find_text',
    description: 'Find elements by visible text in one window WITHOUT pulling the whole tree: returns each match with its clickable screen center and a `by` descriptor. Use it to locate one control in a big window (a full snapshot would be huge), to get coordinates for computer_click, or to build computer_run steps whose `by` survives layout drift. This is the named command the click guidance refers to ("find_text center"). Cost note: it enumerates the window\'s whole element tree (about 1-3 ms per element), so on a window with thousands of elements prefer a specific text fragment; a budget/max overrun returns the collected hits marked truncated with the total match count.',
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
        const zeroTail = result.truncated === true
          ? '（注意：搜索在请求预算内没有扫完整棵树，已有命中已随截断丢弃——收紧 text、换更独特的片段，或分窗口再搜）'
          : '';
        return `窗口 ${args.windowId}（第 ${result.revision ?? '?'} 版）扫描 ${result.scanned ?? '?'} 个元素：没有包含 "${str(text0, 40)}" 的元素${args.exact === true ? '（精确匹配模式）' : ''}${zeroTail}`;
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
      // The tiers themselves live in the module-level rankMatch() so find_text and computer_parse
      // sort by ONE shared ranking (they used to be two copies and could drift).
      const CONTAINERS = PASS_THROUGH;
      const isContainer = (m) => CONTAINERS.has(String(m.controlType));
      const actionable = (m) => (m.patterns ?? []).some((p) => ACT_VERBS.has(p));
      const ranked = [...matches].map((m, i) => ({ m, i }))
        .sort((a, b) => {
          const d = rankMatch(a.m) - rankMatch(b.m);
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
      // Observation parity with snapshot's truncation report: the worker now counts EVERY match
      // (matchedTotal) and flags max/budget cuts, so silently dropped hits become visible. The
      // ranking happens on the returned subset, so dropped hits cannot be rescued here — the
      // caller must tighten text or raise max.
      const truncNote = result.truncated === true
        ? `\n⚠ 命中总数 ${result.matchedTotal ?? '?'} 个，只返回了前 ${matches.length} 个（max/请求预算截断）。收紧 text、提高 max，或用更独特的片段缩小范围。`
        : '';
      // 位置元数据，与 snapshot 头部同一条渲染通道（见 observationLine）。
      return `${head}${truncNote}${observationLine(result)}\n${lines.join('\n')}\n带 ref 的项可直接用 computer_act；没有 ref 的用 computer_click 传中心坐标；by 描述符可放进 computer_run/computer_replay 的 steps。`;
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
        // Same vocabulary as find_text: only nodes carrying a verb the model can actually issue are
        // operable, ranked by the shared rankMatch (commands first, navigation/container rows and
        // offscreen last). The old filter took ANY pattern-bearing node — Text paragraphs and the
        // enclosing Pane competed with buttons, and in auto mode acting on one fell through to a
        // physical pixel click on the paragraph's center.
        const inter = nodes
          .filter((n) => (n.patterns ?? []).some((p) => ACT_VERBS.has(p)))
          .sort((a, b) => rankMatch(a) - rankMatch(b));
        const off = inter.filter((n) => n.isOffscreen === true).length;
        lines.push(`— UIA 可操作元素 ${inter.length} 个（命令控件在前，导航行/容器靠后，屏外最后；与 find_text 同一排序）${off > 0 ? `（其中 ${off} 个屏外，坐标不可直接点，需先滚动或调整窗口）` : ''}（computer_act 传 ref）—`);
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
        // Node's 30 s default is the only hard cap otherwise: the worker widens its own budget to
        // args.timeoutMs+2500, so a verify window near the tool cap would hit the Node timeout
        // first and the late reply would be dropped as an unknown id.
      }, { timeoutMs: 68000 });
      store.actionDone(1);
      // A missed verify must not read as a passed step: applied stays true (the action WAS
      // delivered), but the step status, the opening word and the follow-up advice all have to
      // say "delivered, not confirmed" — otherwise the model retries a click that may already
      // have fired (the batch path hard-stops on verify_failed; the single path used to sail on).
      const verifyMissed = result.verify != null && result.verify.matched !== true;
      store.step({
        label,
        status: verifyMissed ? 'verify_failed' : (result.status ?? (result.applied === false ? 'failed' : 'passed')),
        ms: result.ms,
        verify: result.verify?.type ? `${result.verify.type}:${result.verify.matched === true ? 'matched' : 'unmatched'}` : null,
        detail: result.detail,
      });
      // Only show before/after when the element actually has a value to show. A Button reports an
      // empty Value, and printing before="" after="" invites the reader to think "nothing changed".
      const hasValue = (v) => v !== undefined && v !== null && String(v) !== '';
      const state = (hasValue(result.before) || hasValue(result.after))
        ? ` before=${JSON.stringify(result.before ?? null)} after=${JSON.stringify(result.after ?? null)}`
        : '';
      // The verify verdict in the same Chinese shape the batch path renders (the old English
      // "verify=value_equals:unmatched" detail was a third format for the same data), plus the
      // observed reading the worker captured while waiting — that is what tells "还没生效" apart
      // from "值就不对".
      const verifyText = result.verify ? ` 校验=${result.verify.matched === true ? '命中' : '未命中'}(${result.verify.type ?? '?'})` : '';
      const effect = result.verify ? (result.verify.matched === true ? ' 效果=校验命中' : ' 效果=校验未命中') : '';
      const observed = verifyMissed && result.verify.observed !== undefined && result.verify.observed !== null
        ? ` 当前读数=${JSON.stringify(result.verify.observed)}`
        : '';
      const missNote = verifyMissed
        ? '\n⚠ 校验未命中（动作已送达）：可原样重试一次；仍不生效就用 computer_find_text 重新定位（同名元素加 nth）或重新 computer_snapshot 后再操作，不要连续盲重试。'
        : '';
      // A warning must name a real failure. before===after is NOT one: `before`/`after` read the
      // element's Value, and a Button has no Value at all — so every successful invoke on a normal
      // button reported before="" after="" and got flagged as "no state change". The honest test is
      // the element's own capabilities: if it exposes no pattern for this verb, the call could not
      // have done anything; if it does, the pattern ran and the caller should verify with `verify`
      // (or a fresh snapshot) rather than be told its action was a no-op.
      // Only patterns the managed UIA client can actually obtain (they must exist in the worker's
      // $patternTypes table, which has no LegacyIAccessible entry — there is no managed type for
      // it, so listing it here made the invoke/set_value checks pass on a name GetPattern could
      // never resolve; the same logic rules out ScrollItem, which the worker's scroll path does
      // not fetch either). focus is deliberately absent: it needs no pattern at all (plain
      // SetFocus), and requiring one made every focus call read as incapable.
      const NEEDED = {
        invoke: ['Invoke'],
        set_value: ['Value'],
        text_append: ['Value'],
        toggle: ['Toggle'],
        select: ['SelectionItem'],
        expand: ['ExpandCollapse'],
        collapse: ['ExpandCollapse'],
        scroll_up: ['Scroll'],
        scroll_down: ['Scroll'],
      };
      const have = Array.isArray(described?.availablePatterns) ? described.availablePatterns : [];
      const need = NEEDED[String(args.action)] ?? [];
      const capable = need.length === 0 || need.some((p) => have.includes(p));
      const noop = result.applied === false || !capable;
      // Two different failures get two different words: "applied=false" is the worker saying the
      // action was NOT delivered; a missing pattern in the capability table means it WAS delivered
      // (via=uia) but may have done nothing — saying "已执行…没有真正执行" to that case read as a
      // contradiction, so the honest wording names the uncertainty instead.
      const warn = noop
        ? (result.applied === false
          ? `\n⚠ 这一步没有真正执行：worker 报告动作未送达（applied=false）。`
          : `\n⚠ 能力存疑：${args.ref}（${described?.controlType ?? '未知类型'}）的能力表里没有 ${args.action} 所需的 pattern（需要 ${need.join(' 或 ')}），它支持 [${have.join(',') || '无'}]。`
            + `动作已按 ${result.via ?? 'uia'} 送达，但可能没有生效——请加 verify 或重新快照确认界面后再继续；`
            + `或改用支持该动作的元素（例如这类元素通常用 focus 或直接 click 坐标）。`)
        : '';
      return `${result.applied === false ? '未执行' : verifyMissed ? '⚠ 校验未命中（动作已送达，勿直接重试）' : '已执行'} ${label}，耗时 ${result.ms ?? '?'}ms${state}${verifyText}${effect}${observed}${result.detail && !result.verify ? ` ${str(result.detail, 160)}` : ''}${missNote}${warn}`;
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
      const prepared = await worker.call('prepare_batch', { steps, windowId: args.windowId }, { timeoutMs: 188000 });
      const prepError = preparationFailure(prepared, steps.length);
      if (prepError) {
        store.step({ label: `批量「${str(args.goal, 40)}」`, kind: 'batch', status: 'failed', detail: prepError });
        return prepError;
      }
      const descriptors = prepared.descriptors ?? [];
      const batchDeny = classifyBatch(steps, descriptors);
      if (batchDeny) {
        store.step({ label: `批量「${str(args.goal, 40)}」`, kind: 'batch', status: 'blocked', detail: `第 ${batchDeny.index} 步：${batchDeny.refusal}` });
        return `${refuse(batchDeny, { tool: 'computer_run', goal: args.goal, stepIndex: batchDeny.index, step: steps[batchDeny.index], descriptor: descriptors[batchDeny.index] ?? null })}\n这一批一个动作都没执行（performedCount=0）。`
          + '\n去掉或替换被拒的那一步，再重新提交整批。';
      }
      // commit_batch Err 之前裸抛给模型：面板 step 缺一条记录，自纠引导只能靠模型自己猜。
      // 按 code 翻译成下一步该做什么。
      let committed;
      try {
        // indicatorPid lets the worker's window diff exclude our own overlay capsule (it lights
        // asynchronously at claim, so a cold first batch can genuinely "see" it appear). 0 when
        // the overlay is down — the diff then just reports what it saw.
        committed = await worker.call('commit_batch', { revision: prepared.revision, steps, windowId: args.windowId, mode: store.pointerMode, indicatorPid: activity?.indicator?.proc?.pid ?? 0 }, { timeoutMs: 188000 });
      } catch (error) {
        const code = String(error?.code ?? '');
        // 用户在批次在飞时按 Esc / 面板终止（index.js 的 Esc 路径与 kill 同一收尾：关掉 worker），
        // 在飞的 commit_batch 以 WorkerDeadError 落到这里。这批不是「一个动作都没有执行」：
        // 已送达的步骤不回滚，剩余步骤不再执行，也绝不能回话「通过」或落配方。
        if (code === 'worker_dead') {
          const byUser = store.killed === true;
          const detail = `${byUser ? '用户已终止本轮（Esc/面板）' : 'worker 进程中途停止'}：批次在飞时被打断，剩余步骤不再执行，已完成的动作不回滚。先 computer_snapshot 重新观察桌面，再决定怎么继续。`;
          store.step({ label: `批量「${str(args.goal, 40)}」`, kind: 'batch', status: 'failed', detail });
          return detail;
        }
        const guide = code === 'stale_revision' || code === 'revision_mismatch'
          ? '批次修订号已过期（界面在此期间更新过，一个动作都没有执行）。直接重新发起同样的 computer_run 即可——会自动重新 prepare，不需要手动刷新。'
          : code === 'descriptor_unresolved'
            ? '至少一个步骤的描述符解析不到元素，一个动作都没有执行。先用 find_text / computer_snapshot 更新定位；目标若由前一步才生成，请拆成两批执行。'
            : code === 'unknown_window'
              ? `窗口 ${args.windowId} 已不存在或尚未登记。先用 computer_windows / computer_resolve_window 拿到有效 windowId 再重发。`
              : `commit_batch 失败（${code || 'worker_error'}）：${error?.message ?? error}。一个动作都没有执行；先重新观察窗口再重试。`;
        const detail = `批量未执行（performedCount=0）：${guide}`;
        store.step({ label: `批量「${str(args.goal, 40)}」`, kind: 'batch', status: 'failed', detail });
        return detail;
      }
      // 轻点 Esc 未必来得及杀掉 worker：单线程的 worker 把排队的 shutdown 命令放在批次之后，
      // 批次可能先跑完、结果正常返回。此时 killed 闩锁仍亮着，是「用户在本批在飞期间要求停止」
      // 的唯一可靠信号——必须挡住配方落盘，并把回话从「通过」改成「已终止」。
      const userStopped = store.killed === true;
      const results = committed.results ?? [];
      for (const r of results) {
        store.step({ label: `第 ${r.index} 步 ${r.action} ${r.ref ?? ''}`, status: r.status, ms: r.ms, verify: r.verify, detail: r.detail });
      }
      store.actionDone(committed.performedCount ?? results.filter((r) => r.performed === true).length);
      const allPassed = !userStopped && committed.stoppedAt === null && results.length === steps.length && results.every((r) => r.status === 'passed');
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
            by: step.by ? structuredClone(step.by) : recipeBy(descriptors[i]),
          })),
        });
        recipeNote = `\n已存配方：${name}（之后用 computer_replay 回放）`;
      }
      const cancelledNote = (userStopped || committed.status === 'cancelled')
        ? '\n用户已终止本轮（Esc/面板）：已完成的动作不回滚。'
        : '';
      // stoppedNote branches on committed.status: a user Esc gets "pause and ask", not the
      // "re-observe and continue" wording a failed/verify_failed stop gets.
      const stopped = stoppedNote(committed);
      // A dialog that popped mid-batch must not wait for the model's next observation —
      // render the hwnd diff (worker already excluded our overlay pid; this filters again).
      return `${renderResults(results, committed.performedCount ?? 0)}${stopped}${cancelledNote}${recipeNote}${newWindowNote(committed.newWindows, activity?.indicator?.proc?.pid ?? 0)}${locatorNotes(descriptors, results)}`;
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
      timeoutMs: { ...INT, description: 'How long to wait for the window to appear (default 8000). Effective cap ~60s: a longer value is cut off by this tool budget.' },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    timeoutMs: 60000,
    async execute(args, exec) {
      await aborted(exec.signal);
      const outcome = classifyLaunch(args.app);
      if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_launch', app: args.app });
      // Pass the tool budget down: the worker widens its own budget to args.timeoutMs+2500, so
      // with the Node default (30 s) as the only cap, any wait over ~27.5 s died on the Node side
      // and the late "window appeared" reply was dropped as an unknown id.
      let result;
      try {
        result = await worker.call('launch', { app: args.app, args: args.args, timeoutMs: args.timeoutMs }, { timeoutMs: 68000 });
      } catch (error) {
        if (error.code !== 'timeout') throw error;
        // Node gave up while the worker was still polling: the window may be up by now. Probe
        // resolve_window once by the app's leaf name — if it hits, the launch DID succeed and must
        // still be claimed and reported, otherwise the model retries a launch that already worked
        // and the window can never be closed (owned was never set). Best effort: a probe failure
        // rethrows the original timeout.
        const leaf = String(args.app).trim().split(/[\\/]/).pop()?.replace(/\.[A-Za-z0-9]{1,8}$/i, '') ?? '';
        if (leaf !== '') {
          await aborted(exec.signal);
          try {
            const win = await worker.call('resolve_window', { title: leaf, timeoutMs: 3000 }, { timeoutMs: 12000 });
            if (win?.windowId) {
              owned.set(`${worker.epoch}:${win.windowId}`, { hwnd: win.hwnd, pid: win.pid });
              store.step({ label: `启动 ${str(args.app, 24)}`, kind: 'lifecycle', status: 'passed', ms: win.appearedMs ?? 0, detail: `pid=${win.pid} window=${win.windowId}（launch 等待超时后补查确认）` });
              return `已启动 ${args.app}：pid=${win.pid} windowId=${win.windowId}（launch 等待超时，经 resolve_window 补查确认窗口已出现并认领）`;
            }
          } catch { /* probe failed; fall through and report the original timeout */ }
        }
        throw error;
      }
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
      // A mistyped/stale windowId is a parameter error, not a policy refusal: windowOf returning
      // null made ownedNow false and classifyClose wrapped "no such window" as 退出应用程序 — the
      // model read a permission problem where the real answer is "get a valid id first", and the
      // control page got a non-policy block row. Split the two cases before classifying.
      if (win === null) {
        return `windowId ${args.windowId} 不在当前窗口列表里——先 computer_windows 拿有效 id（窗口是刚启动或改过标题的话，用 computer_resolve_window 重新解析）。`;
      }
      const claim = owned.get(`${worker.epoch}:${args.windowId}`);
      const ownedNow = claim !== undefined && (claim.hwnd === undefined || win.hwnd === claim.hwnd);
      const outcome = classifyClose({ ...win, ownedByPlugin: ownedNow });
      if (outcome.verdict === 'deny') {
        const note = ownedNow
          ? ''
          : `\n说明：窗口 ${args.windowId}（pid=${win.pid}）不是本插件本轮启动的，所以不能由本插件关闭；应用退出请让用户自己操作。`;
        return refuse(outcome, { tool: 'computer_close', windowId: args.windowId, window: win }) + note;
      }
      const result = await worker.call('close_window', { windowId: args.windowId });
      store.step({ label: `关闭窗口 ${args.windowId}`, kind: 'lifecycle', status: 'passed', ms: result.ms, detail: result.method });
      return `已关闭窗口 ${args.windowId}，方式 ${result.method ?? 'WM_CLOSE'}`;
    },
  })));

  disposers.push(register(defineTool({
    name: 'computer_wait',
    description: 'Wait for a desktop condition instead of guessing sleeps: {type:"element_appears"|"element_gone"|"name_contains"|"value_equals"|"value_changed"|"no_change"|"enabled_is", by|ref, expect}. element_appears/element_gone take a `by` descriptor and need no ref; every other type must name its target with `ref` or `by`, otherwise the wait has nothing to measure and fails with "target missing". Resolves locally inside the worker. Example: after a submit action, {type:"no_change", ref:"e5"} means "the UI has settled" — it matches when the element keeps its current value for the whole window, so you stop guessing sleep durations before taking the next observation.',
    parameters: {
      windowId: { ...STR, required: true },
      condition: { type: 'json', required: true, description: '{type, expect?, by?, ref?} — see the tool description for which types need a target' },
      timeoutMs: { ...INT, description: 'How long to keep polling the condition (default 10000). Effective cap ~90s: a longer value is cut off by this tool budget.' },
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
      // Pass the budget down (tool cap 90s + 8s headroom): the worker widens its own budget to
      // args.timeoutMs+2500, so with the Node 30 s default a long wait died on the Node side while
      // the worker kept polling, and the late reply was dropped.
      const result = await worker.call('wait', { windowId: args.windowId, condition: cond, timeoutMs: args.timeoutMs ?? 10000 }, { timeoutMs: 98000 });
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
        // The worker widens its budget to args.timeoutMs+2500; keep that inside the Node default
        // instead of letting a huge caller timeout die on this side.
      }, { timeoutMs: Math.min((Number(args.timeoutMs) || 4000) + 8000, 28000) });
      store.setTarget(result);
      // Window state decides the next move: a minimized window has no usable screen rect (pixel
      // coordinates from a stale snapshot point at nothing), and a background window cannot take
      // focus/pixel actions without being raised first. Name the state and the fix in one line.
      const states = [result.isForeground ? '前台' : '不在前台', result.isMinimized === true ? '已最小化' : ''].filter(Boolean).join('、');
      const advice = result.isMinimized === true
        ? '（已最小化，建议先最大化/恢复窗口再取坐标或做像素操作）'
        : (result.isForeground ? '' : '（当前不在前台；需要 focus 或像素路径时先把它带到前台）');
      return `已解析窗口 ${result.windowId}：pid=${result.pid} "${str(result.title, 50)}" ${Math.round(result.rect?.w ?? 0)}x${Math.round(result.rect?.h ?? 0)}${states ? `  [${states}]` : ''}${advice}`;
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
      if (prepError) {
        // A failed replay used to return invisibly to the control page: without a store.step the
        // console showed nothing about the replay the model just attempted.
        store.step({ label: `回放 ${args.name}`, kind: 'batch', status: 'failed', detail: prepError });
        return prepError;
      }
      const descriptors = prepared.descriptors ?? [];
      const batchDeny = classifyBatch(steps, descriptors);
      if (batchDeny) return refuse(batchDeny, { tool: 'computer_replay', recipe: args.name, stepIndex: batchDeny.index, descriptor: descriptors[batchDeny.index] ?? null });
      let committed;
      try {
        // mode rides on every act/commit_batch (the worker's declared contract): without it a
        // replay after a control-page kill always ran background and UIA-hostile elements lost
        // their pixel fallback.
        committed = await worker.call('commit_batch', { revision: prepared.revision, steps, windowId, mode: store.pointerMode, indicatorPid: activity?.indicator?.proc?.pid ?? 0 });
      } catch (error) {
        // 与 computer_run 同一条在飞批次被终止路径（Esc/面板关 worker）：worker_dead 不裸抛，
        // 已送达的步骤不回滚，剩余步骤不再执行。其余 Err（revision/descriptor/unknown_window）
        // 也按 code 翻译成自纠指引，而不是把裸 WorkerCommandError 丢给模型。
        if (!['worker_dead', 'stale_revision', 'revision_mismatch', 'descriptor_unresolved', 'unknown_window'].includes(String(error?.code ?? ''))) throw error;
        const code = String(error?.code ?? '');
        // worker_dead 是「在飞回放被打断」，与「一个动作都没有执行」的预检类错误不同框：
        // performedCount 未知，不能套「回放未执行（performedCount=0）」的话术。
        if (code === 'worker_dead') {
          const byUser = store.killed === true;
          const detail = `${byUser ? '用户已终止本轮（Esc/面板）' : 'worker 进程中途停止'}：回放在飞时被打断，剩余步骤不再执行，已完成的动作不回滚。先 computer_snapshot 重新观察桌面，再决定是否重放。`;
          store.step({ label: `回放 ${args.name}`, kind: 'batch', status: 'failed', detail });
          return detail;
        }
        const guide = code === 'stale_revision' || code === 'revision_mismatch'
          ? '配方修订号已过期（界面在此期间更新过，一个动作都没有执行）。直接重新发起同样的 computer_replay 即可——会自动重新 prepare。'
          : code === 'descriptor_unresolved'
            ? '配方里至少一个步骤解析不到元素，一个动作都没有执行。先 computer_find_text / computer_snapshot 找到目标，必要时用 computer_run 重新执行并保存新配方。'
            : code === 'unknown_window'
              ? '配方记录的窗口已不存在或尚未登记。先用 computer_windows / computer_resolve_window 找到该应用的新 windowId。'
              : `${error?.message ?? error}。`;
        const detail = `回放未执行（performedCount=0）：${guide}`;
        store.step({ label: `回放 ${args.name}`, kind: 'batch', status: 'failed', detail });
        return detail;
      }
      const replayResults = committed.results ?? [];
      for (const r of replayResults) {
        store.step({ label: `回放 ${args.name} 第 ${r.index} 步 ${r.action}`, status: r.status, ms: r.ms, verify: r.verify, detail: r.detail });
      }
      store.actionDone(committed.performedCount ?? 0);
      const replayCancelled = (store.killed === true || committed.status === 'cancelled')
        ? '\n用户已终止本轮（Esc/面板）：已完成的动作不回滚。'
        : '';
      // A replay that stopped mid-way is the moment the recipe's locators are proven stale — the
      // one event that should feed the new positions BACK into the recipe (sediment was one-way).
      // Descriptors that only matched by relaxing the match carry the fresh identity; write them
      // into the failed recipe so the next replay starts from the updated locator.
      let rebindNote = '';
      if ((committed.stoppedAt ?? null) !== null && committed.status !== 'cancelled') {
        let touched = 0;
        for (const d of descriptors) {
          if (d && d.matchedBy && d.matchedBy !== 'strict' && Number.isInteger(d.index) && recipe.steps[d.index]) {
            const by = recipeBy(d);
            if (by) { recipe.steps[d.index].by = by; touched++; }
          }
        }
        if (touched > 0) {
          try {
            await writeFile(join(recipeDir, `${args.name}.json`), JSON.stringify({ ...recipe, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
            rebindNote = `\n已把 ${touched} 步的新定位写回配方「${args.name}」（下次回放从新位置解析）。`;
          } catch { /* best-effort sediment: a failed write must not fail the replay report */ }
        }
      }
      // Same stop wording as computer_run, including the Esc branch: a replay that stops must
      // tell the model to re-observe (or pause for the user) instead of just listing the tail.
      return `回放「${args.name}」（目标：${str(recipe.goal, 70)}）\n${renderResults(replayResults, committed.performedCount ?? 0)}${stoppedNote(committed)}${replayCancelled}${rebindNote}${newWindowNote(committed.newWindows, activity?.indicator?.proc?.pid ?? 0)}${locatorNotes(descriptors, replayResults)}`;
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
    description: 'Type text into the focused control. Click the input first (computer_click) or pass windowId to focus it. Default via="keyboard" sends per-character Unicode events and does not touch the clipboard. For long text (>500 chars) or text containing newlines use via:"clipboard": the full text is written with Set-Clipboard and delivered as one ctrl+v paste — note it OVERWRITES the user\'s clipboard and does not restore it. After typing, computer_wait {type:"value_equals", ref} gives a deterministic check that the content landed.',
    parameters: {
      text: { ...STR, required: true, description: 'text to type, up to 4000 chars' },
      via: { type: 'string', enum: ['keyboard', 'clipboard'], description: 'keyboard (default) = per-character events; clipboard = Set-Clipboard + ctrl+v, overwrites the user clipboard and does not restore; prefer for >500 chars or text with newlines' },
      windowId: { ...STR, description: 'optional: raise+focus this window before typing' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 20000,
    async execute(args, exec) {
      await aborted(exec.signal);
      const t = String(args.text ?? '');
      if (t === '') return 'text 为空';
      const via = args.via === 'clipboard' ? 'clipboard' : 'keyboard';
      const r = await worker.call('type_text', { text: t, windowId: args.windowId ? String(args.windowId) : '', via });
      store.actionDone(1);
      store.step({ label: `输入 ${str(t, 24)} (${t.length} 字)`, kind: 'pointer', status: 'passed', ms: r.ms });
      // The clipboard path is one paste, not 8000 key events — the honest answer names the channel
      // AND the side effect the caller accepted (the clipboard is overwritten, not restored).
      return via === 'clipboard'
        ? `已通过剪贴板粘贴 ${t.length} 个字符（Set-Clipboard + ctrl+v），耗时 ${r.ms}ms。原剪贴板内容已被覆盖且未恢复；可用 computer_wait {type:"value_equals", ref} 确认内容已落盘。`
        : `已输入 ${t.length} 个字符，耗时 ${r.ms}ms（SendInput 接受 ${r.sent} 个按键事件）`;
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
      // The combo has no UIA descriptor to feed the name table, so classification runs on the combo
      // text itself — in guard.js, like every other policy decision: the session-ending combos deny
      // there with the shared CATEGORIES wording, ordinary combos pass. No policy is matched here.
      const outcome = classifyKeys(combo);
      if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_key', keys: combo });
      const r = await worker.call('key', { keys: combo });
      store.actionDone(1);
      store.step({ label: `按键 ${combo}`, kind: 'pointer', status: 'passed', ms: r.ms });
      return `已按下 ${combo}，耗时 ${r.ms ?? '?'}ms`;
    },
  })));

  disposers.push(register(defineTool({
    name: 'computer_done',
    description: 'Call this as your FINAL step to end the run. It dismisses the on-screen control overlay immediately instead of leaving it up until the idle lease expires. Do not rely on the overlay timing out on its own. outcome declares HOW the run ends: done = the task completed; blocked = you could NOT finish because something outside your control is in the way (permission refused, focus keeps being stolen, target never becomes visible); failed = you tried and give up. When you recognise the task is infeasible or the channel is stuck, declaring outcome=blocked/failed with a one-line reason is better than retrying the same failing action forever.',
    parameters: {
      summary: { ...STR, description: 'optional one-line summary of what was accomplished (or attempted)' },
      outcome: { type: 'string', enum: ['done', 'blocked', 'failed'], description: 'how the run ends (default done)' },
      reason: { ...STR, description: 'with outcome=blocked/failed: one line naming what is in the way' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 10000,
    async execute(args) {
      const summary = str(args.summary ?? '', 80);
      const reason = str(args.reason ?? '', 80);
      const outcome = args.outcome === 'blocked' || args.outcome === 'failed' ? args.outcome : 'done';
      // The overlay belongs to index.js (one owner). This tool only declares the run finished and
      // lets the owner collapse it, so this file holds no reference to the on-screen capsule.
      disarmIdle();
      if (typeof finishRun === 'function') {
        await finishRun({ summary, outcome });
      }
      // A finished run must not keep advertising the window it was driving: the panel read
      // `target` forever after the run ended, so the next session opened showing a stale
      // "目标窗口". Clearing it here is what makes "done" mean done in the state snapshot too.
      store.setTarget(null);
      // Three endings get three words: only outcome=done may say 已完成 — a blocked/failed run
      // rendered as "任务完成" taught the panel (and the model's own next turn) a lie. The panel
      // already colours both 'blocked' and 'failed' steps as bad (control.html isBad), so the
      // status values below need no panel change.
      const tail = reason ? `（原因：${reason}）` : summary ? `（${summary}）` : '';
      const verdicts = {
        done: { status: 'passed', label: '任务完成，收起指示层', text: `已完成并收起御屏指示层${summary ? `（${summary}）` : ''}。` },
        blocked: { status: 'blocked', label: '受阻未完成，收起指示层', text: `受阻未完成，已收起御屏指示层${tail}：不要继续重试同一动作，向用户如实说明受阻原因。` },
        failed: { status: 'failed', label: '失败放弃，收起指示层', text: `失败放弃，已收起御屏指示层${tail}：不要继续重试同一动作，向用户如实说明失败经过。` },
      };
      const verdict = verdicts[outcome];
      store.step({ label: verdict.label, kind: 'lifecycle', status: verdict.status, detail: summary || reason });
      return verdict.text;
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
