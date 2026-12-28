import { test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";
import { applyLeadEventIndexes } from "../scripts/migrate-lead-event-indexes.mjs";
import { knowlarityLeads } from "../src/integrations/knowlarity.adapter.js";
import { leadSyncConfig, fetchLeadHistory } from "../src/integrations/lead-sync.service.js";

const api = { KNOWLARITY_SYNC_ENABLED: "true", KNOWLARITY_SYNC_API_BASE_URL: "https://kpi.knowlarity.com", KNOWLARITY_API_CHANNEL: "Basic",
  KNOWLARITY_API_KEY: "fixture-key", KNOWLARITY_API_AUTHORIZATION: "fixture-authorization" };
const numbers = ["+919876500001", "+919876500002"];
// Field names, types and values follow the live call log response (synthetic data).
const call = (id, extra = {}) => ({ customer_number: `+91987654${String(id).padStart(4, "0")}`, uuid: `uuid-${id}`, agent_number: "+919876500009",
  call_duration: 42, business_call_type: "Phone", id, order_id: 1, destination: "+919876500009", Call_Type: 0, call_recording: "",
  knowlarity_number: numbers[0], start_time: "2026-12-21 10:00:00+05:30", credits_deducted: "1", extension: "", caller_name: "", timezone_offset: "+0530", ...extra });
// Behaves like the live API: header dates are ignored, limits are exclusive and
// the next link names an internal path.
function provider(rows, requests = []) {
  return async (url, options) => {
    const parsed = new URL(url), q = parsed.searchParams; requests.push({ url: parsed, options });
    assert.equal(parsed.pathname, "/Basic/v1/account/calllog");
    const at = text => Date.parse(text.replace(" ", "T"));
    const found = rows.filter(row => (!q.has("start_time") || at(row.start_time) > at(q.get("start_time"))) && (!q.has("end_time") || at(row.start_time) < at(q.get("end_time")))
      && (!q.has("knowlarity_number") || row.knowlarity_number === q.get("knowlarity_number")) && row.Call_Type === Number(q.get("call_type")));
    const offset = Number(q.get("offset") || 0), limit = Number(q.get("limit"));
    return { data: { objects: found.slice(offset, offset + limit), meta: { limit, offset, previous: "", total_count: found.length,
      next: offset + limit < found.length ? `/api/kcdr-sr?limit=${limit}&offset=${offset + limit}&user_id=7&is_outgoing=0&start_time__lt=2026-12-22` : "" } } };
  };
}
const config = { provider: "knowlarity", source: "knowlarity", number: null, anyNumber: true }, day = { from: "2026-12-21", to: "2026-12-21" };

test("dates filter the request, paging follows live links and incoming direction is kept", async () => {
  const requests = [], sync = leadSyncConfig("knowlarity", api);
  const rows = [call(1, { start_time: "2026-12-21 23:59:59+05:30" }), call(2, { knowlarity_number: numbers[1] }), call(3, { start_time: "2026-12-21 00:00:00+05:30" }),
    call(4, { start_time: "2026-12-20 23:59:59+05:30" }), call(5, { start_time: "2026-12-22 00:00:00+05:30" }), call(6, { Call_Type: 1 })];
  const http = { get: provider(rows, requests) }, seen = [];
  let cursor = null;
  do {
    const page = await fetchLeadHistory(config, sync, { ...day, limit: 2, ...(cursor ? { cursor } : {}) }, http);
    seen.push(...page.events.map(event => event.externalEventId)); assert.equal(page.pagination.total, 3); cursor = page.pagination.cursor;
  } while (cursor);
  assert.deepEqual(seen, ["uuid-1", "uuid-2", "uuid-3"]); assert.equal(requests.length, 2);
  for (const bad of ["/api/kcdr-sr?offset=2", "/Basic/v1/account/calllog?offset=x", "/Basic/v1/account/calllog?offset=2&start_time=2020-01-01", "https://attacker.invalid/Basic/v1/account/calllog?offset=2"])
    await assert.rejects(fetchLeadHistory(config, sync, { ...day, cursor: bad }, http), { statusCode: 400 });
  assert.equal(requests.length, 2);
  const stuck = { get: async () => ({ data: { objects: [], meta: { next: "/api/kcdr-sr?offset=0" } } }) };
  await assert.rejects(fetchLeadHistory(config, sync, day, stuck), { statusCode: 502 });
});

test("one unreadable record is skipped; a wholly unknown format is still reported", async () => {
  const sync = leadSyncConfig("knowlarity", api);
  const page = await fetchLeadHistory(config, sync, day, { get: provider([call(1), call(2, { uuid: "" })]) });
  assert.equal(page.events.length, 1); assert.deepEqual(page.ignored, { unreadable_record: 1 });
  await assert.rejects(fetchLeadHistory(config, sync, day, { get: provider([call(2, { uuid: "" })]) }), { statusCode: 502 });
});

test("unanswered calls typed Phone are never recorded as a successful contact", () => {
  const read = extra => knowlarityLeads({ ...call(1, extra), type: "CDR", Call_Type: "Incoming", caller_id: "+919876540001", dispnumber: numbers[0] }, { ...config, anyNumber: false, number: numbers[0] }).events[0];
  const missed = read({ agent_number: "Call Missed", destination: "" });
  assert.deepEqual([missed.isMissedCall, missed.contactMade, missed.callStatus], [true, false, "Call Missed"]);
  const left = read({ agent_number: "User Disconnected", destination: "" });
  assert.deepEqual([left.isMissedCall, left.contactMade, left.callStatus], [null, false, "User Disconnected"]);
  const answered = read({}); assert.deepEqual([answered.isMissedCall, answered.contactMade, answered.callStatus], [false, true, "Phone"]);
});

test("a shared account needs a number for each source; invalid numbers are reported", () => {
  assert.deepEqual(leadSyncConfig("knowlarity", api).issues, []);
  const both = { ...api, ...Object.fromEntries(Object.entries(api).map(([key, value]) => [key.replace("KNOWLARITY_", "KNOWLARITY_NEW_"), value])) };
  assert.deepEqual(leadSyncConfig("knowlarity", both).issues, [{ variable: "KNOWLARITY_NUMBER", problem: "required_for_shared_account" }]);
  assert.deepEqual(leadSyncConfig("knowlarity-new", { ...both, KNOWLARITY_NEW_NUMBER: numbers[1] }).issues, []);
  assert.equal(leadSyncConfig("knowlarity", { ...api, KNOWLARITY_NUMBER: "bad" }).issues[0].problem, "invalid_phone_number");
});

test("calls reach the lead list and activity with only API settings, and a repeat import adds nothing", async t => {
  const ctx = await startTestApp({ ...api, KNOWLARITY_ENABLED: "false", KNOWLARITY_NUMBER: "", KNOWLARITY_WEBHOOK_SECRET: "", KNOWLARITY_NEW_SYNC_ENABLED: "false", LEAD_INTEGRATION_USER_ID: "" });
  t.after(() => ctx.stop());
  await applyLeadManagementIndexes(ctx.mongoose.connection.db); await applyLeadEventIndexes(ctx.mongoose.connection.db);
  const owner = await createUserAndLogin(ctx.base, { businessName: "Call History Fleet" }), request = client(ctx.base, owner.token), root = "/leads/integrations";
  const state = async () => (await request("GET", `${root}/status`)).json.data.find(item => item.provider === "knowlarity");
  assert.equal((await state()).sync.state, "ingestion_user_unavailable");
  assert.equal((await request("POST", `${root}/sync/knowlarity`, day)).status, 503);
  process.env.LEAD_INTEGRATION_USER_ID = owner.user.id;
  assert.equal((await state()).sync.state, "configured"); assert.equal((await state()).state, "disabled");
  const original = axios.get; t.after(() => { axios.get = original; });
  axios.get = provider([call(1), call(1, { uuid: "uuid-1b", agent_number: "Call Missed", destination: "", start_time: "2026-12-21 12:00:00+05:30" }), call(2, { knowlarity_number: numbers[1] }), call(3)]);
  const run = async () => { const total = { created: 0, attached: 0, replayed: 0 }; let cursor = null;
    do { const { status, json } = await request("POST", `${root}/sync/knowlarity`, { ...day, limit: 2, ...(cursor ? { cursor } : {}) });
      assert.equal(status, 200, JSON.stringify(json)); for (const key of Object.keys(total)) total[key] += json[key]; cursor = json.pagination.cursor; } while (cursor);
    return total; };
  assert.deepEqual(await run(), { created: 4, attached: 0, replayed: 0 });
  assert.deepEqual(await run(), { created: 0, attached: 0, replayed: 4 });
  const list = await request("GET", "/leads/manage"); assert.equal(list.status, 200); assert.equal(list.json.data.length, 4);
  const lead = list.json.data.find(item => JSON.stringify(item).includes("+919876540001") && item.missedCall); assert.equal(lead.source, "knowlarity");
  const detail = await request("GET", `/leads/manage/${lead._id || lead.id}`);
  assert.equal(detail.json.data.integrationActivity.length, 1); assert.equal(detail.json.data.missedCalls, 1); assert.equal(detail.json.data.needsCallAgain, true);
});
