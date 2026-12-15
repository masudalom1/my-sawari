import { createHash, randomUUID } from "node:crypto";
import { redisConfig, redisReadRoot } from "../config/redis.js";
import { createRedisTransport } from "../services/redis.service.js";
import { redisDiagnostics } from "../services/redisDiagnostics.js";
import { createReadLimiter } from "./readLimiter.js";

const digest = value => createHash("sha256").update(value).digest("hex");
export const jitteredTtl = (maxAgeMs, random = Math.random) => Math.max(1, Math.floor(maxAgeMs * (1 - random() * 0.1)));

// Every key shares a namespace hash slot. Versions and payload CAS happen in
// Lua, never in a read/then-write sequence that can resurrect a stale result.
const VERSION = `
redis.call('HSETNX', KEYS[1], 'epoch', ARGV[1])
local version = redis.call('HGET', KEYS[1], 'epoch')
local topics = cjson.decode(ARGV[2])
for _, topic in ipairs(topics) do
  version = version .. ':' .. (redis.call('HGET', KEYS[1], topic) or '0')
end
`;
export const REDIS_SCRIPTS = {
  read: VERSION + `
local saved = redis.call('HMGET', KEYS[2], 'version', 'value')
if saved[1] == version then
  local ttl = redis.call('PTTL', KEYS[2])
  if ttl > 0 then return {version, saved[2], ttl} end
end
return {version, false, 0}
`,
  invalidate: `
redis.call('HSETNX', KEYS[1], 'epoch', ARGV[1])
redis.call('HINCRBY', KEYS[1], '*', 1)
local topics = cjson.decode(ARGV[2])
if #topics == 0 then redis.call('HSET', KEYS[1], 'epoch', ARGV[1]) end
for _, topic in ipairs(topics) do redis.call('HINCRBY', KEYS[1], topic, 1) end
return 1
`,
  put: VERSION + `
if version ~= ARGV[3] or redis.call('GET', KEYS[3]) ~= ARGV[4] then return 0 end
local size, maxBytes, maxEntries = tonumber(ARGV[7]), tonumber(ARGV[8]), tonumber(ARGV[9])
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local function remove(key)
  redis.call('HINCRBY', KEYS[5], 'bytes', -tonumber(redis.call('HGET', KEYS[5], key) or '0'))
  redis.call('HDEL', KEYS[5], key)
  redis.call('ZREM', KEYS[4], key)
  redis.call('DEL', key)
end
for _, key in ipairs(redis.call('ZRANGEBYSCORE', KEYS[4], '-inf', now)) do remove(key) end
remove(KEYS[2])
while redis.call('ZCARD', KEYS[4]) >= maxEntries or tonumber(redis.call('HGET', KEYS[5], 'bytes') or '0') + size > maxBytes do
  local oldest = redis.call('ZRANGE', KEYS[4], 0, 0)[1]
  if not oldest then break end
  remove(oldest)
end
redis.call('HSET', KEYS[2], 'version', version, 'value', ARGV[5])
redis.call('PEXPIRE', KEYS[2], ARGV[6])
redis.call('ZADD', KEYS[4], now + tonumber(ARGV[6]), KEYS[2])
redis.call('HSET', KEYS[5], KEYS[2], size)
redis.call('HINCRBY', KEYS[5], 'bytes', size)
return 1
`,
  release: `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`,
};

// Injectable transport/clock make the distributed protocol testable without
// connecting tests to the production Redis or MongoDB databases.
export function createRedisReadCache({ transport, namespace, now = () => performance.now(), random = Math.random,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  maxEntries = 200, maxBytes = 64 * 1024 * 1024, maxEntryBytes = 4 * 1024 * 1024,
  lockMs = 10_000, waitMs = 1500, maxPending = 128, version = "v2", sourceLimits,
  onRecovery = () => {} } = {}) {
  const root = redisReadRoot(namespace, version), limiter = createReadLimiter(sourceLimits);
  const state = `${root}:versions`, index = `${root}:expiry`, sizes = `${root}:sizes`;
  const pending = new Map();
  const counters = { hits: 0, misses: 0, coalesced: 0, lockWaits: 0, bypasses: 0, failures: 0,
    writes: 0, rejectedWrites: 0, invalidations: 0, invalidPayloads: 0, recoveries: 0 };
  let generation = 0, barrier = Promise.resolve(), dirty = false, resetAll = false, closed = false, closing;
  const queuedTopics = new Set();
  const fields = topics => [...new Set(topics?.length ? topics : ["*"])].sort();
  const requireTransport = () => {
    if (transport.prepare?.() === false)
      throw Object.assign(new Error("Cache connection is not ready"), { code: "REDIS_NOT_READY" });
  };
  const evaluate = (script, keys, args) => {
    // Admission must hold for every protocol step, including publication and
    // lease release after a long MongoDB read outlives its original socket.
    requireTransport();
    return transport.eval(script, { keys, arguments: args.map(String) });
  };
  function flushInvalidations(recovering = false) {
    // Enqueue synchronously: a read starting after invalidation waits for it.
    barrier = barrier.then(async () => {
      if (closed || !dirty) return;
      // Retain the fence while disconnected without holding up committed
      // mutations or every subsequent read for a cold TLS connection attempt.
      if (!recovering && transport.prepare?.() === false) return;
      if (recovering) await transport.connect?.();
      const dependencies = resetAll ? [] : [...queuedTopics];
      dirty = false; resetAll = false; queuedTopics.clear();
      try {
        await evaluate(REDIS_SCRIPTS.invalidate, [state], [randomUUID(), JSON.stringify(dependencies)]);
      } catch (error) {
        // Keep the fence uncertain until acknowledged. A recovered connection
        // must not turn pre-mutation Redis values into apparently fresh hits.
        dirty = true;
        if (!dependencies.length) resetAll = true;
        else for (const topic of dependencies) queuedTopics.add(topic);
        throw error;
      }
      counters.invalidations++;
    }).catch(() => { counters.failures++; transport.reset?.(); });
    return barrier;
  }
  const unsubscribeReady = transport.onReady?.(() => {
    if (closed) return;
    generation++;
    counters.recoveries++;
    onRecovery();
    // Do not await from the readiness callback: this barrier may itself await
    // the shared connection flight that is currently notifying us.
    void flushInvalidations(true);
  });
  function invalidate(topics) {
    if (closed) return Promise.resolve();
    generation++;
    dirty = true;
    if (!topics) resetAll = true;
    else for (const topic of topics) queuedTopics.add(topic);
    return flushInvalidations();
  }
  async function execute(key, compute, { topics, maxAgeMs, isCurrent = () => true, validate = value => typeof value === "string" }) {
    let computed = false, sourceFailed = false, result;
    const source = async () => {
      computed = true;
      try { return (result = { value: await limiter.run(compute), source: "miss", expiresAt: Date.now() + maxAgeMs, generation: versionAtStart }); }
      catch (error) { sourceFailed = true; throw error; }
    };
    const versionAtStart = generation;
    // A shorter freshness policy must never reuse an older, longer-lived entry.
    const dataKey = `${root}:data:${digest(JSON.stringify([key, fields(topics), maxAgeMs]))}`, lockKey = `${dataKey}:lock`;
    const topicArg = JSON.stringify(fields(topics));
    let snapshotExpiresAt;
    const readSnapshot = async () => {
      const startedAt = Date.now();
      const snapshot = await evaluate(REDIS_SCRIPTS.read, [state, dataKey], [randomUUID(), topicArg]);
      snapshotExpiresAt = startedAt + Number(snapshot[2]);
      return snapshot;
    };
    let token;
    try {
      if (transport.prepare?.() === false) { counters.bypasses++; return await source(); }
      await barrier;
      if (dirty) {
        await flushInvalidations();
        if (dirty) { counters.bypasses++; return source(); }
      }
      const deadline = now() + waitMs;
      let snapshot;
      for (;;) {
        if (!isCurrent() || generation !== versionAtStart) { counters.bypasses++; return source(); }
        snapshot = await readSnapshot();
        if (!isCurrent() || generation !== versionAtStart) { counters.bypasses++; return source(); }
        if (snapshot[1] !== null && snapshot[1] !== false && Number(snapshot[2]) > 0 && validate(snapshot[1])) {
          counters.hits++;
          return { value: snapshot[1], source: "redis", ttlMs: Number(snapshot[2]), expiresAt: snapshotExpiresAt, generation: versionAtStart };
        }
        if (snapshot[1] !== null && snapshot[1] !== false && !validate(snapshot[1])) counters.invalidPayloads++;
        token = randomUUID();
        requireTransport();
        if (await transport.set(lockKey, token, { NX: true, PX: lockMs })) break;
        token = undefined;
        counters.lockWaits++;
        if (now() >= deadline) { counters.bypasses++; return source(); }
        await sleep(40 + Math.floor(random() * 40));
      }
      // Close the read/lock race: the previous owner may have published just
      // before our SET NX. Re-read under our lease before hitting MongoDB.
      snapshot = await readSnapshot();
      if (!isCurrent() || generation !== versionAtStart) { counters.bypasses++; return source(); }
      if (snapshot[1] !== null && snapshot[1] !== false && Number(snapshot[2]) > 0 && validate(snapshot[1])) {
        counters.hits++; return { value: snapshot[1], source: "redis", ttlMs: Number(snapshot[2]), expiresAt: snapshotExpiresAt, generation: versionAtStart };
      }
      counters.misses++;
      await source();
      const size = typeof result.value === "string" ? Buffer.byteLength(result.value) : Infinity;
      if (size <= Math.min(maxEntryBytes, maxBytes) && validate(result.value) && generation === versionAtStart && isCurrent()) {
        await barrier;
        if (dirty || generation !== versionAtStart || !isCurrent()) {
          counters.rejectedWrites++; result.shareable = false; return result;
        }
        const ttl = jitteredTtl(maxAgeMs, random);
        const publicationStartedAt = Date.now();
        const stored = await evaluate(REDIS_SCRIPTS.put, [state, dataKey, lockKey, index, sizes],
          [randomUUID(), topicArg, snapshot[0], token, result.value, ttl, size, maxBytes, maxEntries]);
        if (stored) { counters.writes++; result.ttlMs = ttl; result.expiresAt = Math.min(result.expiresAt, publicationStartedAt + ttl); }
        else { counters.rejectedWrites++; result.shareable = false; }
      } else counters.rejectedWrites++;
      return result;
    } catch (error) {
      // A failed MongoDB/controller computation is never retried as a cache
      // failure. Only transport failures fall back, once, to the source.
      if (sourceFailed) throw error;
      counters.failures++; transport.reset?.();
      if (computed) result.shareable = false;
      return computed ? result : source();
    } finally {
      if (token) {
        try { await evaluate(REDIS_SCRIPTS.release, [lockKey], [token]); }
        catch { counters.failures++; transport.reset?.(); }
      }
    }
  }
  return {
    invalidate,
    getGeneration: () => generation,
    async readThrough(key, compute, policy) {
      if (closed) throw Object.assign(new Error("Report cache is shutting down. Please retry shortly."), { statusCode: 503, code: "READ_CACHE_CLOSED" });
      const flightGeneration = generation;
      if (!(policy.maxAgeMs > 0) || policy.isCurrent?.() === false) return { value: await limiter.run(compute), source: "bypass", generation: flightGeneration };
      const flightKey = JSON.stringify([key, flightGeneration, fields(policy.topics), policy.maxAgeMs]);
      if (pending.has(flightKey)) {
        counters.coalesced++;
        const task = pending.get(flightKey), result = await task;
        if (generation !== flightGeneration || policy.isCurrent?.() === false || result.shareable === false) {
          if (pending.get(flightKey) === task) pending.delete(flightKey);
          return this.readThrough(key, compute, policy);
        }
        return result;
      }
      if (pending.size >= maxPending) { counters.bypasses++; return { value: await limiter.run(compute), source: "bypass", generation: flightGeneration }; }
      const task = execute(key, compute, policy);
      pending.set(flightKey, task);
      try {
        const result = await task;
        if (generation !== flightGeneration || policy.isCurrent?.() === false) result.shareable = false;
        return result;
      } finally { if (pending.get(flightKey) === task) pending.delete(flightKey); }
    },
    stats: () => ({ ...counters, generation, invalidationPending: dirty, pending: pending.size, maxEntries, maxBytes, maxEntryBytes,
      source: limiter.stats(), connection: transport.health?.() }),
    close() {
      if (closing) return closing;
      closed = true; generation++; limiter.close();
      unsubscribeReady?.();
      closing = (async () => {
        await barrier;
        // Refuse queued/new work, let active reads settle and release leases,
        // then close their shared transport. The server owns the stop deadline.
        // Wait for completion without retaining already completed payloads in
        // an allSettled results array until the slowest read finishes.
        await Promise.all([...pending.values()].map(task => task.then(() => {}, () => {})));
        await limiter.whenIdle();
        pending.clear(); queuedTopics.clear();
        await transport.close?.();
      })();
      return closing;
    },
  };
}

let singleton, shuttingDown = false;
const recoveryListeners = new Set();
export function onRedisRecovery(listener) { recoveryListeners.add(listener); return () => recoveryListeners.delete(listener); }
export const isRedisCacheConfigured = () => { const config = redisConfig(); return config.enabled && config.validUrl; };
export function getRedisReadCache() {
  if (shuttingDown || !isRedisCacheConfigured()) return null;
  if (!singleton) {
    const config = redisConfig(), stateKey = `${redisReadRoot(config.namespace, config.version)}:versions`;
    singleton = createRedisReadCache({ transport: createRedisTransport(config, stateKey), namespace: config.namespace, version: config.version,
      sourceLimits: config, onRecovery: () => {
        for (const listener of recoveryListeners) listener();
        redisDiagnostics.lifecycle("enabled");
      } });
  }
  return singleton;
}
export function getRedisCacheHealth() {
  const config = redisConfig();
  return { enabled: config.enabled, configured: config.validUrl, version: config.version,
    ...(singleton?.stats().connection || { status: shuttingDown ? "closed" : !config.enabled ? "disabled" : config.validUrl ? "idle" : "misconfigured" }) };
}
export async function closeRedisReadCache() { shuttingDown = true; await singleton?.close(); singleton = undefined; }
