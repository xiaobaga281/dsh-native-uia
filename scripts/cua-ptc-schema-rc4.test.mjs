#!/usr/bin/env node
// Check every public CUA request against the installed provider and its PTC SDK.
// Run: node scripts/cua-ptc-schema-rc4.test.mjs <resources/app.asar>
// Or set DSH_UIA_QA_ASAR. It uses the installed zod/DSH type renderer and no model/native action.
import { findHost } from './qa-host.mjs';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {createRequire, registerHooks} from 'node:module';
import {fileURLToPath, pathToFileURL} from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const archive = path.resolve(process.argv[2] || findHost());

if (!process.versions.electron) {
  const exe = path.resolve(archive, '..', '..', 'DeepSeek Harness.exe');
  const out = execFileSync(exe, [SELF, archive], {env: {...process.env, ELECTRON_RUN_AS_NODE: '1'}, encoding: 'utf8', windowsHide: true, timeout: 60000});
  process.stdout.write(out);
} else {
  const hostBase = path.join(archive, 'dsh', 'node_modules', '@deepseek-ai');
  const requireHost = createRequire(pathToFileURL(path.join(archive, 'dsh', 'package.json')));
  const embedded = new URL('../kernel/cua/lib/index.js', import.meta.url).href;
  const official = pathToFileURL(path.join(hostBase, 'dsh-cua/lib/native-schema.js')).href;
  const kernelRoot = new URL('../kernel/', import.meta.url).href;
  registerHooks({
    resolve(spec, ctx, next) {
      if (spec.startsWith('@deepseek-ai/') && ctx.parentURL?.startsWith(kernelRoot))
        return {url: pathToFileURL(requireHost.resolve(spec)).href, shortCircuit: true};
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      const result = next(url, ctx);
      if (url === official) return {...result, source: String(result.source) +
        '\nexport const schemas = [requestSchema({}), SystemInputRequest, MouseMotionRequest].map(s => z.toJSONSchema(s));\n'};
      return url === embedded
        ? {...result, source: String(result.source) + '\nexport { Request as ProbeRequest, SystemInputRequest as ProbeSystemInputRequest, MouseMotionRequest };\n'}
        : result;
    },
  });
  const {ProbeRequest, ProbeSystemInputRequest, MouseMotionRequest} = await import(embedded);
  const z = await import('../kernel/zod/index.js');
  const {schemas} = await import(official);
  for (const [i, request] of [ProbeRequest, ProbeSystemInputRequest, MouseMotionRequest].entries()) {
    const actual = z.toJSONSchema(request);
    // Only this optional host-side selection constraint extends the upstream request.
    if (i < 2) {
      const app = actual.oneOf.find(op => op.properties.method.const === 'getApp');
      const fields = app.properties.params.properties;
      assert.equal(fields.runningOnly.type, 'boolean');
      delete fields.runningOnly;
    }
    assert.deepEqual(actual, schemas[i], `CUA request contract drift in schema ${i}`);
  }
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
  console.log('PASS cua PTC schema: actual host projectToolSchema/renderToolsSdk keeps the discriminated method union');
}
