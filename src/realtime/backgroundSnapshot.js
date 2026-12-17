import { serialize } from "node:v8";

// Expensive read-only snapshots never hold up a foreground request. Invalidation
// retires the value immediately, but keeps the build lock until its work ends.
// The normal indexed controller path serves requests while a replacement builds.
export function createBackgroundSnapshot({ build, enabled, maxAgeMs,
  cooldownMs = 30_000, maxIdleMs = 5 * 60_000, maxBytes = 25 * 1024 * 1024, now = Date.now,
  schedule = setTimeout, cancel = clearTimeout }) {
  let revision = 0, entry, flight, timer, auto = false, disposed = false;
  let retryAt = 0, builds = 0, discarded = 0, lastDemandAt = -Infinity;
  const active = () => !disposed && enabled();
  const freshValue = () => {
    if (!active() || entry && now() - entry.at >= maxAgeMs) entry = undefined;
    return entry?.value ?? null;
  };
  const peek = () => { lastDemandAt = now(); return freshValue(); };
  const enqueue = () => {
    if (!auto || !active() || timer || flight || now() - lastDemandAt > maxIdleMs) return;
    timer = schedule(() => {
      timer = undefined;
      if (now() - lastDemandAt <= maxIdleMs) void warm().catch(() => {});
    }, Math.max(0, retryAt - now()));
    timer.unref?.();
  };
  function warm({ autoRewarm = false } = {}) {
    if (autoRewarm) auto = true;
    if (!active()) return Promise.resolve(null);
    const hit = freshValue();
    if (hit !== null) return Promise.resolve(hit);
    if (flight) return flight;
    if (now() < retryAt) { enqueue(); return Promise.resolve(null); }
    if (timer) cancel(timer);
    timer = undefined;
    const startedRevision = revision;
    builds++;
    flight = Promise.resolve().then(build).then(value => {
      if (!active() || revision !== startedRevision) { discarded++; return null; }
      // Keep the existing per-snapshot memory bound. Oversize results are never
      // retained and cannot trigger an immediate rebuild storm.
      if (serialize(value).byteLength > maxBytes) return null;
      entry = { value, at: now() };
      return value;
    }).finally(() => {
      flight = undefined;
      retryAt = now() + cooldownMs;
      if (revision !== startedRevision) enqueue();
    });
    return flight;
  }
  return { peek, warm,
    invalidate() { revision++; entry = undefined; enqueue(); },
    stats: () => ({ builds, discarded, pending: Boolean(flight), scheduled: Boolean(timer), cached: freshValue() !== null }),
    close() { disposed = true; entry = undefined; if (timer) cancel(timer); timer = undefined; },
  };
}
