import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";
import { applyLeadEventIndexes } from "../scripts/migrate-lead-event-indexes.mjs";
import { LEAD_SALES_ROLE } from "../shared/leadManagement.mjs";
import { leadIntegrationConfig, LEAD_PROVIDERS } from "../src/integrations/config.js";

// Synthetic values, not captured customers or deployment credentials. Contracts:
// https://developer.knowlarity.com/ (Notifications / final CDR)
// https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages
// https://docs.wati.io/reference/message-received
const env = {
  KNOWLARITY_ENABLED: "true", KNOWLARITY_NUMBER: "+919876500001",
  KNOWLARITY_WEBHOOK_SECRET: "isolation-knowlarity-fixture-secret-001",
  KNOWLARITY_NEW_ENABLED: "true", KNOWLARITY_NEW_NUMBER: "+919876500002",
  KNOWLARITY_NEW_WEBHOOK_SECRET: "isolation-knowlarity-new-fixture-secret",
  WHATSAPP_BUSINESS_ENABLED: "true", WHATSAPP_PHONE_NUMBER_ID: "100000001",
  WHATSAPP_BUSINESS_ACCOUNT_ID: "100000002", WHATSAPP_APP_SECRET: "isolation-meta-fixture-app-secret",
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: "isolation-meta-fixture-verify-token",
  WATI_ENABLED: "true", WATI_PHONE_NUMBER: "+919876500003",
  WATI_WEBHOOK_SECRET: "isolation-wati-fixture-receiver-secret",
};
const providers = Object.keys(LEAD_PROVIDERS);
const instant = "2026-12-26T04:30:00.000Z";
const seconds = String(Date.parse(instant) / 1000);
const phone = index => `+91987655${String(index).padStart(4, "0")}`;
const source = provider => LEAD_PROVIDERS[provider].source;
const eventId = (provider, id) => provider.startsWith("knowlarity") ? id : `wamid.${provider}-${id}`;
function fixture(provider, id, number) {
  if (provider.startsWith("knowlarity")) return {
    type: "CDR", Call_Type: "Incoming", uuid: id, caller_id: number,
    dispnumber: env[`${LEAD_PROVIDERS[provider].prefix}_NUMBER`],
    start_time: "2026-12-26 10:00:00+05:30", timezone_offset: "+0530",
    business_call_type: "Agent Missed", call_duration: 0,
  };
  if (provider === "wati") return {
    id: `record-${id}`, whatsappMessageId: eventId(provider, id), conversationId: `thread-${number}`,
    created: instant, eventType: "message", owner: false, type: "text", text: `Incoming ${id}`,
    timestamp: seconds, channelPhoneNumber: env.WATI_PHONE_NUMBER.slice(1), waId: number.slice(1),
    senderName: "Incoming customer", bsuid: `HK.fixture-${number.slice(1)}`,
  };
  return { object: "whatsapp_business_account", entry: [{ id: env.WHATSAPP_BUSINESS_ACCOUNT_ID,
    changes: [{ field: "messages", value: { messaging_product: "whatsapp",
      metadata: { phone_number_id: env.WHATSAPP_PHONE_NUMBER_ID },
      contacts: [{ wa_id: number.slice(1), user_id: `US.fixture-${number.slice(1)}`, profile: { name: "Incoming customer" } }],
      messages: [{ id: eventId(provider, id), from: number.slice(1), from_user_id: `US.fixture-${number.slice(1)}`,
        timestamp: seconds, type: "text", text: { body: `Incoming ${id}` } }],
    } }] }] };
}

test("example environment covers every enabled webhook receiver without requiring outbound credentials", async () => {
  const example = await readFile(new URL("../.env.example", import.meta.url), "utf8");
  const names = new Set([...example.matchAll(/^([A-Z][A-Z_0-9]*)=/gm)].map(match => match[1]));
  for (const provider of providers) {
    const missing = leadIntegrationConfig(provider, { [`${LEAD_PROVIDERS[provider].prefix}_ENABLED`]: "true" });
    for (const issue of missing.issues) assert.ok(names.has(issue.variable), issue.variable);
    assert.deepEqual(leadIntegrationConfig(provider, { ...env, LEAD_INTEGRATION_USER_ID: "000000000000000000000001" }).issues, []);
    assert.deepEqual(leadIntegrationConfig(provider, {}).issues, []);
  }
});

test("all four Fleet providers create, match and deduplicate VercelLead documents without reading legacy collections", async t => {
  const ctx = await startTestApp(env, { monitorCommands: true });
  t.after(() => ctx.stop());
  const owner = await createUserAndLogin(ctx.base, { businessName: "Provider isolation fixtures" });
  const executive = await createUserAndLogin(ctx.base, { businessName: "Provider isolation fixtures", role: LEAD_SALES_ROLE });
  process.env.LEAD_INTEGRATION_USER_ID = owner.user.id;
  const api = client(ctx.base, owner.token), db = ctx.mongoose.connection.db;
  const { default: VercelLead } = await import("../src/models/vercelLead.model.js");
  const { default: LegacyLead } = await import("../src/models/lead.model.js");
  const { default: Event } = await import("../src/models/leadIntegrationEvent.model.js");
  const { default: axios } = await import("axios");
  assert.equal(VercelLead.collection.name, "vercelLeads");
  assert.equal(LegacyLead.collection.name, "leads");
  assert.equal(VercelLead.db, LegacyLead.db);
  assert.equal(Event.schema.path("lead").options.ref, "VercelLead");
  assert.equal(Event.schema.path("candidateLeads").getEmbeddedSchemaType().options.ref, "VercelLead");
  const actor = new ctx.mongoose.Types.ObjectId(owner.user.id);
  const legacyNames = ["leads", "leadintegrationevents", "leadintegrationhealths", "leadactivities", "leadhistories"];
  const legacyIds = new Set();
  for (const [index, provider] of providers.entries()) {
    const id = new ctx.mongoose.Types.ObjectId(); legacyIds.add(String(id));
    // Matching phone AND matching external receipt must not suppress a Fleet lead.
    await db.collection("leads").insertOne({ _id: id, company: actor, createdBy: actor, source: source(provider),
      externalLeadId: eventId(provider, "first"), mobileNumber: phone(index), status: "Enquiry",
      customerName: "Legacy customer", isDeleted: false, legacyMarker: provider });
    await db.collection("leadintegrationevents").insertOne({ kind: "event", businessName: "Provider isolation fixtures",
      provider, externalEventId: eventId(provider, "first"), phoneNumber: phone(index), lead: id, status: "processed" });
  }
  for (const name of legacyNames.slice(2)) await db.collection(name).insertOne({ legacyMarker: name });
  const before = await Promise.all(legacyNames.map(name => db.collection(name).find({}).toArray()));
  const legacyIndexes = await LegacyLead.collection.indexes();
  const forbidden = [], mongo = ctx.mongoose.connection.getClient();
  const monitor = ({ commandName, command }) => {
    const collection = command[commandName];
    if (legacyNames.includes(collection)) forbidden.push({ command: commandName, collection });
  };
  mongo.on("commandStarted", monitor);
  t.after(() => mongo.off("commandStarted", monitor));
  await applyLeadManagementIndexes(db); await applyLeadEventIndexes(db);
  assert.equal(await VercelLead.countDocuments(), 0);
  const post = async (provider, payload) => {
    const raw = JSON.stringify(payload), secret = env[`${LEAD_PROVIDERS[provider].prefix}_WEBHOOK_SECRET`];
    const response = await fetch(`${ctx.base}/leads/integrations/webhooks/${provider}${provider === "whatsapp-business" ? "" : `?token=${encodeURIComponent(secret)}`}`, {
      method: "POST", headers: { "Content-Type": "application/json", ...(provider === "whatsapp-business"
        ? { "X-Hub-Signature-256": `sha256=${createHmac("sha256", env.WHATSAPP_APP_SECRET).update(raw).digest("hex")}` } : {}) }, body: raw,
    });
    return { status: response.status, json: await response.json() };
  };
  const fleetIds = new Map();
  for (const [index, provider] of providers.entries()) {
    await t.test(`${provider}: authenticated callback creates only a Vercel enquiry using reliable provider fields`, async () => {
      const result = await post(provider, fixture(provider, "first", phone(index)));
      assert.equal(result.status, 200, JSON.stringify(result.json)); assert.equal(result.json.created, 1);
      const lead = await VercelLead.findOne({ source: source(provider), externalLeadId: eventId(provider, "first") }).lean();
      assert.ok(lead); fleetIds.set(provider, String(lead._id)); assert.equal(legacyIds.has(String(lead._id)), false);
      assert.equal(lead.mobileNumber, phone(index)); assert.equal(lead.source, source(provider));
      assert.equal(lead.leadDate.toISOString(), instant); assert.equal(lead.leadTime, "10:00");
      assert.equal(lead.status, "Enquiry"); assert.equal(lead.priority, "medium");
      const call = provider.startsWith("knowlarity");
      assert.equal(lead.customerName, call ? null : "Incoming customer");
      assert.equal(lead.whatsapp, call ? null : provider === "wati" ? "Wati" : "Yes");
      assert.equal(lead.missedCall, call ? true : null); assert.equal(lead.needsCallAgain, call ? true : null);
      assert.equal(lead.lastContactedDate?.toISOString() || null, call ? null : instant);
      assert.equal(lead.externalContactId, call ? null : `${provider === "wati" ? "HK" : "US"}.fixture-${phone(index).slice(1)}`);
      for (const field of ["leadOwner", "strategyPreparedBy", "vehicleName", "fromDate", "toDate", "totalDays", "residents",
        "objections", "strategyForClosing", "assigned", "reasonForDealLoss"]) assert.equal(lead[field], null, field);
      const entry = await Event.findOne({ kind: "event", provider, externalEventId: eventId(provider, "first") }).lean();
      assert.equal(String(entry.lead), String(lead._id)); assert.equal(entry.message, call ? null : "Incoming first");
      assert.equal(entry.callDuration, call ? 0 : null);
      const detail = await api("GET", `/leads/manage/${lead._id}?historyPage=1`);
      assert.equal(detail.status, 200); assert.equal(detail.json.data.integrationActivity.length, 1);
      assert.deepEqual(forbidden, []);
    });
    await t.test(`${provider}: repeated and concurrent callbacks have one durable event and no duplicate lead`, async () => {
      const results = await Promise.all(Array.from({ length: 3 }, () => post(provider, fixture(provider, "first", phone(index)))));
      assert.ok(results.every(result => result.status === 200 && result.json.replayed === 1), JSON.stringify(results));
      assert.equal(await Event.countDocuments({ kind: "event", provider, externalEventId: eventId(provider, "first") }), 1);
      assert.equal(await VercelLead.countDocuments({ mobileNumber: phone(index) }), 1);
      assert.equal((await VercelLead.findById(fleetIds.get(provider)).lean()).missedCalls, provider.startsWith("knowlarity") ? 1 : 0);
      assert.deepEqual(forbidden, []);
    });
    await t.test(`${provider}: subsequent activity preserves manual fields, staff and the original source`, async () => {
      const id = fleetIds.get(provider), current = await VercelLead.findById(id).lean();
      const update = await api("PATCH", `/leads/manage/${id}`, { version: current.__v, name: "Operator corrected name", status: "Negotiation",
        priority: "High", leadOwner: executive.user.id, strategyPreparedBy: executive.user.id, vehicleRequired: "Manual vehicle",
        fromDate: "2026-12-29", toDate: "2027-01-02", residents: "Local", whatsapp: "No", closingStrategy: "Manual strategy",
        conversationSummary: "Manual summary", detailedConversation: "Manual conversation", remarksFeedback: "Manual remarks" });
      assert.equal(update.status, 200, JSON.stringify(update.json));
      const beforeEvent = await VercelLead.findById(id).lean();
      const result = await post(provider, fixture(provider, "second", phone(index)));
      const call = provider.startsWith("knowlarity"); // Every call is its own lead; a message joins the open one.
      assert.equal(result.status, 200, JSON.stringify(result.json)); assert.equal(result.json[call ? "created" : "attached"], 1);
      const afterEvent = await VercelLead.findById(id).lean();
      for (const field of ["customerName", "source", "status", "priority", "leadOwner", "strategyPreparedBy", "vehicleName", "fromDate",
        "toDate", "totalDays", "residents", "whatsapp", "strategyForClosing", "conversationSummary", "detailedConversation", "remarksFeedback",
        "externalLeadId", "externalContactId", "leadDate", "leadTime"]) assert.deepEqual(afterEvent[field], beforeEvent[field], field);
      const detail = await api("GET", `/leads/manage/${id}`);
      assert.equal(detail.status, 200); assert.equal(detail.json.data.integrationActivity.length, call ? 1 : 2);
      assert.equal(await VercelLead.countDocuments({ mobileNumber: phone(index) }), call ? 2 : 1); assert.deepEqual(forbidden, []);
    });
    await t.test(`${provider}: a closed enquiry stays closed and a separate enquiry may share its phone`, async () => {
      const id = fleetIds.get(provider), lead = await VercelLead.findById(id).lean();
      assert.equal((await api("PATCH", `/leads/manage/${id}`, { version: lead.__v, status: "Booking Confirmed" })).status, 200);
      const result = await post(provider, fixture(provider, "new-enquiry", phone(index)));
      assert.equal(result.status, 200, JSON.stringify(result.json)); assert.equal(result.json.created, 1);
      assert.equal(await VercelLead.countDocuments({ mobileNumber: phone(index) }), provider.startsWith("knowlarity") ? 3 : 2);
      assert.equal((await VercelLead.findById(id).lean()).status, "Booking confirmed");
      assert.deepEqual(forbidden, []);
    });
  }

  // Existing opt-in sync endpoints are tested with mocks only. Nothing is fetched
  // from a provider, automatically scheduled, or imported into a deployment DB.
  for (const [index, provider] of ["knowlarity", "knowlarity-new", "wati"].entries()) {
    await t.test(`${provider}: existing authorized sync shares Vercel matching and webhook idempotency`, async () => {
      const prefix = LEAD_PROVIDERS[provider].prefix, number = phone(index + 10), id = `sync-${provider}`;
      Object.assign(process.env, { [`${prefix}_SYNC_ENABLED`]: "true", [`${prefix}_SYNC_API_BASE_URL`]: "https://provider.example.invalid",
        [`${prefix}_API_CHANNEL`]: "Basic", [`${prefix}_API_KEY`]: "fixture-api-key", [`${prefix}_API_AUTHORIZATION`]: "fixture-authorization" });
      const originalGet = axios.get, requests = [];
      axios.get = async (url, options) => {
        requests.push({ url, options });
        return { data: provider === "wati" ? { message_list: [{ id: `record-${id}`, event_type: "message", owner: false, type: "text",
          text: `Incoming ${id}`, timestamp: instant, conversation_id: `thread-${number}` }] }
          : { objects: [{ ...fixture(provider, id, number), Call_Type: false }], meta: { next: null } } };
      };
      try {
        const body = provider === "wati" ? { phoneNumber: number, page: 1, limit: 25 } : { from: "2026-12-26", to: "2026-12-26", limit: 25 };
        const first = await api("POST", `/leads/integrations/sync/${provider}`, body);
        assert.equal(first.status, 200, JSON.stringify(first.json)); assert.equal(first.json.created, 1);
        assert.equal(requests.length, 1);
        assert.equal((await api("POST", `/leads/integrations/sync/${provider}`, body)).json.replayed, 1);
        const replay = await post(provider, fixture(provider, id, number));
        assert.equal(replay.status, 200); assert.equal(replay.json.replayed, 1);
        const lead = await VercelLead.findOne({ mobileNumber: number }).lean();
        assert.ok(lead); assert.equal(lead.source, source(provider)); assert.equal(lead.whatsapp, provider === "wati" ? "Wati" : null);
        assert.equal(await VercelLead.countDocuments({ mobileNumber: number }), 1);
        assert.equal(await Event.countDocuments({ kind: "event", lead: lead._id, status: "processed" }), 1);
        assert.deepEqual(forbidden, []);
      } finally { axios.get = originalGet; process.env[`${prefix}_SYNC_ENABLED`] = "false"; }
    });
  }
  await t.test("all provider enable flags and missing credentials fail safely without writes", async () => {
    const count = await VercelLead.countDocuments(), events = await Event.countDocuments();
    for (const provider of providers) {
      const prefix = LEAD_PROVIDERS[provider].prefix, secretName = provider === "whatsapp-business" ? "WHATSAPP_APP_SECRET" : `${prefix}_WEBHOOK_SECRET`;
      process.env[`${prefix}_ENABLED`] = "false";
      assert.equal((await post(provider, fixture(provider, "disabled", phone(20)))).status, 404);
      process.env[`${prefix}_ENABLED`] = "true";
      const saved = process.env[secretName]; process.env[secretName] = "";
      try { assert.equal((await post(provider, fixture(provider, "missing", phone(20)))).status, 503); }
      finally { process.env[secretName] = saved; }
    }
    assert.equal(await VercelLead.countDocuments(), count); assert.equal(await Event.countDocuments(), events);
  });
  assert.equal(ctx.watiCalls.length, 0, "incoming leads never send customer messages");
  assert.deepEqual(forbidden, []);
  mongo.off("commandStarted", monitor);
  assert.deepEqual(await Promise.all(legacyNames.map(name => db.collection(name).find({}).toArray())), before);
  assert.deepEqual(await LegacyLead.collection.indexes(), legacyIndexes);
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map(item => item.name);
  assert.ok(names.includes("leads"));
  assert.deepEqual(names.filter(name => name.toLowerCase() === "vercelleads"), ["vercelLeads"],
    "all four providers and supported mocked syncs use the exact Fleet collection without a lowercase alias");
});
