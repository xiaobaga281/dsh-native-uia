/**
 * Read saved always-allow / always-deny application decisions from the official
 * `cuaAccess` service for the settings panel. Presentation icons are optional and
 * cached briefly so the 1.5s summary poll does not query the native helper each time.
 */
export async function readAppGrants(cuaAccess, cache = {}) {
  const empty = {
    appGrants: [],
    appGrantsPersistent: false,
    appIcons: {},
    available: false,
    error: null,
    iconError: null,
  };
  if (!cuaAccess || typeof cuaAccess.applications !== 'function') return { ...empty, available: Boolean(cuaAccess) };
  let status;
  try {
    status = await cuaAccess.applications();
  } catch (error) {
    return {
      ...empty,
      available: true,
      error: String(error?.message ?? error ?? '无法读取应用授权'),
    };
  }
  const deniedKey = (app) => String(app?.id ?? '').trim();
  const mapApp = (app, decision, sessionId = '') => ({
    id: String(app?.id ?? ''),
    name: String(app?.name || String(app?.id ?? '').slice(0, 10)),
    decision,
    ...(decision === 'session_deny' ? { sessionId: String(sessionId ?? '') } : {}),
    executablePath: String(app?.executablePath ?? ''),
    iconPath: String(app?.iconPath ?? ''),
    iconTarget: String(app?.iconPath ?? app?.executablePath ?? ''),
  });
  // New embedded kernels expose session-scoped refusals as `deniedSessions`. Older kernels
  // may still include them in `blockedApps`; exclude any id that has no persistent alwaysDeny
  // record from the always-deny list when the scoped projection is present.
  const deniedSessions = Array.isArray(status?.deniedSessions) ? status.deniedSessions : [];
  const sessionDeniedIds = new Set(deniedSessions.map(deniedKey).filter(Boolean));
  const blockedApps = Array.isArray(status?.blockedApps) ? status.blockedApps : [];
  // If a kernel supplies a dedicated `deniedSessions` projection, its scoped ids are session
  // denials; any remaining `blockedApps` entry with a different application id is persistent.
  const persistentDenied = deniedSessions.length > 0
    ? blockedApps.filter((app) => !sessionDeniedIds.has(deniedKey(app)))
    : blockedApps;
  const appGrants = [
    ...(Array.isArray(status?.allowedApps) ? status.allowedApps : []).map((app) => mapApp(app, 'always_allow')),
    ...persistentDenied.map((app) => mapApp(app, 'always_deny')),
    ...(deniedSessions.length > 0
      ? deniedSessions.map((app) => mapApp(app, 'session_deny', app?.sessionId))
      : []),
  ];
  const persistent = status?.persistentAvailable === true;
  let appIcons = {};
  let iconError = null;
  const targets = [...new Set(appGrants.map((item) => item.iconTarget).filter(Boolean))].sort();
  if (targets.length > 0 && typeof cuaAccess.applicationIcons === 'function') {
    const key = targets.join('|');
    if (cache.key === key && cache.icons && Date.now() - Number(cache.at ?? 0) < 60_000) {
      appIcons = cache.icons;
    } else {
      try {
        const loaded = await cuaAccess.applicationIcons();
        appIcons = loaded && typeof loaded === 'object' && !Array.isArray(loaded) ? loaded : {};
        cache.key = key;
        cache.at = Date.now();
        cache.icons = appIcons;
      } catch (error) {
        // Do not cache a failed icon lookup: a newly started or busy helper must be retried
        // on the next poll instead of hiding every icon for the full TTL.
        iconError = String(error?.message ?? error ?? '无法读取应用图标');
      }
    }
  }
  return {
    appGrants,
    appGrantsPersistent: persistent,
    appIcons,
    available: true,
    error: null,
    iconError,
  };
}

export function invalidateAppIconCache(cache) {
  if (!cache) return;
  cache.key = '';
  cache.at = 0;
  delete cache.icons;
}
