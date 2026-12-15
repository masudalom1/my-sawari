// Bounds expensive source reads even while Redis is down or every distributed
// lease is busy. This does not put financial writes/authorization in a queue.
export function createReadLimiter({ maxConcurrent = 8, maxQueued = 64, queueTimeoutMs = 2000 } = {}) {
  let active = 0, rejected = 0, closed = false, idlePromise, resolveIdle;
  const queue = new Set();
  const busy = () => Object.assign(new Error("Report reads are busy. Please retry shortly."), { statusCode: 503, code: "READ_CAPACITY_EXCEEDED" });
  const closing = () => Object.assign(new Error("Report reads are shutting down. Please retry shortly."), { statusCode: 503, code: "READ_LIMITER_CLOSED" });
  const acquire = signal => {
    signal?.throwIfAborted();
    if (closed) return Promise.reject(closing());
    if (active < maxConcurrent) { active++; return Promise.resolve(); }
    if (queue.size >= maxQueued) { rejected++; return Promise.reject(busy()); }
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(entry.timer); signal?.removeEventListener("abort", abort); };
      const abort = () => { if (queue.delete(entry)) { cleanup(); reject(signal.reason); } };
      const entry = { resolve: () => { cleanup(); resolve(); }, reject: error => { cleanup(); reject(error); } };
      entry.timer = setTimeout(() => { queue.delete(entry); cleanup(); rejected++; reject(busy()); }, queueTimeoutMs);
      queue.add(entry);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
  };
  const release = () => {
    const next = queue.values().next().value;
    if (next) { queue.delete(next); next.resolve(); }
    else {
      active--;
      if (!active) { resolveIdle?.(); idlePromise = undefined; resolveIdle = undefined; }
    }
  };
  return {
    async run(compute, { signal } = {}) { await acquire(signal); try { signal?.throwIfAborted(); return await compute(); } finally { release(); } },
    stats: () => ({ active, queued: queue.size, rejected, maxConcurrent, maxQueued, closed }),
    whenIdle() {
      if (!active) return Promise.resolve();
      return idlePromise ??= new Promise(resolve => { resolveIdle = resolve; });
    },
    close() {
      if (closed) return;
      closed = true;
      for (const entry of queue) { queue.delete(entry); entry.reject(closing()); }
    },
  };
}
