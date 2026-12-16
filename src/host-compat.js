/**
 * rc.2 host compatibility layer for the embedded rc.3 CUA kernel.
 *
 * DSH 0.3.0-rc.3 added host-side deadlines to `userQuestions.ask({ timeoutMs })`
 * (used by the CUA first-use notice, application approvals and system-input
 * approvals). The rc.2 `userQuestions` service ignores that field, so an
 * approval would wait forever instead of settling with `ASK_TIMED_OUT`.
 *
 * 御屏 detects the running DSH host version and only on hosts without the
 * native capability wraps `userQuestions.ask` with an equivalent timer: the
 * combined AbortSignal cancels the pending card and the wrapper rejects with
 * the host's own `UserQuestionError('ASK_TIMED_OUT')`, exactly as rc.3 does.
 * rc.3 hosts are never patched and keep their native implementation.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const RC2_HOST = '0.3.0-rc.2';
export const RC3_HOST = '0.3.0-rc.3';
/** Declared in package.json engines.dsh / peerDependencies. */
export const SUPPORTED_HOST_RANGE = `${RC2_HOST} || ${RC3_HOST}`;

function versionFromManifest(file) {
  try {
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    return typeof manifest?.version === 'string' && manifest.version !== '' ? manifest.version : undefined;
  } catch {
    return undefined;
  }
}

/** Read the running DSH version from the launcher's profile anchor or shell env. */
export function detectHostVersion(ctx) {
  try {
    const anchor = ctx?.get?.('profileContext')?.installAnchor;
    if (typeof anchor === 'string' && anchor !== '') {
      return versionFromManifest(anchor.endsWith('package.json') ? anchor : join(anchor, 'package.json'));
    }
  } catch { /* optional service */ }
  try {
    const dir = process.env.DSH_INSTALL_DIR;
    if (typeof dir === 'string' && dir !== '') return versionFromManifest(join(dir, 'package.json'));
  } catch { /* best effort */ }
  return undefined;
}

/**
 * Cordis ctx.get() returns a fresh traceable Proxy on every access (and its
 * Function.prototype.toString reads as native code). Unwrap to the real
 * service instance so capability probes, writes and identity checks apply
 * to the actual host service.
 */
const CORDIS_ORIGINAL = Symbol.for('cordis.original');
export function unwrapHostService(service) {
  if (!service || (typeof service !== 'object' && typeof service !== 'function')) return service;
  try {
    const raw = service[CORDIS_ORIGINAL];
    if (raw && typeof raw === 'object') return raw;
  } catch { /* plain mock or non-Cordis object */ }
  return service;
}

/** True only when the live host service already implements `ask({ timeoutMs })`. */
export function hasNativeQuestionTimeout(service) {
  service = unwrapHostService(service);
  if (!service || typeof service.ask !== 'function') return false;
  if (service.ask.__yupingRc2Compat === true) return false;
  try {
    return /request\.timeoutMs|\.timeoutMs\s*===?\s*void 0/.test(Function.prototype.toString.call(service.ask));
  } catch {
    return false;
  }
}

/** Services already wrapped by any 御屏 compat installation in this process. */
const WRAPPED_SERVICES = new WeakSet();

/**
 * Build the timeout-enforcing rc.2 wrapper. The host's own UserQuestionError
 * class is injected so `error instanceof UserQuestionError` checks in the
 * embedded kernel and rc.2 `ask` keep working.
 */
export function createQuestionTimeoutShim(originalAsk, UserQuestionError) {
  if (typeof originalAsk !== 'function') throw new TypeError('originalAsk must be a function');
  if (typeof UserQuestionError !== 'function') throw new TypeError('UserQuestionError constructor is required');
  return async function yupingRc2TimeoutAsk(request) {
    if (!request || request.timeoutMs === undefined) return originalAsk.call(this, request);
    const timeoutMs = request.timeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
      throw new UserQuestionError('timeout must fit a positive platform timer', 'BAD_TIMEOUT');
    }
    const expired = new UserQuestionError('user question timed out before the user answered', 'ASK_TIMED_OUT');
    const { timeoutMs: _omitted, signal, ...rest } = request;
    const timer = new AbortController();
    const deadline = setTimeout(() => timer.abort(expired), timeoutMs);
    const combined = signal === undefined ? timer.signal : AbortSignal.any([signal, timer.signal]);
    let onTimerAbort;
    const timeoutRace = new Promise((_, reject) => {
      onTimerAbort = () => reject(expired);
      timer.signal.addEventListener('abort', onTimerAbort, { once: true });
    });
    // rc.2 clients withdraw the card on abort. Racing also guarantees the
    // caller settles even if a custom answerer ignores the signal.
    const pending = Promise.resolve().then(() => originalAsk.call(this, { ...rest, signal: combined }));
    pending.catch(() => { /* late rejection after the deadline is expected */ });
    try {
      return await Promise.race([pending, timeoutRace]);
    } catch (error) {
      if (timer.signal.aborted) throw expired;
      throw error;
    } finally {
      clearTimeout(deadline);
      timer.signal.removeEventListener('abort', onTimerAbort);
    }
  };
}

/** True only for the legacy rc.2 host version that needs the gain-layer shim. */
export function isLegacyHostVersion(version) {
  return version === RC2_HOST;
}

/**
 * Install the rc.2 compatibility shim on the live `userQuestions` service.
 * @param {object} options
 * @param {object} options.ctx Host plugin context.
 * @param {(name: string) => any} [options.optional] Safe service getter.
 * @param {(text: string, level?: string) => void} [options.logger] Plugin logger.
 * @param {Function} options.errorClass Host `UserQuestionError` constructor.
 */
export function installHostCompat({ ctx, optional, logger, errorClass: UserQuestionError } = {}) {
  const version = detectHostVersion(ctx);
  const get = typeof optional === 'function'
    ? optional
    : (name) => { try { return typeof ctx?.get === 'function' ? ctx.get(name) : undefined; } catch { return undefined; } };

  // rc.3 (and any host advertising the capability) uses its native deadline.
  if (version === RC3_HOST) {
    logger?.(`宿主 DSH ${version}：使用宿主原生 userQuestions.timeoutMs`, 'info');
    return {
      hostVersion: version,
      nativeCapability: true,
      get patched() { return false; },
      applyToService() { return false; },
      dispose() {},
    };
  }

  const initial = unwrapHostService(get('userQuestions'));
  const initialNative = hasNativeQuestionTimeout(initial);
  if (initialNative) {
    logger?.(`宿主 DSH ${version ?? '未知版本'}：userQuestions 已原生支持 timeoutMs，无需补偿`, 'info');
    return {
      hostVersion: version,
      nativeCapability: true,
      get patched() { return false; },
      applyToService() { return false; },
      dispose() {},
    };
  }

  if (typeof UserQuestionError !== 'function') {
    throw new TypeError('installHostCompat requires the host UserQuestionError constructor');
  }
  const patchedServices = new WeakSet();
  const disposers = [];
  let didPatch = false;
  let logged = false;
  const logPatched = () => {
    if (logged) return;
    logged = true;
    logger?.(`宿主 DSH ${version ?? '未知版本'} 缺少 userQuestions.timeoutMs：御屏增益层已启用 rc.2 审批超时补偿（默认 30s；超时自动撤回授权卡并以 ASK_TIMED_OUT 结束）`, 'info');
  };

  function applyToService(service) {
    service = unwrapHostService(service);
    if (!service || typeof service.ask !== 'function' || patchedServices.has(service) || WRAPPED_SERVICES.has(service)) return false;
    if (hasNativeQuestionTimeout(service) || service.ask.__yupingRc2Compat === true) return false;
    const hadOwn = Object.prototype.hasOwnProperty.call(service, 'ask');
    const previous = service.ask;
    const wrapped = createQuestionTimeoutShim(previous, UserQuestionError);
    wrapped.__yupingRc2Compat = true;
    try { Object.defineProperty(wrapped, 'name', { value: 'ask', configurable: true }); } catch { /* optional */ }
    service.ask = wrapped;
    patchedServices.add(service);
    WRAPPED_SERVICES.add(service);
    didPatch = true;
    disposers.push(() => {
      // Only undo our own wrap; another installation may already own the slot.
      if (service.ask === wrapped) {
        if (hadOwn) service.ask = previous;
        else delete service.ask;
      }
      // Release the module-level marker too. It outlives a plugin reload, so leaving it set would
      // make every later installation treat this service as already wrapped and skip the shim.
      WRAPPED_SERVICES.delete(service);
    });
    logPatched();
    return true;
  }

  applyToService(initial);
  // The host may mount userQuestions after this plugin, or replace it on reload.
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['userQuestions'], (scope) => {
        const service = (typeof scope?.get === 'function' ? scope.get('userQuestions') : undefined) ?? get('userQuestions');
        applyToService(service);
      });
    } catch { /* minimal test contexts may not implement inject */ }
  }

  return {
    hostVersion: version,
    nativeCapability: false,
    get patched() { return didPatch; },
    /** Exposed for unit tests and late service lookup. */
    applyToService,
    dispose() {
      while (disposers.length > 0) {
        const dispose = disposers.pop();
        try { dispose(); } catch { /* best effort */ }
      }
    },
  };
}
