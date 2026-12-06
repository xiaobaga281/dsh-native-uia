import { str } from './runtime.js';

export function renderWindows(windows, screens = null) {
  const rows = windows.length === 0 ? '当前没有可见窗口' : windows
    .map((w) => `${w.windowId}  pid=${w.pid}  ${str(w.appName, 20)}  "${str(w.title, 60)}"  ${Math.round(w.rect?.w ?? 0)}x${Math.round(w.rect?.h ?? 0)}${w.screen >= 0 ? `  屏${w.screen}` : ''}${w.isForeground ? '  [foreground]' : ''}${w.elevated === true ? '  [elevated/管理员]' : ''}`)
    .join('\n');
  const screenText = renderScreens(screens);
  return screenText ? `${rows}\n${screenText}` : rows;
}

// Monitor inventory is one line, not one row per screen: the model needs the coordinate origin,
// work area and scale to interpret window rects and screenshots, not a table it must re-read.
function renderScreens(screens) {
  if (!Array.isArray(screens) || screens.length === 0) return '';
  const parts = screens.map((s, i) => {
    const scale = Number(s.scale) > 0 ? Number(s.scale) : 1;
    return `屏${i}: ${s.x},${s.y} ${s.w}x${s.h} @${scale}${s.primary ? ' [primary]' : ''}${s.workW ? ` 工作区 ${s.workX},${s.workY} ${s.workW}x${s.workH}` : ''}`;
  });
  return `屏幕 ${screens.length} 块（坐标=物理像素）：${parts.join('；')}`;
}

/**
 * The bounded desktop map. It is deliberately NOT renderTree: these nodes have no refs and only
 * two levels, and pretending otherwise would let a model try to act on a system-tree row. The
 * first line names the cap so "only 6 windows" cannot be misread as "only 6 windows exist".
 */
export function renderSystemTree(result) {
  const screens = Array.isArray(result?.screens) ? result.screens : [];
  const windows = Array.isArray(result?.windows) ? result.windows : [];
  const total = Number(result?.totalWindows ?? windows.length);
  const reasonLabels = { maxWindows: '窗口数上限', maxNodes: '节点预算上限', childrenPerWindow: '每窗子节点上限' };
  const reasonText = String(result?.partialReason ?? '')
    .split(',')
    .filter(Boolean)
    .map((reason) => reasonLabels[reason] ?? reason)
    .join('、');
  const capNote = result?.truncated === true
    ? `，已截断${reasonText ? `（${reasonText}）` : ''}`
    : '';
  const filterNote = result?.app ? `，过滤 app="${str(result.app, 30)}"` : '';
  const lines = [`桌面系统树（有界概览，后台只读）：${screens.length} 块屏，${total} 个窗口（返回 ${windows.length}${capNote}${filterNote}）`];
  const screenText = renderScreens(screens);
  if (screenText) lines.push(screenText);
  if (windows.length === 0) {
    lines.push('没有可见窗口。');
    return lines.join('\n');
  }
  for (const w of windows) {
    const flags = [
      w.isForeground ? 'foreground' : '',
      w.isMinimized ? 'minimized' : '',
      w.elevated === true ? 'elevated/管理员' : '',
      w.screen >= 0 ? `屏${w.screen}` : '',
    ].filter(Boolean).join(' ');
    lines.push(`${w.windowId}  pid=${w.pid}  ${str(w.appName, 20)}  "${str(w.title, 64)}"  ${Math.round(w.rect?.w ?? 0)}x${Math.round(w.rect?.h ?? 0)}${flags ? `  ${flags}` : ''}  revision=${w.revision ?? '?'}`);
    const children = Array.isArray(w.children) ? w.children : [];
    children.forEach((c, i) => {
      const last = i === children.length - 1 && w.childrenTruncated !== true;
      const mark = last ? '└' : '├';
      const cflags = [c.password === true ? 'password' : '', c.focus === true ? 'focus' : '', c.isOffscreen === true ? 'offscreen' : ''].filter(Boolean).join(' ');
      lines.push(`  ${mark} ${c.controlType} "${str(c.name, 48)}"${c.className ? ` class=${str(c.className, 20)}` : ''}${cflags ? ` ${cflags}` : ''}`);
    });
    if (w.childrenTruncated === true) lines.push('  └ …子节点已截断（用 computer_snapshot 看完整树）');
  }
  lines.push('这是系统级后台地图，不是控件树：行内没有 ref；要对某个窗口操作，先 computer_snapshot windowId=<该窗口>。');
  return lines.join('\n');
}
// Only the patterns that change what the model can DO with the node. The full UIA list is noise:
// "ScrollItem,Transform,ItemContainer,Window" appears on hundreds of rows and no decision depends
// on it, while Invoke/Value/Toggle/SelectionItem/ExpandCollapse/RangeValue/Scroll are exactly the
// verbs computer_act accepts. Dropping the rest cut the rendered tree by roughly a third without
// removing a single actionable fact — the model reads a smaller tree and finds the control faster.
export const ACTIONABLE = new Set([
  'Invoke', 'Value', 'Toggle', 'SelectionItem', 'ExpandCollapse', 'RangeValue', 'Scroll', 'ScrollItem', 'Text',
  'GridItem', 'Selection', 'ItemContainer',
]);

// The verbs a model can actually put in computer_act; narrower than ACTIONABLE, which also carries
// read-only patterns. A node listed here is one the model can act on without a second look.
// RangeValue and ScrollItem joined when set_range / scroll_to became real verbs: before that they
// would have promised actions that did not exist.
export const ACT_VERBS = new Set(['Invoke', 'Value', 'Toggle', 'SelectionItem', 'ExpandCollapse', 'Scroll', 'RangeValue', 'ScrollItem']);

/**
 * A one-line map of what is actionable, printed before the tree.
 *
 * In a 200-node snapshot only ~22% of nodes accept an action, and they are scattered through
 * chrome the model has to read past. Naming them up front (ref + type + name) means the model can
 * often pick its target from this line and go straight to computer_act, instead of scanning the
 * whole tree — fewer tokens spent and fewer wrong-element guesses. Capped so it cannot become its
 * own wall of text.
 */
export function renderActionables(nodes, max = 24) {
  const acts = nodes.filter((n) => (n.patterns ?? []).some((p) => ACT_VERBS.has(p)));
  if (acts.length === 0) return '';
  // Each entry is a complete "ref + controlType + name" metadata row: two same-named buttons would
  // otherwise render byte-identical, and a model reading only this line could not tell them apart.
  // The center coordinate doubles as the by.nearPoint input, so same-name disambiguation needs no
  // second find_text pass over the whole tree.
  const shown = acts.slice(0, max).map((n) => {
    const c = n.rect && n.rect.w > 0 ? ` @(${Math.round(n.rect.x + n.rect.w / 2)},${Math.round(n.rect.y + n.rect.h / 2)})` : '';
    return `${n.ref} ${n.controlType}${n.name && n.name.trim() ? ` "${str(n.name, 24)}"` : ''}${c}`;
  });
  const rest = acts.length > shown.length ? ` …另 ${acts.length - shown.length} 个` : '';
  return `可操作元素 ${acts.length} 个（@=中心坐标，同名时可直接填进 by.nearPoint 消歧）：${shown.join('、')}${rest}\n`;
}

/**
 * The node's own state, in the same line as the node.
 *
 * Before this, a snapshot carried one string per node (`value`), so a checked and an unchecked
 * checkbox rendered identically, a selected tab looked like any other tab, an expanded tree node
 * and a collapsed one were the same row, and a slider at 40% said "40" with no range to judge it
 * against. These come from the worker's cached patterns, so they cost no extra round-trip.
 */
function stateText(st) {
  if (!st || typeof st !== 'object') return '';
  const bits = [];
  if (st.toggle) bits.push(String(st.toggle));
  if (st.selected === true) bits.push('选中');
  if (st.expanded) bits.push(String(st.expanded));
  if (st.range && Number.isFinite(Number(st.range.value))) {
    const r = st.range;
    const range = Number.isFinite(Number(r.min)) && Number.isFinite(Number(r.max))
      ? `/${Math.round(Number(r.min))}-${Math.round(Number(r.max))}`
      : '';
    bits.push(`${Math.round(Number(r.value))}${range}`);
  }
  if (st.scroll) {
    const axis = (v) => (Number(v) >= 0 ? `${Math.round(Number(v))}%` : '-');
    bits.push(`滚动 ${axis(st.scroll.h)}/${axis(st.scroll.v)}`);
  }
  if (bits.length === 0) return '';
  return ` {${bits.join(' ')}}`;
}

// Advisory accessibility text is printed on the node line, never as a separate block: help and
// accelerator keys are exactly what disambiguates two identically named buttons, and a password
// flag stops the model from treating an empty value as "nothing to type". Compact mode shortens
// the strings but keeps the flags.
function auxText(n, compact) {
  const bits = [];
  if (n.popup === true) bits.push('popup');
  if (n.password === true) bits.push('password');
  if (n.focus === true) bits.push('focus');
  if (n.stateMissing === true) bits.push('state-missing');
  if (n.help) bits.push(`help="${str(n.help, compact ? 40 : 80)}"`);
  if (n.accel) bits.push(`accel="${str(n.accel, compact ? 24 : 40)}"`);
  if (n.accessKey) bits.push(`access="${str(n.accessKey, compact ? 16 : 24)}"`);
  if (n.itemStatus) bits.push(`status="${str(n.itemStatus, compact ? 24 : 48)}"`);
  if (n.localizedType) bits.push(`loc="${str(n.localizedType, 24)}"`);
  return bits.join(' ');
}

export function renderTree(nodes, { compact = false, elide = true } = {}) {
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
      const st = stateText(n.state);
      // A toggle/expand node's state already IS its value (the worker reads ToggleState as the
      // value); printing both would make one fact look like two. A password field must never print
      // a value even if a provider leaked one into the node shape.
      const value = n.password === true || n.value === undefined || n.value === '' || (st && (n.state?.toggle === n.value || n.state?.expanded === n.value))
        ? ''
        : ` val="${str(n.value, compact ? 24 : 40)}"`;
      const pat = acts.length === 0 ? '' : ` [${acts.join(',')}]`;
      const name = str(n.name, compact ? 32 : 48);
      // Where the walk stopped, per node: this is the exact element to drill into with root=<ref>.
      const cut = n.cut === true ? ' [cut]' : '';
      const aux = auxText(n, compact);
      return `${pad}${n.ref} ${n.controlType} "${name}"${value}${st}${pat}${flags ? ` ${flags}` : ''}${aux ? ` ${aux}` : ''}${cut}`;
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
export const VERIFY_HINT = {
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
export function renderEffect(r) {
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

// Single source for the not_executed wording: the worker ships only the status, and BOTH batch
// tools render the tail through renderResults — one constant here keeps computer_run and
// computer_replay from drifting apart.
export const NOT_EXECUTED_TEXT = '未执行：前序步骤失败/被取消';

export function renderResults(results, performed) {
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
  // Four-state tally so the model does not re-count the lines itself: performedCount alone leaves
  // 成功/失败/校验未命中/未执行 to be inferred per row. '校验未命中' keeps the contract wording:
  // the action WAS delivered — do not blindly retry it.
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
export function stoppedNote(committed) {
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
 * str() so a long window title cannot blow the line. Exported because the split tool modules and
 * the regression harness consume the same source; the harness strips known exports, so keep this
 * list in sync with its return expression.
 */
export function observationLine(result) {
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
 * no line. Exported because the split tool modules and the regression harness consume the same
 * source; the harness strips known exports, so keep this list in sync with its return expression.
 */
export function newWindowNote(newWindows, indicatorPid) {
  const rows = (Array.isArray(newWindows) ? newWindows : [])
    .filter((w) => w && !(indicatorPid !== undefined && indicatorPid !== null && Number(w.pid) === Number(indicatorPid)))
    .filter((w) => String(w.title ?? '') !== 'dsh-yuping-indicator');
  if (rows.length === 0) return '';
  const listed = rows.slice(0, 5).map((w) => `"${str(w.title ?? w.class ?? '?', 40)}"（pid=${w.pid ?? '?'}）`).join('、');
  const rest = rows.length > 5 ? ` …另 ${rows.length - 5} 个` : '';
  return `\n⚠ 批次期间出现新窗口：${listed}${rest}——先确认是否弹窗/对话框并处理，避免它的按钮文本混进下一次定位。`;
}

export function preparationFailure(prepared, stepCount) {
  const descriptors = prepared.descriptors ?? [];
  const errors = descriptors.filter((d) => d.error || d.code);
  if (prepared.allResolved === true && descriptors.length === stepCount && errors.length === 0) return '';
  return `批量预检失败，尚未执行任何动作（performedCount=0）。\n${errors.map((d) => `第 ${d.index} 步：${d.code ?? 'unresolved'} ${d.error ?? ''}`).join('\n') || '预检未完整返回所有步骤。'}\n先用 find_text / snapshot 更新定位。后续目标若由前一步才生成，请拆成两批执行；动态名称可使用稳定片段和 nameExact:false。`;
}

/**
 * The repetition watchdog's voice. Repeating one action is sometimes right (a retry after a lag),
 * so the first two are silent; past that the honest reading is "this approach is not working", and
 * the model is told to change method or declare the run blocked instead of burning the session.
 */
export function stuckNote(kind, count) {
  if (kind === 'verify' && count >= 3) {
    return `\n⚠ 同一个目标同一动作已连续 ${count} 次校验未命中：这条路大概率不通。停止重复调用——重新 computer_snapshot 观察界面（元素可能已换、值已被别处改动），或改用别的元素/动作；确实被卡住就用 computer_done outcome="blocked" 说明原因。`;
  }
  if (kind === 'repeat' && count >= 4) {
    return `\n⚠ 同一动作已重复 ${count} 次且没有新证据：继续重复不会有新结果。先观察一次（snapshot / find_text），再换目标或换方法；被卡住就 computer_done outcome="blocked"。`;
  }
  return '';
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
export function locatorNotes(descriptors, results = []) {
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

export function snapshotNotes(snap) {
  const notes = [];
  if (snap.elevated === true) notes.push('目标进程为管理员/高权限（UIPI 隔离）：普通权限 worker 的输入与部分 UIA 调用会被系统拦截。');
  if (snap.popupCount > 0) notes.push(`已自动附带 ${snap.popupCount} 个附属弹窗/菜单（标记 popup，ref 可直接操作）。`);
  if (snap.truncated) notes.push('元素树已截断，可收紧过滤条件或提高 maxNodes。');
  if (snap.partialReason) notes.push(`元素树仅部分可读：${Array.isArray(snap.partialReason) ? snap.partialReason.join('；') : snap.partialReason}`);
  if (snap.materializeFallback === true) notes.push('bulk 物化失败，本次已降级为有界 walker。');
  if (snap.stateBudgetExhausted === true) notes.push('状态实时补读预算已用完；标记 state-missing 的节点只读到缓存、状态仍缺。');
  if (snap.diagnosisHint) notes.push(`空树诊断：${snap.diagnosisHint}`);
  return notes.length ? `\n⚠ ${notes.join(' ')}` : '';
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
// click only focuses the window", instead of copies that drift into a different order.
export const PASS_THROUGH = new Set(['Pane', 'Group', 'Document', 'Custom', 'Window']);

// Navigation rows and real commands, shared by find_text ranking and computer_parse's operable
// list, so the two observation channels cannot drift into disagreeing about what counts as
// clickable. NAVIGATION rows carry SelectionItem and so "look" actionable, but they are sidebar
// navigation, not the control a model is after.
export const NAVIGATION = new Set(['TreeItem', 'ListItem', 'DataItem']);
export const COMMANDS = new Set(['Button', 'MenuItem', 'Tab', 'TabItem', 'CheckBox', 'RadioButton', 'ComboBox', 'Edit', 'SplitButton', 'Hyperlink', 'Slider', 'Spinner']);

/**
 * One ranking for both channels that list clickable things (5 = least clickable):
 * find_text sorts its hits by it and computer_parse sorts its operable list by it. One function,
 * so the two channels cannot rank the same node differently.
 */
export function rankMatch(m) {
  if (m.isOffscreen === true) return 5;   // unreachable without scrolling
  if (PASS_THROUGH.has(String(m.controlType))) return 4;  // containers: clicking only focuses the window
  if (NAVIGATION.has(String(m.controlType))) return 3;    // sidebar/list rows: navigation, not the target
  if (COMMANDS.has(String(m.controlType)) && (m.patterns ?? []).some((p) => ACT_VERBS.has(p))) return 0;  // a real command with a working pattern
  if ((m.patterns ?? []).some((p) => ACT_VERBS.has(p))) return 1;  // actionable but an unusual control type
  return 2;                               // plain Text: readable, not clickable
}

export function elideRedundantContainers(nodes) {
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
