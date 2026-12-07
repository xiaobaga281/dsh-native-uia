import { classify, classifyBatch, classifyKeys } from '../../guard.js';
import { noteHint } from '../../notes.js';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { STR, INT, BOOL, JSON_ARR, text, str, windowOf, aborted, DISARMED_MSG } from '../runtime.js';
import { renderResults, stoppedNote, newWindowNote, preparationFailure, locatorNotes, stuckNote } from '../format.js';
import { substitute, recipeBy, saveRecipe, listRecipeSummaries, loadRecipe, updateRecipe } from '../recipes.js';

/**
 * Tools of the act domain. Every one takes the shared `d` bundle built by registerTools: the
 * register wrapper (idle touch + dispose tracking), the worker, the store and the run's finish
 * hook. Policy is never decided here — `d.refuse` renders what guard.js already judged.
 */
export function registerAct(d) {
  const { worker, store, dataDir, activity, ensureArmed, recipeDir, register, refuse } = d;
  // Keep this indentation: scripts/verify.mjs matches the concatenated source assembled by
  // scripts/lib/sources.mjs, so changing the block shape can break a gate anchor.

  d.disposers.push(register(defineTool({
    name: 'computer_act',
    description: 'Perform one UI Automation action on one element by its ref from a current snapshot: invoke | set_value | toggle | select | deselect | add_to_selection | expand | collapse | scroll_up | scroll_down | scroll_to | set_range | focus | text_append. Delivered in the background: the cursor does not move and focus is not stolen. deselect/add_to_selection extend a multi-select list; scroll_to uses ScrollItem.ScrollIntoView (the provider moves the exact container); set_range takes a number in `value` and clamps to the control Min/Max.',
    parameters: {
      windowId: { ...STR, required: true },
      ref: { ...STR, required: true, description: 'Element ref from the newest snapshot of this window' },
      action: { type: 'string', enum: ['invoke', 'set_value', 'toggle', 'select', 'deselect', 'add_to_selection', 'expand', 'collapse', 'scroll_up', 'scroll_down', 'scroll_to', 'set_range', 'focus', 'text_append'], required: true },
      value: { ...STR, description: 'Text for set_value / text_append; a number for set_range (e.g. "40" or "0.5")' },
      revision: { ...INT, description: 'The revision the ref came from; omit to use the newest snapshot' },
      verify: { type: 'json', description: 'Optional {type, expect, timeoutMs} check run locally right after the action' },
      scrollIntoView: { ...BOOL, description: 'when the element is offscreen, scroll it into view first (default true); false acts without moving the viewport' },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    timeoutMs: 60000,
    async execute(args, exec) {
      await aborted(exec.signal);
      // First delivery in the session asks the permission card (through ctx.userQuestions, with
      // this call's agent so the ask routes to THIS conversation's UI). Refused/unanswered = the
      // tool ends with an honest refusal instead of touching the desktop.
      if (!await ensureArmed(exec?.agent, exec?.signal)) {
        return DISARMED_MSG;
      }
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
        noScrollIntoView: args.scrollIntoView === false,
        mode: store.pointerMode,
        // Node's 30 s default is the only hard cap otherwise: the worker widens its own budget to
        // args.timeoutMs+2500, so a verify window near the tool cap would hit the Node timeout
        // first and the late reply would be dropped as an unknown id.
      }, { timeoutMs: 68000 });
      store.actionDone(1);
      // A missed verify must not read as a passed step: applied stays true (the action WAS
      // delivered), but the step status, the opening word and the follow-up advice all have to
      // say "delivered, not confirmed" — otherwise the model retries a click that may already
      // have fired (the batch path hard-stops on verify_failed; the single path must match it).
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
      // The verify verdict in the same Chinese shape the batch path renders, plus the observed
      // reading the worker captured while waiting — that is what tells "还没生效" apart from
      // "值就不对".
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
      // it, so listing it here would make checks pass on a name GetPattern could never resolve).
      // focus is deliberately absent: it needs no pattern at all (plain SetFocus), and requiring
      // one made every focus call read as incapable.
      const NEEDED = {
        invoke: ['Invoke'],
        set_value: ['Value'],
        text_append: ['Value'],
        toggle: ['Toggle'],
        select: ['SelectionItem'],
        deselect: ['SelectionItem'],
        add_to_selection: ['SelectionItem'],
        expand: ['ExpandCollapse'],
        collapse: ['ExpandCollapse'],
        scroll_up: ['Scroll'],
        scroll_down: ['Scroll'],
        scroll_to: ['ScrollItem'],
        set_range: ['RangeValue'],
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
      // An offscreen target is normal in long lists: the worker scrolls it into view before acting,
      // and saying so keeps the fresh snapshot (new scroll position) from looking unexplained.
      const scrollNote = result.scrolled === true ? ' 已先滚动到可见位置' : '';
      // Repetition watchdog: a missed verify on the same ref+action is retried at most twice for
      // free; the third time the reply says the approach is not working instead of inviting a loop.
      const tally = store.noteAttempt(`act:${args.action}:${args.ref}`, !verifyMissed && result.applied !== false);
      const stuck = stuckNote(verifyMissed ? 'verify' : 'repeat', verifyMissed ? tally.misses : tally.total);
      return `${result.applied === false ? '未执行' : verifyMissed ? '⚠ 校验未命中（动作已送达，勿直接重试）' : '已执行'} ${label}，耗时 ${result.ms ?? '?'}ms${scrollNote}${state}${verifyText}${effect}${observed}${result.detail && !result.verify ? ` ${str(result.detail, 160)}` : ''}${missNote}${warn}${stuck}`;
    },
  })));


  // Merge store window metadata (appName/title/class) with descriptor.ownerWindow (hwnd/pid/revision)
  // so saved recipes always retain full identity for (app, goal) deduplication and cross-restart rebinding.
  const recipeWindow = (desc, wid) => {
    const known = windowOf(store, wid) ?? {};
    const ow = desc?.ownerWindow ?? {};
    const merged = { ...known, ...ow };
    if (!merged.appName && known.appName) merged.appName = known.appName;
    if (!merged.title && known.title) merged.title = known.title;
    if (!merged.class && known.class) merged.class = known.class;
    return merged.windowId || merged.appName || merged.title || merged.class ? merged : null;
  };

  // Steps the batch can only run one at a time (lazy): they act on pixels/keys, not on a ref of a
  // resolvable element, so the classic "resolve every target, then commit against one revision"
  // shape cannot express them. Every one still goes through the same policy table and the same
  // per-step stop rule as a UIA step.
  const POINTER_STEPS = new Set(['click', 'double_click', 'right_click', 'hover', 'type', 'key', 'scroll', 'drag', 'wait']);
  const modsOf = (value) => {
    if (value === undefined || value === null || value === '') return [];
    return (Array.isArray(value) ? value : String(value).split('+')).map((m) => String(m).trim().toLowerCase()).filter(Boolean);
  };
  // One target resolver for pointer steps: a ref (centre from its live rect) or explicit x,y.
  // Returns {error} instead of throwing so the step result can say what was wrong.
  const pointOfStep = async (step, fallbackWindow) => {
    if (step.ref !== undefined && step.ref !== null && String(step.ref) !== '') {
      let d = null;
      try { d = await worker.call('describe', { ref: String(step.ref) }); } catch (error) {
        return { error: `ref ${step.ref} 解析失败（${error?.code ?? 'worker_error'}）：${error?.message ?? error}` };
      }
      const r = d?.rect;
      if (!r || !(r.w > 0) || !(r.h > 0)) return { error: `ref ${step.ref} 没有可点矩形（元素不可见或没有布局框）` };
      return { x: Math.round(r.x + r.w / 2), y: Math.round(r.y + r.h / 2), windowId: String(d?.windowId ?? fallbackWindow ?? ''), descriptor: d };
    }
    if (typeof step.x === 'number' && typeof step.y === 'number') {
      const wid = String(step.windowId ?? fallbackWindow ?? '');
      let under = null;
      try {
        const t = await worker.call('pointer_target', { x: step.x, y: step.y });
        under = t?.under ?? t;
      } catch { under = null; }
      return {
        x: step.x, y: step.y, windowId: wid,
        descriptor: { title: under?.title, className: under?.class ?? under?.hitClass, name: under?.app },
      };
    }
    return { error: '这一步需要 ref（推荐）或 x,y' };
  };
  const runPointerStep = async (step, fallbackWindow) => {
    const action = String(step.action ?? '').toLowerCase();
    const started = Date.now();
    const done = (detail, performed = 1) => ({ status: 'passed', ms: Date.now() - started, detail, performed });
    if (action === 'wait') {
      const cond = step.condition ?? step.verify ?? null;
      if (cond === null) return { status: 'failed', detail: 'wait 步需要 condition（与 computer_wait 的 condition 同形）' };
      const r = await worker.call('wait', { windowId: step.windowId ?? fallbackWindow ?? '', condition: cond, timeoutMs: step.timeoutMs ?? 10000 }, { timeoutMs: 98000 });
      return {
        status: r.matched === true ? 'passed' : 'failed',
        ms: Date.now() - started,
        detail: r.matched === true ? `条件命中${r.observed !== undefined ? ` observed=${JSON.stringify(r.observed)}` : ''}` : `等待超时（${r.error ?? 'no match'}）`,
        performed: 0,
      };
    }
    if (action === 'key') {
      const combo = String(step.keys ?? '').trim().toLowerCase();
      if (combo === '') return { status: 'failed', detail: 'key 步需要 keys（如 "ctrl+s"）' };
      // Same policy as computer_key: the combo text goes through guard's keyboard table.
      const verdict = classifyKeys(combo);
      if (verdict.verdict === 'deny') return { status: 'blocked', detail: verdict.refusal, performed: 0 };
      const r = await worker.call('key', { keys: combo, repeat: step.repeat, holdMs: step.holdMs });
      if (/(?:^|\+)(?:ctrl|control|lctrl|rctrl)\+(?:c|insert)(?:\+|$)/.test(combo)) store.ctrlCAt = Date.now();
      return done(`按键 ${combo}${r?.repeat > 1 ? ` ×${r.repeat}` : ''}`, 1);
    }
    if (action === 'type') {
      const text0 = String(step.text ?? step.value ?? '');
      if (text0 === '') return { status: 'failed', detail: 'type 步需要 text' };
      const via = step.via === 'clipboard' ? 'clipboard' : 'keyboard';
      const r = await worker.call('type_text', { text: text0, ref: step.ref ? String(step.ref) : '', windowId: step.windowId ? String(step.windowId) : '', via });
      return done(`输入 ${text0.length} 字（${r?.via === 'uia' ? 'UIA 后台' : via}${r?.via !== 'uia' && via === 'clipboard' ? '，已覆盖剪贴板' : ''}）`, 1);
    }
    const pt = await pointOfStep(step, fallbackWindow);
    if (pt.error) return { status: 'failed', detail: pt.error, performed: 0 };
    if (pt.windowId === '') return { status: 'failed', detail: '这一步没有窗口可归属：给 ref 或 windowId', performed: 0 };
    // The same destructive-target table the pointer tools use: a coordinate or a ref both resolve
    // to what is actually at that point, and an entry the policy refuses never gets a press.
    const verdict = classify({ action: 'invoke', descriptor: pt.descriptor ?? {} });
    if (verdict.verdict === 'deny') return { status: 'blocked', detail: verdict.refusal, performed: 0 };
    const expect = { windowId: pt.windowId };
    if (action === 'click' || action === 'double_click' || action === 'right_click') {
      const button = action === 'right_click' ? 'right' : (step.button ?? 'left');
      const double = action === 'double_click' || step.double === true;
      await worker.call('pointer_click', { x: pt.x, y: pt.y, button, double, triple: step.triple === true, mods: modsOf(step.modifiers), durationMs: step.durationMs, expect });
      return done(`点击 ${pt.x},${pt.y} ${button}${double ? ' 双击' : ''}`, 1);
    }
    if (action === 'hover') {
      await worker.call('pointer_mouse', { action: 'move', x: pt.x, y: pt.y, durationMs: step.durationMs, expect });
      return done(`悬停 ${pt.x},${pt.y}`, 1);
    }
    if (action === 'scroll') {
      const r = await worker.call('pointer_scroll', { x: pt.x, y: pt.y, direction: step.direction, clicks: step.clicks, mods: modsOf(step.modifiers), expect });
      return done(`滚动 ${step.direction ?? 'down'} ${r?.clicks ?? step.clicks ?? 3} 格 @${pt.x},${pt.y}`, 1);
    }
    if (action === 'drag') {
      const end = await pointOfStep({ ref: step.toRef, x: step.toX, y: step.toY }, fallbackWindow);
      if (end.error) return { status: 'failed', detail: `终点：${end.error}`, performed: 0 };
      await worker.call('pointer_drag', { from: { x: pt.x, y: pt.y }, to: { x: end.x, y: end.y }, button: step.button, durationMs: step.durationMs, expect });
      return done(`拖拽 ${pt.x},${pt.y} → ${end.x},${end.y}`, 1);
    }
    return { status: 'failed', detail: `未知的指针步骤 ${action}`, performed: 0 };
  };

  // Lazy mode: resolve → policy-check → deliver each step on its own, so step N+1 may target UI that
  // step N just created (menu items, dialogs, a row that only exists after a search). The classic
  // batch must resolve every target up front and therefore cannot express that flow at all.
  const runLazy = async (args, steps, exec) => {
    // Same gate as computer_act: the first delivery of the session asks via the permission card.
    if (!await ensureArmed(exec?.agent, exec.signal)) {
      return DISARMED_MSG;
    }
    const results = [];
    const descriptors = [];
    const newWindows = [];
    let performed = 0;
    let stopReason = '';
    let stopIndex = -1;
    for (let i = 0; i < steps.length; i++) {
      await aborted(exec.signal);
      if (store.killed === true) { stopReason = '用户已终止本轮（Esc/面板）'; stopIndex = i; break; }
      const one = [steps[i]];
      const label = `第 ${i + 1} 步 ${steps[i]?.action ?? '?'}`;
      // A pointer/keyboard step runs on its own and skips the resolve/commit pair entirely: it has no
      // element to resolve against one revision, and its target may be the UI the previous step just
      // created. Same stop rule, same policy table, one line in the panel.
      if (POINTER_STEPS.has(String(steps[i]?.action ?? '').toLowerCase())) {
        let pr;
        try {
          pr = await runPointerStep(steps[i], args.windowId);
        } catch (error) {
          pr = { status: 'failed', performed: 0, detail: `执行失败（${error?.code ?? 'worker_error'}）：${error?.message ?? error}` };
        }
        // Optional per-step verify on non-wait pointer steps: run local worker wait right after
        // delivery so a missed verify hard-stops the batch with performed=true just like UIA steps.
        const stepAction = String(steps[i].action).toLowerCase();
        let pVerify = null;
        if (pr.status === 'passed' && stepAction !== 'wait' && steps[i]?.verify && typeof steps[i].verify === 'object') {
          try {
            const vTimeout = Number(steps[i].verify.timeoutMs ?? steps[i].timeoutMs ?? 900);
            pVerify = await worker.call('wait', {
              windowId: steps[i].windowId ?? args.windowId ?? '',
              condition: steps[i].verify,
              timeoutMs: Number.isFinite(vTimeout) && vTimeout > 0 ? vTimeout : 900,
            }, { timeoutMs: 68000 });
            if (pVerify?.matched !== true) {
              pr = {
                ...pr,
                status: 'verify_failed',
                detail: `${pr.detail}；校验未命中(${steps[i].verify.type ?? '?'})${pVerify?.observed !== undefined ? ` observed=${JSON.stringify(pVerify.observed)}` : ''}`,
              };
            }
          } catch (error) {
            pr = {
              ...pr,
              status: 'verify_failed',
              detail: `${pr.detail}；校验异常（${error?.code ?? 'worker_error'}）：${error?.message ?? error}`,
            };
          }
        }
        descriptors.push(null);
        results.push({
          index: i,
          action: String(steps[i].action),
          status: pr.status,
          ms: pr.ms,
          detail: pr.detail,
          performed: pr.performed === 1,
          ...(pVerify ? { verify: pVerify } : {}),
        });
        performed += pr.performed ?? 0;
        store.step({ label, status: pr.status, ms: pr.ms, verify: pVerify, detail: pr.detail });
        if (pr.status !== 'passed') {
          stopReason = pr.status === 'blocked'
            ? `策略拒绝：${pr.detail}`
            : `第 ${i + 1} 步未通过（${pr.status}）：${pr.detail}`;
          stopIndex = i;
          break;
        }
        continue;
      }
      let prep = null;
      try {
        prep = await worker.call('prepare_batch', { steps: one, windowId: args.windowId }, { timeoutMs: 60000 });
      } catch (error) {
        const detail = `resolve 失败（${error?.code ?? 'worker_error'}）：${error?.message ?? error}。这一步没有执行。`;
        results.push({ index: i, action: steps[i]?.action, status: 'failed', detail });
        store.step({ label, kind: 'batch', status: 'failed', detail });
        stopReason = detail; stopIndex = i; break;
      }
      const prepError = preparationFailure(prep, 1);
      if (prepError) {
        results.push({ index: i, action: steps[i]?.action, status: 'failed', detail: prepError });
        store.step({ label, kind: 'batch', status: 'failed', detail: prepError });
        stopReason = prepError; stopIndex = i; break;
      }
      const desc = prep.descriptors ?? [];
      descriptors.push(desc[0] ?? null);
      const single = classify({ action: steps[i]?.action, descriptor: desc[0] });
      const deny = single.verdict === 'deny' ? { ...single, index: 0 } : null;
      if (deny) {
        const detail = `策略拒绝：${deny.refusal}`;
        results.push({ index: i, action: steps[i]?.action, status: 'blocked', detail });
        store.step({ label, kind: 'batch', status: 'blocked', detail });
        stopReason = `${refuse(deny, { tool: 'computer_run', goal: args.goal, stepIndex: i, step: steps[i], descriptor: desc[0] ?? null })}`;
        stopIndex = i; break;
      }
      let commit = null;
      try {
        commit = await worker.call('commit_batch', { revision: prep.revision, steps: one, windowId: args.windowId, mode: store.pointerMode, indicatorPid: activity?.indicator?.proc?.pid ?? 0 }, { timeoutMs: 60000 });
      } catch (error) {
        const code = String(error?.code ?? '');
        const detail = code === 'worker_dead'
          ? `${store.killed === true ? '用户已终止本轮（Esc/面板）' : 'worker 进程中途停止'}：这一步在飞时被打断，已完成动作不回滚。`
          : `deliver 失败（${code || 'worker_error'}）：${error?.message ?? error}。这一步未送达。`;
        results.push({ index: i, action: steps[i]?.action, status: 'failed', detail });
        store.step({ label, kind: 'batch', status: 'failed', detail });
        stopReason = detail; stopIndex = i; break;
      }
      const r = (commit.results ?? [])[0] ?? { status: 'failed', detail: 'no result' };
      results.push({ ...r, index: i });
      if (Array.isArray(commit.newWindows)) newWindows.push(...commit.newWindows);
      performed += commit.performedCount ?? (r.performed === true ? 1 : 0);
      store.step({ label: `${label} ${r.ref ?? ''}`, status: r.status, ms: r.ms, verify: r.verify, detail: r.detail });
      if (r.status !== 'passed') { stopReason = `第 ${i + 1} 步未通过（${r.status}）`; stopIndex = i; break; }
    }
    store.actionDone(performed);
    const allPassed = stopIndex === -1 && results.length === steps.length && results.every((r) => r.status === 'passed');
    // A mixed batch is not saved as a recipe: its pointer steps target coordinates or whatever is at
    // a point, and a recipe replayed on another layout would click the wrong place. The UIA path
    // keeps saving because its by-descriptors survive layout drift.
    const mixed = steps.some((s) => POINTER_STEPS.has(String(s?.action ?? '').toLowerCase()));
    let recipeNote = mixed && args.saveRecipe !== false ? '\n（含指针步骤的批次不存配方：坐标会随布局漂移，回放会点错位置）' : '';
    if (allPassed && args.saveRecipe !== false && !mixed) {
      const name = await saveRecipe(recipeDir, {
        goal: args.goal,
        window: recipeWindow(descriptors[0], args.windowId),
        revision: null,
        lazy: true,
        steps: steps.map((step, i) => ({
          action: step.action,
          value: step.value,
          verify: step.verify,
          by: step.by ? structuredClone(step.by) : recipeBy(descriptors[i] ?? {}),
        })),
      });
      recipeNote = `\n已存配方：${name}（之后用 computer_replay 回放）`;
    }
    const stop = stopIndex === -1
      ? ''
      : `\n逐段执行在第 ${stopIndex + 1} 步停止：${str(stopReason, 200)}\n剩余 ${steps.length - stopIndex - 1} 步未执行；已送达的动作不回滚，重新观察后从第 ${stopIndex + 1} 步续跑。`;
    const mode = '\n（逐段模式：每步单独解析与校验，后一步可以用前一步刚创建的元素）';
    return `${renderResults(results, performed)}${stop}${recipeNote}${newWindowNote(newWindows, activity?.indicator?.proc?.pid ?? 0)}${locatorNotes(descriptors, results)}${mode}`;
  };

  d.disposers.push(register(defineTool({
    name: 'computer_run',
    description: 'Execute a planned batch of desktop actions in one call. All targets must already exist before the batch starts; split a menu-opening action from actions on its newly created items — or set lazy:true, which resolves and delivers one step at a time so a later step can target what an earlier step just created. UIA steps use refs or by descriptors with name, nameExact (default true), controlType, className, automationId, nth or nearPoint. In lazy mode the batch also accepts pointer steps: click / double_click / right_click / hover (target by ref or x,y), type (text, via), key (keys, repeat), scroll (direction, clicks), drag (ref or fromX/fromY → toRef or toX/toY), wait (condition) — so one call can click a field, type, press enter, and verify, stopping at the first failure. Every step is policy-checked; performedCount counts delivered actions even if their verification fails. A batch containing pointer steps is not saved as a recipe (coordinates drift).',
    parameters: {
      windowId: { ...STR, required: true },
      goal: { ...STR, required: true, description: 'One sentence describing the outcome this batch produces; stored with the recipe' },
      steps: { ...JSON_ARR, required: true, description: '[{ref|by, action, value?, verify?, timeoutMs?}] — with lazy:true also [{action:"click"|"double_click"|"right_click"|"hover", ref|x,y, ...}]、[{action:"type", text, via?}]、[{action:"key", keys, repeat?, holdMs?}]、[{action:"scroll", ref|x,y, direction?, clicks?}]、[{action:"drag", ref|fromX,fromY, toRef|toX,toY}]、[{action:"wait", condition, timeoutMs?}]' },
      lazy: { ...BOOL, description: 'resolve→check→deliver each step separately (default false). Costs one round trip per step; use it when step N+1 targets UI that step N creates (menu items, dialogs)' },
      saveRecipe: { ...BOOL, description: 'Save a replayable recipe when every step passes (default true)' },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    timeoutMs: 180000,
    async execute(args, exec) {
      await aborted(exec.signal);
      if (!await ensureArmed(exec?.agent, exec.signal)) {
        return DISARMED_MSG;
      }
      const steps = Array.isArray(args.steps) ? args.steps : [];
      if (steps.length === 0) return 'computer_run 需要非空的 steps 数组';
      const mixed = [...new Set(steps.filter((s) => POINTER_STEPS.has(String(s?.action ?? '').toLowerCase())).map((s) => String(s.action)))];
      if (mixed.length > 0 && args.lazy !== true) {
        // Not a policy refusal: the classic batch resolves every target BEFORE it performs anything
        // and then commits against ONE revision. A pointer/keyboard step has no element to resolve
        // and may target what an earlier step creates, so it can only run in the per-step path.
        return `这一批里有指针/键盘步骤（${mixed.join('、')}），非 lazy 批次做不到：它要求所有目标在执行前就已存在，并把每一步对同一个 revision 校验，而指针步骤没有可解析的元素。\n`
          + '两种改法：加 `lazy: true` 用逐段模式重跑这一批（每步单独解析、执行、校验，后一步可以用前一步刚做出来的界面）；'
          + '或者把这些步骤拆出去交给 computer_click / computer_type / computer_key / computer_wait，UIA 步骤留在这一批。';
      }
      if (args.lazy === true) return runLazy(args, steps, exec);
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
          window: recipeWindow(descriptors[0], args.windowId),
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


  d.disposers.push(register(defineTool({
    name: 'computer_wait',
    description: 'Wait for a desktop condition instead of guessing sleeps: {type:"element_appears"|"element_gone"|"name_contains"|"value_equals"|"value_changed"|"no_change"|"enabled_is", by|ref, expect} for elements, or {type:"window_appears"|"window_gone"|"window_title_contains", titleContains?|class?|pid?} for windows. element_appears/element_gone take a `by` descriptor and need no ref; every other element type must name its target with `ref` or `by`, otherwise the wait has nothing to measure and fails with "target missing". window_appears returns the new windowId, so you can act without a second resolve. Resolves locally inside the worker. Example: after a submit action, {type:"no_change", ref:"e5"} means "the UI has settled" — it matches when the element keeps its current value for the whole window, so you stop guessing sleep durations before taking the next observation.',
    parameters: {
      windowId: { ...STR, description: 'window to observe; not needed for window_appears, required for window_title_contains and every element type' },
      condition: { type: 'json', required: true, description: '{type, expect?, by?, ref?, titleContains?, class?, pid?} — see the tool description for which types need a target' },
      timeoutMs: { ...INT, description: 'How long to keep polling the condition (default 10000). Effective cap ~90s: a longer value is cut off by this tool budget.' },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    timeoutMs: 90000,
    async execute(args, exec) {
      await aborted(exec?.signal);
      const cond = args.condition ?? {};
      const type = String(cond.type ?? '');
      const isWindowType = ['window_appears', 'window_gone', 'window_title_contains'].includes(type);
      // Catch the mistake before the worker burns its whole timeout: the four measurement types
      // read a property of ONE element, so without ref/by there is nothing to measure. Letting it
      // through would return "matched:false, error:element_gone" after the full budget, which
      // reads as "the element disappeared" rather than "you never named one".
      const needsTarget = ['name_contains', 'value_equals', 'value_changed', 'no_change', 'enabled_is'].includes(type);
      const hasTarget = [cond.ref, cond.by].some((v) => v !== undefined && v !== null && (typeof v === 'string' ? v !== '' : true));
      if (needsTarget && !hasTarget) {
        return `条件 type="${type}" 需要指定 ref 或 by（它要读某个元素的属性来判定）。
例如：{type:"name_contains", by:{controlType:"Button", name:"确定"}, expect:"确定"}
或先 snapshot 拿到 ref，再用 {type:"value_equals", ref:"e12", expect:"..."}。
如果只是想等元素出现/消失，用 type:"element_appears" 或 "element_gone"（它们只需要 by）。`;
      }
      // Window waits: window_appears needs no windowId (the point is that the window does not exist
      // yet), window_title_contains does (it reads one window's title), window_gone accepts either.
      if (type === 'window_title_contains' && (args.windowId === undefined || String(args.windowId) === '')) {
        return 'window_title_contains 需要 windowId：它读的是某个已知窗口的标题。等新窗口出现用 window_appears。';
      }
      if (!isWindowType && (args.windowId === undefined || String(args.windowId) === '')) {
        return `条件 type="${type}" 需要 windowId（元素类条件要在某个窗口里解析）。`;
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
      const found = result.windowId ? `，窗口=${result.windowId}${result.title ? ` "${str(result.title, 40)}"` : ''}` : '';
      if (found) store.setTarget(windowOf(store, result.windowId) ?? { windowId: String(result.windowId), title: result.title });
      const advised = isWindowType && result.matched !== true && type !== 'window_gone'
        ? '：窗口没出现——确认应用真的启动了（computer_launch / 用户手动打开），而不是只查错了标题。'
        : '';
      return `${verdict}，耗时 ${result.ms}ms${tail}${found}${shape}${advised}`;
    },
  })));


  d.disposers.push(register(defineTool({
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
      return `已解析窗口 ${result.windowId}：pid=${result.pid} "${str(result.title, 50)}" ${Math.round(result.rect?.w ?? 0)}x${Math.round(result.rect?.h ?? 0)}${states ? `  [${states}]` : ''}${advice}${noteHint(dataDir, result.appName ?? '')}`;
    },
  })));


  // Resolve the live target window for a replayed recipe when the saved windowId is missing,
  // unknown to a freshly spawned worker, or belongs to a different app after restart.
  const rebindReplayWindow = async (savedWin) => {
    if (!savedWin || typeof savedWin !== 'object') return null;
    const savedApp = String(savedWin.appName ?? '').trim().toLowerCase();
    const savedClass = String(savedWin.class ?? '').trim();
    const savedTitle = String(savedWin.title ?? '').trim();
    const tries = [];
    if (savedClass && savedTitle) tries.push({ class: savedClass, title: savedTitle, timeoutMs: 1200 });
    if (savedTitle) tries.push({ title: savedTitle, timeoutMs: 1200 });
    if (savedClass) tries.push({ class: savedClass, timeoutMs: 1200 });
    for (const q of tries) {
      try {
        const hit = await worker.call('resolve_window', q, { timeoutMs: 6000 });
        if (hit?.windowId) {
          const hitApp = String(hit.appName ?? '').trim().toLowerCase();
          if (savedApp === '' || hitApp === '' || hitApp === savedApp) {
            store.setTarget(hit);
            return hit;
          }
        }
      } catch { /* try next selector */ }
    }
    if (savedApp !== '') {
      try {
        const listed = await worker.call('list_windows', { onlyVisible: true }, { timeoutMs: 8000 });
        const wins = Array.isArray(listed?.windows) ? listed.windows : [];
        if (wins.length > 0) store.setWindows(wins);
        const match = wins.find((w) => String(w.appName ?? '').trim().toLowerCase() === savedApp && (savedClass === '' || String(w.class ?? '') === savedClass))
          ?? wins.find((w) => String(w.appName ?? '').trim().toLowerCase() === savedApp);
        if (match?.windowId) {
          store.setTarget(match);
          return match;
        }
      } catch { /* fall through */ }
    }
    return null;
  };

  d.disposers.push(register(defineTool({
    name: 'computer_replay',
    description: 'Re-run a saved recipe from a previous successful batch. Element identity is resolved by descriptor, so it survives layout drift; automatically rebinds the target window across restarts when appName/title/class is recorded, supports both classic and lazy recipes, and passes every step through the same policy check.',
    parameters: {
      name: { ...STR, required: true, description: 'Recipe name from computer_run output, or list them with names="list"' },
      params: { type: 'json', description: 'Values substituted for {{placeholders}} in the recipe step values' },
      windowId: { ...STR, description: 'Optional target windowId override; omit to reuse or auto-rebind the saved window' },
      lazy: { ...BOOL, description: 'Override per-step lazy replay (defaults to the recipe saved mode)' },
      names: { ...STR, description: 'Pass "list" to see the saved recipes with goal, app and placeholders instead of running one' },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    timeoutMs: 180000,
    async execute(args, exec) {
      await aborted(exec.signal);
      if (args.names === 'list') {
        const summaries = await listRecipeSummaries(recipeDir);
        if (summaries.length === 0) return '还没有保存任何配方';
        return summaries.map((r) => {
          const tags = [
            r.app ? `[${r.app}]` : '',
            r.goal ? `"${str(r.goal, 48)}"` : '',
            `(${r.steps}步${r.lazy ? ' · 逐段' : ''}${r.placeholders.length ? ` · 参数: ${r.placeholders.map((p) => `{{${p}}}`).join(',')}` : ''})`,
          ].filter(Boolean).join(' ');
          return `${r.name}  ${tags}`;
        }).join('\n');
      }
      if (!args.name) return 'computer_replay 需要 name，或者用 names="list" 先看清单';
      // Replay delivers real input like any other tool: it passes the permission gate too.
      if (!await ensureArmed(exec?.agent, exec.signal)) {
        return DISARMED_MSG;
      }
      const recipe = await loadRecipe(recipeDir, args.name);
      if (recipe === null) return `没有名为 "${args.name}" 的配方（用 names="list" 查看）`;
      const steps = recipe.steps.map((step) => ({
        action: step.action,
        value: substitute(step.value, args.params ?? {}),
        verify: step.verify,
        by: step.by,
      }));
      let windowId = args.windowId ? String(args.windowId) : (recipe.window?.windowId ?? null);
      let reboundWindow = null;
      const savedApp = String(recipe.window?.appName ?? '').trim().toLowerCase();
      // Guard against silent windowId collision across worker restarts: if the current store
      // already maps `windowId` to a different app than the recipe recorded, rebind up front.
      if (!args.windowId && windowId && savedApp !== '') {
        const known = windowOf(store, windowId);
        const knownApp = String(known?.appName ?? '').trim().toLowerCase();
        if (known && knownApp !== '' && knownApp !== savedApp) {
          const freshWin = await rebindReplayWindow(recipe.window);
          if (freshWin?.windowId) {
            windowId = String(freshWin.windowId);
            reboundWindow = freshWin;
          }
        }
      }
      if (!args.windowId && !windowId && recipe.window) {
        const freshWin = await rebindReplayWindow(recipe.window);
        if (freshWin?.windowId) {
          windowId = String(freshWin.windowId);
          reboundWindow = freshWin;
        }
      }
      const useLazy = typeof args.lazy === 'boolean' ? args.lazy : recipe.lazy === true;
      const hasUnknownWindow = (prep) => (prep?.descriptors ?? []).some((d) => d?.code === 'unknown_window');
      const prepareWithRebind = async (batchSteps) => {
        let prep;
        try {
          prep = await worker.call('prepare_batch', { steps: batchSteps, windowId }, { timeoutMs: 188000 });
        } catch (error) {
          if (String(error?.code ?? '') !== 'unknown_window' || args.windowId || !recipe.window) throw error;
          const freshWin = await rebindReplayWindow(recipe.window);
          if (!freshWin?.windowId) throw error;
          windowId = String(freshWin.windowId);
          reboundWindow = freshWin;
          prep = await worker.call('prepare_batch', { steps: batchSteps, windowId }, { timeoutMs: 188000 });
        }
        if (hasUnknownWindow(prep) && !args.windowId && recipe.window) {
          const freshWin = await rebindReplayWindow(recipe.window);
          if (freshWin?.windowId) {
            windowId = String(freshWin.windowId);
            reboundWindow = freshWin;
            prep = await worker.call('prepare_batch', { steps: batchSteps, windowId }, { timeoutMs: 188000 });
          }
        }
        return prep;
      };

      let descriptors = [];
      let replayResults = [];
      let committed = { stoppedAt: null, status: 'ok', performedCount: 0, newWindows: [] };

      if (useLazy) {
        const newWindows = [];
        let performed = 0;
        let stoppedAt = null;
        let status = 'ok';
        for (let i = 0; i < steps.length; i++) {
          await aborted(exec.signal);
          if (store.killed === true) { stoppedAt = i; status = 'cancelled'; break; }
          const one = [steps[i]];
          let prep;
          try {
            prep = await prepareWithRebind(one);
          } catch (error) {
            const detail = `回放第 ${i + 1} 步预检失败（${error?.code ?? 'worker_error'}）：${error?.message ?? error}`;
            replayResults.push({ index: i, action: steps[i]?.action, status: 'failed', performed: false, detail });
            store.step({ label: `回放 ${args.name} 第 ${i} 步`, kind: 'batch', status: 'failed', detail });
            stoppedAt = i; status = 'failed'; break;
          }
          const prepError = preparationFailure(prep, 1);
          if (prepError) {
            replayResults.push({ index: i, action: steps[i]?.action, status: 'failed', performed: false, detail: prepError });
            store.step({ label: `回放 ${args.name} 第 ${i} 步`, kind: 'batch', status: 'failed', detail: prepError });
            stoppedAt = i; status = 'failed'; break;
          }
          const d0 = (prep.descriptors ?? [])[0] ?? null;
          if (d0) descriptors.push({ ...d0, index: i });
          const deny = classifyBatch(one, [d0]);
          if (deny) return refuse(deny, { tool: 'computer_replay', recipe: args.name, stepIndex: i, descriptor: d0 });
          let c1;
          try {
            c1 = await worker.call('commit_batch', { revision: prep.revision, steps: one, windowId, mode: store.pointerMode, indicatorPid: activity?.indicator?.proc?.pid ?? 0 }, { timeoutMs: 60000 });
          } catch (error) {
            const code = String(error?.code ?? '');
            if (code === 'worker_dead') {
              const byUser = store.killed === true;
              const detail = `${byUser ? '用户已终止本轮（Esc/面板）' : 'worker 进程中途停止'}：回放在飞时被打断，剩余步骤不再执行，已完成的动作不回滚。先 computer_snapshot 重新观察桌面，再决定是否重放。`;
              store.step({ label: `回放 ${args.name}`, kind: 'batch', status: 'failed', detail });
              return detail;
            }
            replayResults.push({ index: i, action: steps[i]?.action, status: 'failed', performed: false, detail: `commit 失败（${code || 'worker_error'}）：${error?.message ?? error}` });
            stoppedAt = i; status = 'failed'; break;
          }
          const r0 = (c1.results ?? [])[0] ?? { status: 'failed', detail: 'no result', performed: false };
          replayResults.push({ ...r0, index: i });
          if (Array.isArray(c1.newWindows)) newWindows.push(...c1.newWindows);
          performed += c1.performedCount ?? (r0.performed === true ? 1 : 0);
          store.step({ label: `回放 ${args.name} 第 ${i} 步 ${r0.action}`, status: r0.status, ms: r0.ms, verify: r0.verify, detail: r0.detail });
          if (r0.status !== 'passed') { stoppedAt = i; status = r0.status; break; }
        }
        if (stoppedAt !== null) {
          for (let j = stoppedAt + 1; j < steps.length; j++) {
            replayResults.push({ index: j, action: steps[j]?.action, status: 'not_executed', ms: 0, performed: false });
          }
        }
        committed = { stoppedAt, status, performedCount: performed, newWindows };
      } else {
        const prepared = await prepareWithRebind(steps);
        const prepError = preparationFailure(prepared, steps.length);
        if (prepError) {
          // A failed replay must leave a step in the store: without one the panel showed nothing
          // about the replay the model just attempted.
          store.step({ label: `回放 ${args.name}`, kind: 'batch', status: 'failed', detail: prepError });
          return prepError;
        }
        descriptors = prepared.descriptors ?? [];
        const batchDeny = classifyBatch(steps, descriptors);
        if (batchDeny) return refuse(batchDeny, { tool: 'computer_replay', recipe: args.name, stepIndex: batchDeny.index, descriptor: descriptors[batchDeny.index] ?? null });
        try {
          // mode rides on every act/commit_batch (the worker's declared contract): without it a
          // replay after an Esc stop always ran background and UIA-hostile elements lost
          // their pixel fallback.
          committed = await worker.call('commit_batch', { revision: prepared.revision, steps, windowId, mode: store.pointerMode, indicatorPid: activity?.indicator?.proc?.pid ?? 0 }, { timeoutMs: 188000 });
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
                ? '配方记录的窗口已不存在或尚未登记。先用 computer_windows / computer_resolve_window 找到该应用的新 windowId，再传 windowId 重放。'
                : `${error?.message ?? error}。`;
          const detail = `回放未执行（performedCount=0）：${guide}`;
          store.step({ label: `回放 ${args.name}`, kind: 'batch', status: 'failed', detail });
          return detail;
        }
        replayResults = committed.results ?? [];
        for (const r of replayResults) {
          store.step({ label: `回放 ${args.name} 第 ${r.index} 步 ${r.action}`, status: r.status, ms: r.ms, verify: r.verify, detail: r.detail });
        }
      }

      store.actionDone(committed.performedCount ?? 0);
      const replayCancelled = (store.killed === true || committed.status === 'cancelled')
        ? '\n用户已终止本轮（Esc/面板）：已完成的动作不回滚。'
        : '';
      // A replay that stopped mid-way is the moment the recipe's locators are proven stale — the
      // one event that should feed the new positions BACK into the recipe (sediment was one-way).
      // Descriptors that only matched by relaxing the match carry the fresh identity; write them
      // into the failed recipe so the next replay starts from the updated locator.
      let rebindNote = reboundWindow
        ? `\n已自动重绑目标窗口 → ${reboundWindow.windowId}（${reboundWindow.appName || reboundWindow.class || ''} "${str(reboundWindow.title ?? '', 40)}"）`
        : '';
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
            const updated = reboundWindow ? { ...recipe, window: reboundWindow } : recipe;
            if (await updateRecipe(recipeDir, args.name, updated)) {
              rebindNote += `\n已把 ${touched} 步的新定位写回配方「${args.name}」（下次回放从新位置解析）。`;
            }
          } catch { /* best-effort sediment: a failed write must not fail the replay report */ }
        }
      }
      const modeNote = useLazy ? '\n（逐段回放模式：每步按需解析与校验）' : '';
      // Same stop wording as computer_run, including the Esc branch: a replay that stops must
      // tell the model to re-observe (or pause for the user) instead of just listing the tail.
      return `回放「${args.name}」（目标：${str(recipe.goal, 70)}）\n${renderResults(replayResults, committed.performedCount ?? 0)}${stoppedNote(committed)}${replayCancelled}${rebindNote}${newWindowNote(committed.newWindows, activity?.indicator?.proc?.pid ?? 0)}${locatorNotes(descriptors, replayResults)}${modeNote}`;
    },
  })));
}
