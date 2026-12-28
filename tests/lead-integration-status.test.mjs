import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { leadConnectionConfig, verifyLeadConnection } from "../src/integrations/lead-status.service.js";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";
import { applyLeadEventIndexes } from "../scripts/migrate-lead-event-indexes.mjs";

const env = {
  KNOWLARITY_ENABLED: "true", KNOWLARITY_NUMBER: "+919876500001", KNOWLARITY_WEBHOOK_SECRET: "fixture-knowlarity-receiver-secret-001",
  KNOWLARITY_NEW_ENABLED: "true", KNOWLARITY_NEW_NUMBER: "+919876500002", KNOWLARITY_NEW_WEBHOOK_SECRET: "fixture-knowlarity-new-receiver-secret",
  WHATSAPP_BUSINESS_ENABLED: "true", WHATSAPP_PHONE_NUMBER_ID: "100000001", WHATSAPP_BUSINESS_ACCOUNT_ID: "100000002",
  WHATSAPP_APP_SECRET: "fixture-meta-secret", WHATSAPP_WEBHOOK_VERIFY_TOKEN: "fixture-meta-verify-token",
  WATI_ENABLED: "true", WATI_PHONE_NUMBER: "+919876500003", WATI_WEBHOOK_SECRET: "fixture-wati-receiver-secret-00000001",
  KNOWLARITY_CONNECTION_CHECK_ENABLED: "true", KNOWLARITY_SYNC_API_BASE_URL: "https://knowlarity.invalid", KNOWLARITY_API_CHANNEL: "Basic", KNOWLARITY_API_KEY: "fixture-know-key", KNOWLARITY_API_AUTHORIZATION: "fixture-know-auth",
  KNOWLARITY_NEW_CONNECTION_CHECK_ENABLED: "true", KNOWLARITY_NEW_SYNC_API_BASE_URL: "https://new-knowlarity.invalid", KNOWLARITY_NEW_API_CHANNEL: "Premium", KNOWLARITY_NEW_API_KEY: "fixture-new-key", KNOWLARITY_NEW_API_AUTHORIZATION: "fixture-new-auth",
  WATI_CONNECTION_CHECK_ENABLED: "true", WATI_API_LEADS_URL: "https://wati.invalid/test-tenant", WATI_API_LEADS_TOKEN: "fixture-wati-token",
  WHATSAPP_BUSINESS_CONNECTION_CHECK_ENABLED: "true", WHATSAPP_ACCESS_TOKEN: "fixture-meta-access", WHATSAPP_API_VERSION: "v23.0",
};

test("connection checks are opt-in, validate only their own credentials and use documented read-only requests", async () => {
  assert.deepEqual(leadConnectionConfig("wati", {}), { supported: true, enabled: false, issues: [] });
  assert.equal(leadConnectionConfig("invalid", {}), null);
  assert.equal(leadConnectionConfig("whatsapp-business", { WHATSAPP_BUSINESS_CONNECTION_CHECK_ENABLED: "true" }).issues.length, 3);
  assert.ok(leadConnectionConfig("wati", { ...env, WATI_API_LEADS_URL: "https://host.invalid/account?token=secret" }).issues.length);
  const calls = [];
  const http = { get: async (url, options) => { calls.push({ url, options }); return { status: 200, data: url.includes("graph.facebook") ? { id: env.WHATSAPP_PHONE_NUMBER_ID } : { objects: [], result: "success", contact_list: [] } }; } };
  for (const provider of ["knowlarity", "knowlarity-new", "whatsapp-business", "wati"]) {
    const config = leadConnectionConfig(provider, env); assert.deepEqual(config.issues, []);
    assert.deepEqual(await verifyLeadConnection(provider, config, http), { verified: true });
  }
  assert.equal(calls[0].url, "https://knowlarity.invalid/Basic/v1/account/plans");
  assert.equal(calls[1].url, "https://new-knowlarity.invalid/Premium/v1/account/plans");
  assert.equal(calls[0].options.headers["x-api-key"], env.KNOWLARITY_API_KEY);
  assert.equal(calls[1].options.headers.Authorization, env.KNOWLARITY_NEW_API_AUTHORIZATION);
  assert.equal(calls[2].url, "https://graph.facebook.com/v23.0/100000001");
  assert.deepEqual(calls[2].options.params, { fields: "id" });
  assert.equal(calls[3].url, "https://wati.invalid/test-tenant/api/v1/getContacts");
  assert.deepEqual(calls[3].options.params, { pageSize: 1, pageNumber: 1 });
  assert.ok(calls.every(call => call.options.maxRedirects === 0 && call.options.timeout === 10000));
  assert.deepEqual(await verifyLeadConnection("wati", {}, { get: async () => { throw { response: { status: 403, data: env }, config: env }; } }), { verified: false, code: "authentication_failed" });
  assert.deepEqual(await verifyLeadConnection("wati", {}, { get: async () => ({ status: 200, data: "<html>login</html>" }) }), { verified: false, code: "invalid_response" });
  assert.deepEqual(await verifyLeadConnection("wati", {}, { get: async () => ({ status: 200, data: { success: false, error: "fixture failure" } }) }), { verified: false, code: "invalid_response" });
  assert.deepEqual(await verifyLeadConnection("wati", {}, { get: async () => ({ status: 200, data: [] }) }), { verified: false, code: "invalid_response" });
  assert.deepEqual(await verifyLeadConnection("whatsapp-business", leadConnectionConfig("whatsapp-business", env), { get: async () => ({ status: 200, data: { id: "wrong" } }) }), { verified: false, code: "invalid_response" });
});

test("administrator status separates configuration, API access, challenge, durable delivery and sync", async t => {
  const ctx = await startTestApp(env); t.after(() => ctx.stop());
  const owner = await createUserAndLogin(ctx.base, { businessName: "Status fleet" });
  const manager = await createUserAndLogin(ctx.base, { businessName: "Status fleet", role: "SALES_MANAGER" });
  const admin = await createUserAndLogin(ctx.base, { businessName: "Status fleet", role: "ADMIN" });
  const foreign = await createUserAndLogin(ctx.base, { businessName: "Other status fleet" });
  const api = client(ctx.base, owner.token), root = "/leads/integrations";
  process.env.LEAD_INTEGRATION_USER_ID = owner.user.id;
  const { default: axios } = await import("axios");
  const { default: Health } = await import("../src/models/leadIntegrationHealth.model.js");
  const { default: Lead } = await import("../src/models/vercelLead.model.js");
  const calls = [];
  axios.get = async (url, options) => { calls.push({ url, options }); return { status: 200, data: url.includes("graph.facebook") ? { id: env.WHATSAPP_PHONE_NUMBER_ID } : { objects: [], result: "success", contact_list: [] } }; };
  const status = async () => { const response = await api("GET", `${root}/admin/status`); assert.equal(response.status, 200); assert.match(response.headers.get("cache-control"), /no-store/); return response.json.data; };
  const provider = async name => (await status()).find(item => item.provider === name);
  const wati = { id: "status-message", whatsappMessageId: "wamid.status-message", eventType: "message", owner: false,
    channelPhoneNumber: "919876500003", waId: "919876543210", timestamp: "1798259400", senderName: "Incoming fixture", type: "text", text: "Rental enquiry" };
  const incoming = async (body = wati, token = env.WATI_WEBHOOK_SECRET) => fetch(`${ctx.base}${root}/webhooks/wati?token=${token}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  await t.test("only the existing Settings administrators may inspect status or verify connections", async () => {
    assert.equal((await client(ctx.base)("GET", `${root}/admin/status`)).status, 401);
    for (const account of [manager, admin]) {
      const denied = client(ctx.base, account.token);
      assert.equal((await denied("GET", `${root}/admin/status`)).status, 403);
      assert.equal((await denied("POST", `${root}/admin/wati/test-connection`, {})).status, 403);
    }
    assert.equal((await client(ctx.base, foreign.token)("GET", `${root}/admin/status`)).status, 403);
    assert.equal((await client(ctx.base, foreign.token)("POST", `${root}/admin/wati/test-connection`, {})).status, 403);
    const result = await status(); assert.equal(result.length, 4); assert.equal(calls.length, 0);
    assert.ok(result.every(item => item.configuration.state === "configured" && item.apiAuthentication.state === "not_tested" && item.webhook.lastSuccessfulReceivedAt === null));
    assert.ok(result.every(item => item.receiver.state === "awaiting_index"));
    assert.equal(JSON.stringify(result).includes("Connected"), false);
    assert.equal((await Health.countDocuments({})), 0, "reading status has no writes");
  });

  await t.test("read-only checks store sanitized evidence, invalidate after credential rotation and never send anything", async () => {
    for (const name of ["knowlarity", "knowlarity-new", "whatsapp-business", "wati"]) {
      const result = await api("POST", `${root}/admin/${name}/test-connection`, {}); assert.equal(result.status, 200); assert.equal(result.json.data.verified, true);
    }
    assert.ok((await status()).every(item => item.apiAuthentication.state === "verified" && item.webhook.setup === "not_verified"));
    assert.equal(await Lead.countDocuments({}), 0); assert.equal(ctx.watiCalls.length, 0);
    process.env.WHATSAPP_ACCESS_TOKEN = "rotated-fixture-access";
    assert.equal((await provider("whatsapp-business")).apiAuthentication.state, "not_tested");
    process.env.WHATSAPP_ACCESS_TOKEN = env.WHATSAPP_ACCESS_TOKEN;
    axios.get = async () => { throw { response: { status: 401, data: env }, message: JSON.stringify(env), config: env }; };
    assert.equal((await api("POST", `${root}/admin/wati/test-connection`, {})).json.data.verified, false);
    const failed = await provider("wati"); assert.equal(failed.apiAuthentication.state, "failed"); assert.equal(failed.lastError.code, "authentication_failed");
    for (const secret of [env.WATI_API_LEADS_TOKEN, env.WHATSAPP_APP_SECRET, env.KNOWLARITY_API_KEY]) assert.equal(JSON.stringify(await status()).includes(secret), false);
    assert.equal((await api("POST", `${root}/admin/wati/test-connection`, { url: "https://attacker.invalid", token: "injected" })).status, 400);
  });

  await t.test("Meta callback challenge is independent of real incoming delivery and API verification", async () => {
    await applyLeadManagementIndexes(ctx.mongoose.connection.db); await applyLeadEventIndexes(ctx.mongoose.connection.db);
    const challenge = await fetch(`${ctx.base}${root}/webhooks/whatsapp-business?hub.mode=subscribe&hub.challenge=12345&hub.verify_token=${env.WHATSAPP_WEBHOOK_VERIFY_TOKEN}`);
    assert.equal(challenge.status, 200); assert.equal(await challenge.text(), "12345");
    const meta = await provider("whatsapp-business"); assert.equal(meta.webhook.setup, "challenge_verified"); assert.equal(meta.webhook.lastSuccessfulReceivedAt, null);
    const ignored = JSON.stringify({ object: "whatsapp_business_account", entry: [] });
    assert.equal((await fetch(`${ctx.base}${root}/webhooks/whatsapp-business`, { method: "POST", headers: { "Content-Type": "application/json", "X-Hub-Signature-256": `sha256=${createHmac("sha256", env.WHATSAPP_APP_SECRET).update(ignored).digest("hex")}` }, body: ignored })).status, 200);
    assert.equal((await provider("whatsapp-business")).webhook.lastSuccessfulReceivedAt, null);
  });

  await t.test("only durably accepted lead events update receipt times; retries, ignored events and health-write failures are safe", async () => {
    assert.equal((await incoming(wati, "wrong")).status, 401);
    assert.equal((await provider("wati")).webhook.lastSuccessfulReceivedAt, null);
    const updateOne = Health.updateOne;
    Health.updateOne = () => { throw new Error(env.WATI_API_LEADS_TOKEN); };
    try { assert.equal((await incoming()).status, 500); }
    finally { Health.updateOne = updateOne; }
    assert.equal(await Lead.countDocuments({ source: "wati" }), 1, "lead persisted before status failure");
    assert.equal((await provider("wati")).webhook.lastSuccessfulReceivedAt, null);
    const retry = await incoming(); assert.equal(retry.status, 200); assert.equal((await retry.json()).replayed, 1);
    assert.equal(await Lead.countDocuments({ source: "wati" }), 1);
    let observed = await provider("wati"); assert.equal(observed.webhook.setup, "delivery_verified"); assert.ok(observed.webhook.lastSuccessfulReceivedAt);
    const recorded = observed.webhook.lastSuccessfulReceivedAt;
    assert.equal((await incoming({ ...wati, id: "ignored", eventType: "sentMessageDELIVERED" })).status, 200);
    assert.equal((await provider("wati")).webhook.lastSuccessfulReceivedAt, recorded);
    process.env.WATI_WEBHOOK_SECRET = "rotated-wati-receiver-secret-000000001";
    observed = await provider("wati"); assert.equal(observed.webhook.setup, "not_verified"); assert.equal(observed.webhook.currentConfiguration, false);
    assert.equal(observed.webhook.lastSuccessfulReceivedAt, recorded);
    process.env.WATI_WEBHOOK_SECRET = env.WATI_WEBHOOK_SECRET;
  });

  await t.test("sync success is recorded separately; disabled/misconfigured providers remain safe and test requests are bounded", async () => {
    process.env.WATI_SYNC_ENABLED = "true";
    axios.get = async () => ({ status: 200, data: { result: "success", contact_list: [], link: { total: 0, pageNumber: 1, pageSize: 1000, nextPage: null } } });
    assert.equal((await api("POST", `${root}/sync/wati`, {})).status, 200);
    assert.ok((await provider("wati")).sync.lastSuccessfulAt);
    process.env.KNOWLARITY_ENABLED = "false"; delete process.env.KNOWLARITY_WEBHOOK_SECRET;
    assert.equal((await provider("knowlarity")).enabled, false);
    assert.equal((await provider("knowlarity")).apiAuthentication.canTest, false);
    assert.equal((await api("POST", `${root}/admin/knowlarity/test-connection`, {})).status, 404);
    process.env.KNOWLARITY_NEW_API_KEY = "";
    assert.equal((await provider("knowlarity-new")).configuration.state, "not_configured");
    assert.equal((await provider("knowlarity-new")).apiAuthentication.canTest, false);
    let limited;
    for (let i = 0; i < 4; i++) { limited = await api("POST", `${root}/admin/wati/test-connection`, {}); if (limited.status === 429) break; }
    assert.equal(limited.status, 429);
    const stored = JSON.stringify(await Health.find().lean());
    for (const secret of [env.WATI_API_LEADS_TOKEN, env.WHATSAPP_APP_SECRET, env.KNOWLARITY_API_KEY, env.WATI_WEBHOOK_SECRET]) assert.equal(stored.includes(secret), false);
    assert.equal((await Health.collection.indexes()).length, 1, "only the built-in user ObjectId primary key is needed");
  });
});
