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
export const RC4_HOST = '0.3.0-rc.4';
export const ALPHA1_HOST = '0.4.0-alpha.1';
export const ALPHA2_HOST = '0.4.0-alpha.2';
/** Same declaration for DSH's includePrerelease engine check and standard npm peers. */
export const SUPPORTED_HOST_RANGE = '>=0.3.0-rc.2 <0.4.0-0 || >=0.4.0-0 <0.5.0-0';

/** Minimal SemVer parser (major.minor.patch[-prerelease][+build]) used by the engines.dsh check. */
function parseSemver(text) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(text ?? '').trim());
  if (!m) return null;
  return { main: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] };
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a.main[i] !== b.main[i]) return a.main[i] < b.main[i] ? -1 : 1;
  }
  if (a.pre.length === 0 || b.pre.length === 0) {
    return a.pre.length === b.pre.length ? 0 : (a.pre.length === 0 ? 1 : -1);
  }
  const n = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < n; i += 1) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) { if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1; }
    else if (xn !== yn) return xn ? -1 : 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function comparatorHolds(version, token) {
  if (token === '*') return true;
  const m = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(token);
  if (!m) return false;
  const target = parseSemver(m[2]);
  if (!target) return false;
  const diff = compareSemver(version, target);
  switch (m[1] ?? '=') {
    case '>=': return diff >= 0;
    case '>': return diff > 0;
    case '<=': return diff <= 0;
    case '<': return diff < 0;
    default: return diff === 0;
  }
}

/** Expand `^x.y.z` / `~x.y.z` into the two comparators the rest of the matcher understands. */
function expandRangeToken(token) {
  if (token === '*' || token === 'x' || token === 'X') return ['*'];
  // x-ranges: `0.3.x` / `0.3.*` / `0.x`
  const xr = /^v?(\d+)\.(?:(\d+)|[xX*])\.(?:[xX*])$/.exec(token);
  if (xr) {
    const major = Number(xr[1]);
    if (xr[2] === undefined) return [`>=${major}.0.0-0`, `<${major + 1}.0.0-0`];
    const minor = Number(xr[2]);
    return [`>=${major}.${minor}.0-0`, `<${major}.${minor + 1}.0-0`];
  }
  const kind = token[0];
  if (kind !== '^' && kind !== '~') {
    const m = /^(>=|<=|>|<|=)?(.+)$/.exec(token);
    if (!m || !parseSemver(m[2])) return null;
    return [token];
  }
  const v = parseSemver(token.slice(1));
  if (!v) return null;
  const [major, minor, patch] = v.main;
  // Upper bounds use `-0` like semver, so the next line's prereleases are not matched.
  if (kind === '~') return [`>=${token.slice(1)}`, `<${major}.${minor + 1}.0-0`];
  const upper = major > 0 ? [major + 1, 0, 0] : (minor > 0 ? [0, minor + 1, 0] : [0, 0, patch + 1]);
  return [`>=${token.slice(1)}`, `<${upper.join('.')}-0`];
}

/**
 * True when `version` satisfies a SemVer range: `||` alternatives of whitespace-separated
 * comparators (`>=0.3.0-rc.2 <0.5.0`), plus `^` / `~` shorthands and `*` / empty alternatives.
 * Prereleases take part in matching, like DSH's own `semver` check with `includePrerelease`.
 * An alternative that does not parse invalidates the whole range (the same verdict as semver).
 * Supports the x-ranges used by the doctor; hyphen ranges are not supported.
 * Set includePrerelease=false for npm peer checks: prereleases need a comparator from their own version tuple.
 */
export function versionSatisfiesRange(version, range, { includePrerelease = true } = {}) {
  const v = parseSemver(version);
  if (!v || typeof range !== 'string' || range.trim() === '') return false;
  const alternatives = [];
  for (const alt of range.split('||')) {
    const tokens = alt.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/\s+/).filter(Boolean);
    if (tokens.length === 0) { alternatives.push(null); continue; } // `*` alternative
    const comparators = [];
    for (const token of tokens) {
      const expanded = expandRangeToken(token);
      if (!expanded) return false;
      comparators.push(...expanded);
    }
    alternatives.push(comparators);
  }
  return alternatives.some((comparators) => {
    if (comparators !== null && !comparators.every((token) => comparatorHolds(v, token))) return false;
    if (includePrerelease || v.pre.length === 0) return true;
    return (comparators ?? []).some((token) => {
      const target = parseSemver(token.replace(/^(>=|<=|>|<|=)/, ''));
      return target?.pre.length > 0 && target.main.every((n, i) => n === v.main[i]);
    });
  });
}

/** Check the supported endpoints and next-line exclusion in both host and npm matching modes. */
export function hostRangeCoversTestedHosts(range) {
  const admitted = [RC2_HOST, RC3_HOST, RC4_HOST, '0.3.0', '0.3.1', ALPHA1_HOST, ALPHA2_HOST, '0.4.0-rc.1', '0.4.0', '0.4.1', '0.4.9'];
  const excluded = ['0.2.9', '0.3.0-rc.1', '0.5.0-0', '0.5.0-alpha.1', '0.5.0', '1.0.0'];
  return [true, false].every(includePrerelease =>
    admitted.every(v => versionSatisfiesRange(v, range, { includePrerelease })) &&
    excluded.every(v => !versionSatisfiesRange(v, range, { includePrerelease })));
}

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
function unwrapHostService(service) {
  if (!service || (typeof service !== 'object' && typeof service !== 'function')) return service;
  try {
    const raw = service[CORDIS_ORIGINAL];
    if (raw && typeof raw === 'object') return raw;
  } catch { /* plain mock or non-Cordis object */ }
  return service;
}

/**
 * True only when the live host service already implements `ask({ timeoutMs })`.
 *
 * Two independent probes, either is sufficient:
 *   1. Structural: rc.3+ services also expose `askTimed` (the foreground timed wait the client
 *      attaches to) and `holdTimeout` on the same instance. A minified or renamed `ask` cannot
 *      hide them. Only own/prototype members count; an rc.2 service has neither.
 *   2. Textual: the rc.3 `ask` source branches on `request.timeoutMs`. Kept as the fallback
 *      because some test doubles and older rc.3 builds expose only `ask`.
 * A service already wrapped by this compat layer is never "native": that would make the shim
 * report itself as the host capability and skip installing on the next reload.
 */
export function hasNativeQuestionTimeout(service) {
  service = unwrapHostService(service);
  if (!service || typeof service.ask !== 'function') return false;
  if (service.ask.__yupingRc2Compat === true) return false;
  if (hasTimedAskSurface(service)) return true;
  try {
    return /request\.timeoutMs|\.timeoutMs\s*===?\s*void 0/.test(Function.prototype.toString.call(service.ask));
  } catch {
    return false;
  }
}

/** Own or prototype members that only the timed-wait generation of the service defines. */
function hasTimedAskSurface(service) {
  try {
    const proto = Object.getPrototypeOf(service);
    const own = Object.prototype.hasOwnProperty.call(service, 'askTimed')
      || Object.prototype.hasOwnProperty.call(service, 'holdTimeout');
    const inherited = proto !== null && proto !== Object.prototype
      && typeof proto.askTimed === 'function' && typeof proto.holdTimeout === 'function';
    return own || inherited;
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

  // rc.3 / rc.4 / alpha.1 / alpha.2 (and any host advertising the capability) uses its native deadline.
  if (version === RC3_HOST || version === RC4_HOST || version === ALPHA1_HOST || version === ALPHA2_HOST) {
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
