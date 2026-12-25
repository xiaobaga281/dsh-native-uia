#!/usr/bin/env node
// Pure Node regression for the shared NativeClient. Host error types are stubbed;
// only in-memory streams are used, so no native helper, window, or input is involved.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { PassThrough, Writable } from 'node:stream';

const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-error') {
      return { shortCircuit: true, url: 'native-client-test://dsh-error' };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'native-client-test://dsh-error') {
      return {
        shortCircuit: true,
        format: 'module',
        source: [
          'export class HarnessError extends Error {',
          '  constructor(message, code, options) {',
          '    super(message, options);',
          '    this.name = "HarnessError";',
          '    this.code = code;',
          '  }',
          '}',
        ].join('\n'),
      };
    }
    return nextLoad(url, context);
  },
});

const { NativeClient, NativeError } = await import('../kernel/cua/lib/native-client.js');
const baseConfig = { timeoutMs: 2000, graceMs: 50, maxRequestBytes: 65536, maxResponseBytes: 65536 };

function framedClient({ onWrite } = {}) {
  const frames = [];
  const waiters = new Map();
  const stdout = new PassThrough();
  const done = Promise.withResolvers();
  const closed = Promise.withResolvers();
  done.promise.catch(() => {});
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      const frame = JSON.parse(String(chunk));
      const writeError = onWrite?.(frame);
      if (writeError) {
        callback(writeError);
        return;
      }
      frames.push(frame);
      const key = frame.type ?? frame.method;
      const queued = waiters.get(key);
      if (queued) {
        waiters.delete(key);
        for (const resolve of queued) resolve(frame);
      }
      callback();
    },
  });
  const client = new NativeClient({}, baseConfig, () => ({
    stdin, stdout, done: done.promise,
    close: () => { done.resolve(); closed.resolve(); },
    waitForClose: () => closed.promise,
  }));
  return {
    client, frames, stdout, done,
    frame(kind) {
      const found = frames.find((frame) => (frame.type ?? frame.method) === kind);
      if (found) return Promise.resolve(found);
      const queued = waiters.get(kind) ?? [];
      const pending = new Promise((resolve) => queued.push(resolve));
      waiters.set(kind, queued);
      return pending;
    },
    reply(value) { stdout.write(JSON.stringify(value) + '\n'); },
  };
}

function makeWire(events) {
  return {
    enter() { events.push('enter'); },
    request() { events.push('request'); },
    prepare(wait) { events.push('prepare:' + String(wait)); },
    dispatch() { events.push('dispatch'); },
    reply(reply) { events.push('reply:' + ('result' in reply ? 'result' : 'error')); },
  };
}

function makeFailingWriteClient(error) {
  const stdout = new PassThrough();
  const done = Promise.withResolvers();
  const stdin = new Writable({
    write(_chunk, _encoding, callback) { callback(error); },
  });
  const client = new NativeClient({}, baseConfig, () => ({
    stdin, stdout, done: done.promise,
    close: () => done.resolve(),
    waitForClose: () => done.promise,
  }));
  return { client, stdout };
}

const unhandled = [];
const onUnhandled = (reason) => unhandled.push(reason);
process.on('unhandledRejection', onUnhandled);

try {
  // A failed stdin write must retain the Win32/diagnostic detail in the tool-visible message.
  {
    const { client, stdout } = makeFailingWriteClient(new Error('disk full detail'));
    await assert.rejects(client.request('listApps', {}, new AbortController().signal), (error) => {
      assert.ok(error instanceof NativeError);
      assert.equal(error.code, 'NATIVE_IO');
      assert.match(error.message, /Underlying failure: disk full detail/);
      return true;
    });
    await client.dispose();
    stdout.destroy();
  }

  // Empty-message AggregateError, code-only Error, and NativeError passthrough (no double wrapping).
  {
    const agg = new AggregateError([new Error('connect ECONNREFUSED 127.0.0.1'), new Error('connect ECONNREFUSED ::1')], '');
    const { client, stdout } = makeFailingWriteClient(agg);
    await assert.rejects(client.request('listApps', {}, new AbortController().signal), (error) => {
      assert.ok(error instanceof NativeError);
      assert.equal(error.code, 'NATIVE_IO');
      assert.match(error.message, /Underlying failure: connect ECONNREFUSED 127\.0\.0\.1; connect ECONNREFUSED ::1/);
      return true;
    });
    await client.dispose();
    stdout.destroy();
  }
  {
    const coded = Object.assign(new Error(''), { code: 'EPIPE' });
    const { client, stdout } = makeFailingWriteClient(coded);
    await assert.rejects(client.request('listApps', {}, new AbortController().signal), (error) => {
      assert.ok(error instanceof NativeError);
      assert.equal(error.code, 'NATIVE_IO');
      assert.match(error.message, /Underlying failure: EPIPE/);
      return true;
    });
    await client.dispose();
    stdout.destroy();
  }
  {
    const nativeErr = new NativeError('NATIVE_EXITED', 'Windows helper exited (1314)');
    const { client, stdout } = makeFailingWriteClient(nativeErr);
    await assert.rejects(client.request('listApps', {}, new AbortController().signal), (error) => {
      assert.equal(error, nativeErr);
      assert.equal(error.code, 'NATIVE_EXITED');
      assert.equal(error.message, 'NATIVE_EXITED: Windows helper exited (1314)');
      return true;
    });
    await client.dispose();
    stdout.destroy();
  }

  // stdout error, handle.done rejection, control() write failure, and requestCleanup failure.
  {
    const t = framedClient();
    const pending = t.client.request('listApps', {}, new AbortController().signal, 'stdout-err');
    await t.frame('listApps');
    t.stdout.emit('error', new Error('broken stdout pipe'));
    await assert.rejects(pending, (error) => {
      assert.ok(error instanceof NativeError);
      assert.equal(error.code, 'NATIVE_IO');
      assert.match(error.message, /broken stdout pipe/);
      assert.doesNotMatch(error.message, /Underlying failure: broken stdout pipe/);
      return true;
    });
    await t.client.dispose();
    t.stdout.destroy();
  }
  {
    const t = framedClient();
    const pending = t.client.request('listApps', {}, new AbortController().signal, 'done-rej');
    await t.frame('listApps');
    t.done.reject(new Error('helper crashed'));
    await assert.rejects(pending, (error) => {
      assert.ok(error instanceof NativeError);
      assert.equal(error.code, 'NATIVE_EXITED');
      assert.match(error.message, /Underlying failure: helper crashed/);
      return true;
    });
    await t.client.dispose();
    t.stdout.destroy();
  }
  {
    const t = framedClient({
      onWrite: (frame) => frame.type === 'dispatch' ? new Error('dispatch write boom') : undefined,
    });
    const pending = t.client.request('pressKey', { key: 'A' }, new AbortController().signal, 'ctl-fail', () => Promise.resolve());
    await t.frame('pressKey');
    t.reply({ type: 'prepare', requestId: 'ctl-fail', wait: true });
    await assert.rejects(pending, (error) => {
      assert.ok(error instanceof NativeError);
      assert.equal(error.code, 'NATIVE_IO');
      assert.match(error.message, /Underlying failure: dispatch write boom/);
      return true;
    });
    await t.client.dispose();
    t.stdout.destroy();
  }
  {
    const { client, stdout } = makeFailingWriteClient(new Error('cleanup write boom'));
    await assert.rejects(client.requestCleanup('releaseHeldInputs', {}), (error) => {
      assert.ok(error instanceof NativeError);
      assert.match(error.message, /Underlying failure: cleanup write boom/);
      return true;
    });
    await assert.rejects(client.request('listApps', {}, new AbortController().signal), (error) => {
      assert.ok(error instanceof NativeError);
      assert.equal(error.code, 'NATIVE_CLOSED');
      assert.match(String(error.cause?.message ?? ''), /Underlying failure: cleanup write boom/);
      return true;
    });
    await client.dispose();
    stdout.destroy();
  }

  // The standalone client is the main-path client: receipt hooks must observe prepare/dispatch/reply.
  {
    const transport = framedClient();
    const events = [];
    const observed = Promise.withResolvers();
    let dispatchChecks = 0;
    const pending = transport.client.request(
      'pressKey', { key: 'A' }, new AbortController().signal, 'wire-fixture',
      () => observed.promise,
      () => { dispatchChecks += 1; },
      makeWire(events),
    );
    await transport.frame('pressKey');
    transport.reply({
      type: 'prepare', requestId: 'wire-fixture', wait: true,
      pointer: { x: 1, y: 2, gesture: { kind: 'move' } },
    });
    await new Promise((resolve) => setImmediate(resolve));
    observed.resolve();
    await transport.frame('dispatch');
    assert.deepEqual(events, ['enter', 'request', 'prepare:true', 'dispatch']);
    assert.equal(dispatchChecks, 2);
    transport.reply({ id: 'wire-fixture', result: { dispatched: true } });
    assert.deepEqual(await pending, { dispatched: true });
    assert.equal(events.at(-1), 'reply:result');
    await transport.client.dispose();
    transport.stdout.destroy();
  }

  // assertDispatch refusal before write and after prepare(wait:true).
  {
    const t = framedClient();
    const events = [];
    const err = Object.assign(new Error('stale before write'), { code: 'SCENE_REOBSERVE' });
    await assert.rejects(
      t.client.request('pressKey', { key: 'A' }, new AbortController().signal, 'pre-refuse', undefined, () => { throw err; }, makeWire(events)),
      { code: 'SCENE_REOBSERVE' },
    );
    assert.equal(t.frames.length, 0);
    assert.deepEqual(events, ['enter']);
    await t.client.dispose();
    t.stdout.destroy();
  }
  {
    const t = framedClient();
    const events = [];
    const observed = Promise.withResolvers();
    let checks = 0;
    const pending = t.client.request(
      'pressKey', { key: 'A' }, new AbortController().signal, 'post-prepare-refuse',
      () => observed.promise,
      () => {
        checks += 1;
        if (checks === 2) throw Object.assign(new Error('stale after prepare'), { code: 'SCENE_REOBSERVE' });
      },
      makeWire(events),
    );
    const rejection = assert.rejects(pending, { code: 'SCENE_REOBSERVE' });
    await t.frame('pressKey');
    t.reply({ type: 'prepare', requestId: 'post-prepare-refuse', wait: true });
    observed.resolve();
    await t.frame('cancel');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(t.frames.some((f) => f.type === 'dispatch'), false);
    t.reply({ id: 'post-prepare-refuse', error: { code: 'NATIVE_CANCELLED', message: 'ack' } });
    await rejection;
    assert.deepEqual(events, ['enter', 'request', 'prepare:true', 'reply:error']);
    await t.client.dispose();
    t.stdout.destroy();
  }

  // frame.wait === false emits no dispatch frame and still records prepare:false.
  {
    const t = framedClient();
    const events = [];
    const pending = t.client.request(
      'pressKey', { key: 'B' }, new AbortController().signal, 'no-wait-prepare',
      () => Promise.resolve(), undefined, makeWire(events),
    );
    await t.frame('pressKey');
    t.reply({ type: 'prepare', requestId: 'no-wait-prepare', wait: false });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(t.frames.some((f) => f.type === 'dispatch'), false);
    t.reply({ id: 'no-wait-prepare', result: { dispatched: true } });
    assert.deepEqual(await pending, { dispatched: true });
    assert.deepEqual(events, ['enter', 'request', 'prepare:false', 'reply:result']);
    await t.client.dispose();
    t.stdout.destroy();
  }

  // Without wire/assertDispatch, aborting or rejecting during prepare(wait:true) must withhold dispatch and catch rejection.
  {
    const t = framedClient();
    const ac = new AbortController();
    const observed = Promise.withResolvers();
    const pending = t.client.request('pressKey', { key: 'C' }, ac.signal, 'plain-abort', () => observed.promise);
    const rejection = assert.rejects(pending, { code: 'NATIVE_CANCELLED' });
    await t.frame('pressKey');
    t.reply({ type: 'prepare', requestId: 'plain-abort', wait: true });
    ac.abort();
    await t.frame('cancel');
    observed.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(t.frames.some((f) => f.type === 'dispatch'), false);
    t.reply({ id: 'plain-abort', error: { code: 'NATIVE_CANCELLED', message: 'ack' } });
    await rejection;
    await t.client.dispose();
    t.stdout.destroy();
  }
  {
    const t = framedClient();
    const observed = Promise.withResolvers();
    const pending = t.client.request('pressKey', { key: 'D' }, new AbortController().signal, 'plain-reject', () => observed.promise);
    const rejection = assert.rejects(pending, (error) => {
      assert.equal(error.message, 'prepare observer failed');
      return true;
    });
    await t.frame('pressKey');
    t.reply({ type: 'prepare', requestId: 'plain-reject', wait: true });
    observed.reject(new Error('prepare observer failed'));
    await t.frame('cancel');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(t.frames.some((f) => f.type === 'dispatch'), false);
    t.reply({ id: 'plain-reject', error: { code: 'NATIVE_CANCELLED', message: 'ack' } });
    await rejection;
    await t.client.dispose();
    t.stdout.destroy();
  }

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, [], 'no unhandledRejection may escape prepare/cancel paths');

  console.log('PASS shared NativeClient retains detailed transport errors, passthrough, prepare cancel guards, and wire receipt hooks.');
} finally {
  process.off('unhandledRejection', onUnhandled);
  hook.deregister();
}
