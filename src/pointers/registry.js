/**
 * In-memory ownership registry for `computer_mouse` pointers.
 *
 * A pointer belongs to exactly one agent (session) and one top-level window; only its owner can
 * look it up, list it or close it. Colour slots are the eight palette indices from `colors.js`;
 * the slot is reserved for the pointer's lifetime and released on close / agent disposal.
 *
 * This module is deliberately transport-free: `hub.js` talks to `pointerhost.exe`, the registry
 * only keeps identities and positions. It is synchronous so callers never race on slot allocation.
 */
import { randomBytes } from 'node:crypto';
import { POINTER_COLOR_COUNT, colorOf } from './colors.js';

const DEFAULT_MAX_PER_AGENT = 4;
const MAX_CREATE_ATTEMPTS = 24;

function defaultIdFactory() {
  return `mp_${randomBytes(4).toString('hex')}`;
}

function finiteOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export class PointerRegistry {
  constructor({ maxPerAgent = DEFAULT_MAX_PER_AGENT, maxTotal = POINTER_COLOR_COUNT, idFactory } = {}) {
    this.maxPerAgent = Number.isInteger(Number(maxPerAgent)) && Number(maxPerAgent) > 0
      ? Number(maxPerAgent)
      : DEFAULT_MAX_PER_AGENT;
    this.maxTotal = Number.isInteger(Number(maxTotal)) && Number(maxTotal) > 0
      ? Number(maxTotal)
      : POINTER_COLOR_COUNT;
    this.idFactory = typeof idFactory === 'function' ? idFactory : defaultIdFactory;
    /** @type {Map<string, Map<string, object>>} agentId -> (pointerId -> pointer) */
    this.byAgent = new Map();
  }

  #agentKey(agentId) {
    return String(agentId ?? '');
  }

  #allPointers() {
    const out = [];
    for (const pointers of this.byAgent.values()) out.push(...pointers.values());
    return out;
  }

  #usedColors() {
    const used = new Set();
    for (const pointer of this.#allPointers()) used.add(pointer.colorIndex);
    return used;
  }

  /** Lowest free shared palette slot; no target or session history affects the next appearance. */
  availableColor(reservedColors) {
    const used = this.#usedColors();
    if (reservedColors && typeof reservedColors[Symbol.iterator] === 'function') {
      for (const slot of reservedColors) used.add(slot);
    }
    for (let i = 0; i < POINTER_COLOR_COUNT; i++) if (!used.has(i)) return i;
    return -1;
  }

  #makePointerId(taken) {
    for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
      let id;
      try {
        id = String(this.idFactory() ?? '');
      } catch {
        id = '';
      }
      if (id !== '' && !taken.has(id)) return id;
    }
    // A pathological injected factory must not livelock creation or hand out a duplicate id.
    let id;
    do {
      id = defaultIdFactory();
    } while (taken.has(id));
    return id;
  }

  /**
   * Create a ready pointer for `agentId` bound to `target` (already authorized by the caller).
   * Returns `{ok:true,pointer}` or `{ok:false,code:'POINTER_LIMIT'|'COLOR_EXHAUSTED'}`.
   */
  create(agentId, target = {}, { reservedColors = null } = {}) {
    const key = this.#agentKey(agentId);
    const mine = this.byAgent.get(key);
    const all = this.#allPointers();
    if (mine && mine.size >= this.maxPerAgent) return { ok: false, code: 'POINTER_LIMIT' };
    if (all.length >= this.maxTotal) return { ok: false, code: 'POINTER_LIMIT' };

    const colorIndex = this.availableColor(reservedColors);
    if (colorIndex < 0) return { ok: false, code: 'COLOR_EXHAUSTED' };
    const color = colorOf(colorIndex);
    if (!color) return { ok: false, code: 'COLOR_EXHAUSTED' };

    const taken = new Set(all.map((pointer) => pointer.pointerId));
    const pointerId = this.#makePointerId(taken);
    const windowId = String(target.windowId ?? '').trim();
    const now = Date.now();
    const pointer = {
      pointerId,
      agentId: key,
      appHandle: String(target.appHandle ?? ''),
      appName: String(target.appName ?? ''),
      windowId,
      hwnd: String(target.hwnd ?? windowId),
      application: target.application && typeof target.application === 'object' ? target.application : null,
      colorIndex,
      colorName: color.name,
      state: 'ready',
      position: { x: 0, y: 0 },
      queueDepth: 0,
      lastOp: null,
      createdAt: now,
      lastUsedAt: now,
    };
    if (!this.byAgent.has(key)) this.byAgent.set(key, new Map());
    this.byAgent.get(key).set(pointerId, pointer);
    return { ok: true, pointer };
  }

  /** Return the pointer only when `agentId` owns it; otherwise null (no existence leak). */
  get(agentId, pointerId) {
    const mine = this.byAgent.get(this.#agentKey(agentId));
    if (!mine) return null;
    return mine.get(String(pointerId ?? '')) ?? null;
  }

  /** Pointers owned by `agentId` (insertion order). */
  list(agentId) {
    const mine = this.byAgent.get(this.#agentKey(agentId));
    return mine ? [...mine.values()] : [];
  }

  /** Close one pointer if owned by `agentId`; returns the removed pointer for host cleanup. */
  close(agentId, pointerId) {
    const key = this.#agentKey(agentId);
    const mine = this.byAgent.get(key);
    const pointer = mine?.get(String(pointerId ?? ''));
    if (!mine || !pointer) return { ok: false, code: 'POINTER_NOT_FOUND' };
    mine.delete(pointer.pointerId);
    if (mine.size === 0) this.byAgent.delete(key);
    return { ok: true, pointer };
  }

  /** Remove every pointer of one agent (agent disposed); returns the removed pointers. */
  removeAgent(agentId) {
    const key = this.#agentKey(agentId);
    const mine = this.byAgent.get(key);
    if (!mine) return [];
    const removed = [...mine.values()];
    this.byAgent.delete(key);
    return removed;
  }

  /** Read-only view of every pointer regardless of owner (diagnostics / colour avoidance). */
  listAll() {
    return this.#allPointers();
  }

  /** Remove every pointer regardless of owner (abortAll / worker reset); returns them all. */
  clear() {
    const removed = this.#allPointers();
    this.byAgent.clear();
    return removed;
  }

  findById(pointerId) {
    const id = String(pointerId ?? '');
    for (const pointers of this.byAgent.values()) {
      const pointer = pointers.get(id);
      if (pointer) return pointer;
    }
    return null;
  }

  updatePosition(pointerId, x, y) {
    const pointer = this.findById(pointerId);
    if (!pointer) return null;
    pointer.position = { x: finiteOr(x, pointer.position?.x ?? 0), y: finiteOr(y, pointer.position?.y ?? 0) };
    pointer.lastUsedAt = Date.now();
    return pointer;
  }

  touch(pointerId) {
    const pointer = this.findById(pointerId);
    if (!pointer) return null;
    pointer.lastUsedAt = Date.now();
    return pointer;
  }
}
