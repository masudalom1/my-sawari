// Opt-in diagnostic: no Express/MongoDB imports and no application cache keys.
// Temporary keys use a random namespace, expiry and exact-key cleanup.
import { config as loadEnv } from "dotenv";
import { randomUUID } from "node:crypto";
import { createClient } from "redis";
import { redisConfig, redisReadRoot } from "../src/config/redis.js";
import { createRedisTransport } from "../src/services/redis.service.js";
import { createRedisReadCache } from "../src/realtime/redisReadCache.js";

loadEnv({ quiet: true });
const args = process.argv.slice(2);
const options = new Map();
for (const arg of args) {
  const match = /^--(connect-timeout-ms|command-timeout-ms|warm-samples)=(\d+)$/.exec(arg);
  if (!match || options.has(match[1])) {
    console.error("Usage: node scripts/diagnose-redis.mjs [--connect-timeout-ms=50..30000] [--command-timeout-ms=25..2000] [--warm-samples=1..30]");
    process.exit(2);
  }
  options.set(match[1], Number(match[2]));
}
const env = { ...process.env };
if (options.has("connect-timeout-ms")) {
  const value = options.get("connect-timeout-ms");
  if (value < 50 || value > 30_000) {
    console.error("Connection override must be between 50 and 30000ms.");
    process.exit(2);
  }
  env.REDIS_CONNECT_TIMEOUT_MS = String(value);
}
if (options.has("command-timeout-ms")) {
  const value = options.get("command-timeout-ms");
  if (value < 25 || value > 2000) {
    console.error("Command override must be between 25 and 2000ms."); process.exit(2);
  }
  env.REDIS_COMMAND_TIMEOUT_MS = String(value);
}
const warmSamples = options.get("warm-samples") ?? 0;
if (options.has("warm-samples") && (warmSamples < 1 || warmSamples > 30)) {
  console.error("Warm samples must be between 1 and 30.");
  process.exit(2);
}
const config = redisConfig(env);
const report = {
  enabled: config.enabled, configured: config.validUrl,
  tls: config.validUrl && new URL(config.url).protocol === "rediss:",
  connectTimeoutMs: config.connectTimeoutMs, commandTimeoutMs: config.commandTimeoutMs,
  passed: false, cleanup: "not_needed",
};
if (!config.enabled || !config.validUrl) {
  console.log(JSON.stringify({ ...report, failure: "disabled_or_misconfigured" }, null, 2));
  process.exit(1);
}

const namespace = `connection-diagnostic:${randomUUID()}`;
const root = redisReadRoot(namespace, config.version);
const state = `${root}:versions`, index = `${root}:expiry`, sizes = `${root}:sizes`;
const touched = new Set([state, index, sizes]);
const raw = createClient({ url: config.url, disableOfflineQueue: true,
  socket: { reconnectStrategy: false, connectTimeout: config.connectTimeoutMs } });
raw.on("error", () => {}); // Never print provider errors, which may contain secrets.
let cache, transport;
const commandMs = [];
const track = keys => {
  for (const key of keys) {
    if (!key.startsWith(`${root}:`)) throw new Error("Diagnostic namespace violation");
    touched.add(key);
  }
};
async function bounded(task, ms) {
  let timer;
  try {
    return await Promise.race([Promise.resolve().then(task), new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (raw.isOpen) raw.destroy();
        reject(new Error("Diagnostic deadline exceeded"));
      }, ms);
    })]);
  } finally { clearTimeout(timer); }
}
const rawCommand = (name, ...values) => bounded(() => raw
  .withCommandOptions({ abortSignal: AbortSignal.timeout(1000) })[name](...values), 1000);
const timed = async task => {
  const start = performance.now();
  try { return await task(); } finally { commandMs.push(Math.round(performance.now() - start)); }
};
try {
  const start = performance.now();
  await bounded(() => raw.connect(), config.connectTimeoutMs);
  report.baselineConnectMs = Math.round(performance.now() - start);
  report.ping = await rawCommand("ping") === "PONG";
  // Precreate metadata with TTL. HSET/ZADD in the real protocol retain that TTL.
  // The placeholder is an owned key name; the protocol cannot delete other keys.
  await rawCommand("eval", `
    redis.call('HSET', KEYS[1], 'diagnostic', '1')
    redis.call('PEXPIRE', KEYS[1], 60000)
    redis.call('ZADD', KEYS[2], ARGV[1], ARGV[2])
    redis.call('PEXPIRE', KEYS[2], 60000)
    redis.call('HSET', KEYS[3], 'bytes', '0')
    redis.call('PEXPIRE', KEYS[3], 60000)
    return 1`, { keys: [state, index, sizes], arguments: [String(Date.now() + 60_000), `${root}:placeholder`] });

  transport = createRedisTransport(config, state, { warn: () => {}, info: () => {} });
  cache = createRedisReadCache({ namespace, version: config.version, sourceLimits: config,
    transport: {
      eval(script, options) { track(options.keys); return timed(() => transport.eval(script, options)); },
      set(key, ...values) { track([key]); return timed(() => transport.set(key, ...values)); },
      prepare: () => transport.prepare(), connect: () => transport.connect(),
      onReady: listener => transport.onReady(listener),
      health: () => transport.health(), close: () => transport.close(),
    },
  });
  // Production cache reads fall back during cold initialization. This explicit
  // diagnostic waits separately before verifying the healthy Lua protocol.
  const initializationStartedAt = performance.now();
  await transport.connect();
  report.cacheInitializationMs = Math.round(performance.now() - initializationStartedAt);
  let computations = 0;
  const compute = async () => JSON.stringify({ diagnostic: ++computations });
  const policy = { topics: ["diagnostic"], maxAgeMs: warmSamples ? 30_000 : 5000 };
  const first = await cache.readThrough("probe", compute, policy);
  const second = await cache.readThrough("probe", compute, policy);
  if (warmSamples) {
    const hitMs = [];
    for (let i = 0; i < warmSamples; i++) {
      const start = performance.now();
      const warm = await cache.readThrough("probe", compute, policy);
      if (warm.source === "redis") hitMs.push(Math.round(performance.now() - start));
    }
    hitMs.sort((a, b) => a - b);
    const percentile = fraction => hitMs.length ? hitMs[Math.ceil(hitMs.length * fraction) - 1] : null;
    report.warmReads = { attempts: warmSamples, redisHits: hitMs.length,
      sourceFallbacks: warmSamples - hitMs.length,
      hitLatencyMs: { n: hitMs.length, min: hitMs[0] ?? null, p50: percentile(0.5),
        p95: percentile(0.95), max: hitMs.at(-1) ?? null } };
  }
  await cache.invalidate(["diagnostic"]);
  const third = await cache.readThrough("probe", compute, policy);
  report.protocol = {
    initial: first.source, repeat: second.source, afterInvalidation: third.source,
    computations, writes: cache.stats().writes, failures: cache.stats().failures,
  };
  report.transport = transport.health();
  // Initialization is reported separately from warm cache commands.
  report.transportOperationMs = commandMs;
  report.passed = report.ping && first.source === "miss" && second.source === "redis" &&
    third.source === "miss" && computations === 2 && cache.stats().writes === 2 &&
    cache.stats().failures === 0 && (!warmSamples || report.warmReads.redisHits === warmSamples);
} catch {
  report.failure = "diagnostic_operation_failed";
  if (transport) report.transport = transport.health();
} finally {
  await cache?.close();
  if (raw.isReady) {
    try {
      // Only this run's explicitly tracked random-namespace keys. Never scan/flush.
      await rawCommand("unlink", [...touched]);
      report.cleanup = "complete";
    } catch { report.cleanup = "failed_temporary_keys_expire"; }
  } else if (report.baselineConnectMs !== undefined) {
    report.cleanup = "unavailable_temporary_keys_expire";
  }
  if (raw.isOpen) raw.destroy();
}
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.passed && report.cleanup === "complete" ? 0 : 1;
