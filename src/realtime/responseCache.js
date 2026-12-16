// Private server memory only. Reuse requires a healthy cross-instance change
// stream, explicit expiry and matching dependency versions. HTTP caches run
// after authentication/authorization; personalized responses never reach a CDN.
import { getGeneration, isChangeStreamActive, onInvalidate } from "./changeFeed.js";

const MAX_ENTRIES = 200, MAX_ENTRY_BYTES = 25 * 1024 * 1024, MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const store = new Map(), inflight = new Map(), topicVersions = new Map();
let bytes = 0, epoch = 0;
const enabled = () => process.env.DASHBOARD_CACHE !== "off" && isChangeStreamActive();
const versionFor = topics => topics ? JSON.stringify([epoch, topics.map(topic => topicVersions.get(topic) || 0)]) : `all:${getGeneration()}`;
function remove(key) { const entry = store.get(key); if (entry) bytes -= entry.bytes; store.delete(key); }

onInvalidate(topics => {
  if (!topics) { epoch++; store.clear(); bytes = 0; inflight.clear(); return; }
  for (const topic of topics) topicVersions.set(topic, (topicVersions.get(topic) || 0) + 1);
  for (const [key, entry] of store) if (!entry.topics || entry.topics.some(topic => topics.includes(topic))) remove(key);
  // Versioned flights prevent post-write reads joining pre-write computations.
});
function valid(entry) { return entry && enabled() && entry.version === versionFor(entry.topics); }
function getFresh(key, maxAgeMs) {
  const hit = store.get(key);
  if (!hit) return null;
  if (!valid(hit) || Date.now() - hit.at >= maxAgeMs) { remove(key); return null; }
  store.delete(key); store.set(key, hit); return hit;
}
function estimateValueBytes(root, limit = MAX_ENTRY_BYTES) {
  const seen = new WeakSet();
  let total = 0;
  let budget = 2000;

  function visit(val) {
    if (total > limit || budget <= 0) return;
    budget -= 1;
    if (val == null) { total += 8; return; }
    const t = typeof val;
    if (t === "string") { total += Buffer.byteLength(val); return; }
    if (t === "number" || t === "boolean") { total += 16; return; }
    if (t !== "object") { total += 16; return; }
    if (Buffer.isBuffer(val) || ArrayBuffer.isView(val)) { total += val.byteLength; return; }
    if (val instanceof Date) { total += 24; return; }
    if (seen.has(val)) return;
    seen.add(val);

    if (Array.isArray(val)) {
      const len = val.length;
      total += 32 + len * 8;
      if (!len || total > limit) return;
      const sampleCount = Math.min(len, 64);
      const step = len / sampleCount;
      const before = total;
      for (let i = 0; i < sampleCount && total <= limit && budget > 0; i++) {
        visit(val[Math.floor(i * step)]);
      }
      if (sampleCount < len) {
        total = before + Math.round(((total - before) / sampleCount) * len);
      }
      return;
    }

    if (val instanceof Map) {
      const len = val.size;
      total += 48 + len * 16;
      if (!len || total > limit) return;
      let sampled = 0;
      const before = total;
      for (const [k, v] of val) {
        if (sampled >= 64 || total > limit || budget <= 0) break;
        visit(k);
        visit(v);
        sampled += 1;
      }
      if (sampled > 0 && sampled < len) {
        total = before + Math.round(((total - before) / sampled) * len);
      }
      return;
    }

    if (val instanceof Set) {
      const len = val.size;
      total += 48 + len * 8;
      if (!len || total > limit) return;
      let sampled = 0;
      const before = total;
      for (const v of val) {
        if (sampled >= 64 || total > limit || budget <= 0) break;
        visit(v);
        sampled += 1;
      }
      if (sampled > 0 && sampled < len) {
        total = before + Math.round(((total - before) / sampled) * len);
      }
      return;
    }

    const keys = Object.keys(val);
    total += 48 + keys.length * 16;
    if (!keys.length || total > limit) return;
    const sampleCount = Math.min(keys.length, 64);
    const step = keys.length / sampleCount;
    const before = total;
    for (let i = 0; i < sampleCount && total <= limit && budget > 0; i++) {
      const k = keys[Math.floor(i * step)];
      total += Buffer.byteLength(k);
      visit(val[k]);
    }
    if (sampleCount < keys.length) {
      total = before + Math.round(((total - before) / sampleCount) * keys.length);
    }
  }

  visit(root);
  return total;
}

function put(key, value, version, topics) {
  if (!enabled() || version !== versionFor(topics)) return null;
  let size;
  try { size = typeof value === "string" ? Buffer.byteLength(value) : estimateValueBytes(value, MAX_ENTRY_BYTES); } catch { return null; }
  if (size > MAX_ENTRY_BYTES) return null;
  remove(key);
  const entry = { value, version, topics, at: Date.now(), bytes: size };
  store.set(key, entry); bytes += size;
  while (store.size > MAX_ENTRIES || bytes > MAX_TOTAL_BYTES) remove(store.keys().next().value);
  return entry;
}
export const getResponseCacheStats = () => ({ entries: store.size, bytes, pending: inflight.size, maxBytes: MAX_TOTAL_BYTES });

export async function cachedValue(key, compute, { maxAgeMs, topics } = {}) {
  if (!enabled() || !(maxAgeMs > 0)) return compute();
  const scopedKey = JSON.stringify(["value", key, topics || null]);
  const hit = getFresh(scopedKey, maxAgeMs); if (hit) return hit.value;
  const version = versionFor(topics), flightKey = JSON.stringify([scopedKey, version]);
  const pending = inflight.get(flightKey);
  if (pending) {
    const entry = await pending;
    return valid(entry) ? entry.value : cachedValue(key, compute, { maxAgeMs, topics });
  }
  let resolveShared;
  const shared = new Promise(resolve => { resolveShared = resolve; });
  inflight.set(flightKey, shared);
  try { const value = await compute(); resolveShared(put(scopedKey, value, version, topics)); return value; }
  catch (error) { resolveShared(null); throw error; }
  finally { if (inflight.get(flightKey) === shared) inflight.delete(flightKey); }
}

function sendEntry(res, entry) { res.set("X-Dashboard-Cache", "hit"); res.type("application/json").send(entry.value); }
export function cacheResponse({ maxAgeMs: maxAge, cacheKey = req => JSON.stringify([req.user?._id, req.user?.company?._id || req.user?.company, req.user?.businessName, req.user?.role, req.originalUrl]), topics } = {}) {
  return (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    if (req.method !== "GET" || !req.user?._id || !enabled()) return next();
    const maxAgeMs = typeof maxAge === "function" ? maxAge(req) : maxAge;
    if (!(maxAgeMs > 0)) return next();
    const key = JSON.stringify(["http", cacheKey(req), topics || null]);
    const hit = getFresh(key, maxAgeMs); if (hit) return sendEntry(res, hit);
    const version = versionFor(topics), flightKey = JSON.stringify([key, version]);
    const pending = inflight.get(flightKey);
    if (pending) { pending.then(entry => valid(entry) && Date.now() - entry.at < maxAgeMs ? sendEntry(res, entry) : next()); return; }
    let resolveShared, settled = false;
    const shared = new Promise(resolve => { resolveShared = resolve; });
    inflight.set(flightKey, shared);
    const settle = entry => {
      if (settled) return; settled = true;
      if (inflight.get(flightKey) === shared) inflight.delete(flightKey);
      resolveShared(entry);
    };
    const originalJson = res.json.bind(res);
    res.json = body => {
      res.set("X-Dashboard-Cache", "miss");
      if (res.statusCode !== 200 || body?.success === false) { settle(null); return originalJson(body); }
      const text = JSON.stringify(body);
      settle(put(key, text, version, topics));
      return res.type("application/json").send(text);
    };
    res.on("close", () => settle(null)); next();
  };
}
