import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';

/**
 * Plain JS has no decorator syntax, so the shipped decorator factory is invoked
 * with a standard-decorators context the way TypeScript's __esDecorate does.
 * This is the one step with no shipped precedent for a hand-written contribution.
 */
const PENDING = [];
let decorated = false;
function mark(Ctor, method, options) {
  const queued = [];
  Remote(options ?? method)(Ctor.prototype[method], {
    kind: 'method',
    name: method,
    private: false,
    static: false,
    addInitializer: (fn) => queued.push(fn),
  });
  PENDING.push(queued);
}

function decorateMethods() {
  if (decorated) return;
  mark(NativeUiaRemote, 'state');
  mark(NativeUiaRemote, 'action');
  mark(NativeUiaRemote, 'subscribe', { mode: 'stream' });
  decorated = true;
}

export class NativeUiaRemote extends TypertRemoteService {
  constructor(ctx, { store, commands, policy }) {
    super(ctx, 'nativeUia');
    decorateMethods();
    this.store = store;
    this.commands = commands;
    this.policy = policy;
    for (const queued of PENDING) {
      for (const fn of queued) fn.call(this);
    }
  }

  state() {
    return this.store.snapshot(this.policy);
  }

  async action(body) {
    return this.commands.action(body);
  }

  async *subscribe(signal) {
    this.store.line('御屏面板经宿主通道订阅（ctx.remote.nativeUia.subscribe）');
    const queue = [];
    let wake = null;
    const bump = (kind) => (payload) => {
      queue.push({ kind, payload });
      if (wake !== null) { const run = wake; wake = null; run(); }
    };
    const handlers = [
      ['step', bump('step')],
      ['blocked', bump('blocked')],
      ['log', bump('log')],
      ['state', bump('state')],
      ['screenshot', bump('screenshot')],
    ];
    for (const [event, handler] of handlers) this.store.on(event, handler);
    try {
      yield { kind: 'snapshot', payload: this.store.snapshot(this.policy) };
      while (signal === undefined || signal.aborted !== true) {
        while (queue.length > 0) {
          const item = queue.shift();
          if (item.kind === 'state' || item.kind === 'step') item.payload = this.store.snapshot(this.policy);
          yield item;
        }
        await new Promise((resolve) => { wake = resolve; });
      }
    } finally {
      for (const [event, handler] of handlers) this.store.off(event, handler);
    }
  }
}
