import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestApp, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";
import { applyLeadEventIndexes } from "../scripts/migrate-lead-event-indexes.mjs";
import { applyConversationIndexes } from "../scripts/migrate-lead-conversations.mjs";

test("an interrupted history job recovers while a contact request is still running", { timeout: 60000 }, async t => {
  const channelId = "a".repeat(24), phone = "+919876540001", account = "+919876500003", businessName = "Scheduler Fleet";
  const ctx = await startTestApp({ WATI_API_LEADS_URL: "https://live-mt-server.wati.io/123", WATI_API_LEADS_TOKEN: "fixture-contacts-token",
    WATI_HISTORY_SYNC_ENABLED: "true", WATI_HISTORY_API_URL: "https://live-mt-server.wati.io", WATI_HISTORY_API_TOKEN: "fixture-history-token", WATI_HISTORY_CHANNEL_ID: channelId });
  t.after(() => ctx.stop());
  const db = ctx.mongoose.connection.db;
  await applyLeadManagementIndexes(db); await applyLeadEventIndexes(db); await applyConversationIndexes(db);
  const owner = await createUserAndLogin(ctx.base, { businessName }); process.env.LEAD_INTEGRATION_USER_ID = owner.user.id;
  const [{ default: axios }, { default: Lead }, { default: Job }, { default: Message }, { watiHistoryConfig }, { startLeadSync }] = await Promise.all([
    import("axios"), import("../src/models/vercelLead.model.js"), import("../src/models/leadSyncJob.model.js"), import("../src/models/leadMessage.model.js"),
    import("../src/integrations/wati-history.client.js"), import("../src/integrations/lead-sync-scheduler.js")]);
  await Lead.create({ company: owner.user.id, createdBy: owner.user.id, source: "wati", mobileNumber: phone, externalContactId: "scheduler-contact" });
  const get = axios.get; let releaseContacts, contactCalls = 0, historyCalls = 0;
  axios.get = async (url, { params }) => {
    if (url.endsWith("getContacts")) { contactCalls++; return new Promise(resolve => { releaseContacts = () => resolve({ data: { result: true, contact_list: [], link: { total: 0, pageNumber: 1, pageSize: 1000, nextPage: null } } }); }); }
    if (url.endsWith("/channels")) return { data: { channels: [{ id: channelId, channel: "WhatsApp", phone_number: account }] } };
    if (url.endsWith("/conversations")) { historyCalls++; return { data: { conversation_list: [{ id: "b".repeat(24), contact_id: "scheduler-contact", channel_type: "whatsapp", channel_id: channelId, last_updated: new Date().toISOString() }], page_number: params.page_number, page_size: params.page_size } }; }
    return { data: { message_list: [{ id: "scheduler-history-message", event_type: "message", owner: false, type: "text", text: "Fixture history", timestamp: new Date().toISOString(), conversation_id: "b".repeat(24) }], page_number: params.page_number, page_size: params.page_size, channel_id: channelId } };
  };
  const errors = [], stop = startLeadSync({ firstDelayMs: 0, intervalMs: 40, logger: { error: message => errors.push(message) } });
  t.after(async () => { releaseContacts?.(); await stop(); axios.get = get; });
  const until = async check => { for (let i = 0; i < 200; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 25)); } assert.fail("Scheduler did not recover the job"); };
  await until(() => Boolean(releaseContacts));
  const id = `wati-conversations:${businessName}:${channelId}`;
  await Job.create({ _id: id, kind: "wati-conversations", runId: randomUUID(), configKey: watiHistoryConfig().key, provider: "wati", source: "wati", state: "running", phase: "fetching",
    checkpoint: { listPage: 1, index: 0, messagePage: 1, current: null, single: false, incremental: false }, requestedBy: owner.user.id, startedAt: new Date(), heartbeatAt: new Date(0) });
  await until(async () => (await Job.findById(id).lean())?.state === "completed");
  assert.equal(contactCalls, 1, "a second contact import cannot overlap the held request");
  assert.equal(historyCalls, 1); assert.equal(await Message.countDocuments({ providerRecordId: "scheduler-history-message" }), 1);
  assert.deepEqual(errors, []);
});
