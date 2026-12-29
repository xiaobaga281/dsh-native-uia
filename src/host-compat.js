// DSH version checks for the plugin manifest, diagnostics and QA.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const RC2_HOST = '0.3.0-rc.2';
export const RC3_HOST = '0.3.0-rc.3';
export const RC4_HOST = '0.3.0-rc.4';
export const ALPHA1_HOST = '0.4.0-alpha.1';
export const ALPHA2_HOST = '0.4.0-alpha.2';
export const RC1_HOST = '0.4.0-rc.1';
/** Same declaration for DSH's includePrerelease engine check and standard npm peers. */
export const SUPPORTED_HOST_RANGE = '>=0.4.0-rc.1';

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

/** Check the supported floor and legacy exclusion in both host and npm matching modes. */
export function hostRangeCoversTestedHosts(range) {
  const admitted = [RC1_HOST, '0.4.0-rc.2', '0.4.0', '0.4.1', '0.4.9', '0.5.0', '1.0.0'];
  const excluded = ['0.2.9', '0.3.0-rc.1', RC2_HOST, RC3_HOST, RC4_HOST, '0.3.0', '0.3.1', ALPHA1_HOST, ALPHA2_HOST, '0.4.0-0'];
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
