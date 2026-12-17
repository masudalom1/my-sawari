import { test } from "node:test";
import assert from "node:assert/strict";
import { authCacheGeneration, invalidateAuthCache } from "../src/realtime/authCache.js";
import { resolveRequestPermissions } from "../src/services/permissionResolver.js";

test("request-local permission sharing cannot authorize a later guard after known revocation", async () => {
  // The authenticated middleware supplies this identity/epoch. SUPER_ADMIN's
  // policy is resolved locally, so the test needs no database or credentials.
  const req = { user: { _id: "verified-fixture", role: "SUPER_ADMIN" }, authCacheGeneration: authCacheGeneration() };
  const first = resolveRequestPermissions(req);
  assert.equal(resolveRequestPermissions(req), first);
  assert.equal((await first).effectivePermissions["page.dashboard.view"], true);
  invalidateAuthCache();
  await assert.rejects(resolveRequestPermissions(req), error => error.statusCode === 503);
});

test("refresh without a cookie or parsed body returns authentication failure rather than a TypeError", async () => {
  const { refreshAccessToken } = await import("../src/controllers/auth.controller.js");
  const error = await new Promise(resolve => refreshAccessToken({ cookies: {} }, {}, resolve));
  assert.equal(error.statusCode, 401); assert.match(error.message, /Refresh token required/);
});

test("a known revocation during an asynchronous permission resolution cannot return the old grant", async () => {
  const req = { user: { _id: "verified-fixture", role: "SUPER_ADMIN" }, authCacheGeneration: authCacheGeneration() };
  const resolving = resolveRequestPermissions(req);
  invalidateAuthCache();
  await assert.rejects(resolving, error => error.statusCode === 503);
  await assert.rejects(resolveRequestPermissions({ user: req.user, authCacheGeneration: req.authCacheGeneration }), error => error.statusCode === 503);
});
