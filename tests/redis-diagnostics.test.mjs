import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { redisConfig } from "../src/config/redis.js";
import { createRedisDiagnostics, redisFailureReason } from "../src/services/redisDiagnostics.js";
import { createRedisTransport } from "../src/services/redis.service.js";
import { createRedisReadCache, REDIS_SCRIPTS } from "../src/realtime/redisReadCache.js";

// Fixture values only. No dotenv, provider connection or application DB access.
const privateUrl = "rediss://fixture-user:fixture-password@private-fixture-host:6379";
const config = redisConfig({ REDIS_ENABLED: "true", REDIS_URL: privateUrl });
function capture() {
  const info = [], warnings = [];
  let clock = 1000;
  const diagnostics = createRedisDiagnostics({ now: () => clock,
    info: (...args) => info.push(args), warn: (...args) => warnings.push(args) });
  return { diagnostics, info, warnings, advance: ms => { clock += ms; } };
}

test("configuration diagnostics select safe flags/deadlines and never spread secret configuration", () => {
  const ctx = capture();
  ctx.diagnostics.configuration({ ...config, namespace: "private-namespace", token: "private-token", password: "private-password" });
  assert.deepEqual(ctx.info, [["[redis] Configuration loaded", {
    enabled: true, configured: true, tls: true, connectTimeoutMs: 10000, commandTimeoutMs: 200,
  }]]);
  assert.deepEqual(ctx.warnings, []);
  const output = JSON.stringify(ctx.info);
  for (const secret of [privateUrl, "fixture-user", "fixture-password", "private-fixture-host", "private-namespace", "private-token", "private-password"])
    assert.equal(output.includes(secret), false);
});

test("intentional disablement, missing configuration and invalid configuration have distinct startup logs", () => {
  const disabled = capture(); disabled.diagnostics.configuration(redisConfig({}));
  assert.equal(disabled.info[1][0], "[cache] Redis distributed cache disabled"); assert.equal(disabled.warnings.length, 0);
  for (const [url, reason, label] of [[undefined, "missing_configuration", "Missing configuration"],
    ["   ", "missing_configuration", "Missing configuration"], ["https://fixture-secret.invalid", "invalid_configuration", "Invalid configuration"]]) {
    const ctx = capture(); ctx.diagnostics.configuration(redisConfig({ REDIS_ENABLED: "true", REDIS_URL: url }));
    assert.equal(ctx.info[0][1].configured, false);
    assert.ok(ctx.warnings[0][0].includes(label)); assert.deepEqual(ctx.warnings[0][1], { reason });
    assert.equal(JSON.stringify(ctx.warnings).includes("fixture-secret"), false);
    assert.equal(ctx.info.some(([message]) => message === "[cache] Redis distributed cache enabled"), false);
  }
});

test("actual Redis errors classify DNS, TLS, auth, ACL, readiness and timeout separately", () => {
  for (const [error, expected] of [
    [{ code: "ERR_MODULE_NOT_FOUND", message: privateUrl }, "client_dependency"],
    [{ code: "MODULE_NOT_FOUND", message: privateUrl }, "client_dependency"],
    [{ code: "ENOTFOUND" }, "dns"], [{ code: "EAI_AGAIN" }, "dns"], [{ code: "ECONNREFUSED" }, "network"],
    [{ code: "ERR_TLS_CERT_ALTNAME_INVALID" }, "tls"], [{ code: "SELF_SIGNED_CERT_IN_CHAIN" }, "tls"],
    [{ code: "ERR_SSL_WRONG_VERSION_NUMBER" }, "tls"], [{ message: "WRONGPASS private-password" }, "authentication"],
    [{ code: "NOAUTH" }, "authentication"], [{ message: "NOPERM private-key" }, "permission"],
    [{ code: "REDIS_NOT_READY" }, "not_ready"], [{ name: "ClientOfflineError" }, "not_ready"],
    [{ code: "REDIS_CIRCUIT_OPEN" }, "circuit_open"], [{ name: "ConnectionTimeoutError" }, "timeout"],
    [{ name: "SocketTimeoutError" }, "timeout"], [{ message: "unclassified private-password" }, "unknown"],
  ]) assert.equal(redisFailureReason(error), expected);
});

test("timeout messages identify connection, warm command and recovery epoch budgets", () => {
  for (const [phase, label] of [["connect", "Connection timeout"], ["command", "Command timeout"],
    ["recovery_epoch", "Recovery epoch command timeout"], ["socket", "Socket timeout"]]) {
    const ctx = capture(); ctx.diagnostics.failure({ phase, reason: "timeout", operation: "eval", timeoutMs: 200, elapsedMs: 201, retryInMs: 5000 });
    assert.equal(ctx.warnings[0][0], `[redis] ${label}; using cache fallback`);
    assert.deepEqual(ctx.warnings[0][1], { phase, reason: "timeout", operation: "eval", timeoutMs: 200, elapsedMs: 201 });
    assert.deepEqual(ctx.warnings[1], ["[redis] Circuit breaker open", { retryInMs: 5000 }]);
  }
});

test("failure diagnostics retain known classifications while dropping all provider text and arbitrary metadata", () => {
  for (const [reason, label] of [["authentication", "Authentication failure"], ["tls", "TLS failure"],
    ["dns", "DNS resolution failure"], ["not_ready", "Redis not ready"], ["permission", "Redis command permission failure"]]) {
    const ctx = capture(); ctx.diagnostics.failure({ phase: "connect", reason,
      message: privateUrl, stack: "private-stack", key: "private-key", token: "private-token", code: "private-code",
      operation: "private-operation", timeoutMs: privateUrl, elapsedMs: NaN, retryInMs: 5000 });
    assert.equal(ctx.warnings[0][0], `[redis] ${label}; using cache fallback`);
    assert.deepEqual(ctx.warnings[0][1], { phase: "connect", reason });
    const output = JSON.stringify(ctx.warnings);
    for (const text of [privateUrl, "private-stack", "private-key", "private-token", "private-code", "private-operation"])
      assert.equal(output.includes(text), false);
  }
  const ctx = capture(); ctx.diagnostics.failure({ phase: privateUrl, reason: privateUrl, operation: privateUrl,
    timeoutMs: -1, elapsedMs: Infinity, retryInMs: "private-retry" });
  assert.deepEqual(ctx.warnings[0], ["[redis] Unclassified Redis failure; using cache fallback", { phase: "unknown", reason: "unknown" }]);
  assert.deepEqual(ctx.warnings[1], ["[redis] Circuit breaker open", {}]);
});

test("fixed lifecycle events have a bounded per-event rate without per-request log volume", () => {
  const ctx = capture();
  for (let i = 0; i < 1000; i++) {
    for (const event of ["connecting", "ready", "enabled", "miss", privateUrl, "toString"]) ctx.diagnostics.lifecycle(event);
  }
  assert.deepEqual(ctx.info.map(([message]) => message), ["[redis] Connecting...", "[redis] Connection ready", "[cache] Redis distributed cache enabled"]);
  ctx.advance(59_999); ctx.diagnostics.lifecycle("ready"); assert.equal(ctx.info.length, 3);
  ctx.advance(1); ctx.diagnostics.lifecycle("ready"); assert.equal(ctx.info.length, 4);
  assert.equal(ctx.warnings.length, 0);
});

test("diagnostic sink failures never escape into application cache control flow", () => {
  const fail = () => { throw new Error("fixture sink unavailable"); };
  const diagnostics = createRedisDiagnostics({ info: fail, warn: fail });
  assert.doesNotThrow(() => {
    diagnostics.configuration(config); diagnostics.lifecycle("connecting"); diagnostics.lifecycle("ready");
    diagnostics.failure({ phase: "command", reason: "timeout", retryInMs: 5000 });
  });
});

test("a normal miss/hit is silent; a real classified outage logs once while repeated source fallbacks stay silent", async t => {
  const ctx = capture(), clients = [];
  let payload, unavailable = false;
  class Client extends EventEmitter {
    isOpen = false; isReady = false;
    async connect() { this.isOpen = true; this.isReady = true; this.emit("ready"); }
    withCommandOptions() { return this; }
    async hSet() { payload = undefined; }
    async set() { return "OK"; }
    async eval(script, options) {
      if (unavailable) throw Object.assign(new Error(`getaddrinfo ${privateUrl}`), { code: "ENOTFOUND" });
      if (script === REDIS_SCRIPTS.read) return ["epoch", payload ?? null, payload ? 1000 : 0];
      if (script === REDIS_SCRIPTS.put) payload = options.arguments[4];
      return 1;
    }
    async close() { this.destroy(); }
    destroy() { this.isOpen = false; this.isReady = false; }
  }
  const transport = createRedisTransport(config, "private-state-key", { warn: failure => ctx.diagnostics.failure(failure),
    info: event => ctx.diagnostics.lifecycle(event), loadClient: async () => ({ createClient: () => {
      const client = new Client(); clients.push(client); return client;
    } }) });
  const cache = createRedisReadCache({ transport, namespace: "private-namespace", onRecovery: () => ctx.diagnostics.lifecycle("enabled") });
  t.after(() => cache.close());
  await transport.connect();
  const policy = { maxAgeMs: 1000, topics: ["payments"] };
  assert.equal((await cache.readThrough("private-tenant-session", async () => "successful source", policy)).source, "miss");
  assert.equal((await cache.readThrough("private-tenant-session", () => assert.fail("must hit"), policy)).source, "redis");
  assert.equal(ctx.warnings.length, 0);
  assert.equal(cache.stats().misses, 1); assert.equal(cache.stats().hits, 1);
  assert.deepEqual(ctx.info.map(([message]) => message), ["[redis] Connecting...", "[redis] Connection ready", "[cache] Redis distributed cache enabled"]);
  unavailable = true;
  const result = await cache.readThrough("private-tenant-session", async () => "authoritative fallback", policy);
  assert.equal(result.value, "authoritative fallback"); assert.equal(result.source, "miss");
  assert.equal(transport.health().lastFailure.reason, "dns");
  assert.equal(cache.stats().misses, 1, "a failed Redis read must not count as a healthy cache miss");
  assert.equal(cache.stats().failures, 1);
  assert.equal(ctx.warnings[0][0], "[redis] DNS resolution failure; using cache fallback");
  assert.equal(ctx.warnings[1][0], "[redis] Circuit breaker open");
  for (let i = 0; i < 100; i++) {
    await cache.readThrough("private-tenant-session", async () => "source during cooldown", policy);
    await assert.rejects(transport.eval("ignored", {}), { code: "REDIS_CIRCUIT_OPEN" });
  }
  assert.equal(ctx.warnings.length, 2); assert.equal(ctx.info.length, 3); assert.equal(clients.length, 1);
  const output = JSON.stringify([ctx.info, ctx.warnings, transport.health()]);
  for (const secret of [privateUrl, "private-state-key", "private-namespace", "private-tenant-session", "fixture-password", "private-fixture-host"])
    assert.equal(output.includes(secret), false);
});
