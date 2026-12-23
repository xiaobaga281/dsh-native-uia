#!/usr/bin/env node
// Installed-rc.4 regression for cua's generated PTC SDK argument type.
// Run: node scripts/cua-ptc-schema-rc4.test.mjs <resources/app.asar>
// Or set DSH_UIA_QA_ASAR. It uses the installed zod/DSH type renderer and no model/native action.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {createRequire, registerHooks} from 'node:module';
import {fileURLToPath, pathToFileURL} from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const archive = path.resolve(process.argv[2] || process.env.DSH_UIA_QA_ASAR || 'D:/DSH/resources/app.asar');

if (!process.versions.electron) {
  const exe = path.resolve(archive, '..', '..', 'DeepSeek Harness.exe');
  const out = execFileSync(exe, [SELF, archive], {env: {...process.env, ELECTRON_RUN_AS_NODE: '1'}, encoding: 'utf8', windowsHide: true, timeout: 60000});
  process.stdout.write(out);
} else {
  const hostBase = path.join(archive, 'dsh', 'node_modules', '@deepseek-ai');
  const requireHost = createRequire(pathToFileURL(path.join(archive, 'dsh', 'package.json')));
  const embedded = new URL('../kernel/cua/lib/index.js', import.meta.url).href;
  const kernelRoot = new URL('../kernel/', import.meta.url).href;
  registerHooks({
    resolve(spec, ctx, next) {
      if (spec.startsWith('@deepseek-ai/') && ctx.parentURL?.startsWith(kernelRoot))
        return {url: pathToFileURL(requireHost.resolve(spec)).href, shortCircuit: true};
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      const result = next(url, ctx);
      return url === embedded
        ? {...result, source: String(result.source) + '\nexport { Request as ProbeRequest, SystemInputRequest as ProbeSystemInputRequest };\n'}
        : result;
    },
  });
  const {ProbeRequest, ProbeSystemInputRequest} = await import(embedded);
  const z = await import('../kernel/zod/index.js');
  const {toPtcParameterSchema} = await import('../kernel/cua/lib/ptc-schema.js');
  const {jsonSchemaToTs} = await import(pathToFileURL(path.join(hostBase, 'dsh-tool-registry-ptc/lib/types/ts-types.js')).href);
  const {assertSupportedJsonSchema} = await import(pathToFileURL(path.join(hostBase, 'dsh-tools/lib/index.js')).href);
  const raw = z.toJSONSchema(ProbeRequest);
  assert.equal(jsonSchemaToTs(raw), 'unknown', 'baseline: the zod-generated cua schema used to render as unknown');
  for (const [name, schema] of [['input', ProbeRequest], ['systemInput', ProbeSystemInputRequest]]) {
    const clean = toPtcParameterSchema(z.toJSONSchema(schema));
    assert.doesNotThrow(() => assertSupportedJsonSchema(clean), `${name}: projected schema must use the PTC subset`);
    const text = jsonSchemaToTs(clean);
    assert.notEqual(text, 'unknown', `${name}: cua SDK type must not stay unknown`);
    for (const method of ['getCapabilities', 'getState', 'listWindows', 'screenshot', 'invoke', 'click'])
      assert(text.includes(`method: "${method}"`), `${name}: missing literal method ${method}`);
    assert(!text.includes('$defs') && !text.includes('$schema'), `${name}: no unsupported metadata may leak`);
    console.log(`  ${name}: ${text.length} chars`);
  }
  console.log('PASS cua PTC schema: actual rc.4 projectToolSchema/renderToolsSdk keeps the discriminated method union');
}
