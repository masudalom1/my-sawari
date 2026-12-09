// Opt-in Server-Timing diagnostics (src/middlewares/serverTiming.middleware.js).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, createUserAndLogin } from "./helpers/harness.mjs";

let ctx;
let admin;

before(async () => {
  ctx = await startTestApp({ PERF_SERVER_TIMING: "on" }, { monitorCommands: true });
  admin = await createUserAndLogin(ctx.base);
});

after(async () => {
  delete process.env.PERF_SERVER_TIMING;
  await ctx.stop();
});

const get = (path, token) =>
  fetch(`${ctx.base}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });

function parse(header) {
  const match = /^app;dur=([\d.]+);desc="handler", db;dur=([\d.]+);desc="(\d+) queries"$/.exec(header || "");
  assert.ok(match, `unexpected Server-Timing header: ${header}`);
  return { app: Number(match[1]), db: Number(match[2]), queries: Number(match[3]) };
}

test("authenticated responses report handler time, database time and round trips", async () => {
  const res = await get("/auth/permissions/me", admin.token);
  assert.equal(res.status, 200);
  const timing = parse(res.headers.get("server-timing"));
  // No change stream in this test, so the auth cache is off: the signed-in
  // user is read once; a SUPER_ADMIN has no role-policy lookup.
  assert.equal(timing.queries, 1);
  assert.ok(timing.app >= timing.db);
  assert.ok(timing.db >= 0);
});

test("anonymous and rejected requests get no timing header", async () => {
  const anonymous = await get("/auth/permissions/me");
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get("server-timing"), null);
  assert.equal((await fetch(ctx.base.replace(/\/api\/v1$/, "/test"))).headers.get("server-timing"), null);
});

test("the header is absent when the flag is off", async () => {
  process.env.PERF_SERVER_TIMING = "off";
  try {
    const res = await get("/auth/permissions/me", admin.token);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("server-timing"), null);
  } finally {
    process.env.PERF_SERVER_TIMING = "on";
  }
});
