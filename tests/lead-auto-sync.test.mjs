import { test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";
import { applyLeadEventIndexes } from "../scripts/migrate-lead-event-indexes.mjs";

const env = { KNOWLARITY_SYNC_ENABLED: "true", KNOWLARITY_SYNC_API_BASE_URL: "https://kpi.knowlarity.com", KNOWLARITY_API_CHANNEL: "Basic",
  KNOWLARITY_API_KEY: "fixture-key", KNOWLARITY_API_AUTHORIZATION: "fixture-authorization", KNOWLARITY_ENABLED: "false", KNOWLARITY_NUMBER: "",
  KNOWLARITY_NEW_SYNC_ENABLED: "false", WATI_API_LEADS_URL: "https://workspace.wati.invalid/account-1", WATI_API_LEADS_TOKEN: "fixture-token", LEAD_AUTO_SYNC_ENABLED: "" };
const india = time => new Date(time + 19800000).toISOString().slice(0, 19).replace("T", " ") + "+05:30";
const phone = n => `+91987654${String(n).padStart(4, "0")}`;
const base = Date.now() - 120000;
const call = (n, extra = {}) => ({ customer_number: phone(n), uuid: `call-${n}`, agent_number: "+919876500009", call_duration: 30, business_call_type: "Phone",
  Call_Type: 0, knowlarity_number: "+919876500001", start_time: india(base + n * 1000), timezone_offset: "+0530", ...extra });
const contact = (n, phoneNumber = phone(n)) => ({ id: `contact-${n}`, fullName: `Contact ${n}`, phone: phoneNumber.slice(1), wAid: phoneNumber.slice(1), created: "Dec-28-2026", lastUpdated: "2026-12-28T00:00:00Z" });

test("automatic sync adds only new leads, newest first, once per customer and once per business", async t => {
  const ctx = await startTestApp(env); t.after(() => ctx.stop());
  const { resetAutoSync, syncNewCalls } = await import("../src/integrations/auto-sync.service.js");
  const { default: Lead } = await import("../src/models/vercelLead.model.js");
  await applyLeadManagementIndexes(ctx.mongoose.connection.db); await applyLeadEventIndexes(ctx.mongoose.connection.db);
  const owner = await createUserAndLogin(ctx.base, { businessName: "Auto Fleet" }), sales = await createUserAndLogin(ctx.base, { businessName: "Auto Fleet", role: "SALES_EXECUTIVE" });
  const foreign = await createUserAndLogin(ctx.base, { businessName: "Other Fleet" });
  process.env.LEAD_INTEGRATION_USER_ID = owner.user.id;
  let calls = [call(3), call(2), call(1)], contacts = [contact(20), contact(1)], requests = [], fail = null;
  const original = axios.get; t.after(() => { axios.get = original; });
  axios.get = async (url, options) => {
    const { hostname, searchParams } = new URL(url); requests.push(hostname);
    if (fail === hostname) throw { response: { status: 401 } };
    if (hostname.includes("wati")) return { data: { result: "success", contact_list: contacts, link: { total: contacts.length, pageNumber: options.params.pageNumber, pageSize: 1000, nextPage: null } } };
    const offset = Number(searchParams.get("offset"));
    return { data: { objects: calls.slice(offset, offset + 100), meta: { total_count: calls.length, next: offset + 100 < calls.length ? `/api/kcdr-sr?offset=${offset + 100}` : "" } } };
  };
  const api = client(ctx.base, owner.token), path = "/leads/integrations/sync/new";
  const run = async () => { const { status, json } = await api("POST", path, {}); assert.equal(status, 200, JSON.stringify(json)); return Object.fromEntries(json.providers.map(item => [item.provider, [item.state, item.created, item.attached]])); };
  const top = async () => (await api("GET", "/leads/manage?sort=created")).json.data.map(item => item.phoneNumber || item.mobileNumber);

  assert.equal((await api("GET", "/leads/integrations/status")).json.autoSync, true);
  assert.equal((await client(ctx.base)("POST", path, {})).status, 401);
  assert.equal((await client(ctx.base, sales.token)("POST", path, {})).status, 403);
  assert.equal((await client(ctx.base, foreign.token)("POST", path, {})).status, 403);
  assert.equal((await api("POST", path, { from: "2020-01-01" })).status, 400); assert.equal(requests.length, 0);

  // Contact 1 already became a lead through their call, so it is not added twice.
  const both = await Promise.all([run(), run()]);
  assert.deepEqual(both[0], { knowlarity: ["synced", 3, 0], wati: ["synced", 1, 0] }); assert.deepEqual(both[0], both[1]);
  assert.equal(requests.length, 2, "simultaneous dashboards share one run");
  assert.deepEqual(await top(), [phone(20), phone(3), phone(2), phone(1)]);
  assert.deepEqual(await run(), { knowlarity: ["synced", 0, 0], wati: ["synced", 0, 0] }); assert.equal(requests.length, 2, "minimum interval");

  resetAutoSync(); calls = [call(5), call(4, { customer_number: phone(2) }), ...calls]; contacts = [contact(21), ...contacts];
  assert.deepEqual(await run(), { knowlarity: ["synced", 1, 1], wati: ["synced", 1, 0] });
  assert.deepEqual((await top()).slice(0, 2), [phone(21), phone(5)]);
  assert.equal(await Lead.countDocuments(), 6); assert.equal((await Lead.distinct("mobileNumber")).length, 6);
  resetAutoSync(); assert.deepEqual(await run(), { knowlarity: ["synced", 0, 0], wati: ["synced", 0, 0] }); assert.equal(await Lead.countDocuments(), 6);

  // One provider's outage neither blocks the other nor exposes its response.
  resetAutoSync(); fail = "kpi.knowlarity.com"; contacts = [contact(22), ...contacts];
  assert.deepEqual(await run(), { knowlarity: ["failed", 0, 0], wati: ["synced", 1, 0] });

  // A long backlog is saved oldest first over several short requests.
  fail = null; resetAutoSync(); calls = [call(9), call(8), call(7), ...calls];
  const user = { _id: owner.user.id, role: "SUPER_ADMIN", businessName: "Auto Fleet" }, { leadSyncConfig } = await import("../src/integrations/lead-sync.service.js");
  const target = { user, sync: leadSyncConfig("knowlarity"), config: { provider: "knowlarity", source: "knowlarity", number: null, anyNumber: true } };
  const before = requests.length, passes = [];
  for (let i = 0; i < 3; i++) passes.push(await syncNewCalls(target, { budgetMs: 0 }));
  assert.deepEqual(passes.map(pass => [pass.created, pass.partial]), [[1, true], [1, true], [1, false]]); assert.equal(requests.length, before + 1);
  assert.deepEqual((await top()).slice(0, 3), [phone(9), phone(8), phone(7)]);

  process.env.LEAD_AUTO_SYNC_ENABLED = "false"; assert.equal((await api("POST", path, {})).status, 404);
  assert.equal((await api("GET", "/leads/integrations/status")).json.autoSync, false); assert.equal(ctx.watiCalls.length, 0);
});
