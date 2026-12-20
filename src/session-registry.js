/**
 * Per-agent session bookkeeping for the 御屏 extension.
 *
 * Single source of truth for:
 *   - `sessionTargets`: Map<sessionId, { windowId, hwnd, appName, title }> — last known target of a session.
 *   - `activeTurns`: Set<sessionId> — sessions with an open turn.
 *   - `activeAgents`: Set<sessionId> — sessions that submitted at least one CUA operation.
 *   - `currentSessionId`: session whose target is currently shown by the desktop indicator.
 *   - `stateCache`: Map<agentId, Map<windowId, { tree, ts }>> — recent raw UIA snapshots, read by
 *     registerYupingTools() as optional context for computer_find.
 *
 * All "reselect the current session" decisions go through the single private `#reselect()`
 * implementation so turn/end and agent/disposed can never drift apart.
 *
 * This module is intentionally dependency-free so it can be unit-tested directly.
 */

export const MAX_STATES_PER_AGENT = 8;
export const MAX_STATE_AGENTS = 64;

const EMPTY_SESSION_TARGET = Object.freeze({ windowId: '', hwnd: 0, appName: '', title: '' });

export class SessionRegistry {
  /** @type {Map<string, { windowId: string, hwnd: number, appName: string, title: string }>} */
  sessionTargets = new Map();
  /** @type {Set<string>} */
  activeTurns = new Set();
  /** @type {Set<unknown>} */
  activeAgents = new Set();
  /** @type {string | null} */
  currentSessionId = null;
  /** @type {Map<string, Map<string, { tree: string, ts: number }>>} */
  stateCache = new Map();

  /**
   * @param {{ setTarget?: (target: { windowId: string, hwnd: number, appName: string, title: string } | null) => void }} [options]
   *   `setTarget` mirrors `store.setTarget` and is called whenever a recorded target becomes the
   *   one shown by the desktop indicator.
   */
  constructor({ setTarget } = {}) {
    this.setTarget = typeof setTarget === 'function' ? setTarget : () => {};
  }

  /**
   * Record one `cua/operation-submit`: track the active agent (only when the event carried a raw
   * session id), update that session's target and decide whether it becomes/stays the current one.
   *
   * Semantics:
   *   - a target with a non-empty `windowId` ALWAYS becomes current (and is shown via setTarget);
   *   - an appName-only target only becomes/stays current when `currentSessionId` is null or
   *     already this session (otherwise the map is updated silently);
   *   - a target without `windowId`/`appName` changes nothing.
   *
   * @param {{ rawSid?: unknown, target?: { windowId?: unknown, appName?: unknown } }} input
   * @returns {{ sid: string, sessionTarget: { windowId: string, hwnd: number, appName: string, title: string } }}
   *   `sessionTarget` is the post-update fallback used when the operation's result later resolves.
   */
  beginOperation({ rawSid, target } = {}) {
    const sid = String(rawSid ?? '__global__');
    if (rawSid) this.activeAgents.add(rawSid);
    let sessionTarget = this.sessionTargets.get(sid) ?? { ...EMPTY_SESSION_TARGET };
    if (target?.windowId !== undefined && target.windowId !== '') {
      const hwnd = Number(target.windowId);
      sessionTarget = {
        windowId: String(target.windowId),
        hwnd: Number.isFinite(hwnd) ? hwnd : 0,
        appName: String(target.appName ?? sessionTarget.appName ?? ''),
        title: String(target.appName ?? sessionTarget.title ?? ''),
      };
      this.sessionTargets.set(sid, sessionTarget);
      this.currentSessionId = sid;
      this.setTarget(sessionTarget);
    } else if (target?.appName) {
      sessionTarget = {
        ...sessionTarget,
        appName: String(target.appName),
        title: String(target.appName),
      };
      this.sessionTargets.set(sid, sessionTarget);
      if (this.currentSessionId === null || this.currentSessionId === sid) {
        this.currentSessionId = sid;
        this.setTarget(sessionTarget);
      }
    }
    return { sid, sessionTarget };
  }

  /**
   * Second half of `cua/operation-submit`: when the finished promise resolves with a truthy
   * `windowId`, remember it as the session's target. `currentSessionId === sid` is the only case
   * where the store is updated. `target` is the event's target; `fallbackTarget` is the
   * `sessionTarget` returned by `beginOperation`; it re-creates the entry when the session was
   * removed while the operation was still in flight.
   *
   * @param {string} sid
   * @param {{ windowId?: unknown, appName?: unknown } | undefined} target
   * @param {unknown} result
   * @param {{ windowId: string, hwnd: number, appName: string, title: string }} fallbackTarget
   * @returns {boolean} whether a target was recorded
   */
  recordOperationResult(sid, target, result, fallbackTarget) {
    if (!result || typeof result !== 'object' || !result.windowId) return false;
    const hwnd = Number(result.windowId);
    const previous = this.sessionTargets.get(sid) ?? fallbackTarget;
    const nextTarget = {
      ...previous,
      windowId: String(result.windowId),
      hwnd: Number.isFinite(hwnd) ? hwnd : 0,
      appName: String(target?.appName ?? previous.appName ?? ''),
      title: String(target?.appName ?? previous.title ?? ''),
    };
    this.sessionTargets.set(sid, nextTarget);
    if (this.currentSessionId === sid) this.setTarget(nextTarget);
    return true;
  }

  /**
   * `session/event` turn/start: mark the turn active; switch to it (and return the target to show)
   * only when no session is current yet and this session already has a known target.
   *
   * @param {string} sid
   * @returns {{ windowId: string, hwnd: number, appName: string, title: string } | null}
   */
  startTurn(sid) {
    this.activeTurns.add(sid);
    if (this.currentSessionId === null && this.sessionTargets.has(sid)) {
      this.currentSessionId = sid;
      return this.sessionTargets.get(sid) ?? null;
    }
    return null;
  }

  /**
   * `session/event` turn/end: remove the turn; if it was current, pick the most recently started
   * still-active turn that has a target (using the shared `#reselect`), else clear the current id.
   *
   * @param {string} sid
   * @returns {{ windowId: string, hwnd: number, appName: string, title: string } | null} target to show
   */
  endTurn(sid) {
    this.activeTurns.delete(sid);
    if (this.currentSessionId !== sid) return null;
    return this.#reselect();
  }

  /**
   * `agent/disposed`: drop every trace of the agent. `beforeForget` runs right after the agent is
   * removed from `activeAgents` and before the snapshots/targets are deleted, so the caller can
   * run `clearSessionApprovals(agent)` at that exact point.
   *
   * @param {string} sid
   * @param {{ beforeForget?: () => void }} [options]
   * @returns {{ windowId: string, hwnd: number, appName: string, title: string } | null} target to show
   */
  disposeAgent(sid, { beforeForget } = {}) {
    this.activeAgents.delete(sid);
    if (typeof beforeForget === 'function') beforeForget();
    this.stateCache.delete(sid);
    this.sessionTargets.delete(sid);
    this.activeTurns.delete(sid);
    if (this.currentSessionId !== sid) return null;
    return this.#reselect();
  }

  /**
   * The one and only "reselect the current session" implementation. Picks the last active turn
   * (insertion order, reversed) that has a known target; sets currentSessionId to null when none
   * exists. Returns the target to show, or null (in which case the caller must not call setTarget).
   */
  #reselect() {
    const nextSid = [...this.activeTurns].reverse().find((id) => this.sessionTargets.has(id));
    this.currentSessionId = nextSid ?? null;
    return nextSid ? this.sessionTargets.get(nextSid) ?? null : null;
  }

  /**
   * Remember the latest raw UIA tree for an agent/window pair (from yupingEnrich): requires a
   * truthy agentId and a string tree, resolves the windowId from result → request.params →
   * result.focusedWindowId, refreshes LRU order by delete+set, then trims to 8 windows per agent
   * and 64 agents in total.
   *
   * @param {string} agentId
   * @param {{ params?: { windowId?: unknown } } | null | undefined} request
   * @param {{ tree?: unknown, windowId?: unknown, focusedWindowId?: unknown } | null | undefined} result
   * @returns {boolean} whether a snapshot was stored
   */
  rememberState(agentId, request, result, binding) {
    if (!agentId || !result || typeof result.tree !== 'string') return false;
    const windowId = String(result.windowId ?? request?.params?.windowId ?? result.focusedWindowId ?? '');
    if (!windowId) return false;
    let states = this.stateCache.get(agentId);
    if (!states) {
      states = new Map();
      this.stateCache.set(agentId, states);
    }
    states.delete(windowId);
    states.set(windowId, { tree: result.tree, ts: Date.now(), ...(binding ? {binding} : {}) });
    this.trimStates();
    return true;
  }

  /** Enforce the per-agent (8) and global (64) snapshot limits. */
  trimStates() {
    for (const states of this.stateCache.values()) {
      while (states.size > MAX_STATES_PER_AGENT) {
        const oldest = states.keys().next().value;
        if (oldest === undefined) break;
        states.delete(oldest);
      }
    }
    while (this.stateCache.size > MAX_STATE_AGENTS) {
      const oldest = this.stateCache.keys().next().value;
      if (oldest === undefined) break;
      this.stateCache.delete(oldest);
    }
  }

  /** A targeted write invalidates cached UIA candidates across all sessions. */
  invalidateState(hwnd) {
    const id = Number(hwnd);
    if (!Number.isFinite(id) || id <= 0) {
      this.stateCache.clear();
      return;
    }
    for (const [agentId, states] of this.stateCache) {
      states.delete(String(id));
      if (states.size === 0) this.stateCache.delete(agentId);
    }
  }

  /**
   * Drop all cached snapshots for one agent.
   * @param {string} agentId
   * @returns {boolean} whether anything was deleted
   */
  deleteState(agentId) {
    return this.stateCache.delete(agentId);
  }
}

export default SessionRegistry;
