import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";
import { applyLeadEventIndexes } from "../scripts/migrate-lead-event-indexes.mjs";
import { leadIntegrationConfig } from "../src/integrations/config.js";
import { leadSyncConfig, fetchLeadHistory } from "../src/integrations/lead-sync.service.js";
import { PERMISSIONS } from "../shared/rbacPermissionRegistry.mjs";

// Synthetic values, with field names/types from the official CDR, Meta messages,
// Wati Message Received and Wati V3 Get messages examples. See the deployment doc.
const env = {
  KNOWLARITY_ENABLED: "true", KNOWLARITY_NUMBER: "+919876500001", KNOWLARITY_WEBHOOK_SECRET: "knowlarity-fixture-receiver-secret-001",
  KNOWLARITY_NEW_ENABLED: "true", KNOWLARITY_NEW_NUMBER: "+919876500002", KNOWLARITY_NEW_WEBHOOK_SECRET: "knowlarity-new-fixture-receiver-secret",
  WHATSAPP_BUSINESS_ENABLED: "true", WHATSAPP_PHONE_NUMBER_ID: "100000001", WHATSAPP_BUSINESS_ACCOUNT_ID: "100000002",
  WHATSAPP_APP_SECRET: "fixture-meta-app-secret", WHATSAPP_WEBHOOK_VERIFY_TOKEN: "fixture-meta-verify-token",
  WATI_ENABLED: "true", WATI_PHONE_NUMBER: "+919876500003", WATI_WEBHOOK_SECRET: "wati-fixture-receiver-secret-00000001",
};
const phone = suffix => `+91987654${String(suffix).padStart(4, "0")}`;
const wati = (id, number, extra = {}) => ({ id: `record-${id}`, whatsappMessageId: `wamid.${id}`, conversationId: null,
  eventType: "message", owner: false, channelPhoneNumber: env.WATI_PHONE_NUMBER.slice(1), waId: number.slice(1),
  timestamp: "1798259400", senderName: "Incoming customer", type: "text", text: "Do you have a vehicle?", ...extra });
const meta = (id, number, extra = {}) => ({ object: "whatsapp_business_account", entry: [{ id: env.WHATSAPP_BUSINESS_ACCOUNT_ID,
  changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: env.WHATSAPP_PHONE_NUMBER_ID },
    contacts: [{ wa_id: number.slice(1), profile: { name: "Incoming customer" } }],
    messages: [{ id: `wamid.${id}`, from: number.slice(1), timestamp: "1798259400", type: "text", text: { body: "Do you have a vehicle?" }, ...extra }] } }] }] });
const cdr = (id, number, extra = {}) => ({ type: "CDR", Call_Type: "Incoming", uuid: id, caller_id: number,
  dispnumber: env.KNOWLARITY_NUMBER, start_time: "2026-12-26 10:00:00+05:30", business_call_type: "Agent Missed", call_duration: "0", ...extra });

test("Wati contact configuration needs no receiver while message-history fetching is rejected", async () => {
  assert.equal(leadSyncConfig("whatsapp-business", {}).supported, false);
  assert.deepEqual(leadSyncConfig("wati", {}), { supported: true, enabled: false, issues: [] });
  const missing = leadSyncConfig("wati", { WATI_API_LEADS_URL: "https://workspace.wati.invalid/account" });
  assert.deepEqual(missing.issues, [{ variable: "WATI_API_LEADS_TOKEN", problem: "required" }]);
  const sync = leadSyncConfig("wati", { WATI_API_LEADS_URL: "https://workspace.wati.invalid/account", WATI_API_LEADS_TOKEN: "fixture-api-token" });
  assert.deepEqual(sync.issues, []);
  let calls = 0;
  await assert.rejects(fetchLeadHistory({ provider: "wati" }, sync, { phoneNumber: "+6561234567" }, { get: async () => { calls++; } }), { statusCode: 400 });
  assert.equal(calls, 0);
});

test("durable provider events handle matching, retries, conversations, cross-provider duplicates and manual review", async t => {
  const ctx = await startTestApp(env); t.after(() => ctx.stop());
  const { default: Lead } = await import("../src/models/vercelLead.model.js");
  const { default: Event } = await import("../src/models/leadIntegrationEvent.model.js");
  const { default: axios } = await import("axios");
  const owner = await createUserAndLogin(ctx.base, { businessName: "Webhook Event Fleet" });
  const sales = await createUserAndLogin(ctx.base, { businessName: "Webhook Event Fleet", role: "SALES_EXECUTIVE" });
  const foreign = await createUserAndLogin(ctx.base, { businessName: "Different Webhook Fleet" });
  const api = client(ctx.base, owner.token), salesApi = client(ctx.base, sales.token), foreignApi = client(ctx.base, foreign.token);
  process.env.LEAD_INTEGRATION_USER_ID = owner.user.id;
  await applyLeadManagementIndexes(ctx.mongoose.connection.db); await applyLeadEventIndexes(ctx.mongoose.connection.db);
  const root = "/leads/integrations";
  const post = async (provider, payload) => {
    const config = leadIntegrationConfig(provider), body = JSON.stringify(payload);
    const response = await fetch(`${ctx.base}${root}/webhooks/${provider}${provider === "whatsapp-business" ? "" : `?token=${config.webhookSecret}`}`, {
      method: "POST", headers: { "Content-Type": "application/json", ...(provider === "whatsapp-business" ? {
        "X-Hub-Signature-256": `sha256=${createHmac("sha256", env.WHATSAPP_APP_SECRET).update(body).digest("hex")}` } : {}) }, body,
    });
    return { status: response.status, json: await response.json() };
  };
  const manual = (number, values = {}) => Lead.create({ mobileNumber: number, source: "manual", company: owner.user.id, createdBy: owner.user.id, ...values });
  const eventsFor = number => Event.find({ kind: "event", phoneNumber: number }).sort({ createdAt: 1 }).lean();
  await api("PUT", "/auth/roles/SALES_EXECUTIVE/permissions", { permissions: { [PERMISSIONS.leads.view]: true, [PERMISSIONS.leads.create]: true, [PERMISSIONS.leads.edit]: true } });

  await t.test("different simultaneous first messages serialize phone matching; repeated deliveries have one activity", async () => {
    const number = phone(1);
    const results = await Promise.all([post("wati", wati("concurrent-a", number)), post("wati", wati("concurrent-b", number))]);
    assert.ok(results.every(result => result.status === 200), JSON.stringify(results));
    assert.equal(results.reduce((sum, result) => sum + result.json.created, 0), 1);
    assert.equal(results.reduce((sum, result) => sum + result.json.attached, 0), 1);
    assert.equal(await Lead.countDocuments({ mobileNumber: number }), 1); assert.equal((await eventsFor(number)).length, 2);
    const repeated = await Promise.all(Array.from({ length: 5 }, () => post("wati", wati("concurrent-a", number))));
    assert.ok(repeated.every(result => result.status === 200 && result.json.replayed === 1));
    assert.equal((await eventsFor(number)).length, 2);
  });

  await t.test("activity preserves manual source, rental details, staff, name, priority, strategy and status", async () => {
    const number = phone(2), lead = await manual(number, { customerName: "Manual name", status: "Negotiation", priority: "high",
      vehicleName: "Manually selected vehicle", fromDate: "2026-12-29", toDate: "2027-01-02", leadOwner: sales.user.id,
      strategyPreparedBy: sales.user.id, strategyForClosing: "Manual closing plan", lastContactedDate: "2026-12-27T00:00:00Z" });
    assert.equal((await post("wati", wati("manual-preserve", number))).json.attached, 1);
    const stored = await Lead.findById(lead._id).lean();
    for (const field of ["customerName", "status", "priority", "source", "vehicleName", "strategyForClosing"]) assert.equal(stored[field], lead[field]);
    assert.equal(String(stored.leadOwner), sales.user.id); assert.equal(String(stored.strategyPreparedBy), sales.user.id);
    assert.equal(stored.fromDate.toISOString(), lead.fromDate.toISOString()); assert.equal(stored.lastContactedDate.toISOString(), "2026-12-27T00:00:00.000Z");
    const detail = await salesApi("GET", `/leads/manage/${lead._id}`); assert.equal(detail.status, 200);
    assert.equal(detail.json.data.integrationActivity[0].message, "Do you have a vehicle?"); assert.equal(detail.json.data.integrationActivity[0].source, "wati");
    assert.equal(detail.json.data.integrationActivity[0].externalContactId, undefined);
    assert.equal((await foreignApi("GET", `/leads/manage/${lead._id}`)).status, 404);
  });

  await t.test("confirmed missed calls increment once and never update last contacted; connected calls require evidence", async () => {
    const number = phone(3), first = await post("knowlarity", cdr("missed", number)); assert.equal(first.json.created, 1);
    const lead = await Lead.findOne({ mobileNumber: number }).lean();
    assert.equal(lead.missedCalls, 1); assert.equal(lead.needsCallAgain, true); assert.equal(lead.lastContactedDate, null); assert.equal(lead.whatsapp, null);
    assert.equal((await post("knowlarity", cdr("missed", number))).json.replayed, 1);
    assert.equal((await post("knowlarity", cdr("connected", number, { business_call_type: "Phone", call_duration: "42", start_time: "2026-12-26 11:00:00+05:30" }))).json.attached, 1);
    const stored = await Lead.findById(lead._id).lean(); assert.equal(stored.missedCalls, 1); assert.equal(stored.lastContactedDate.toISOString(), "2026-12-26T05:30:00.000Z");
    const event = (await eventsFor(number)).find(item => item.externalEventId === "connected"); assert.equal(event.callStatus, "Phone"); assert.equal(event.callDuration, 42);
    assert.equal((await post("knowlarity", cdr("unknown", number, { business_call_type: "Voicemail", start_time: "2026-12-26 12:00:00+05:30" }))).json.attached, 1);
    assert.deepEqual((await Lead.findById(lead._id).lean()).lastContactedDate, stored.lastContactedDate); assert.equal(await Lead.countDocuments({ mobileNumber: number }), 1);
  });

  await t.test("Meta and Wati common WAMIDs deduplicate in either order and during a race", async () => {
    for (const [suffix, order] of [[4, ["wati", "whatsapp-business"]], [5, ["whatsapp-business", "wati"]], [6, null]]) {
      const number = phone(suffix), id = `shared-${suffix}`, send = provider => post(provider, provider === "wati" ? wati(id, number) : meta(id, number));
      const results = order ? [await send(order[0]), await send(order[1])] : await Promise.all([send("wati"), send("whatsapp-business")]);
      assert.ok(results.every(result => result.status === 200)); assert.equal(results.reduce((sum, result) => sum + result.json.created, 0), 1);
      const events = await eventsFor(number); assert.equal(events.length, 2); assert.equal(events.filter(event => event.status === "processed").length, 1);
      assert.equal(events.filter(event => event.status === "duplicate").length, 1); assert.equal(String(events[0].lead), String(events[1].lead));
      const lead = await Lead.findOne({ mobileNumber: number }).lean(); assert.equal(lead.source, order?.[0] === "whatsapp-business" ? "whatsapp_business" : events.find(event => event.status === "processed").source);
    }
  });

  await t.test("ambiguous matches persist for manager review, deduplicate, and resolve once without changing another lead", async () => {
    const number = phone(7), a = await manual(number, { vehicleName: "Rental A" }), b = await manual(number, { vehicleName: "Rental B" });
    const first = await post("wati", wati("ambiguous", number)); assert.equal(first.status, 200); assert.equal(first.json.needsReview, 1);
    assert.equal(await Lead.countDocuments({ mobileNumber: number }), 2); assert.equal((await post("wati", wati("ambiguous", number))).json.replayed, 1);
    assert.equal((await post("whatsapp-business", meta("ambiguous", number))).json.replayed, 1);
    const [entry] = (await eventsFor(number)).filter(event => event.status === "needs_review"); assert.equal(entry.lead, null);
    assert.equal((await api("GET", `${root}/status`)).json.needsReview, 1);
    const queue = await api("GET", `${root}/reviews`); assert.equal(queue.status, 200); assert.equal(queue.json.data[0].candidateLeads.length, 2);
    assert.equal((await salesApi("GET", `${root}/reviews`)).status, 403); assert.equal((await foreignApi("GET", `${root}/reviews`)).json.pagination.total, 0);
    assert.equal((await foreignApi("POST", `${root}/reviews/${entry._id}/resolve`, { leadId: String(a._id) })).status, 404);
    assert.equal((await api("POST", `${root}/reviews/${entry._id}/resolve`, { leadId: String(a._id), createNew: true })).status, 400);
    const resolve = () => api("POST", `${root}/reviews/${entry._id}/resolve`, { leadId: String(b._id) });
    assert.equal((await resolve()).status, 200); assert.equal((await resolve()).json.replayed, true);
    const events = await eventsFor(number); assert.ok(events.every(event => String(event.lead) === String(b._id)));
    assert.equal((await Lead.findById(a._id).lean()).__v, 0); assert.equal((await api("GET", `${root}/reviews`)).json.pagination.total, 0);
    assert.equal((await api("GET", `/leads/manage/${b._id}`)).json.data.integrationActivity.length, 1);
    assert.equal((await post("wati", wati("ambiguous-independent", number))).json.needsReview, 1);
    const pending = await Event.findOne({ externalEventId: "wamid.ambiguous-independent" }).lean();
    assert.equal((await salesApi("POST", `${root}/reviews/${pending._id}/resolve`, { createNew: true })).status, 403);
    assert.equal((await api("POST", `${root}/reviews/${pending._id}/resolve`, { createNew: true })).json.created, true);
    assert.equal((await api("POST", `${root}/reviews/${pending._id}/resolve`, { createNew: true })).json.replayed, true);
    assert.equal(await Lead.countDocuments({ mobileNumber: number }), 3);
  });

  await t.test("provider threads disambiguate independent enquiries; Meta reply context resolves a known message", async () => {
    const number = phone(8), a = await manual(number), other = await manual(number);
    assert.equal((await post("wati", wati("thread-a-1", number, { conversationId: "thread-a" }))).json.needsReview, 1);
    const [review] = await eventsFor(number); assert.equal((await api("POST", `${root}/reviews/${review._id}/resolve`, { leadId: String(a._id) })).status, 200);
    assert.equal((await post("wati", wati("thread-b-1", number, { conversationId: "thread-b" }))).json.attached, 1);
    assert.equal(await Lead.countDocuments({ mobileNumber: number }), 2);
    assert.equal((await post("wati", wati("thread-a-2", number, { conversationId: "thread-a" }))).json.attached, 1);
    assert.equal((await post("whatsapp-business", meta("reply-b", number, { context: { from: env.WATI_PHONE_NUMBER.slice(1), id: "wamid.thread-b-1" } }))).json.attached, 1);
    const events = await eventsFor(number), b = events.find(event => event.externalEventId === "wamid.thread-b-1");
    assert.equal(String(b.lead), String(other._id)); assert.equal(String(events.find(event => event.externalEventId === "wamid.thread-a-2").lead), String(a._id));
    assert.equal(String(events.find(event => event.externalEventId === "wamid.reply-b").lead), String(b.lead));
    await Lead.updateOne({ _id: b.lead }, { $set: { status: "Booking confirmed" } });
    assert.equal((await post("wati", wati("thread-b-later", number, { conversationId: "thread-b" }))).json.attached, 1);
    assert.equal(await Lead.countDocuments({ mobileNumber: number }), 2);
    assert.equal((await Lead.findById(b.lead).lean()).status, "Booking confirmed");
  });

  await t.test("closed, booked and archived leads are never reopened; historical receiver IDs seed receipts safely", async () => {
    const number = phone(9), closed = await manual(number, { status: "Deal lost" });
    const first = await post("wati", wati("closed-new", number)); assert.equal(first.json.attached, 1); assert.equal((await Lead.findById(closed._id).lean()).status, "Deal lost");
    // An archived record stays archived; the customer gets a visible one, not counted as new.
    await Lead.updateOne({ _id: closed._id }, { $set: { isDeleted: true } }); assert.equal((await post("wati", wati("after-archive", number))).json.created, 1);
    const visible = await Lead.findOne({ mobileNumber: number, isDeleted: false }).lean(); assert.equal(visible.newLeadAt, null); assert.ok(visible.firstContactAt);
    assert.equal((await post("wati", wati("closed-new", number))).json.replayed, 1); assert.equal(await Lead.countDocuments({ mobileNumber: number }), 2);
    assert.equal((await Lead.findById(closed._id).lean()).status, "Deal lost");
    const legacy = await Lead.create({ mobileNumber: phone(10), company: owner.user.id, createdBy: owner.user.id, source: "wati", externalLeadId: "wamid.legacy", status: "Booking confirmed", conversationSummary: "Already received" });
    assert.equal((await post("wati", wati("legacy", phone(10)))).json.replayed, 1);
    assert.equal((await Lead.findById(legacy._id).lean()).conversationSummary, "Already received"); assert.equal((await eventsFor(phone(10))).length, 1);
    assert.equal((await eventsFor(phone(10)))[0].status, "ignored", "a legacy replay does not create a second conversation entry");
  });

  await t.test("long incoming text is preserved in the event history without replacing a manual summary", async () => {
    const message = "An incoming message. ".repeat(250), number = phone(15);
    const lead = await manual(number, { conversationSummary: "Manual conversation summary" });
    assert.equal((await post("wati", wati("full-content", number, { text: message }))).json.attached, 1);
    assert.equal((await eventsFor(number))[0].message, message);
    assert.equal((await Lead.findById(lead._id).lean()).conversationSummary, "Manual conversation summary");
  });

  await t.test("a failed event commit rolls back lead creation and returns a retriable error", async () => {
    const create = Event.create;
    Event.create = async function (documents, options) {
      if (documents[0]?.externalEventId === "wamid.rollback") throw new Error("Simulated persistence failure");
      return create.call(this, documents, options);
    };
    try { assert.equal((await post("wati", wati("rollback", phone(11)))).status, 500); }
    finally { Event.create = create; }
    assert.equal(await Lead.countDocuments({ mobileNumber: phone(11) }), 0); assert.equal((await eventsFor(phone(11))).length, 0);
    assert.equal((await post("wati", wati("rollback", phone(11)))).json.created, 1);
    const [stored] = await eventsFor(phone(11));
    await assert.rejects(Event.collection.insertOne({ ...stored, _id: new ctx.mongoose.Types.ObjectId() }), { code: 11000 });
  });

  await t.test("authorized Wati contacts use stable identifiers without fetching message history", async () => {
    process.env.WATI_API_LEADS_URL = "https://workspace.wati.invalid/account";
    process.env.WATI_API_LEADS_TOKEN = "fixture-contacts-only-token";
    const original = axios.get, calls = [];
    axios.get = async (url, options) => {
      calls.push({ url, options });
      return { data: { result: "success", contact_list: [{ id: "history-contact", fullName: "Imported contact", phone: phone(12), created: "Dec-26-2026", lastUpdated: "2026-12-26T04:30:00Z" }],
        link: { total: 1, pageNumber: 1, pageSize: 1000, nextPage: null } } };
    };
    try {
      assert.equal((await client(ctx.base)("POST", `${root}/sync/wati`, {})).status, 401);
      assert.equal((await salesApi("POST", `${root}/sync/wati`, {})).status, 403);
      assert.equal((await foreignApi("POST", `${root}/sync/wati`, {})).status, 403);
      const first = await api("POST", `${root}/sync/wati`, {});
      assert.equal(first.status, 200); assert.equal(first.json.imported, 1);
      assert.equal((await api("POST", `${root}/sync/wati`, {})).json.duplicates, 1);
      assert.equal((await api("POST", `${root}/sync/wati`, { phoneNumber: phone(12) })).status, 400);
      assert.ok(calls.every(call => call.url === "https://workspace.wati.invalid/account/api/v1/getContacts"));
      const status = await api("GET", `${root}/status`);
      assert.equal(status.json.data.find(row => row.provider === "wati").sync.state, "configured");
      assert.equal(JSON.stringify(status.json).includes("test-token"), false);
    } finally { axios.get = original; }
  });

  await t.test("Knowlarity sync follows documented pagination, rejects foreign cursors and deduplicates CDR callbacks", async () => {
    Object.assign(process.env, { KNOWLARITY_SYNC_ENABLED: "true", KNOWLARITY_SYNC_API_BASE_URL: "https://kpi.knowlarity.com",
      KNOWLARITY_API_CHANNEL: "Basic", KNOWLARITY_API_KEY: "fixture-api-key", KNOWLARITY_API_AUTHORIZATION: "fixture-authorization" });
    const original = axios.get, calls = [];
    axios.get = async (url, options) => { calls.push({ url, options }); return { data: { objects: [{ ...cdr("history-call", phone(13)), type: undefined, Call_Type: false }], meta: { limit: 1, total_count: 2,
      next: new URL(url).searchParams.get("offset") === "0" ? "/api/kcdr-sr?limit=1&offset=1&user_id=1&is_outgoing=0&start_time__gt=2026-12-25T23%3A59%3A59%2B05%3A30" : "" } } }; };
    try {
      const body = { from: "2026-12-26", to: "2026-12-26", limit: 1 };
      const first = await api("POST", `${root}/sync/knowlarity`, body); assert.equal(first.status, 200); assert.equal(first.json.created, 1);
      assert.equal(first.json.pagination.hasMore, true); assert.equal(calls[0].options.headers["x-api-key"], "fixture-api-key");
      const query = index => new URL(calls[index].url).searchParams;
      assert.equal(calls[0].options.headers.start_time, undefined);
      assert.equal(query(0).get("start_time"), "2026-12-25 23:59:59+05:30"); assert.equal(query(0).get("end_time"), "2026-12-27 00:00:00+05:30");
      assert.equal(first.json.pagination.total, 2);
      assert.equal((await api("POST", `${root}/sync/knowlarity`, { ...body, cursor: first.json.pagination.cursor })).json.replayed, 1);
      assert.equal(new URL(calls[1].url).pathname, "/Basic/v1/account/calllog"); assert.equal(query(1).get("offset"), "1");
      assert.equal(query(1).get("start_time"), query(0).get("start_time")); assert.equal(query(1).get("knowlarity_number"), env.KNOWLARITY_NUMBER);
      assert.equal((await post("knowlarity", cdr("history-call", phone(13)))).json.replayed, 1);
      const count = calls.length;
      assert.equal((await api("POST", `${root}/sync/knowlarity`, { ...body, cursor: "https://attacker.invalid/history" })).status, 400);
      assert.equal((await api("POST", `${root}/sync/knowlarity`, { ...body, cursor: "/Basic/v1/account/calllog?api_key=unsafe" })).status, 400);
      assert.equal(calls.length, count);
      assert.equal((await api("POST", `${root}/sync/whatsapp-business`, body)).status, 404);
    } finally { axios.get = original; }
  });

  await t.test("late Wati identity bridges flag previously separate history/Meta receipts for explicit review", async () => {
    const number = phone(16), original = axios.get;
    const recordId = "69282478274a880fe782b216";
    axios.get = async () => ({ data: { message_list: [{ id: recordId, event_type: "message", owner: false,
      type: "text", text: "Earlier history without a WAMID", timestamp: "2026-12-26T04:30:00Z" }] } });
    try {
      // Seed a historically stored receipt directly in the disposable database;
      // the current contact-import API must never fetch message history.
      const { ingestProviderEvent } = await import("../src/integrations/lead-ingestion.service.js");
      const { normalizedEvent } = await import("../src/integrations/normalized-event.js");
      const first = await ingestProviderEvent(normalizedEvent({ provider: "wati" }, { externalEventId: recordId, providerRecordId: recordId,
        eventType: "incoming_message", phoneNumber: number, eventTimestamp: "2026-12-26T04:30:00Z", message: "Earlier history without a WAMID", contactMade: true }),
      { _id: owner.user.id, role: "SUPER_ADMIN", businessName: "Webhook Event Fleet" });
      assert.equal(first.created, true);
      await post("whatsapp-business", meta("late-identity", number));
      const bridge = await post("wati", wati("late-identity", number, { id: recordId }));
      assert.equal(bridge.status, 200); assert.equal(bridge.json.needsReview, 1);
      const review = await Event.findOne({ phoneNumber: number, status: "needs_review" }).lean();
      assert.equal(review.reviewReason, "conflicting_message_identities");
      assert.equal((await post("wati", wati("late-identity", number, { id: recordId }))).json.replayed, 1);
      const lead = await Lead.findOne({ mobileNumber: number }).lean();
      assert.equal((await api("POST", `${root}/reviews/${review._id}/resolve`, { leadId: String(lead._id) })).status, 200);
      const detail = await api("GET", `/leads/manage/${lead._id}`); assert.equal(detail.json.data.integrationActivity.length, 1);
      assert.equal(await Lead.countDocuments({ mobileNumber: number }), 1);
    } finally { axios.get = original; }
  });
});
