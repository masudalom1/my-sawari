import { test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { watiHistoryConfig, publicWatiHistoryConfig, historyGet, verifyHistoryChannel, fetchHistoryConversations, fetchHistoryMessages, historyMessage, historyDate } from "../src/integrations/wati-history.client.js";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";
import { applyLeadEventIndexes } from "../scripts/migrate-lead-event-indexes.mjs";
import { applyConversationIndexes } from "../scripts/migrate-lead-conversations.mjs";

const channelId = "65b761a8e46b7808776e19b6", conversationId = "507f1f77bcf86cd799439011";
const env = { WATI_HISTORY_SYNC_ENABLED: "true", WATI_HISTORY_API_URL: "https://live-mt-server.wati.io/", WATI_HISTORY_API_TOKEN: "Bearer fixture-history-only-token", WATI_HISTORY_CHANNEL_ID: channelId, WATI_HISTORY_PAGE_SIZE: "2" };
const config = watiHistoryConfig(env), account = "+919876500003", phone = "+919876543210";
const at = new Date(Date.now() - 7 * 86400000).toISOString();
const row = { id: conversationId, contact_id: "existing-contact", contact_name: "Fixture Customer", channel_type: "whatsapp", channel_id: channelId, started_date: at, last_updated: at };
const message = (n, extra = {}) => ({ id: `event-${n}`, conversation_id: conversationId, event_type: "message", type: "text", text: `Fixture ${n}`, timestamp: at, created: at, owner: n % 2 === 0, status: "delivered", ...extra });
const channels = { channels: [{ id: channelId, channel: "WhatsApp", phone_number: account.slice(1) }] };

test("history credentials are opt-in, independent, normalized and safe to expose only as configuration names", () => {
  assert.equal(watiHistoryConfig({ WATI_API_URL: env.WATI_HISTORY_API_URL, WATI_API_TOKEN: "booking", WATI_API_LEADS_TOKEN: "contacts" }).enabled, false);
  assert.equal(config.token, "fixture-history-only-token"); assert.equal(config.baseUrl, "https://live-mt-server.wati.io"); assert.equal(config.pageSize, 2);
  assert.deepEqual(config.issues, []);
  assert.equal(JSON.stringify(publicWatiHistoryConfig(config)).includes(config.token), false);
  for (const url of ["http://live-mt-server.wati.io", "https://127.0.0.1", "https://evil.invalid", "https://live-mt-server.wati.io/123", "https://u:p@live-mt-server.wati.io", "https://live-mt-server.wati.io/?token=x"]) assert.ok(watiHistoryConfig({ ...env, WATI_HISTORY_API_URL: url }).issues.length);
  for (const key of ["WATI_HISTORY_API_URL", "WATI_HISTORY_API_TOKEN", "WATI_HISTORY_CHANNEL_ID"]) assert.ok(watiHistoryConfig({ ...env, [key]: "" }).issues.some(issue => issue.variable === key));
  assert.ok(watiHistoryConfig({ ...env, WATI_HISTORY_API_TOKEN: "<YOUR_TOKEN>" }).issues.length);
  assert.ok(watiHistoryConfig({ ...env, WATI_HISTORY_PAGE_SIZE: "101" }).issues.length);
});
test("V3 pages use verified channels and conversation IDs, not contact IDs, with bounded safe retries", async () => {
  const calls = [], waits = [];
  const http = { get: async (url, options) => { calls.push({ url, options });
    if (url.endsWith("/channels")) return { data: channels };
    if (url.endsWith("/messages")) return { data: { message_list: [message(1)], page_number: 1, page_size: 2, channel_id: channelId } };
    return { data: { conversation_list: [row], page_number: 1, page_size: 2 } };
  } };
  assert.equal((await verifyHistoryChannel(config, http)).account, account);
  assert.equal((await fetchHistoryConversations(config, 1, http)).rows[0].id, conversationId);
  assert.equal((await fetchHistoryMessages(config, conversationId, 1, http)).more, false);
  assert.match(calls.at(-1).url, new RegExp(`/conversations/${conversationId}/messages$`));
  assert.ok(calls.every(call => call.options.headers.Authorization === "Bearer fixture-history-only-token" && call.options.maxRedirects === 0 && call.options.timeout === 15000));
  assert.equal(calls[1].options.params.channel_type, "whatsapp");
  let attempts = 0;
  await historyGet(config, "channels", {}, { get: async () => { if (++attempts < 3) throw { response: { status: 429, headers: { "retry-after": "2" } } }; return { data: channels }; } }, async ms => waits.push(ms));
  assert.deepEqual(waits, [2000, 3000]);
  for (const status of [401, 403, 404, 429, 500]) await assert.rejects(historyGet(config, "channels", {}, { get: async () => { throw { message: config.token, response: { status, headers: { "retry-after": "30" } } }; } }, async () => {}), error => Boolean(error.historyCode) && !error.message.includes(config.token));
  await assert.rejects(fetchHistoryMessages(config, conversationId, 1, { get: async () => ({ data: { message_list: [], page_number: 1, page_size: 2, channel_id: "wrong" } }) }), { historyCode: "channel_mismatch" });
  assert.equal(historyMessage(message(1, { timestamp: "invalid", created: null }), conversationId), null);
  assert.equal(historyMessage(message(1, { event_type: "ticket" }), conversationId).type, "system");
  assert.equal(historyMessage(message(1, { owner: undefined }), conversationId), null);
  assert.equal(historyMessage(message(2, { status: "DELIVERED" }), conversationId).status, "delivered");
  const broadcast = historyMessage({ id: "broadcast-fixture", event_type: "broadcastMessage", conversation_id: conversationId, created: at, final_text: "Verified provider template fixture", status_string: "READ" }, conversationId);
  assert.equal(broadcast.direction, "outgoing"); assert.equal(broadcast.type, "template"); assert.equal(broadcast.text, "Verified provider template fixture"); assert.equal(broadcast.status, "read"); assert.equal(broadcast.template.name, null);
});

test("explicit leads reuse derives only the V3 origin and verifies a Default channel by phone", async () => {
  const settings = { WATI_HISTORY_SYNC_ENABLED: "true", WATI_HISTORY_USE_LEADS_CREDENTIALS: "true", WATI_API_LEADS_URL: "https://live-mt-server.wati.io/12345/", WATI_API_LEADS_TOKEN: "Bearer contacts-only-fixture", WATI_PHONE_NUMBER: account,
    WATI_API_URL: "https://booking.invalid", WATI_API_TOKEN: "never-reuse-booking" };
  const selected = watiHistoryConfig(settings);
  assert.deepEqual(selected.issues, []); assert.equal(selected.baseUrl, "https://live-mt-server.wati.io"); assert.equal(selected.token, "contacts-only-fixture");
  const http = { get: async url => ({ data: url.endsWith("/channels") ? { channels: [{ channel: "WhatsApp", phone_number: account.slice(1) }] }
    : url.endsWith("/messages") ? { message_list: [message(1, { timestamp: String(+new Date(at) / 1000) })], page_number: 1, page_size: 50 }
    : { conversation_list: [{ ...row, channel_id: undefined }], page_number: 1, page_size: 50 } }) };
  assert.equal((await verifyHistoryChannel(selected, http)).account, account); assert.equal(selected.channelId, null); assert.equal(selected.defaultChannel, true);
  assert.equal((await fetchHistoryConversations(selected, 1, http)).rows[0].channel_id, null);
  const page = await fetchHistoryMessages(selected, conversationId, 1, http);
  assert.equal(+historyMessage(page.rows[0], conversationId).sentAt, +new Date(at));
  assert.equal(+historyDate(`${Math.floor(+new Date(at) / 1000)}.125`), Math.floor(+new Date(at) / 1000) * 1000 + 125);
  assert.ok(watiHistoryConfig({ ...settings, WATI_API_LEADS_TOKEN: "" }).issues.some(issue => issue.variable === "WATI_API_LEADS_TOKEN"));
  assert.ok(watiHistoryConfig({ ...settings, WATI_PHONE_NUMBER: "bad" }).issues.length);
  assert.ok(watiHistoryConfig({ ...settings, WATI_API_LEADS_URL: "https://live-mt-server.wati.io/123/123" }).issues.length);
  await assert.rejects(verifyHistoryChannel(watiHistoryConfig({ ...settings, WATI_API_LEADS_TOKEN: "other-fixture" }), { get: async () => ({ data: { channels: [{ id: channelId, channel: "WhatsApp", phone_number: "919999999999" }] } }) }), { historyCode: "channel_mismatch" });
  await assert.rejects(verifyHistoryChannel(watiHistoryConfig({ ...settings, WATI_API_LEADS_TOKEN: "ambiguous-fixture" }), { get: async () => ({ data: { channels: [{ channel: "WhatsApp", phone_number: account.slice(1) }, { id: channelId, channel: "WhatsApp", phone_number: account.slice(1) }] } }) }), { historyCode: "channel_mismatch" });
});

test("historical jobs persist and resume safely without live-message side effects or cross-business access", { timeout: 240000 }, async t => {
  const ctx = await startTestApp({ ...env, WATI_ENABLED: "true", WATI_PHONE_NUMBER: account, WATI_WEBHOOK_SECRET: "fixture-history-webhook-secret-000000000" }); t.after(() => ctx.stop());
  const db = ctx.mongoose.connection.db;
  await applyLeadManagementIndexes(db); await applyLeadEventIndexes(db); await applyConversationIndexes(db);
  const owner = await createUserAndLogin(ctx.base, { businessName: "History Fleet" }), foreign = await createUserAndLogin(ctx.base, { businessName: "Other History Fleet" });
  const api = client(ctx.base, owner.token), outsider = client(ctx.base, foreign.token), root = "/leads/manage/conversations";
  process.env.LEAD_INTEGRATION_USER_ID = owner.user.id;
  const [{ default: Lead }, { default: Conversation }, { default: Message }, { default: Job }, service, history] = await Promise.all([
    import("../src/models/vercelLead.model.js"), import("../src/models/leadConversation.model.js"), import("../src/models/leadMessage.model.js"), import("../src/models/leadSyncJob.model.js"),
    import("../src/services/leadConversation.service.js"), import("../src/integrations/wati-conversation-sync.service.js")]);
  const imported = await Lead.create({ company: owner.user.id, createdBy: owner.user.id, source: "wati", mobileNumber: phone, externalContactId: row.contact_id, externalLeadId: "wati:contact:tenant:fixture" });
  const lead = await Lead.create({ company: owner.user.id, createdBy: owner.user.id, source: "knowlarity", mobileNumber: phone, status: "Negotiation", remarksFeedback: "Keep manual edits", nextFollowupDate: new Date(Date.now() + 86400000) });
  const beforeLead = await Lead.collection.findOne({ _id: lead._id });
  const archivedAt = new Date(Date.now() - 3600000), optedOutAt = new Date(Date.now() - 7200000);
  const thread = await Conversation.create({ businessName: "History Fleet", company: owner.user.id, provider: "wati", account, phoneNumber: phone, lead: lead._id, lastMessageAt: new Date(at), archivedAt, optedOutAt });
  const get = axios.get; t.after(() => { axios.get = get; });
  let failPage = false, sendCalls = 0;
  const post = axios.post; axios.post = async () => { sendCalls++; throw new Error("history must not send"); }; t.after(() => { axios.post = post; });
  axios.get = async (url, { params }) => {
    if (url.endsWith("/channels")) return { data: channels };
    if (url.endsWith("/conversations")) return { data: { conversation_list: params.page_number === 1 ? [row] : [], page_number: params.page_number, page_size: 2 } };
    if (failPage && params.page_number === 2) throw { response: { status: 403 } };
    return { data: { message_list: params.page_number === 1 ? [message(3), message(2, { local_message_id: "booking-local-id" })] : [message(1, { type: "image", data: "image.png" })], page_number: params.page_number, page_size: 2, channel_id: channelId } };
  };
  assert.equal((await client(ctx.base)("GET", `${root}/sync/wati`)).status, 401);
  assert.equal((await outsider("POST", `${root}/sync/wati`, {})).status, 403);
  failPage = true;
  const failed = await history.startConversationSync({ _id: owner.user.id, role: "SUPER_ADMIN", businessName: "History Fleet" }, {}, { wait: async () => {} });
  await failed.promise;
  assert.equal((await history.conversationSyncStatus({ _id: owner.user.id, role: "SUPER_ADMIN", businessName: "History Fleet" })).job.state, "failed");
  assert.equal(await Message.countDocuments(), 2);
  failPage = false;
  const resumed = await history.startConversationSync({ _id: owner.user.id, role: "SUPER_ADMIN", businessName: "History Fleet" }, { resume: true }, { wait: async () => {} }); await resumed.promise;
  assert.equal(await Message.countDocuments(), 3);
  const saved = await Conversation.findById(thread._id).lean();
  assert.equal(String(saved.lead), String(lead._id)); assert.equal(+saved.archivedAt, +archivedAt); assert.equal(+saved.optedOutAt, +optedOutAt); assert.equal(saved.lastIncomingSavedAt, null);
  assert.equal(+saved.lastIncomingAt, +new Date(at)); assert.equal(saved.watiHistory.complete, true);
  assert.equal((await service.unreadFor([owner.user.id], [saved], new Date(0))).get(`${owner.user.id}:${thread._id}`), 0);
  assert.deepEqual(await Lead.collection.findOne({ _id: lead._id }), beforeLead);
  assert.equal((await outsider("GET", `${root}/${thread._id}`)).status, 404);
  const again = await history.startConversationSync({ _id: owner.user.id, role: "SUPER_ADMIN", businessName: "History Fleet" }, {}, { wait: async () => {} }); await again.promise;
  assert.equal(await Message.countDocuments(), 3); assert.equal(again.job.failed, 0);
  // A verified webhook supplies the WhatsApp ID for an imported Wati record.
  const session = await ctx.mongoose.startSession();
  await session.withTransaction(async () => service.recordIncomingMessage({ event: { provider: "wati", account, providerRecordId: "event-1", whatsappMessageId: "wamid.history-1", eventTimestamp: at, customerName: "Fixture" }, phoneNumber: phone, lead: lead._id, user: { _id: owner.user.id, businessName: "History Fleet" }, session })); await session.endSession();
  assert.equal(await Message.countDocuments(), 3); assert.equal((await Message.findOne({ providerRecordId: "event-1" })).whatsappMessageId, "wamid.history-1");
  const target = { config, user: { _id: owner.user.id, role: "SUPER_ADMIN", businessName: "History Fleet" }, channel: { account, workspace: `${config.baseUrl}|${channelId}` } };
  const store = await import("../src/integrations/wati-history-store.js"), resolved = await store.resolveHistoryConversation(row, target);
  const canonical = await Message.create({ conversation: thread._id, businessName: "History Fleet", lead: lead._id, provider: "whatsapp-business", account,
    direction: "incoming", type: "text", text: "Shared fixture", status: "received", sentAt: at, historical: true,
    whatsappMessageId: "wamid.shared-fixture", messageKey: service.messageKey("wamid.shared-fixture"), providerRecordId: "meta-original-id" });
  const shared = message(5, { id: "wati-alias", whatsapp_message_id: "wamid.shared-fixture" });
  assert.equal((await store.saveHistoryPage(target, resolved, [shared], true)).imported, 0);
  const replaySession = await ctx.mongoose.startSession();
  await replaySession.withTransaction(async () => service.recordIncomingMessage({ event: { provider: "wati", account, providerRecordId: "wati-alias", eventTimestamp: at }, phoneNumber: phone, lead: lead._id, user: target.user, session: replaySession })); await replaySession.endSession();
  assert.equal(await Message.countDocuments(), 4);
  const aliased = await Message.findById(canonical._id).lean();
  assert.equal(aliased.provider, "whatsapp-business"); assert.equal(aliased.providerRecordId, "meta-original-id"); assert.equal(aliased.watiRecordId, "wati-alias");
  const concurrent = await Promise.all([1, 2].map(() => store.saveHistoryPage(target, resolved, [message(7, { id: "concurrent-history" })], true)));
  assert.equal(concurrent.reduce((sum, page) => sum + page.imported, 0), 1);
  assert.equal(await Message.countDocuments({ providerRecordId: "concurrent-history" }), 1);
  const checkpointJob = await Job.create({ _id: "atomic-history-fixture", runId: "atomic-fixture", provider: "wati", state: "running", checkpoint: { messagePage: 1 } });
  const advance = { id: checkpointJob._id, runId: checkpointJob.runId, checkpoint: { messagePage: 2 } }, updateJob = Job.updateOne;
  Job.updateOne = function(filter, change, options) { if (filter._id === checkpointJob._id && options?.session) throw new Error("fixture_checkpoint_write_failed"); return updateJob.call(this, filter, change, options); };
  try { await assert.rejects(store.saveHistoryPage(target, resolved, [message(9, { id: "atomic-history" })], true, advance), /fixture_checkpoint_write_failed/); }
  finally { Job.updateOne = updateJob; }
  assert.equal(await Message.countDocuments({ providerRecordId: "atomic-history" }), 0);
  assert.equal((await Job.findById(checkpointJob._id)).checkpoint.messagePage, 1);
  await store.saveHistoryPage(target, resolved, [message(9, { id: "atomic-history" })], true, advance);
  const advanced = await Job.findById(checkpointJob._id).lean();
  assert.equal(advanced.checkpoint.messagePage, 2); assert.equal(advanced.imported, 1); assert.equal(advanced.fetched, 1);
  const providerGet = axios.get; let releaseChannel;
  axios.get = (url, options) => url.endsWith("/channels") ? new Promise(resolve => { releaseChannel = () => resolve({ data: channels }); }) : providerGet(url, options);
  const cancel = await history.startConversationSync(target.user, {}, { wait: async () => {} });
  assert.equal((await history.startConversationSync(target.user, {}, { wait: async () => {} })).started, false, "concurrent sync requests join the running job");
  assert.equal((await history.stopConversationSync(target.user)).stopping, true);
  releaseChannel(); await cancel.promise; axios.get = providerGet;
  assert.equal((await history.conversationSyncStatus(target.user)).job.state, "cancelled");
  const continued = await history.startConversationSync(target.user, { resume: true }, { wait: async () => {} }); await continued.promise;
  assert.equal((await history.conversationSyncStatus(target.user)).job.state, "completed");
  assert.equal(sendCalls, 0);
  const current = await Job.findOne({ kind: "wati-conversations" }).lean();
  assert.equal(current.state, "completed"); assert.equal(current.checkpoint.current, null);
  assert.equal((await api("POST", `${root}/sync/wati`, { token: "forbidden" })).status, 400);
  const status = await api("GET", `${root}/sync/wati`); assert.equal(status.status, 200); assert.equal(JSON.stringify(status.json).includes(config.token), false);
  const checkRoute = "/leads/integrations/admin/wati/test/history";
  assert.equal((await client(ctx.base)("POST", checkRoute, {})).status, 401);
  assert.equal((await outsider("POST", checkRoute, {})).status, 403);
  assert.equal((await api("POST", checkRoute, 1)).status, 400);
  const verified = await api("POST", checkRoute, {});
  assert.equal(verified.status, 200); assert.equal(verified.json.data.verified, true); assert.equal(sendCalls, 0);
  const admin = await api("GET", "/leads/integrations/admin/status");
  assert.equal(admin.status, 200); assert.equal(admin.json.data.find(provider => provider.provider === "wati").operations.history.state, "verified");
  assert.equal(await Lead.countDocuments(), 2); assert.ok(imported);
  await t.test("conversation pages are fetched once per slice and advance through every accessible row", async () => {
    const extra = ["919876543211", "919876543212"];
    const rows = [row, ...extra.map((number, index) => ({ ...row, id: `${index + 1}`.repeat(24), contact_id: `page-contact-${index}` }))];
    await Lead.create(extra.map((number, index) => ({ company: owner.user.id, createdBy: owner.user.id, source: "wati", mobileNumber: `+${number}`, externalContactId: `page-contact-${index}` })));
    const unlinked = await Conversation.create({ businessName: target.user.businessName, company: owner.user.id, provider: "wati", account, phoneNumber: `+${extra[1]}`, lastMessageAt: new Date(at) });
    const listingPages = [];
    axios.get = async (url, { params }) => {
      if (url.endsWith("/channels")) return { data: channels };
      if (url.endsWith("/conversations")) { listingPages.push(params.page_number); return { data: { conversation_list: rows.slice((params.page_number - 1) * 2, params.page_number * 2), page_number: params.page_number, page_size: 2 } }; }
      const id = url.split("/").at(-2);
      return { data: { message_list: [message(11, { id: `paged-message-${id}`, conversation_id: id })], page_number: params.page_number, page_size: 2, channel_id: channelId } };
    };
    const paged = await history.startConversationSync(target.user, {}, { wait: async () => {} }); await paged.promise;
    assert.deepEqual(listingPages, [1, 2]);
    assert.equal((await history.conversationSyncStatus(target.user)).job.state, "completed");
    assert.equal(await Message.countDocuments({ providerRecordId: /^paged-message-/ }), 3);
    const linked = await Conversation.findById(unlinked._id).lean();
    assert.ok(linked.lead); assert.equal(linked.customerName, row.contact_name);
  });
  await t.test("lease heartbeats cannot invalidate a slow message/checkpoint transaction", async () => {
    axios.get = async (url, { params }) => {
      if (url.endsWith("/channels")) return { data: channels };
      if (url.endsWith("/conversations")) return { data: { conversation_list: [row], page_number: params.page_number, page_size: 2 } };
      return { data: { message_list: [message(30, { id: "slow-transaction-message" })], page_number: params.page_number, page_size: 2, channel_id: channelId } };
    };
    const create = Message.create, update = Job.updateOne;
    let storing = false, heartbeatsDuringStorage = 0;
    Message.create = async function(...args) {
      storing = true;
      try { await new Promise(resolve => setTimeout(resolve, 80)); return await create.apply(this, args); }
      finally { storing = false; }
    };
    Job.updateOne = function(filter, change, options) {
      if (storing && change.$set?.heartbeatAt && !options?.session) heartbeatsDuringStorage++;
      return update.call(this, filter, change, options);
    };
    try {
      const slow = await history.startConversationSync(target.user, {}, { wait: async () => {}, heartbeatMs: 5 }); await slow.promise;
      assert.equal((await history.conversationSyncStatus(target.user)).job.state, "completed");
      assert.equal(await Message.countDocuments({ providerRecordId: "slow-transaction-message" }), 1);
      assert.equal(heartbeatsDuringStorage, 0);
    } finally { Message.create = create; Job.updateOne = update; }
  });
});
