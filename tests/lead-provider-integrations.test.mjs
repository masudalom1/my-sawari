import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { leadIntegrationConfig, publicIntegrationConfig, isLeadWebhookRequest, LEAD_PROVIDERS } from "../src/integrations/config.js";
import { knowlarityLeads } from "../src/integrations/knowlarity.adapter.js";
import { whatsappBusinessLeads, verifyMetaSignature } from "../src/integrations/whatsapp-business.adapter.js";
import { watiLeads } from "../src/integrations/wati.adapter.js";
import { applyLeadEventIndexes } from "../scripts/migrate-lead-event-indexes.mjs";
import { providerEventId } from "../src/integrations/payload.js";
import { safeRequestLogPath } from "../src/utils/requestLogging.js";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";
import { PERMISSIONS } from "../shared/rbacPermissionRegistry.mjs";

// Synthetic fixtures following the linked official provider payload contracts.
// No .env contents, customer data, credentials or live provider calls are used.
const env = {
  APP_BASE_URL: "https://fleet-api.example.invalid", LEAD_INTEGRATION_USER_ID: "000000000000000000000001",
  KNOWLARITY_ENABLED: "true", KNOWLARITY_NUMBER: "+919876500001", KNOWLARITY_WEBHOOK_SECRET: "knowlarity-test-receiver-secret-00000001",
  KNOWLARITY_NEW_ENABLED: "true", KNOWLARITY_NEW_NUMBER: "+919876500002", KNOWLARITY_NEW_WEBHOOK_SECRET: "knowlarity-new-test-receiver-secret-0001",
  WHATSAPP_BUSINESS_ENABLED: "true", WHATSAPP_PHONE_NUMBER_ID: "100000001", WHATSAPP_BUSINESS_ACCOUNT_ID: "100000002",
  WHATSAPP_APP_SECRET: "meta-test-app-secret-000000000001", WHATSAPP_WEBHOOK_VERIFY_TOKEN: "meta-test-verify-token-0000000001",
  WATI_ENABLED: "true", WATI_PHONE_NUMBER: "+919876500003", WATI_WEBHOOK_SECRET: "wati-test-receiver-secret-000000000001",
};
const config = provider => leadIntegrationConfig(provider, env);
const cdr = (suffix = "one", overrides = {}) => ({ type: "CDR", Call_Type: "Incoming", uuid: `call-${suffix}`,
  caller_id: "+44 20 7946 0958", dispnumber: env.KNOWLARITY_NUMBER, start_time: "2026-12-26 10:00:00+05:30",
  timezone_offset: "+0530", business_call_type: "Agent Missed", ...overrides });
const watiMessage = (suffix = "one", overrides = {}) => ({ id: `wati-${suffix}`, whatsappMessageId: `wamid.wati-${suffix}`,
  eventType: "message", owner: false, channelPhoneNumber: env.WATI_PHONE_NUMBER.slice(1), waId: "6561234567",
  timestamp: "1798259400", created: "2026-12-26T04:30:01Z", senderName: "Provider contact", type: "text", text: "Is a car available?", ...overrides });
const metaMessage = (suffix = "one", overrides = {}) => ({ id: `wamid.meta-${suffix}`, from: "12025550123", timestamp: "1798259400", type: "text", text: { body: "Need a rental car" }, ...overrides });
const metaPayload = (...messages) => ({ object: "whatsapp_business_account", entry: [{ id: env.WHATSAPP_BUSINESS_ACCOUNT_ID,
  changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: env.WHATSAPP_PHONE_NUMBER_ID },
    contacts: [{ wa_id: "12025550123", profile: { name: "Meta contact" } }], messages } }] }] });
const signature = body => `sha256=${createHmac("sha256", env.WHATSAPP_APP_SECRET).update(body).digest("hex")}`;

test("provider configuration validates only enabled integrations and never serializes credentials", () => {
  for (const provider of Object.keys(LEAD_PROVIDERS)) {
    const disabled = leadIntegrationConfig(provider, { WATI_API_TOKEN: "unused", KNOWLARITY_NUMBER: "bad" });
    assert.equal(disabled.enabled, false); assert.deepEqual(disabled.issues, []);
    const ready = config(provider); assert.deepEqual(ready.issues, []);
    const status = publicIntegrationConfig(ready, env);
    assert.equal(status.state, "configured"); assert.equal(status.liveConnectionVerified, false);
    assert.equal(status.callbackUrl, `${env.APP_BASE_URL}/api/v1/leads/integrations/webhooks/${provider}`);
    for (const secret of [env.KNOWLARITY_WEBHOOK_SECRET, env.KNOWLARITY_NEW_WEBHOOK_SECRET, env.WATI_WEBHOOK_SECRET, env.WHATSAPP_APP_SECRET, env.WHATSAPP_WEBHOOK_VERIFY_TOKEN, env.LEAD_INTEGRATION_USER_ID]) assert.equal(JSON.stringify(status).includes(secret), false);
  }
  const missing = leadIntegrationConfig("wati", { WATI_ENABLED: "true" });
  assert.equal(publicIntegrationConfig(missing).state, "not_configured"); assert.ok(missing.issues.some(issue => issue.variable === "WATI_WEBHOOK_SECRET"));
  assert.equal(leadIntegrationConfig("constructor", env), null);
  assert.equal(publicIntegrationConfig(config("wati"), { APP_BASE_URL: "https://secret@example.invalid/?token=secret" }).callbackUrl, null);
  assert.notEqual(config("knowlarity").number, config("knowlarity-new").number);
  assert.equal(leadIntegrationConfig("knowlarity", { ...env, KNOWLARITY_WEBHOOK_SECRET: "weak" }).issues[0].problem, "minimum_32_characters");
});

test("Meta authenticates exact raw bytes and maps only actual incoming customer data", () => {
  const body = Buffer.from(JSON.stringify(metaPayload(metaMessage("utf8", { text: { body: "नमस्ते" } }))));
  assert.equal(verifyMetaSignature(body, signature(body), env.WHATSAPP_APP_SECRET), true);
  assert.equal(verifyMetaSignature(Buffer.concat([body, Buffer.from(" ")]), signature(body), env.WHATSAPP_APP_SECRET), false);
  for (const invalid of [undefined, "", "sha256=bad", signature(body).slice(0, -1)]) assert.equal(verifyMetaSignature(body, invalid, env.WHATSAPP_APP_SECRET), false);
  const mapped = whatsappBusinessLeads(metaPayload(metaMessage()), config("whatsapp-business")).events[0];
  assert.equal(mapped.phoneNumber, "+12025550123"); assert.equal(mapped.customerName, "Meta contact"); assert.equal(mapped.provider, "whatsapp-business");
  assert.equal(mapped.eventTimestamp, new Date(1798259400000).toISOString()); assert.equal(mapped.message, "Need a rental car");
  assert.equal(mapped.provider, "whatsapp-business"); assert.equal(mapped.leadOwner, undefined); assert.equal(mapped.fromDate, undefined);
  const hiddenPhone = whatsappBusinessLeads(metaPayload(metaMessage("bsuid", { from: undefined, from_user_id: "US.only-an-identifier" })), config("whatsapp-business"));
  assert.deepEqual(hiddenPhone.ignored, { phone_unavailable: 1 }); assert.equal(hiddenPhone.events.length, 0);
  const foreign = metaPayload(metaMessage()); foreign.entry[0].changes[0].value.metadata.phone_number_id = "999";
  assert.throws(() => whatsappBusinessLeads(foreign, config("whatsapp-business")), { statusCode: 403 });
  const status = metaPayload(); delete status.entry[0].changes[0].value.messages; status.entry[0].changes[0].value.statuses = [{ status: "delivered" }];
  assert.equal(whatsappBusinessLeads(status, config("whatsapp-business")).events.length, 0);
  const long = "wamid." + "a".repeat(300); assert.equal(providerEventId(long), providerEventId(long)); assert.ok(providerEventId(long).length <= 150);
  assert.notEqual(providerEventId(long), providerEventId(long + "b"));
});

test("Knowlarity CDR adapter shares compatible accounts without guessing times, caller names or outcomes", () => {
  const original = knowlarityLeads(cdr(), config("knowlarity")).events[0];
  assert.equal(original.phoneNumber, "+442079460958"); assert.equal(original.eventTimestamp, "2026-12-26T04:30:00.000Z"); assert.equal(original.isMissedCall, true);
  assert.equal(original.customerName, null);
  const other = knowlarityLeads(cdr("one", { dispnumber: env.KNOWLARITY_NEW_NUMBER, business_call_type: "Phone", call_duration: "30" }), config("knowlarity-new")).events[0];
  assert.equal(other.provider, "knowlarity-new"); assert.equal(other.isMissedCall, false); assert.equal(other.externalEventId, original.externalEventId);
  assert.throws(() => knowlarityLeads(cdr(), config("knowlarity-new")), { statusCode: 403 });
  assert.throws(() => knowlarityLeads(cdr("bad", { start_time: "2026-12-26 10:00:00", timezone_offset: undefined }), config("knowlarity")), { statusCode: 400 });
  const offset = knowlarityLeads(cdr("offset", { start_time: "2026-12-26 10:00:00" }), config("knowlarity")).events[0];
  assert.equal(offset.eventTimestamp, original.eventTimestamp);
  assert.equal(knowlarityLeads(cdr("unknown", { business_call_type: "Voicemail" }), config("knowlarity")).events[0].isMissedCall, null);
  assert.equal(knowlarityLeads(cdr("out", { Call_Type: "Outgoing" }), config("knowlarity")).events.length, 0);
  assert.throws(() => knowlarityLeads({}, config("knowlarity")), { statusCode: 400 });
  assert.equal(knowlarityLeads({ event_type: "ORIGINATE" }, config("knowlarity")).events.length, 0);
});

test("Wati accepts only inbound WhatsApp messages on the configured channel and preserves international phones", () => {
  const mapped = watiLeads(watiMessage(), config("wati")).events[0];
  assert.equal(mapped.phoneNumber, "+6561234567"); assert.equal(mapped.provider, "wati"); assert.equal(mapped.customerName, "Provider contact");
  assert.equal(mapped.eventTimestamp, new Date(1798259400000).toISOString()); assert.equal(mapped.leadOwner, undefined);
  for (const overrides of [{ owner: true }, { eventType: "sentMessageREAD" }, { channelType: "TikTok" }, { waId: undefined, bsuid: "HK.contact" }]) assert.equal(watiLeads(watiMessage("ignored", overrides), config("wati")).events.length, 0);
  assert.throws(() => watiLeads(watiMessage("bad", { channelPhoneNumber: "12025550123" }), config("wati")), { statusCode: 403 });
  assert.throws(() => watiLeads(watiMessage("bad", { timestamp: undefined }), config("wati")), { statusCode: 400 });
  assert.throws(() => watiLeads(watiMessage("bad", { owner: undefined }), config("wati")), { statusCode: 400 });
  assert.throws(() => watiLeads({}, config("wati")), { statusCode: 400 });
});

test("webhook parser exceptions and request paths are limited to provider routes and hide token-bearing URLs", () => {
  assert.equal(isLeadWebhookRequest({ originalUrl: "/api/v1/leads/integrations/webhooks/wati?token=secret" }), true);
  assert.equal(isLeadWebhookRequest({ originalUrl: "/api/v1/leads/manage?url=/integrations/webhooks/wati" }), false);
  assert.equal(isLeadWebhookRequest({ originalUrl: "/api/v1/leads/integrations/status" }), false);
  assert.equal(safeRequestLogPath({ originalUrl: "/api/v1/leads/integrations/webhooks/private-token?token=other-secret" }), "/api/v1/leads/integrations/webhooks/:provider");
});

test("Wati BSUID incoming messages use the existing event contract without inventing missing phones", () => {
  const body = watiMessage("bsuid", { eventType: "message_bsuid", bsuid: "HK.fixture-contact" });
  const mapped = watiLeads(body, config("wati")).events[0];
  assert.ok(mapped, "documented message_bsuid events must not be silently ignored");
  assert.equal(mapped.externalContactId, body.bsuid); assert.equal(mapped.phoneNumber, "+6561234567");
  assert.equal(mapped.externalEventId, body.whatsappMessageId); assert.equal(mapped.message, body.text);
  const unavailable = watiLeads({ ...body, waId: undefined }, config("wati"));
  assert.deepEqual(unavailable.events, []); assert.equal(unavailable.ignored.phone_unavailable, 1);
  assert.throws(() => watiLeads({ ...body, bsuid: undefined }, config("wati")), { statusCode: 400 });
  assert.equal(watiLeads({ ...body, owner: true }, config("wati")).events.length, 0);
});

test("real provider receivers persist through the shared ingestion service and enforce authentication, business scope and replay protection", async t => {
  const ctx = await startTestApp(env); t.after(() => ctx.stop());
  const { default: Lead } = await import("../src/models/vercelLead.model.js");
  const { default: LeadEvent } = await import("../src/models/leadIntegrationEvent.model.js");
  const { default: User } = await import("../src/models/user.model.js");
  const owner = await createUserAndLogin(ctx.base, { businessName: "Provider Lead Rentals" });
  const sales = await createUserAndLogin(ctx.base, { businessName: "Provider Lead Rentals", role: "SALES_EXECUTIVE" });
  const foreign = await createUserAndLogin(ctx.base, { businessName: "Other Provider Rentals" });
  const admin = await createUserAndLogin(ctx.base, { businessName: "Provider Lead Rentals", role: "ADMIN" });
  process.env.LEAD_INTEGRATION_USER_ID = owner.user.id;
  const api = client(ctx.base, owner.token);
  const root = "/leads/integrations", callback = provider => `${ctx.base}${root}/webhooks/${provider}`;
  const post = async (provider, payload, { token, raw, headers = {}, contentType = "application/json" } = {}) => {
    const config = leadIntegrationConfig(provider), body = raw ?? JSON.stringify(payload);
    const url = callback(provider) + (provider === "whatsapp-business" ? "" : `?token=${encodeURIComponent(token ?? config.webhookSecret)}`);
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": contentType,
      ...(provider === "whatsapp-business" ? { "X-Hub-Signature-256": signature(body) } : {}), ...headers }, body });
    return { status: response.status, json: await response.json() };
  };

  await t.test("status is protected, business-scoped, honest about readiness and contains no secrets", async () => {
    assert.equal((await client(ctx.base)("GET", `${root}/status`)).status, 401);
    const status = await api("GET", `${root}/status`); assert.equal(status.status, 200);
    assert.ok(status.json.data.every(row => row.state === "awaiting_index"));
    assert.equal((await client(ctx.base, foreign.token)("GET", `${root}/status`)).status, 403);
    await api("PUT", "/auth/roles/SALES_EXECUTIVE/permissions", { permissions: { [PERMISSIONS.leads.view]: true, [PERMISSIONS.leads.create]: true } });
    assert.equal((await client(ctx.base, sales.token)("GET", `${root}/status`)).status, 403);
    for (const key of ["KNOWLARITY_WEBHOOK_SECRET", "KNOWLARITY_NEW_WEBHOOK_SECRET", "WHATSAPP_APP_SECRET", "WHATSAPP_WEBHOOK_VERIFY_TOKEN", "WATI_WEBHOOK_SECRET"]) assert.equal(JSON.stringify(status.json).includes(env[key]), false);
    assert.equal((await post("whatsapp-business", metaPayload(metaMessage("index")))).status, 503);
    assert.equal(await Lead.countDocuments({}), 0);
    await applyLeadManagementIndexes(ctx.mongoose.connection.db);
    await applyLeadEventIndexes(ctx.mongoose.connection.db);
    assert.ok((await api("GET", `${root}/status`)).json.data.every(row => row.state === "ready" && row.liveConnectionVerified === false));
  });

  await t.test("Meta callback verification, exact-byte signature verification and account isolation are enforced", async () => {
    const challenge = `${callback("whatsapp-business")}?hub.mode=subscribe&hub.challenge=12345&hub.verify_token=`;
    const success = await fetch(challenge + env.WHATSAPP_WEBHOOK_VERIFY_TOKEN); assert.equal(success.status, 200); assert.equal(await success.text(), "12345");
    assert.equal((await fetch(challenge + "wrong")).status, 401);
    const payload = metaPayload(metaMessage("auth"));
    assert.equal((await post("whatsapp-business", payload, { headers: { "X-Hub-Signature-256": "sha256=bad" } })).status, 401);
    const raw = JSON.stringify(payload);
    assert.equal((await post("whatsapp-business", payload, { raw: raw + " ", headers: { "X-Hub-Signature-256": signature(raw) } })).status, 401);
    payload.entry[0].id = "999999"; assert.equal((await post("whatsapp-business", payload)).status, 403);
    assert.equal(await Lead.countDocuments({}), 0);
    const malformed = await post("whatsapp-business", null, { raw: `{secret:"${env.WHATSAPP_APP_SECRET}"` });
    assert.equal(malformed.status, 400); assert.equal(JSON.stringify(malformed.json).includes(env.WHATSAPP_APP_SECRET), false); assert.equal(malformed.json.stack, undefined);
  });

  await t.test("Meta batches use provider time and event IDs; retries preserve manual changes and archived leads", async () => {
    const payload = metaPayload(metaMessage("batch-a"), metaMessage("batch-b", { type: "image", text: undefined }));
    payload.entry[0].changes[0].value.messages[0].leadOwner = foreign.user.id;
    const first = await post("whatsapp-business", payload); assert.equal(first.status, 200); assert.equal(first.json.created, 1); assert.equal(first.json.attached, 1);
    const firstLead = await Lead.findOne({ source: "whatsapp_business", externalLeadId: "wamid.meta-batch-a" }).lean();
    assert.equal(firstLead.mobileNumber, "+12025550123"); assert.equal(firstLead.customerName, "Meta contact");
    assert.equal(firstLead.company.toString(), owner.user.id); assert.equal(firstLead.createdBy.toString(), owner.user.id);
    assert.equal(firstLead.leadOwner, null); assert.equal(firstLead.priority, "medium"); assert.equal(firstLead.status, "Enquiry"); assert.equal(firstLead.fromDate, null);
    assert.equal(firstLead.leadDate.toISOString(), new Date(1798259400000).toISOString()); assert.equal(firstLead.leadTime, "10:00");
    const edit = await api("PATCH", `/leads/manage/${firstLead._id}`, { version: firstLead.__v, name: "Manually corrected", leadOwner: sales.user.id }); assert.equal(edit.status, 200);
    const retry = await post("whatsapp-business", payload); assert.equal(retry.json.replayed, 2); assert.equal(retry.json.created, 0);
    assert.equal((await Lead.findById(firstLead._id).lean()).customerName, "Manually corrected");
    await Lead.collection.updateOne({ _id: firstLead._id }, { $set: { isDeleted: true } });
    const archived = await post("whatsapp-business", payload); assert.equal(archived.status, 200); assert.equal(archived.json.replayed, 2);
    assert.equal((await Lead.findById(firstLead._id).lean()).isDeleted, true);
    assert.equal(first.json.data, undefined); assert.equal(JSON.stringify(first.json).includes("12025550123"), false);
  });

  await t.test("Wati requires the receiver token and creates real leads without using API tokens or external operator IDs", async () => {
    assert.equal((await post("wati", watiMessage("auth"), { token: "wrong" })).status, 401);
    const result = await post("wati", watiMessage("accepted", { assignedId: foreign.user.id, source: "manual" }));
    assert.equal(result.status, 200); assert.equal(result.json.created, 1);
    const lead = await Lead.findOne({ source: "wati", externalLeadId: "wamid.wati-accepted" }).lean();
    assert.equal(lead.mobileNumber, "+6561234567"); assert.equal(lead.whatsapp, "Wati"); assert.equal(lead.leadOwner, null);
    assert.equal((await LeadEvent.findOne({ lead: lead._id, status: "processed" }).lean()).message, "Is a car available?");
    const concurrent = await Promise.all([post("wati", watiMessage("race")), post("wati", watiMessage("race"))]);
    assert.ok(concurrent.every(result => result.status === 200)); assert.equal(concurrent.reduce((n, result) => n + result.json.attached, 0), 1);
    assert.equal(await LeadEvent.countDocuments({ kind: "event", provider: "wati", externalEventId: "wamid.wati-race" }), 1);
    const before = await Lead.countDocuments({});
    for (const body of [watiMessage("out", { owner: true }), watiMessage("status", { eventType: "sentMessageDELIVERED" }), watiMessage("bsuid", { waId: undefined, bsuid: "HK.no-phone" })]) {
      const ignored = await post("wati", body); assert.equal(ignored.status, 200); assert.equal(ignored.json.ignored, 1);
    }
    assert.equal(await Lead.countDocuments({}), before); assert.equal(ctx.watiCalls.length, 0);
  });

  await t.test("Knowlarity accounts stay separate, flag missed calls and support configured JSON/form/GET hooks", async () => {
    const first = await post("knowlarity", cdr("same", { caller_id: "+919876599001" })); assert.equal(first.status, 200); assert.equal(first.json.created, 1);
    assert.equal((await post("knowlarity-new", cdr("same"))).status, 403);
    assert.equal((await post("knowlarity-new", cdr("same", { caller_id: "+919876599001", dispnumber: env.KNOWLARITY_NEW_NUMBER }))).json.attached, 1);
    assert.equal(await LeadEvent.countDocuments({ kind: "event", externalEventId: "call-same" }), 2);
    const missed = await Lead.findOne({ source: "knowlarity", externalLeadId: "call-same" }).lean();
    assert.equal(missed.missedCall, true); assert.equal(missed.missedCalls, 2); assert.equal(missed.needsCallAgain, true); assert.equal(missed.customerName, null);
    assert.equal((await post("knowlarity", cdr("same"))).json.replayed, 1);
    assert.equal((await Lead.findById(missed._id).lean()).missedCalls, 2);
    const form = new URLSearchParams(cdr("form", { caller_id: "+919876599002" }));
    assert.equal((await post("knowlarity", null, { raw: form.toString(), contentType: "application/x-www-form-urlencoded" })).json.created, 1);
    const query = new URLSearchParams({ ...cdr("get", { caller_id: "+919876599003" }), token: env.KNOWLARITY_WEBHOOK_SECRET });
    const get = await fetch(`${callback("knowlarity")}?${query}`); assert.equal(get.status, 200); assert.equal((await get.json()).created, 1);
    assert.equal((await fetch(`${callback("knowlarity")}?${query}`, { method: "HEAD" })).status, 405);
  });

  await t.test("disabled/misconfigured providers cannot crash the website or bypass active-user permissions", async () => {
    process.env.WATI_ENABLED = "false"; assert.equal((await post("wati", watiMessage("disabled"))).status, 404);
    process.env.WATI_ENABLED = "true"; process.env.WATI_WEBHOOK_SECRET = "";
    assert.equal((await post("wati", watiMessage("missing"))).status, 503);
    assert.equal((await api("GET", "/leads/manage")).status, 200); process.env.WATI_WEBHOOK_SECRET = env.WATI_WEBHOOK_SECRET;
    await User.updateOne({ _id: owner.user.id }, { $set: { accountStatus: "SUSPENDED" } });
    assert.equal((await post("wati", watiMessage("suspended"))).status, 503);
    await User.updateOne({ _id: owner.user.id }, { $set: { accountStatus: "ACTIVE" } });
    process.env.LEAD_INTEGRATION_USER_ID = admin.user.id;
    assert.equal((await post("wati", watiMessage("permission"))).status, 503);
    await api("PUT", "/auth/roles/ADMIN/permissions", { permissions: { [PERMISSIONS.leads.view]: true, [PERMISSIONS.leads.create]: true } });
    assert.equal((await post("wati", watiMessage("permission"))).json.attached, 1);
    await api("PUT", "/auth/roles/ADMIN/permissions", { permissions: { [PERMISSIONS.leads.view]: true, [PERMISSIONS.leads.create]: false } });
    assert.equal((await post("wati", watiMessage("permission-revoked"))).status, 503);
    process.env.LEAD_INTEGRATION_USER_ID = owner.user.id;
  });

  await t.test("bounded raw bodies, unsupported content types and malformed payloads have private consistent errors", async () => {
    assert.equal((await post("wati", null, { raw: "x".repeat(1024 * 1024 + 1) })).status, 413);
    assert.equal((await post("wati", null, { raw: "<xml/>", contentType: "text/xml" })).status, 415);
    const invalid = await post("knowlarity", cdr("invalid", { start_time: "not-a-date", timezone_offset: env.KNOWLARITY_WEBHOOK_SECRET }));
    assert.equal(invalid.status, 400); assert.deepEqual(invalid.json, { success: false, message: "Invalid webhook payload." });
    const duplicateToken = await fetch(`${callback("wati")}?token=wrong&token=${env.WATI_WEBHOOK_SECRET}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(watiMessage("duplicate-token")) });
    assert.equal(duplicateToken.status, 401);
    const regular = await api("POST", "/leads/manage", { phoneNumber: "9876543210", source: "Manual", remarksFeedback: "x".repeat(15000) });
    assert.equal(regular.status, 400, "management forms still enforce each field's character limit");
    const legacy = await api("POST", "/leads", { remarksFeedback: "x".repeat(15000) });
    assert.equal(legacy.status, 413, "legacy routes retain the existing 10kb body limit");
  });

  await t.test("callback tokens and customer payloads never enter logs or write diagnostics; replays emit no changes", async () => {
    const { onInvalidate } = await import("../src/realtime/changeFeed.js");
    const diagnostics = [], logs = [];
    const unsubscribe = onInvalidate((topics, metadata) => diagnostics.push({ topics, metadata }));
    const originalLog = console.log;
    console.log = (...args) => logs.push(args.map(String).join(" "));
    try {
      assert.equal((await post("wati", watiMessage("privacy-rejected"), { token: "wrong" })).status, 401);
      assert.equal(diagnostics.length, 0);
      assert.equal((await post("wati", watiMessage("privacy"))).json.attached, 1);
      assert.equal(diagnostics.length, 1);
      const count = diagnostics.length;
      assert.equal((await post("wati", watiMessage("privacy"))).json.replayed, 1);
      assert.equal(diagnostics.length, count);
      const combined = JSON.stringify({ diagnostics, logs });
      for (const secret of [env.WATI_WEBHOOK_SECRET, env.WHATSAPP_APP_SECRET, env.WHATSAPP_WEBHOOK_VERIFY_TOKEN, "Provider contact", "Is a car available?"]) assert.equal(combined.includes(secret), false);
      assert.match(logs.join("\n"), /webhooks\/:provider/);
    } finally { console.log = originalLog; unsubscribe(); }
  });
});
