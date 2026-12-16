const pendingKeys = new Set();
const queue = [];
let running = false;
let nextTimer = null;

function drainNext(delayMs) {
  if (running || nextTimer || !queue.length) return;
  nextTimer = setTimeout(async () => {
    nextTimer = null;
    if (running || !queue.length) return;
    const item = queue.shift();
    pendingKeys.delete(item.key);
    running = true;
    try {
      await item.run();
    } catch {
      // Background warming is best-effort and must never crash the process.
    } finally {
      running = false;
      drainNext(delayMs);
    }
  }, delayMs);
  nextTimer.unref?.();
}

/**
 * Serialize background cache warming so heavy aggregation jobs never contend
 * with incoming HTTP requests, Socket.IO handshakes, or Render memory limits.
 */
export function enqueueWarmTask(key, run, { delayMs = 40 } = {}) {
  if (!key || typeof run !== "function" || pendingKeys.has(key)) return false;
  pendingKeys.add(key);
  queue.push({ key, run });
  drainNext(delayMs);
  return true;
}

export function clearWarmQueue() {
  if (nextTimer) {
    clearTimeout(nextTimer);
    nextTimer = null;
  }
  queue.length = 0;
  pendingKeys.clear();
}
