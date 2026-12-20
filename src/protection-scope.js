/** Report what this instance can actually intercept. This is never a permission decision. */
export function protectionScope({ lifecycle, get, readOnly, gainToolsReady, multiPointer, popupEnabled, windows }) {
  const owner = ['embedded', 'official', 'other', 'none'].includes(lifecycle?.owner) ? lifecycle.owner : 'unknown';
  const embeddedKernel = owner === 'embedded' && lifecycle.state === 'active' && get('yupingEmbeddedProvider') === true;
  const guard = embeddedKernel && typeof get('yupingGuard') === 'function';
  const gain = gainToolsReady === true && windows === true;
  return {
    owner: owner === 'embedded' && lifecycle?.state === 'active' && !embeddedKernel ? 'unknown' : owner,
    phase: lifecycle?.state ?? 'waiting', detail: String(lifecycle?.detail ?? '').slice(0, 180),
    lifecycleCode: lifecycle?.code ?? null,
    recovery: lifecycle?.recovery ? { ...lifecycle.recovery, phase: lifecycle.phase } : null,
    embeddedKernel, readOnlyRequested: readOnly === true,
    kernelReadOnly: guard && readOnly === true, kernelRiskGuard: guard,
    emergencyStop: embeddedKernel && typeof get('cuaEmergency')?.abortAll === 'function',
    resultEnrichment: embeddedKernel && typeof get('yupingEnrich') === 'function',
    // These describe guarded tool entry points, not system-wide permissions or app authorization.
    virtualPointer: gain && multiPointer === true, popup: gain && popupEnabled === true,
  };
}

/** Versioned, process-local, read-only feed. Only visible plugin detail pages hold a wait.
 * Lifecycle changes wake without waiting for the next summary. The bounded heartbeat also
 * notices a hook withdrawn without a lifecycle event. No catch-up queue or cross-instance state. */
export function protectionFeed(read, { heartbeat = 1200, limit = 32 } = {}) {
  const waiters = new Set();
  let revision = 0, fingerprint, closed = false;
  function current() {
    const capabilities = read();
    const next = JSON.stringify(capabilities);
    if (next !== fingerprint) { fingerprint = next; revision++; }
    return { revision, capabilities };
  }
  return {
    notify() { for (const wake of [...waiters]) wake(); },
    close() { closed = true; this.notify(); },
    async watch(after, signals = []) {
      const aborted = () => closed || signals.some(signal => signal?.aborted);
      if (aborted()) throw new Error('详情页连接已关闭');
      const result = current();
      if (result.revision !== after) return result;
      if (waiters.size >= limit) throw new Error('详情页连接数已达上限');
      await new Promise(resolve => {
        const done = () => {
          clearTimeout(timer);
          waiters.delete(done);
          for (const signal of signals) signal?.removeEventListener?.('abort', done);
          resolve();
        };
        const timer = setTimeout(done, heartbeat);
        waiters.add(done);
        for (const signal of signals) signal?.addEventListener?.('abort', done, { once: true });
        if (aborted()) done();
      });
      if (aborted()) throw new Error('详情页连接已关闭');
      return current();
    },
  };
}
