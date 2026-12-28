import { test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { leadSyncConfig, publicLeadSyncConfig } from "../src/integrations/lead-sync.service.js";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";

const apiEnv = { WATI_API_LEADS_URL: "https://workspace.wati.invalid/test-tenant/", WATI_API_LEADS_TOKEN: "fixture-fetch-only-token" };

test("Wati contact fetching requires only its account API URL and token", () => {
  const expected = { supported: true, enabled: true, issues: [], baseUrl: "https://workspace.wati.invalid/test-tenant", apiToken: apiEnv.WATI_API_LEADS_TOKEN };
  assert.deepEqual(leadSyncConfig("wati", apiEnv), expected);
  assert.deepEqual(leadSyncConfig("wati", { ...apiEnv, WATI_ENABLED: "false", WATI_SYNC_ENABLED: "false", WATI_SYNC_API_BASE_URL: "invalid",
    WATI_PHONE_NUMBER: "invalid", WATI_WEBHOOK_SECRET: "", WATI_TENANT_ID: "", LEAD_INTEGRATION_USER_ID: "" }), expected);
  assert.deepEqual(publicLeadSyncConfig(expected), { supported: true, enabled: true, state: "configured", issues: [] });
  assert.equal(JSON.stringify(publicLeadSyncConfig(expected)).includes(apiEnv.WATI_API_LEADS_TOKEN), false);
});

test("missing and invalid account API settings remain safe without legacy opt-in flags", () => {
  assert.deepEqual(leadSyncConfig("wati", {}), { supported: true, enabled: false, issues: [] });
  assert.equal(leadSyncConfig("wati", { WATI_API_URL: apiEnv.WATI_API_LEADS_URL, WATI_API_TOKEN: "booking-only-token", WATI_TENANT_ID: "test-tenant" }).enabled, false);
  assert.equal(leadSyncConfig("wati", { WATI_SYNC_ENABLED: "true", WATI_SYNC_API_BASE_URL: "https://unused.invalid" }).enabled, false);
  for (const [env, missing] of [[{ WATI_API_LEADS_TOKEN: apiEnv.WATI_API_LEADS_TOKEN }, "WATI_API_LEADS_URL"], [{ WATI_API_LEADS_URL: apiEnv.WATI_API_LEADS_URL }, "WATI_API_LEADS_TOKEN"]]) {
    const config = leadSyncConfig("wati", env);
    assert.equal(publicLeadSyncConfig(config).state, "not_configured"); assert.deepEqual(config.issues, [{ variable: missing, problem: "required" }]);
  }
  for (const baseUrl of ["http://workspace.wati.invalid/account", "https://workspace.wati.invalid", "https://workspace.wati.invalid/account/api/v1", "https://workspace.wati.invalid/account?token=private", "https://user:secret@workspace.wati.invalid/account"]) {
    assert.deepEqual(leadSyncConfig("wati", { ...apiEnv, WATI_API_LEADS_URL: baseUrl }).issues, [{ variable: "WATI_API_LEADS_URL", problem: "https_account_api_url_required" }]);
  }
  assert.equal(leadSyncConfig("knowlarity", { KNOWLARITY_SYNC_API_BASE_URL: "https://knowlarity.invalid" }).enabled, false);
});

test("two-setting contacts HTTP import preserves authorization, original collection and metadata", async t => {
  const ctx = await startTestApp({ ...apiEnv, WATI_ENABLED: "false", WATI_SYNC_ENABLED: "false", WATI_PHONE_NUMBER: "", WATI_WEBHOOK_SECRET: "", WATI_TENANT_ID: "", LEAD_INTEGRATION_USER_ID: "" });
  t.after(() => ctx.stop());
  const owner = await createUserAndLogin(ctx.base, { businessName: "Fetch-only Fleet" });
  const sales = await createUserAndLogin(ctx.base, { businessName: "Fetch-only Fleet", role: "SALES_EXECUTIVE" });
  const api = client(ctx.base, owner.token), root = "/leads/integrations";
  const { default: VercelLead } = await import("../src/models/vercelLead.model.js");
  const { default: Lead } = await import("../src/models/lead.model.js");
  await applyLeadManagementIndexes(ctx.mongoose.connection.db);
  const original = axios.get, calls = []; t.after(() => { axios.get = original; });
  axios.get = async (url, options) => { calls.push({ url, options }); return { data: { result: "success", contact_list: [1, 2].map(n => ({ id: `contact-${n}`, fullName: `Customer ${n}`, phone: `91987654321${n}`, created: "Dec-26-2026", lastUpdated: "2026-12-27T00:00:00Z" })), link: { total: 2, pageNumber: 1, pageSize: 1000, nextPage: null } } }; };
  const status = await api("GET", `${root}/status`);
  assert.equal(status.status, 200); assert.equal(status.json.data.find(item => item.provider === "wati").sync.state, "configured");
  assert.equal(JSON.stringify(status.json).includes(apiEnv.WATI_API_LEADS_TOKEN), false); assert.equal(calls.length, 0);
  const admin = (await api("GET", `${root}/admin/status`)).json.data.find(item => item.provider === "wati");
  assert.equal(admin.enabled, true); assert.equal(admin.configuration.state, "configured"); assert.equal(admin.receiver.state, "disabled");
  const path = `${root}/sync/wati/all`;
  assert.equal((await client(ctx.base)("POST", path, {})).status, 401);
  assert.equal((await client(ctx.base, sales.token)("POST", path, {})).status, 403);
  assert.equal(calls.length, 0);
  const fetched = await api("POST", path, {});
  assert.equal(fetched.status, 200); assert.equal(fetched.json.imported, 2);
  assert.equal(await VercelLead.countDocuments({ source: "wati" }), 2); assert.equal(await Lead.countDocuments({}), 0);
  assert.equal(VercelLead.collection.name, "vercelLeads"); assert.equal(Lead.collection.name, "leads");
  assert.ok((await VercelLead.find({}).lean()).every(lead => String(lead.createdBy) === owner.user.id));
  assert.equal(calls[0].url, "https://workspace.wati.invalid/test-tenant/api/v1/getContacts");
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${apiEnv.WATI_API_LEADS_TOKEN}`);
  assert.equal((await api("POST", path, {})).json.imported, 0);
  assert.equal((await api("GET", "/leads/manage?source=wati")).json.pagination.total, 2);
  assert.ok((await api("GET", `${root}/admin/status`)).json.data.find(item => item.provider === "wati").sync.lastSuccessfulAt);
  assert.equal(ctx.watiCalls.length, 0);
  const reads = calls.length;
  process.env.WATI_API_TOKEN = "booking-only-token";
  process.env.WATI_API_LEADS_TOKEN = ""; assert.equal((await api("POST", path, {})).status, 503);
  process.env.WATI_API_LEADS_URL = ""; assert.equal((await api("POST", path, {})).status, 404);
  assert.equal(calls.length, reads);
});
