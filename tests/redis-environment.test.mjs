// Isolated child processes and fixture-only .env files: no real credentials,
// Redis connections, MongoDB connections, or listening application servers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const moduleUrl = relative => JSON.stringify(pathToFileURL(path.join(root, relative)).href);
const preload = `import ${moduleUrl("node_modules/dotenv/config.js")};`;
const fixtureUrl = "rediss://fixture-user:fixture-password@localhost:6379";
const fixture = [
  `REDIS_URL='${fixtureUrl}'`, "REDIS_ENABLED=true", "REDIS_CONNECT_TIMEOUT_MS=1500",
  "REDIS_COMMAND_TIMEOUT_MS=200", "CLOUDINARY_CLOUD_NAME=fixture-cloud",
  "CLOUDINARY_API_KEY=fixture-key", "CLOUDINARY_API_SECRET=fixture-secret",
].join("\n") + "\n";

function directory(t, content = fixture) {
  const cwd = mkdtempSync(path.join(tmpdir(), "mysawari-redis-env-"));
  t.after(() => {
    // Deletion is limited to the exact fixture directory created by this test.
    assert.equal(path.dirname(path.resolve(cwd)), path.resolve(tmpdir()));
    assert.match(path.basename(cwd), /^mysawari-redis-env-/);
    rmSync(cwd, { recursive: true, force: true });
  });
  if (content !== null) writeFileSync(path.join(cwd, ".env"), content);
  return cwd;
}

function run(cwd, source, args = [], env = {}) {
  return spawnSync(process.execPath, [...args, "--input-type=module", "-e", source], {
    cwd, timeout: 20000, encoding: "utf8",
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      DOTENV_CONFIG_QUIET: "true", ...env },
  });
}
function result(run) {
  assert.equal(run.status, 0, run.stderr);
  const line = run.stdout.split(/\r?\n/).find(line => line.startsWith("ENV_PROBE="));
  assert.ok(line, "child must produce a safe environment summary");
  return JSON.parse(line.slice("ENV_PROBE=".length));
}
const probe = `
  import { redisConfig } from ${moduleUrl("src/config/redis.js")};
  import { getRedisCacheHealth } from ${moduleUrl("src/realtime/redisReadCache.js")};
  import { createClient } from ${moduleUrl("node_modules/redis/dist/index.js")};
  const config = redisConfig();
  const client = createClient({ url: config.url, socket: { reconnectStrategy: false } });
  console.log("ENV_PROBE=" + JSON.stringify({ enabled: config.enabled, configured: config.validUrl,
    fixtureUrlPreserved: config.url === ${JSON.stringify(fixtureUrl)},
    tls: client.options.socket.tls === true,
    verifiedTls: client.options.socket.rejectUnauthorized !== false,
    connectTimeoutMs: config.connectTimeoutMs, commandTimeoutMs: config.commandTimeoutMs,
    status: getRedisCacheHealth().status }));
`;

test("native --env-file and the server dotenv preload agree on Redis flags, TLS and deadlines", t => {
  const cwd = directory(t);
  const native = result(run(cwd, probe, ["--env-file=.env"]));
  const application = result(run(cwd, preload + probe));
  assert.deepEqual(native, application);
  assert.deepEqual(application, { enabled: true, configured: true, fixtureUrlPreserved: true,
    tls: true, verifiedTls: true, connectTimeoutMs: 1500, commandTimeoutMs: 200, status: "idle" });
});

test("both loaders preserve host-provided production settings instead of overriding them from .env", t => {
  const cwd = directory(t, fixture.replace("REDIS_ENABLED=true", "REDIS_ENABLED=false")
    .replace(fixtureUrl, "redis://localhost:6380"));
  const env = { NODE_ENV: "production", REDIS_ENABLED: "true", REDIS_URL: fixtureUrl,
    REDIS_CONNECT_TIMEOUT_MS: "1800", REDIS_COMMAND_TIMEOUT_MS: "225" };
  const native = result(run(cwd, probe, ["--env-file=.env"], env));
  const application = result(run(cwd, preload + probe, [], env));
  assert.deepEqual(native, application);
  assert.equal(application.enabled, true); assert.equal(application.fixtureUrlPreserved, true);
  assert.equal(application.tls, true); assert.equal(application.connectTimeoutMs, 1800);
  assert.equal(application.commandTimeoutMs, 225);
});

test("production dotenv startup accepts injected Redis settings without a physical .env file", t => {
  const cwd = directory(t, null);
  const summary = result(run(cwd, preload + probe, [], {
    NODE_ENV: "production", REDIS_ENABLED: "true", REDIS_URL: fixtureUrl,
  }));
  assert.equal(summary.enabled, true); assert.equal(summary.configured, true);
  assert.equal(summary.fixtureUrlPreserved, true); assert.equal(summary.status, "idle");
  // This is why npm start must not acquire a mandatory --env-file=.env flag.
  assert.notEqual(run(cwd, probe, ["--env-file=.env"]).status, 0);
});

test("Redis modules resolve configuration lazily after environment initialization", t => {
  const cwd = directory(t);
  const summary = result(run(cwd, `
    import { redisConfig } from ${moduleUrl("src/config/redis.js")};
    import { getRedisCacheHealth } from ${moduleUrl("src/realtime/redisReadCache.js")};
    import { config as loadEnv } from ${moduleUrl("node_modules/dotenv/lib/main.js")};
    const before = redisConfig().enabled;
    loadEnv({ quiet: true });
    console.log("ENV_PROBE=" + JSON.stringify({ before, enabled: redisConfig().enabled,
      configured: getRedisCacheHealth().configured, status: getRedisCacheHealth().status }));
  `));
  assert.deepEqual(summary, { before: false, enabled: true, configured: true, status: "idle" });
});

test("direct app imports initialize .env before import-time service configuration", t => {
  const cwd = directory(t);
  const summary = result(run(cwd, `
    import ${moduleUrl("src/app.js")};
    import cloudinary from ${moduleUrl("src/config/cloudinary.js")};
    import { getRedisCacheHealth } from ${moduleUrl("src/realtime/redisReadCache.js")};
    console.log("ENV_PROBE=" + JSON.stringify({
      importTimeServiceConfigured: cloudinary.config().cloud_name === "fixture-cloud",
      enabled: getRedisCacheHealth().enabled, status: getRedisCacheHealth().status }));
  `));
  assert.deepEqual(summary, { importTimeServiceConfigured: true, enabled: true, status: "idle" });
});

test("the production dashboard cache disable flag remains authoritative", t => {
  const cwd = directory(t);
  const native = result(run(cwd, probe, ["--env-file=.env"], { DASHBOARD_CACHE: "off" }));
  const application = result(run(cwd, preload + probe, [], { DASHBOARD_CACHE: "off" }));
  assert.deepEqual(native, application);
  assert.equal(application.enabled, false); assert.equal(application.status, "disabled");
});

test("direct app imports honor a custom dotenv path without a second default-file load", t => {
  const cwd = directory(t, "ENV_SOURCE_PROBE=must-not-load\n");
  const selected = path.join(cwd, ".env.selected");
  writeFileSync(selected, fixture);
  const summary = result(run(cwd, `
    import ${moduleUrl("src/app.js")};
    import cloudinary from ${moduleUrl("src/config/cloudinary.js")};
    import { getRedisCacheHealth } from ${moduleUrl("src/realtime/redisReadCache.js")};
    console.log("ENV_PROBE=" + JSON.stringify({
      importTimeServiceConfigured: cloudinary.config().cloud_name === "fixture-cloud",
      unexpectedDefaultLoaded: Object.hasOwn(process.env, "ENV_SOURCE_PROBE"),
      enabled: getRedisCacheHealth().enabled }));
  `, [], { DOTENV_CONFIG_PATH: selected }));
  assert.deepEqual(summary, { importTimeServiceConfigured: true, unexpectedDefaultLoaded: false, enabled: true });
});
