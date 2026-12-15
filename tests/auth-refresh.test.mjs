import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, createUserAndLogin, client } from "./helpers/harness.mjs";
let ctx, User;
before(async () => { ctx = await startTestApp(); ({ default: User } = await import("../src/models/user.model.js")); });
after(async () => { await ctx?.stop(); });
async function account() {
  const value = await createUserAndLogin(ctx.base);
  const login = await client(ctx.base)("POST", "/auth/login", { emailOrMobile: value.email, password: value.password });
  const cookie = login.headers.getSetCookie().find(value => value.startsWith("refreshToken="));
  return { ...value, refresh: decodeURIComponent(cookie.split(";")[0].slice("refreshToken=".length)) };
}
test("refresh verifies MongoDB identity and preserves cookie/body API compatibility", async () => {
  const value = await account();
  const body = await client(ctx.base)("POST", "/auth/refresh-token", { refreshToken: value.refresh });
  assert.equal(body.status, 200); assert.equal(typeof body.json.data.accessToken, "string");
  assert.equal(body.json.data.user.id, value.user.id); assert.equal(body.json.data.user.role, "SUPER_ADMIN");
  assert.equal(body.json.data.user.accountStatus, "ACTIVE"); assert.equal(body.json.data.user.refreshToken, undefined);
  const cookie = await fetch(`${ctx.base}/auth/refresh-token`, { method: "POST", headers: { Cookie: `refreshToken=${value.refresh}`, "Content-Type": "application/json" }, body: "{}" });
  assert.equal(cookie.status, 200);
});
test("suspended, deleted and invalid-role accounts cannot renew an access token", async () => {
  for (const fields of [{ accountStatus: "SUSPENDED" }, { deletedAt: new Date() }, { role: "INVALID_FIXTURE_ROLE" }]) {
    const value = await account();
    await User.collection.updateOne({ _id: new User.base.Types.ObjectId(value.user.id) }, { $set: fields });
    const result = await client(ctx.base)("POST", "/auth/refresh-token", { refreshToken: value.refresh });
    assert.equal(result.status, 403); assert.equal(result.json.data?.accessToken, undefined);
  }
});
test("missing, invalid and logged-out refresh tokens fail closed", async () => {
  for (const data of [{}, { refreshToken: "invalid-fixture" }]) assert.equal((await client(ctx.base)("POST", "/auth/refresh-token", data)).status, 401);
  const value = await account();
  const logout = await fetch(`${ctx.base}/auth/logout`, { method: "POST", headers: { Cookie: `refreshToken=${value.refresh}` } });
  assert.equal(logout.status, 200);
  assert.equal((await client(ctx.base)("POST", "/auth/refresh-token", { refreshToken: value.refresh })).status, 401);
});
