#!/usr/bin/env node
/**
 * Register or unregister this plugin in a DeepSeek Harness desktop profile.
 * Only two keys of the profile package.json are touched: `dsh.profile.bundles`
 * and `dependencies`. Both edits are derived from the file as it is on disk,
 * never from a copied-out list, and every run leaves a timestamped backup.
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

// The plugin is registered wherever THIS COPY lives, derived from the script's own location and
// never from a fixed path. A distribution handed to another person lands in a different folder
// (different user name, different drive), and a hardcoded root made `install` write a link: to a
// directory that does not exist on their machine — the profile then failed to resolve the bundle.
const CORE_NAME = 'dsh-native-uia';
const CORE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Informational only (status output / docs). DSH_PLUGIN_ROOT still overrides the displayed root for
// people who keep plugins somewhere unusual.
const PLUGIN_ROOT = process.env.DSH_PLUGIN_ROOT ?? join(homedir(), '.dsh', 'plugins');
/**
 * One package, multiple components — the WorkBuddy shape. The single package is
 * the only bundle and the only profile dependency; the panel is its client half
 * (`dsh.client` in the same manifest), so there are no component packages to
 * link and no rows beyond the one bare-name row the patch inserts.
 */
import { readdirSync } from 'node:fs';
const ALL = [{ name: CORE_NAME, dir: CORE_DIR }];
// DSH_PROFILE is often a bare profile NAME ("desktop"), not a path — the host exports it that way.
// Joining it directly produced "desktop\package.json" relative to the cwd and status failed with
// "profile manifest not found" even though the plugin was correctly registered. Accept both forms.
const PROFILE_HOME = join(homedir(), '.dsh', 'profiles');
function resolveProfile(value) {
  if (value === undefined || value === '') return join(PROFILE_HOME, 'desktop');
  return isAbsolute(value) ? value : join(PROFILE_HOME, value);
}
const PROFILE = resolveProfile(process.env.DSH_PROFILE);
const MANIFEST = join(PROFILE, 'package.json');
const mode = process.argv[2] ?? 'status';

if (!existsSync(join(CORE_DIR, 'client', 'client.js'))) {
  console.error(`FAIL ${CORE_DIR}/client/client.js is missing; the manifest declares dsh.client but the panel bundle is gone`);
  process.exit(1);
}
for (const pkg of ALL) {
  if (!existsSync(join(pkg.dir, 'package.json'))) {
    console.error(`FAIL component ${pkg.name} is not on disk at ${pkg.dir}`);
    process.exit(1);
  }
}

function fail(message) {
  console.error(`FAIL ${message}`);
  process.exit(1);
}

function readManifest() {
  if (!existsSync(MANIFEST)) fail(`profile manifest not found: ${MANIFEST}`);
  let json;
  try {
    json = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  } catch (error) {
    fail(`profile manifest is not valid JSON (${error.message}); refusing to rewrite it`);
  }
  if (json.dsh?.profile?.bundles === undefined || !Array.isArray(json.dsh.profile.bundles)) {
    fail('dsh.profile.bundles is missing or is not an array; refusing to invent it');
  }
  json.dependencies ??= {};
  return json;
}

function writeManifest(json) {
  const text = `${JSON.stringify(json, null, 2)}\n`;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  copyFileSync(MANIFEST, `${MANIFEST}.bak-${stamp}`);
  const tmp = `${MANIFEST}.tmp-${process.pid}`;
  writeFileSync(tmp, text, 'utf8');
  JSON.parse(readFileSync(tmp, 'utf8'));
  writeFileSync(MANIFEST, text, 'utf8');
  return `${MANIFEST}.bak-${stamp}`;
}

function status(json) {
  const bundles = json.dsh.profile.bundles;
  const asBundle = bundles.includes(CORE_NAME);
  const asDep = json.dependencies?.[CORE_NAME] !== undefined;
  const panel = json.dependencies?.['dsh-native-uia-ui'] !== undefined;
  console.log([
    `profile    ${PROFILE}`,
    `bundles    ${bundles.length}`,
    `${CORE_NAME.padEnd(22)} bundle=${asBundle ? 'yes' : 'NO '} dep=${asDep ? 'yes' : 'NO '} panel=client-half`,
    ...(panel ? [`dsh-native-uia-ui${' '.repeat(5)} still a profile dependency (stale: the panel now lives inside ${CORE_NAME})`] : []),
  ].join('\n'));
  return asBundle && asDep && !panel;
}

if (mode === 'status') {
  process.exit(status(readManifest()) ? 0 : 1);
}

if (mode === 'install') {
  const json = readManifest();
  const added = [];
  if (!json.dsh.profile.bundles.includes(CORE_NAME)) {
    json.dsh.profile.bundles.push(CORE_NAME);
    added.push(`${CORE_NAME} (bundle)`);
  }
  for (const pkg of ALL) {
    if (json.dependencies[pkg.name] !== `link:${pkg.dir}`) {
      json.dependencies[pkg.name] = `link:${pkg.dir}`;
      added.push(`${pkg.name} (dependency)`);
    }
  }
  // The panel used to be its own package; its dependency (and any stray bundle
  // entry) is stale now that it lives inside this one package.
  const stale = 'dsh-native-uia-ui';
  if (json.dependencies[stale] !== undefined) {
    delete json.dependencies[stale];
    added.push(`removed ${stale} (dependency; the panel now lives inside ${CORE_NAME})`);
  }
  if (json.dsh.profile.bundles.includes(stale)) {
    json.dsh.profile.bundles = json.dsh.profile.bundles.filter((b) => b !== stale);
    added.push(`removed ${stale} (bundle entry)`);
  }
  const backup = added.length > 0 ? writeManifest(json) : null;
  const after = readManifest();
  if (!after.dsh.profile.bundles.includes(CORE_NAME)) fail('re-read after write still lacks the core bundle entry');
  for (const pkg of ALL) {
    if (after.dependencies[pkg.name] !== `link:${pkg.dir}`) fail(`re-read after write still lacks the ${pkg.name} dependency`);
  }
  if (after.dependencies[stale] !== undefined) fail(`${stale} dependency survived removal`);
  console.log(added.length === 0 ? 'already registered, nothing written' : `added:\n  ${added.join('\n  ')}\nbackup: ${backup}`);
  console.log('then run: (cd "$DSH_PROFILE" && pnpm install --ignore-scripts)  # link: deps must be linked, file: deps would be copied');
  console.log('restart DeepSeek Harness for the profile to reload');
  process.exit(0);
}

if (mode === 'remove') {
  const json = readManifest();
  const names = new Set([...ALL.map((pkg) => pkg.name), 'dsh-native-uia-ui']);
  json.dsh.profile.bundles = json.dsh.profile.bundles.filter((b) => !names.has(b));
  for (const name of names) delete json.dependencies[name];
  const backup = writeManifest(json);
  const after = readManifest();
  for (const name of names) {
    if (after.dsh.profile.bundles.includes(name)) fail(`${name} bundle entry survived removal`);
  }
  console.log(`removed ${names.size} entries (everything else untouched)\nbackup: ${backup}`);
  process.exit(0);
}

console.error(`usage: node install.mjs [install|remove|status]`);
process.exit(2);
