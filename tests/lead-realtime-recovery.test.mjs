import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { io as connect } from "socket.io-client";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";
import { applyLeadEventIndexes } from "../scripts/migrate-lead-event-indexes.mjs";
import { applyConversationIndexes } from "../scripts/migrate-lead-conversations.mjs";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, description, timeout = 12000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await check(); if (value) return value; await sleep(30); }
  assert.fail(`Timed out: ${description}`);
}
const env = { WATI_ENABLED: "true", WATI_PHONE_NUMBER: "+919876500003", WATI_WEBHOOK_SECRET: "isolated-realtime-receiver-secret-001" };
const phone = "+919876543201";
const incoming = (key, extra = {}) => ({ eventType: "message", owner: false, id: `r-${key}`, whatsappMessageId: `wamid.${key}`, channelPhoneNumber: env.WATI_PHONE_NUMBER.slice(1),
  waId: phone.slice(1), senderName: "Isolated test contact", timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: key, ...extra });

test("committed conversations recover interrupted streams without duplicate delivery or tenant leakage", { timeout: 180000 }, async t => {
  const ctx = await startTestApp(env, { monitorCommands: true });
  const [realtime, events, { default: Message }, { default: Conversation }, { default: Lead }, { default: Health }] = await Promise.all([
    import("../src/realtime/changeFeed.js"), import("../src/realtime/leadEvents.js"), import("../src/models/leadMessage.model.js"), import("../src/models/leadConversation.model.js"),
    import("../src/models/vercelLead.model.js"), import("../src/models/leadIntegrationHealth.model.js")]);
  const db = ctx.mongoose.connection.db, watch = db.watch.bind(db), sockets = [], streams = [], watchedOptions = [], commits = [];
  let freeze = false, releaseFreeze = null, rejectNextResume = false;
  db.watch = (pipeline, options) => {
    watchedOptions.push(options);
    if (rejectNextResume && options.resumeAfter) { rejectNextResume = false; throw Object.assign(Error("synthetic invalid resume position"), { code: 286 }); }
    const cursor = watch(pipeline, options), next = cursor.tryNext.bind(cursor), close = cursor.close.bind(cursor);
    cursor.tryNext = async () => {
      if (freeze) await new Promise(resolve => { releaseFreeze = resolve; });
      return next();
    };
    cursor.close = async () => { freeze = false; releaseFreeze?.(); releaseFreeze = null; await close(); };
    streams.push(cursor); return cursor;
  };
  const command = event => { if (event.commandName === "commitTransaction") commits.push(performance.now()); };
  ctx.mongoose.connection.getClient().on("commandSucceeded", command);
  t.after(async () => { freeze = false; releaseFreeze?.(); for (const socket of sockets) socket.close(); await realtime.stopRealtime(); db.watch = watch;
    ctx.mongoose.connection.getClient().off("commandSucceeded", command); await ctx.stop(); });
  await applyLeadManagementIndexes(db); await applyLeadEventIndexes(db); await applyConversationIndexes(db);
  const owner = await createUserAndLogin(ctx.base, { businessName: "Realtime isolated fleet" });
  const colleague = await createUserAndLogin(ctx.base, { businessName: "Realtime isolated fleet" });
  const foreign = await createUserAndLogin(ctx.base, { businessName: "Other isolated fleet" });
  process.env.LEAD_INTEGRATION_USER_ID = owner.user.id;
  const api = client(ctx.base, owner.token), root = "/leads/manage/conversations";
  const post = async payload => {
    const response = await fetch(`${ctx.base}/leads/integrations/webhooks/wati?token=${env.WATI_WEBHOOK_SECRET}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    return { status: response.status, data: await response.json() };
  };
  const open = async token => {
    const list = [], socket = connect(ctx.base.replace("/api/v1", ""), { auth: { token }, transports: ["websocket"], reconnection: false });
    sockets.push(socket); socket.onAny((name, data) => list.push({ name, data, at: performance.now() }));
    const ready = await until(() => list.find(item => item.name === "realtime:ready"), "socket handshake");
    return { socket, list, ready: ready.data };
  };
  realtime.startRealtime(ctx.server); await until(() => realtime.isChangeStreamActive(), "healthy stream");
  const [a, b, other] = await Promise.all([open(owner.token), open(colleague.token), open(foreign.token)]);
  let conversation;
  await t.test("browser transports share the REST origin allowlist and still require authentication", async () => {
    const origin = "http://localhost:3000", base = ctx.base.replace("/api/v1", "");
    const response = await fetch(`${ctx.base}/leads/manage/conversations`, { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization" } });
    assert.equal(response.status, 204); assert.equal(response.headers.get("access-control-allow-origin"), origin);
    const polling = await fetch(`${base}/socket.io/?EIO=4&transport=polling`, { headers: { Origin: origin } });
    assert.equal(polling.status, 200); assert.equal(polling.headers.get("access-control-allow-origin"), origin);
    const denied = await fetch(`${base}/socket.io/?EIO=4&transport=polling`, { headers: { Origin: "https://untrusted-origin.invalid" } });
    assert.equal(denied.status, 403); assert.equal(denied.headers.get("access-control-allow-origin"), null);
    const attempt = (token, browserOrigin) => new Promise(resolve => {
      const socket = connect(base, { auth: { token }, transports: ["websocket"], extraHeaders: { Origin: browserOrigin }, reconnection: false, timeout: 3000 });
      sockets.push(socket); socket.once("realtime:ready", () => { socket.close(); resolve({ ready: true }); });
      socket.once("connect_error", error => { socket.close(); resolve({ ready: false, status: error.data?.status }); });
    });
    assert.equal((await attempt(owner.token, origin)).ready, true);
    assert.equal((await attempt(owner.token, "https://untrusted-origin.invalid")).ready, false);
    assert.deepEqual(await attempt("invalid-test-token", origin), { ready: false, status: 401 });
  });
  await t.test("first customer message reaches both sessions, updates the inbox and preserves provider time", async () => {
    assert.equal(a.ready.reliable, true); assert.equal(a.ready.leadSeq, 0);
    const sentAt = Math.floor(Date.now() / 1000) - 120, started = performance.now();
    assert.equal((await post(incoming("first", { timestamp: String(sentAt), unknownOptional: { nested: null } }))).status, 200);
    const received = await until(() => a.list.find(e => e.name === "LEAD_MESSAGE" && e.data.message.text === "first"), "first bubble");
    await until(() => b.list.some(e => e.name === "LEAD_MESSAGE" && e.data.message.id === received.data.message.id), "second session bubble");
    const row = await until(() => a.list.find(e => e.name === "LEAD_CONVERSATION" && e.data.conversation.lastMessage?.preview === "first"), "new inbox conversation");
    conversation = row.data.conversation.id;
    assert.ok(row.data.conversation.unread > 0); assert.equal(received.data.message.sentAt, new Date(sentAt * 1000).toISOString());
    const commit = commits.filter(at => at >= started && at <= received.at).at(-1);
    assert.ok(commit, "the message was observed after a successful transaction commit");
    const latencyMs = received.at - commit;
    console.log(JSON.stringify({ measurement: "isolated_commit_to_socket_ms", latencyMs: Math.round(latencyMs) }));
    assert.ok(latencyMs < 1000, `commit-to-socket latency was ${Math.round(latencyMs)}ms`);
    await sleep(1200);
    assert.equal(a.list.filter(e => e.name === "LEAD_MESSAGE" && e.data.message.id === received.data.message.id).length, 1, "direct and stream paths deliver the persisted revision once");
    assert.equal(other.list.some(e => e.name === "LEAD_MESSAGE"), false);
    const ack = await new Promise(resolve => a.socket.emit("realtime:check", resolve));
    assert.equal(ack.reliable, true); assert.ok(ack.leadSeq >= received.data.seq); assert.equal(ack.companyId, a.ready.companyId);
  });
  await t.test("concurrent webhook retries and late direct notices do not duplicate bubbles", async () => {
    assert.equal((await post(incoming("future-clock", { timestamp: String(Math.floor(Date.now() / 1000) + 864000) }))).status, 400);
    assert.equal(await Message.countDocuments({ whatsappMessageId: "wamid.future-clock" }), 0, "an invalid provider clock cannot open an unlimited reply window");
    const results = await Promise.all(Array.from({ length: 4 }, () => post(incoming("repeat"))));
    assert.ok(results.every(result => result.status === 200));
    const stored = await Message.findOne({ whatsappMessageId: "wamid.repeat" }).lean();
    await until(() => a.list.some(e => e.name === "LEAD_MESSAGE" && e.data.message.id === String(stored._id)), "deduplicated message");
    events.announceThread(owner.user.businessName, conversation, String(stored._id)); await sleep(500);
    assert.equal(await Message.countDocuments({ whatsappMessageId: "wamid.repeat" }), 1);
    assert.equal(a.list.filter(e => e.name === "LEAD_MESSAGE" && e.data.message.id === String(stored._id)).length, 1);
  });
  await t.test("writes from another process and replacement revisions use the database stream", async () => {
    const now = new Date(), row = await Conversation.findById(conversation).lean();
    const raw = { conversation: row._id, businessName: row.businessName, lead: row.lead, account: row.account, provider: "wati", direction: "outgoing", type: "text", text: "other-instance",
      status: "sent", rev: 1, sentAt: now, createdAt: now, updatedAt: now };
    const { insertedId } = await Message.collection.insertOne(raw);
    await until(() => a.list.some(e => e.name === "LEAD_MESSAGE" && e.data.message.id === String(insertedId)), "cross-instance message");
    await Message.collection.replaceOne({ _id: insertedId }, { ...raw, rev: 2, status: "read" });
    await until(() => b.list.some(e => e.name === "LEAD_MESSAGE" && e.data.message.id === String(insertedId) && e.data.message.status === "read"), "replacement receipt");
  });
  await t.test("an unresponsive stream is reported delayed while local committed messages still arrive", async () => {
    freeze = true; await sleep(1300);
    assert.equal((await post(incoming("while-stream-stalled"))).status, 200);
    await until(() => a.list.some(e => e.name === "LEAD_MESSAGE" && e.data.message.text === "while-stream-stalled"), "direct fallback on a falsely active stream");
    await until(() => a.list.some(e => e.name === "realtime:health" && e.data.reliable === false), "degraded health", 22000);
    await until(() => realtime.isChangeStreamActive() && streams.length >= 2, "stream recovery", 16000);
    assert.ok(watchedOptions.some(options => options.resumeAfter), "recovery retains its dispatched resume position");
    assert.equal((await post(incoming("after-recovery"))).status, 200);
    await until(() => b.list.some(e => e.name === "LEAD_MESSAGE" && e.data.message.text === "after-recovery"), "recovered message");
  });
  await t.test("an expired resume token opens a fresh stream and triggers recovery without losing the socket", async () => {
    const count = watchedOptions.length; rejectNextResume = true; await streams.at(-1).close();
    await until(() => watchedOptions.length > count && !rejectNextResume, "rejected old token", 12000);
    await until(() => realtime.isChangeStreamActive() && watchedOptions.length >= count + 2, "fresh stream after expired token", 18000);
    assert.equal(watchedOptions.at(-1).resumeAfter, undefined);
    assert.equal(a.socket.connected, true);
    assert.equal((await post(incoming("fresh-token"))).status, 200);
    await until(() => a.list.some(e => e.name === "LEAD_MESSAGE" && e.data.message.text === "fresh-token"), "new token message");
  });
  await t.test("WATI outside sends create an authorized thread and use created timestamps, with receipts and no new lead", async () => {
    const sends = ctx.watiCalls.length;
    const manual = (await api("POST", "/leads/manage", { mobileNumber: "+919876543202", source: "manual", customerName: "Isolated manual contact" })).json.data;
    const before = await Lead.findById(manual._id).lean(), beforeLeads = await Lead.countDocuments({});
    const created = new Date(Date.now() - 3600000).toISOString();
    const sent = { eventType: "templateMessageSent_v2", id: "external-template", whatsappMessageId: "wamid.external-template", created, channelPhoneNumber: env.WATI_PHONE_NUMBER.slice(1),
      waId: "919876543202", type: "template", templateName: "external_only", text: "Isolated fixture template", templateContent: null };
    assert.equal((await post(sent)).status, 200);
    const message = await Message.findOne({ whatsappMessageId: sent.whatsappMessageId }).lean();
    assert.ok(message); assert.equal(message.sentAt.toISOString(), created); assert.equal(String(message.lead), manual._id);
    await until(() => a.list.some(e => e.name === "LEAD_MESSAGE" && e.data.message.id === String(message._id)), "outside template bubble");
    assert.equal((await post(sent)).status, 200); assert.equal(await Message.countDocuments({ whatsappMessageId: sent.whatsappMessageId }), 1);
    assert.equal((await post({ ...sent, eventType: "sentMessageREAD_v2", timestamp: String(Math.floor(Date.now() / 1000)) })).status, 200);
    await until(() => b.list.some(e => e.name === "LEAD_MESSAGE" && e.data.message.id === String(message._id) && e.data.message.status === "read"), "live read receipt");
    assert.deepEqual(await Lead.findById(manual._id).lean(), before); assert.equal(await Lead.countDocuments({}), beforeLeads);
    assert.ok((await Health.findById(owner.user.id).lean()).providers.wati.lastWebhookAt);
    assert.equal((await post({ ...sent, id: "no-time", whatsappMessageId: "wamid.no-time", created: null })).status, 400);
    assert.equal(await Message.countDocuments({ whatsappMessageId: "wamid.no-time" }), 0);
    const bulkWrite = Conversation.bulkWrite;
    Conversation.bulkWrite = () => { throw Error("Isolated conversation metadata failure"); };
    try { assert.equal((await post({ ...sent, id: "outside-retry", whatsappMessageId: "wamid.outside-retry" })).status, 500); }
    finally { Conversation.bulkWrite = bulkWrite; }
    assert.equal(await Message.countDocuments({ whatsappMessageId: "wamid.outside-retry" }), 0, "metadata failure rolls back the outside message");
    assert.equal((await post({ ...sent, id: "outside-retry", whatsappMessageId: "wamid.outside-retry" })).status, 200);
    assert.equal(await Message.countDocuments({ whatsappMessageId: "wamid.outside-retry" }), 1);
    const thread = await Conversation.findById(message.conversation).lean();
    const pending = await Message.create({ conversation: thread._id, businessName: thread.businessName, lead: thread.lead, account: thread.account, provider: "wati", direction: "outgoing", type: "template", template: { name: "waiting_for_identity" }, status: "pending", sentAt: new Date() });
    const ambiguous = { ...sent, id: "outside-during-pending", whatsappMessageId: "wamid.outside-during-pending", templateName: "waiting_for_identity" };
    assert.equal((await post(ambiguous)).status, 503, "ambiguous outgoing identity is not silently acknowledged and discarded");
    await Message.updateOne({ _id: pending._id }, { $set: { status: "sent", providerRecordId: "resolved-own-send" } });
    assert.equal((await post(ambiguous)).status, 200); assert.equal(await Message.countDocuments({ whatsappMessageId: ambiguous.whatsappMessageId }), 1);
    assert.equal(ctx.watiCalls.length, sends, "receipt reconciliation never sends a customer message");
  });
});
