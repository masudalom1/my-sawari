import { test } from "node:test";
import assert from "node:assert/strict";
import { configureWatiLeadWebhook, WATI_LEAD_WEBHOOK_EVENTS } from "../scripts/configure-wati-lead-webhook.mjs";

const env = { APP_BASE_URL: "https://fleet.invalid", LEAD_INTEGRATION_USER_ID: "a".repeat(24), WATI_ENABLED: "true", WATI_PHONE_NUMBER: "+919876500003",
  WATI_WEBHOOK_SECRET: "receiver-fixture-only-secret-000001", WATI_API_LEADS_URL: "https://live-mt-server.wati.io/12345", WATI_API_LEADS_TOKEN: "leads-fixture-only-token" };
function fixture({ quota = 4, reject = false, uncertain = false, changedOriginal = false } = {}) {
  const original = { id: "legacy", channel_type: "WhatsApp", channel_id: null, url: "https://legacy.invalid/hook?token=existing", status: "Defective", event_types: ["message"] };
  const rows = [structuredClone(original)], calls = [];
  return { rows, calls, original, http: {
    async get(url) {
      calls.push(["GET", new URL(url).pathname]);
      return { data: url.endsWith("/channels") ? { channels: [{ id: null, channel: "WhatsApp", phone_number: "919876500003" }] }
        : url.endsWith("/event-types") ? [...WATI_LEAD_WEBHOOK_EVENTS] : url.endsWith("/max-quota") ? { max_webhooks_count: quota } : structuredClone(rows) };
    },
    async post(url, body) {
      calls.push(["POST", new URL(url).pathname]);
      assert.equal(url, "https://live-mt-server.wati.io/api/ext/v3/webhooks");
      assert.equal(body.accounts[0].channel_id, null); assert.equal(body.channel_type, "WhatsApp");
      if (reject) throw Object.assign(Error("private provider failure"), { response: { status: 403 } });
      rows.push({ id: "fleet", channel_type: body.channel_type, channel_id: body.accounts[0].channel_id, url: body.url, status: body.status, event_types: [...body.accounts[0].event_types] });
      if (changedOriginal) rows[0].url = "https://independently-changed.invalid";
      if (uncertain) throw Error("uncertain transport outcome");
      return { data: { success: true } };
    },
  } };
}

test("the WATI receiver plan is read-only, private and independent of history enablement", async () => {
  const f = fixture(), result = await configureWatiLeadWebhook({ env, http: f.http });
  assert.equal(result.additionalReceiverRequired, true); assert.equal(result.created, 0); assert.equal(result.maximumUrls, 4);
  assert.deepEqual(f.rows, [f.original]); assert.equal(f.calls.some(([method]) => method !== "GET"), false);
  assert.doesNotMatch(JSON.stringify(result), /receiver-fixture|leads-fixture|legacy\.invalid|token=/);
});
test("registration requires a verified deployed receiver, and preserves the legacy binding", async () => {
  const f = fixture();
  await assert.rejects(configureWatiLeadWebhook({ env, http: f.http, apply: true, verifyDeployment: async () => false }), /Deploy the tested backend/);
  assert.equal(f.calls.filter(([method]) => method === "POST").length, 0);
  const result = await configureWatiLeadWebhook({ env, http: f.http, apply: true, verifyDeployment: async () => true });
  assert.equal(result.created, 1); assert.equal(result.receiverRegistered, true); assert.equal(result.realWebhookReceiptVerified, false);
  assert.deepEqual(f.rows[0], f.original); assert.equal(f.rows.length, 2);
  const again = await configureWatiLeadWebhook({ env, http: f.http, apply: true, verifyDeployment: async () => true });
  assert.equal(again.created, 0); assert.equal(f.calls.filter(([method]) => method === "POST").length, 1);
});
test("an uncertain registration is re-listed once, with no blind mutation retry", async () => {
  const f = fixture({ uncertain: true });
  const result = await configureWatiLeadWebhook({ env, http: f.http, apply: true, verifyDeployment: async () => true });
  assert.equal(result.receiverRegistered, true); assert.deepEqual(f.rows[0], f.original);
  assert.equal(f.calls.filter(([method]) => method === "POST").length, 1);
});
test("quota, denied scopes and independent subscription changes fail safely", async () => {
  const full = fixture({ quota: 1 });
  await assert.rejects(configureWatiLeadWebhook({ env, http: full.http, apply: true, verifyDeployment: async () => true }), /quota is full/);
  assert.equal(full.calls.filter(([method]) => method === "POST").length, 0);
  const denied = fixture({ reject: true });
  await assert.rejects(configureWatiLeadWebhook({ env, http: denied.http, apply: true, verifyDeployment: async () => true }), /registration is unconfirmed/);
  assert.equal(denied.calls.filter(([method]) => method === "POST").length, 1); assert.deepEqual(denied.rows, [denied.original]);
  const changed = fixture({ changedOriginal: true });
  await assert.rejects(configureWatiLeadWebhook({ env, http: changed.http, apply: true, verifyDeployment: async () => true }), /preservation could not be verified/);
});
