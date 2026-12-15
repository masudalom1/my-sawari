// Opt-in HTTP integration validation. Real app/auth/RBAC/controllers, disposable
// MongoDB, and the configured Redis service in one random expiring namespace.
// Test-only interception observes real clients and disconnects only our socket.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { mock } from "node:test";
import { parse } from "dotenv";
import { redisConfig, redisReadRoot } from "../src/config/redis.js";
import { redisFailureReason } from "../src/services/redisDiagnostics.js";
import { startTestApp, client, createUserAndLogin } from "../tests/helpers/harness.mjs";

let fileEnv = {};
try { fileEnv = parse(readFileSync(new URL("../.env", import.meta.url))); }
catch (error) { if (error.code !== "ENOENT") throw new Error("Cannot read local validation configuration"); }
const configured = redisConfig({ ...fileEnv, ...process.env });
fileEnv = undefined;
const report = { passed: false, scope: "isolated_application_http", configured: configured.validUrl,
  enabled: configured.enabled, tls: configured.validUrl && new URL(configured.url).protocol === "rediss:",
  connectTimeoutMs: configured.connectTimeoutMs, commandTimeoutMs: configured.commandTimeoutMs,
  checks: {}, cleanup: "not_started" };
let stage = "configuration", ctx, live, cache, transportMock, raw, root, offline = false, allowMemory = false;
const clients = [], touched = new Set();
const commandSamples = [];
const observedCommand = async task => {
  const start = performance.now();
  const value = await task();
  if (commandSamples.length < 200) commandSamples.push(Math.round(performance.now() - start));
  return value;
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (test, ms = 15000) => {
  const end = performance.now() + ms;
  while (!test()) {
    if (performance.now() >= end) throw new Error("Validation condition deadline exceeded");
    await sleep(50);
  }
};
async function rawOperation(task, ms = 2000) {
  let timer;
  try { return await Promise.race([Promise.resolve().then(task), new Promise((_, reject) => {
    timer = setTimeout(() => { try { raw.destroy(); } catch {} reject(new Error("Validation cleanup deadline")); }, ms);
  })]); } finally { clearTimeout(timer); }
}
const track = keys => {
  for (const key of keys) {
    assert.ok(root && key.startsWith(`${root}:`), "Validation namespace boundary");
    touched.add(key);
  }
};
const stableFreshResponse = body => {
  if (!Object.hasOwn(body, "generatedAt")) return body;
  const copy = structuredClone(body);
  assert.ok(Number.isFinite(Date.parse(body.generatedAt)));
  // These existing range ends use the same captured `now` as generatedAt.
  // Verify that contract, then compare every other field between fresh reads.
  for (const key of ["today", "last7Days"]) {
    assert.equal(body.summary[key].to, body.generatedAt);
    delete copy.summary[key].to;
  }
  delete copy.generatedAt;
  return copy;
};
try {
  assert.equal(configured.enabled, true, "Enable the existing Redis feature before validation");
  assert.equal(configured.validUrl, true, "Valid existing Redis configuration required");
  assert.ok(process.execArgv.includes("--experimental-test-module-mocks"), "Test-only module interception flag required");
  stage = "client_instrumentation";
  const realRedis = await import("redis");
  // Original module references remain real; no cache result is mocked. Only
  // connection attempts can be faulted, and all command keys are inventoried.
  const observedCreateClient = options => {
      const real = realRedis.createClient(options);
      const facade = {
        get isOpen() { return real.isOpen; }, get isReady() { return real.isReady; },
        on(event, listener) { real.on(event, listener); return facade; },
        async connect() {
          if (offline) throw Object.assign(new Error("Injected validator-only outage"), { code: "ECONNREFUSED" });
          return real.connect();
        },
        withCommandOptions(commandOptions) {
          const commands = real.withCommandOptions(commandOptions);
          return {
            hSet(key, ...args) { track([key]); return observedCommand(() => commands.hSet(key, ...args)); },
            eval(script, args) { track(args.keys); return observedCommand(() => commands.eval(script, args)); },
            set(key, ...args) { track([key]); return observedCommand(() => commands.set(key, ...args)); },
          };
        },
        close: () => real.close(), destroy: () => real.destroy(),
      };
      clients.push(facade);
      return facade;
  };
  // cache:false is necessary for this installed Node/CJS combination: a cached
  // mock can retain the old namespace or expose undefined named exports.
  transportMock = mock.module("redis", { cache: false, exports: {
    default: { createClient: observedCreateClient }, createClient: observedCreateClient,
  } });
  assert.equal((await import("redis")).createClient, observedCreateClient, "Validation hook must be active before app startup");

  stage = "isolated_app_startup";
  ctx = await startTestApp({ REDIS_ENABLED: "true", REDIS_URL: configured.url,
    REDIS_CACHE_NAMESPACE: `http-validation-${randomUUID()}`, REDIS_CACHE_VERSION: configured.version,
    REDIS_CONNECT_TIMEOUT_MS: String(configured.connectTimeoutMs), REDIS_COMMAND_TIMEOUT_MS: String(configured.commandTimeoutMs),
    REDIS_RECONNECT_MIN_MS: String(configured.reconnectMinMs), REDIS_RECONNECT_MAX_MS: String(configured.reconnectMaxMs),
    DASHBOARD_CACHE: "on" }, { monitorCommands: true });
  const effective = redisConfig();
  assert.equal(ctx.mongoose.connection.host, "127.0.0.1");
  root = redisReadRoot(effective.namespace, effective.version);
  const state = `${root}:versions`, index = `${root}:expiry`, sizes = `${root}:sizes`;
  track([state, index, sizes]);
  raw = realRedis.createClient({ url: configured.url, disableOfflineQueue: true,
    socket: { reconnectStrategy: false, connectTimeout: configured.connectTimeoutMs } });
  raw.on("error", () => {}); // Do not print provider messages or credentials.
  stage = "temporary_namespace_setup";
  await rawOperation(() => raw.connect(), configured.connectTimeoutMs);
  // Existing protocol retains these TTLs. Exact-key cleanup follows shutdown.
  await rawOperation(() => raw.eval(`
    redis.call('HSET', KEYS[1], 'validation', '1')
    redis.call('ZADD', KEYS[2], ARGV[1], ARGV[2])
    redis.call('HSET', KEYS[3], 'bytes', '0')
    for _, key in ipairs(KEYS) do redis.call('PEXPIRE', key, 300000) end
    return 1`, { keys: [state, index, sizes], arguments: [String(Date.now() + 300000), `${root}:placeholder`] }));

  const cacheModule = await import("../src/realtime/redisReadCache.js");
  live = await import("../src/realtime/changeFeed.js");
  cache = cacheModule.getRedisReadCache();
  const originalReadThrough = cache.readThrough.bind(cache);
  // Force Redis HTTP hits to be observable rather than hidden by L3. This
  // process-only wrapper disables promotion; it never alters payloads/policies,
  // controller computation, authentication, permissions or Redis retention.
  cache.readThrough = async (...args) => {
    const result = await originalReadThrough(...args);
    return allowMemory ? result : { ...result, shareable: false };
  };
  const { redisDiagnostics } = await import("../src/services/redisDiagnostics.js");
  redisDiagnostics.configuration(effective);
  let dataReads = 0;
  ctx.mongoose.connection.getClient().on("commandStarted", event => {
    const collection = event.command.find || event.command.aggregate || event.command.count;
    if (["vehicles", "bookings", "handovers", "paymenthistories"].includes(collection)) dataReads++;
  });

  stage = "fixture_login";
  const a = await createUserAndLogin(ctx.base, { role: "FINANCE_EXECUTIVE", businessName: "Redis validation A" });
  const b = await createUserAndLogin(ctx.base, { role: "FINANCE_EXECUTIVE", businessName: "Redis validation B" });
  const denied = await createUserAndLogin(ctx.base, { role: "FINANCE_EXECUTIVE", businessName: "Redis validation denied" });
  const oid = id => new ctx.mongoose.Types.ObjectId(id);
  const { default: RolePermission } = await import("../src/models/rolePermission.model.js");
  for (const [account, allowed] of [[a, true], [b, true], [denied, false]]) {
    await RolePermission.collection.updateOne({ role: "FINANCE_EXECUTIVE", businessName: account.user.businessName },
      { $set: { permissions: { "page.dashboard.view": allowed, "page.revenue.view": allowed }, updatedBy: oid(a.user.id) } }, { upsert: true });
  }
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");
  const { default: Booking } = await import("../src/models/booking.model.js");
  const { default: PaymentHistory } = await import("../src/models/paymentHistory.model.js");
  const vehicleA = new ctx.mongoose.Types.ObjectId(), vehicleB = new ctx.mongoose.Types.ObjectId(), bookingId = new ctx.mongoose.Types.ObjectId();
  await Vehicle.collection.insertMany([[vehicleA, a], [vehicleB, b]].map(([_id, owner]) => ({
    _id, company: oid(owner.user.id), vehicleName: "Validation vehicle", category: "car", status: "available", isDeleted: false,
  })));
  const now = Date.now(), from = new Date(now - 86400000), to = new Date(now + 86400000);
  await Booking.collection.insertOne({ _id: bookingId, company: oid(a.user.id), createdBy: oid(a.user.id), vehicleId: vehicleA,
    isDeleted: false, status: "confirmed", fromDate: from, toDate: to, pickupTime: "00:00", dropTime: "23:59", totalDays: 2,
    customerName: "Validation fixture", mobileNumber: "9000000001", payment: {}, createdAt: new Date() });
  const month = new Date(now + 330 * 60000).toISOString().slice(0, 7);
  await PaymentHistory.collection.insertMany([[a, 111], [b, 222]].map(([owner, amount]) => ({
    _id: new ctx.mongoose.Types.ObjectId(), company: oid(owner.user.id), createdBy: oid(owner.user.id), type: "booking",
    bookingMonth: month, amount, paymentMethod: "cash", createdAt: new Date(), booking: { bookingAmount: amount },
  })));
  live.startRealtime(ctx.server);
  stage = "application_connection_ready";
  await until(() => live.isChangeStreamActive());
  await until(() => cache.stats().connection.status === "ready", configured.connectTimeoutMs + 5000);
  await until(() => !cache.stats().invalidationPending && cache.stats().pending === 0);
  await sleep(500); // Drain fixture writes before observing retained snapshots.
  assert.ok(clients.some(connection => connection.isOpen && connection.isReady));
  report.checks.connectionReady = true;
  const apiA = client(ctx.base, a.token), apiB = client(ctx.base, b.token), apiDenied = client(ctx.base, denied.token);
  const statsPath = "/dashboard/stats";
  const timelinePath = "/dashboard/bookings/timeline?scope=live";
  const revenuePath = `/dashboard/bookingrevenue?basis=booking&month=${month}&year=${month.slice(0, 4)}&limit=1`;
  const read = async (api, path) => {
    const result = await api("GET", path);
    assert.equal(result.status, 200);
    assert.equal(result.json.success, true);
    assert.match(result.headers.get("cache-control"), /\bno-store\b/);
    return result;
  };
  stage = "source_contract_baselines";
  process.env.DASHBOARD_CACHE = "off";
  let baselineStats, baselineRevenue;
  try {
    baselineStats = await read(apiA, statsPath);
    baselineRevenue = await read(apiA, revenuePath);
  } finally { process.env.DASHBOARD_CACHE = "on"; }

  stage = "http_source_write_and_redis_hit";
  for (const [path, baseline, label] of [[statsPath, baselineStats, "stats"], [revenuePath, baselineRevenue, "revenue"], [timelinePath, null, "live_bookings"]]) {
    stage = `http_${label}_write_and_hit`;
    const writes = cache.stats().writes, before = dataReads;
    const first = await read(apiA, path);
    assert.equal(first.headers.get("x-dashboard-cache-layer"), "source");
    assert.ok(dataReads > before, "Actual MongoDB source reads required");
    await until(() => cache.stats().pending === 0);
    assert.ok(cache.stats().writes > writes, "Application Lua publication must succeed");
    const beforeHit = dataReads, hit = await read(apiA, path);
    assert.equal(hit.headers.get("x-dashboard-cache-layer"), "redis");
    assert.deepEqual(hit.json, first.json, "Redis response must match the exact HTTP source body");
    assert.equal(dataReads, beforeHit, "Redis HTTP hit must avoid controller data reads");
    if (baseline) {
      stage = `fresh_${label}_contract_parity`;
      assert.deepEqual(stableFreshResponse(hit.json), stableFreshResponse(baseline.json));
    }
    report.checks[`${label}HttpRedisHit`] = true;
  }
  report.checks.statsAndLiveBookings = true;
  report.checks.redisWritesAndHttpHits = true;
  report.checks.responseAndFinancialParity = true;
  stage = "tenant_scope";
  const tenantA = await read(apiA, revenuePath), tenantB = await read(apiB, revenuePath);
  assert.equal(tenantA.json.payments[0].amount, 111);
  assert.equal(tenantB.json.payments[0].amount, 222);
  await until(() => cache.stats().pending === 0);
  assert.equal((await read(apiB, revenuePath)).headers.get("x-dashboard-cache-layer"), "redis");
  assert.equal((await read(apiA, revenuePath)).json.payments[0].amount, 111);
  report.checks.tenantIsolation = true;

  stage = "memory_cache_compatibility";
  allowMemory = true;
  await read(apiA, statsPath);
  assert.equal((await read(apiA, statsPath)).headers.get("x-dashboard-cache-layer"), "memory");
  report.checks.memoryCache = true;
  stage = "auth_and_rbac";
  for (const [api, expected] of [[client(ctx.base), 401], [client(ctx.base, "invalid-validation-token"), 401], [apiDenied, 403]]) {
    const response = await api("GET", statsPath);
    assert.equal(response.status, expected); assert.equal(response.headers.get("x-dashboard-cache"), null);
  }
  report.checks.authenticationAndRbac = true;

  stage = "validator_only_outage";
  const beforeOutage = cache.stats();
  offline = true; allowMemory = false;
  for (const connection of clients) if (connection.isOpen) connection.destroy();
  await until(() => cache.stats().connection.status === "cooldown");
  await Vehicle.collection.insertOne({ _id: new ctx.mongoose.Types.ObjectId(), category: "bike", isDeleted: false });
  await live.markChanged(["vehicles"]);
  assert.equal(cache.stats().invalidationPending, true);
  for (let i = 0; i < 2; i++) {
    const before = dataReads, fallback = await read(apiA, statsPath);
    assert.equal(fallback.headers.get("x-dashboard-cache-layer"), "source");
    assert.ok(dataReads > before);
    assert.equal(fallback.json.stats.totalVehicles, baselineStats.json.stats.totalVehicles + 1);
  }
  report.checks.mongoFallback = true;
  stage = "automatic_recovery_without_http";
  offline = false;
  await until(() => cache.stats().connection.connections > beforeOutage.connection.connections &&
    cache.stats().connection.status === "ready" && !cache.stats().invalidationPending,
  configured.reconnectMaxMs + configured.connectTimeoutMs + 5000);
  assert.ok(clients.some(connection => connection.isOpen && connection.isReady));
  report.checks.automaticRecovery = true;
  stage = "post_recovery_publication";
  const after = await read(apiA, statsPath);
  assert.equal(after.json.stats.totalVehicles, baselineStats.json.stats.totalVehicles + 1);
  await until(() => cache.stats().pending === 0);
  const recoveredHit = await read(apiA, statsPath);
  assert.equal(recoveredHit.headers.get("x-dashboard-cache-layer"), "redis");
  assert.deepEqual(recoveredHit.json, after.json);
  report.checks.recoveredCacheHitAndInvalidation = true;

  stage = "permission_revocation_on_warm_cache";
  // Permission maps use dotted keys, so replace the map exactly as production
  // permission management does; never reinterpret them as nested Mongo paths.
  await RolePermission.collection.updateOne({ role: "FINANCE_EXECUTIVE", businessName: a.user.businessName },
    { $set: { permissions: { "page.dashboard.view": false, "page.revenue.view": true } } });
  await live.markChanged(["permissions"]);
  const revoked = await apiA("GET", statsPath);
  assert.equal(revoked.status, 403); assert.equal(revoked.headers.get("x-dashboard-cache"), null);
  report.checks.immediatePermissionRevocation = true;
  report.applicationCache = { status: cache.stats().connection.status,
    connections: cache.stats().connection.connections, readyEvents: cache.stats().connection.readyEvents,
    timeouts: cache.stats().connection.timeouts, cacheFailures: cache.stats().failures,
    writes: cache.stats().writes, hits: cache.stats().hits, bypasses: cache.stats().bypasses,
    invalidations: cache.stats().invalidations, invalidationPending: cache.stats().invalidationPending,
    dataReads, outageInjectedOnlyInValidator: true };
  report.passed = true;
} catch (error) {
  report.failure = { stage, reason: error?.code === "ERR_ASSERTION" ? "assertion_failed" : redisFailureReason(error) };
  if (cache) {
    const snapshot = cache.stats();
    report.applicationCache = { connection: snapshot.connection, writes: snapshot.writes, hits: snapshot.hits,
      pending: snapshot.pending, invalidationPending: snapshot.invalidationPending,
      observedClients: clients.length, openObservedClients: clients.filter(connection => connection.isOpen).length };
  }
} finally {
  // Close only this test app and its clients before exact owned-key cleanup.
  try { await live?.stopRealtime(); await cache?.close(); await ctx?.stop(); }
  catch { report.passed = false; report.cleanup = "application_shutdown_failed"; }
  transportMock?.restore();
  if (raw?.isReady && touched.size) {
    try {
      assert.ok([...touched].every(key => key.startsWith(`${root}:`)));
      await rawOperation(() => raw.unlink([...touched]));
      report.cleanup = report.cleanup === "application_shutdown_failed" ? report.cleanup : "complete";
    } catch { report.cleanup = "failed_owned_keys_expire"; report.passed = false; }
  } else if (root) { report.cleanup = "unavailable_owned_keys_expire"; report.passed = false; }
  try { raw?.destroy(); } catch { /* already closed */ }
}
commandSamples.sort((a, b) => a - b);
report.commandLatencyMs = { successfulSamples: commandSamples.length, min: commandSamples[0] ?? null,
  p50: commandSamples[Math.ceil(commandSamples.length * 0.5) - 1] ?? null,
  p95: commandSamples[Math.ceil(commandSamples.length * 0.95) - 1] ?? null, max: commandSamples.at(-1) ?? null };
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.passed && report.cleanup === "complete" ? 0 : 1;
