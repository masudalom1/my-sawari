// Opt-in diagnostics must not retain abandoned commands or old Mongo clients.
export function createCommandTimingMonitor(client, getStore, { maxEntries = 2048, maxAgeMs = 60_000, now = Date.now } = {}) {
  const pending = new Map();
  const remove = (id, partial = false) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id); entry.store.commands.delete(id);
    if (partial) entry.store.partial = true;
    return entry;
  };
  const start = event => {
    const store = getStore();
    if (!store || store.finished) return;
    const at = now();
    for (const [id, entry] of pending) {
      if (pending.size < maxEntries && at - entry.at < maxAgeMs) break;
      remove(id, true);
    }
    remove(event.requestId, true);
    store.commands ??= new Set();
    store.commands.add(event.requestId);
    pending.set(event.requestId, { store, at });
  };
  const finish = event => {
    const entry = remove(event.requestId);
    if (!entry || entry.store.finished) return;
    entry.store.dbMs += Number(event.duration) || 0;
    entry.store.queries++;
  };
  client.on("commandStarted", start);
  client.on("commandSucceeded", finish);
  client.on("commandFailed", finish);
  return {
    release(store) {
      store.finished = true;
      for (const id of store.commands || []) remove(id);
    },
    dispose() {
      client.off("commandStarted", start); client.off("commandSucceeded", finish); client.off("commandFailed", finish);
      for (const id of pending.keys()) remove(id, true);
    },
    stats: () => ({ pending: pending.size, maxEntries }),
  };
}
