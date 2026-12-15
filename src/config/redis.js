import { createHash } from "node:crypto";

const integer = (value, fallback, min, max) => {
  const number = Number(value);
  return value !== undefined && value !== "" && Number.isInteger(number) && number >= min && number <= max ? number : fallback;
};

// Only backend configuration. Never return this object from an HTTP endpoint:
// the URL can contain an ACL username and password.
export function redisConfig(env = process.env) {
  let validUrl = false;
  try { const url = new URL(env.REDIS_URL); validUrl = ["redis:", "rediss:"].includes(url.protocol) && Boolean(url.hostname); } catch { /* disabled/misconfigured */ }
  const version = /^[a-zA-Z0-9_-]{1,32}$/.test(env.REDIS_CACHE_VERSION || "v2") ? env.REDIS_CACHE_VERSION || "v2" : "v2";
  const fingerprint = createHash("sha256").update(env.MONGO_URI || "unconfigured").digest("hex");
  const reconnectMinMs = integer(env.REDIS_RECONNECT_MIN_MS, 5000, 100, 60_000);
  return {
    enabled: env.REDIS_ENABLED === "true" && env.DASHBOARD_CACHE !== "off",
    validUrl, url: env.REDIS_URL, version,
    namespace: `${env.REDIS_CACHE_NAMESPACE || "dashboard"}:${env.NODE_ENV || "development"}:${fingerprint}`,
    // Full TCP/TLS/auth/client handshake, not a warm-command latency budget.
    // Allow cold DNS/TCP/TLS/auth startup headroom; warm commands stay independent.
    connectTimeoutMs: integer(env.REDIS_CONNECT_TIMEOUT_MS, 10_000, 50, 30_000),
    commandTimeoutMs: integer(env.REDIS_COMMAND_TIMEOUT_MS, 200, 25, 2000),
    reconnectMinMs, reconnectMaxMs: Math.max(reconnectMinMs, integer(env.REDIS_RECONNECT_MAX_MS, 60_000, 100, 300_000)),
    maxConcurrent: integer(env.REDIS_SOURCE_CONCURRENCY, 8, 1, 64),
    maxQueued: integer(env.REDIS_SOURCE_QUEUE_LIMIT, 64, 0, 256),
    queueTimeoutMs: integer(env.REDIS_SOURCE_QUEUE_TIMEOUT_MS, 2000, 50, 30_000),
  };
}

export const redisReadRoot = (namespace, version = "v2") =>
  `sawari:read:${version}:{${createHash("sha256").update(namespace).digest("hex")}}`;
