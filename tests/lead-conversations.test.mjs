import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { io as connect } from "socket.io-client";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";
import { applyLeadEventIndexes } from "../scripts/migrate-lead-event-indexes.mjs";
import { PERMISSIONS } from "../src/config/rbacPermissions.js";
import { applyConversationIndexes, backfillConversations, backfillAccounts } from "../scripts/migrate-lead-conversations.mjs";

// The providers and file storage are stubbed at the HTTP boundary. Everything
// else is real: routes, permissions, transactions, change stream and sockets.
const env = {
  WHATSAPP_BUSINESS_ENABLED: "true", WHATSAPP_PHONE_NUMBER_ID: "100000001", WHATSAPP_BUSINESS_ACCOUNT_ID: "100000002", WHATSAPP_API_VERSION: "v23.0", WHATSAPP_ACCESS_TOKEN: "fixture-meta-access-token",
  WHATSAPP_APP_SECRET: "fixture-meta-app-secret", WHATSAPP_WEBHOOK_VERIFY_TOKEN: "fixture-meta-verify-token", WHATSAPP_PHONE_NUMBER: "+919876500009",
  WATI_ENABLED: "true", WATI_PHONE_NUMBER: "+919876500003", WATI_WEBHOOK_SECRET: "wati-fixture-receiver-secret-00000001",
};
const seconds = (ago = 0) => String(Math.floor(Date.now() / 1000) - ago);
const wati = (id, number, extra = {}) => ({ id: `record-${id}`, whatsappMessageId: `wamid.${id}`, conversationId: null, eventType: "message", owner: false, channelPhoneNumber: env.WATI_PHONE_NUMBER.slice(1),
  waId: number.slice(1), timestamp: seconds(), senderName: "Asha", type: "text", text: "Need a scooter", ...extra });
const metaValue = value => ({ object: "whatsapp_business_account", entry: [{ id: env.WHATSAPP_BUSINESS_ACCOUNT_ID, changes: [{ field: "messages", value: { messaging_product: "whatsapp",
  metadata: { phone_number_id: env.WHATSAPP_PHONE_NUMBER_ID, display_phone_number: env.WHATSAPP_PHONE_NUMBER.slice(1) }, ...value } }] }] });
const meta = (id, number, extra = {}) => metaValue({ contacts: [{ wa_id: number.slice(1), profile: { name: "Ravi" } }], messages: [{ id: `wamid.${id}`, from: number.slice(1), timestamp: seconds(), type: "text", text: { body: "Hello from Meta" }, ...extra }] });
const until = async (check, label) => { for (let tries = 0; tries < 100; tries++) { const found = await check(); if (found) return found; await new Promise(resolve => setTimeout(resolve, 50)); } assert.fail(`Timed out: ${label}`); };
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(64)]);

test("lead conversations", { timeout: 240000 }, async t => {
  const ctx = await startTestApp(env); t.after(() => ctx.stop());
  const db = ctx.mongoose.connection.db;
  const [{ default: axios }, { default: Lead }, { default: Message }, { default: Conversation }, { default: Activity }, media, service, realtime] = await Promise.all([import("axios"), import("../src/models/vercelLead.model.js"),
    import("../src/models/leadMessage.model.js"), import("../src/models/leadConversation.model.js"), import("../src/models/vercelLeadActivity.model.js"), import("../src/services/conversationMedia.service.js"),
    import("../src/services/leadConversation.service.js"), import("../src/realtime/changeFeed.js")]);
  const owner = await createUserAndLogin(ctx.base, { businessName: "Chat Fleet" }), sales = await createUserAndLogin(ctx.base, { businessName: "Chat Fleet", role: "SALES_EXECUTIVE" }), colleague = await createUserAndLogin(ctx.base, { businessName: "Chat Fleet", role: "SALES_EXECUTIVE" }), foreign = await createUserAndLogin(ctx.base, { businessName: "Other Fleet" });
  const api = client(ctx.base, owner.token), salesApi = client(ctx.base, sales.token), foreignApi = client(ctx.base, foreign.token), root = "/leads/manage/conversations";
  process.env.LEAD_INTEGRATION_USER_ID = owner.user.id;
  await applyLeadManagementIndexes(db); await applyLeadEventIndexes(db);

  assert.equal((await salesApi("GET", root)).status, 403, "leads.view is required");
  assert.equal((await api("PUT", "/auth/roles/SALES_EXECUTIVE/permissions", { permissions: { [PERMISSIONS.leads.view]: true } })).status, 200);
  const files = new Map(), sent = []; let answer = null;
  media.mediaStore.put = async (key, bytes) => { files.set(key, bytes); }; media.mediaStore.get = async key => files.get(key);
  axios.post = async (url, body, config) => { sent.push({ url, body, config }); return answer ? answer(url, body, config) : { data: url.includes("graph.facebook.com") ? { messages: [{ id: `wamid.out-${sent.length}` }] } : { ok: true, result: "success", message: { id: `wati-out-${sent.length}` } } }; };
  axios.get = async url => {
    if (url.endsWith("/getMessageTemplates")) return { data: { result: "success", messageTemplates: [{ elementName: "follow_up", status: "APPROVED", language: { value: "en" }, body: "Hi {{name}}, still looking?", header: null, buttons: [] }, { elementName: "waiting", status: "PENDING", body: "x" }] } };
    if (url.includes("/conversations/messages/file/")) return { data: PNG };
    throw new Error(`Unexpected GET ${url}`);
  };
  const post = async (provider, payload) => {
    const body = JSON.stringify(payload), response = await fetch(`${ctx.base}/leads/integrations/webhooks/${provider}${provider === "wati" ? `?token=${env.WATI_WEBHOOK_SECRET}` : ""}`, { method: "POST", body,
      headers: { "Content-Type": "application/json", ...(provider === "wati" ? {} : { "X-Hub-Signature-256": `sha256=${createHmac("sha256", env.WHATSAPP_APP_SECRET).update(body).digest("hex")}` }) } });
    return { status: response.status, json: await response.json() };
  };
  const asha = "+919876540001", ravi = "+919876540002";
  let thread, lead;

  await t.test("before the migration leads are ingested as before and the inbox says what is missing", async () => {
    assert.equal((await post("wati", wati("old", asha, { text: "Saved before the inbox existed" }))).json.created, 1);
    const list = await api("GET", root);
    assert.deepEqual([list.status, list.json.code], [409, "SETUP_REQUIRED"]);
    const before = await Lead.findOne({ mobileNumber: asha }).lean();
    await applyConversationIndexes(db);
    assert.deepEqual(await backfillConversations(db, backfillAccounts()), { copied: 1, present: 0, skipped: 0 });
    assert.deepEqual(await backfillConversations(db, backfillAccounts()), { copied: 0, present: 1, skipped: 0 });
    assert.deepEqual(await Lead.findOne({ mobileNumber: asha }).lean(), before);
    const [row] = (await api("GET", root)).json.data;
    assert.equal(row.lastMessage.preview, "Saved before the inbox existed"); assert.equal(row.unread, 0, "backfilled history is not a new unread message"); assert.equal(row.lead.source, "wati");
    thread = row.id; lead = row.lead.id;
  });

  await t.test("repeated deliveries are stored once, in one thread, with one history entry", async () => {
    const payload = wati("in1", asha, { text: "Is it available tomorrow?" });
    await Promise.all([post("wati", payload), post("wati", payload), post("wati", payload)]);
    assert.equal(await Message.countDocuments({ whatsappMessageId: "wamid.in1" }), 1);
    assert.equal(await Conversation.countDocuments({ phoneNumber: asha }), 1);
    assert.equal(await Lead.countDocuments({ mobileNumber: asha }), 1);
    assert.equal(await Activity.countDocuments({ lead, type: "message.received", detail: /tomorrow/ }), 1);
    const messages = (await api("GET", `${root}/${thread}/messages`)).json.data;
    assert.deepEqual(messages.map(item => item.text), ["Is it available tomorrow?", "Saved before the inbox existed"]);
  });

  await t.test("another business, and staff without the lead, cannot read or write a thread", async () => {
    for (const call of [["GET", `${root}/${thread}`], ["GET", `${root}/${thread}/messages`], ["POST", `${root}/${thread}/messages`, { clientKey: "foreign-key-1", text: "hi" }], ["POST", `${root}/${thread}/read`, { read: true }], ["GET", `/leads/manage/${lead}/activity`]]) assert.equal((await foreignApi(...call)).status, 404, call[1]);
    assert.equal((await foreignApi("GET", root)).json.data.length, 0);
    await Lead.updateOne({ _id: lead }, { leadOwner: colleague.user.id });
    assert.equal((await salesApi("GET", `${root}/${thread}`)).status, 404);
    assert.equal((await client(ctx.base)("GET", root)).status, 401);
    assert.equal(sent.length, 0);
  });

  await t.test("a reply goes once through the thread's own provider and follows its receipts", async () => {
    const body = { clientKey: "client-key-0001", text: "Yes, it is." };
    const first = await api("POST", `${root}/${thread}/messages`, body), again = await api("POST", `${root}/${thread}/messages`, body);
    assert.deepEqual([first.status, first.json.data.status, again.status, again.json.data.id], [201, "sent", 200, first.json.data.id]);
    assert.equal(sent.length, 1); assert.match(sent[0].url, /wati\.invalid.*sendSessionMessage\/919876540001$/); assert.equal(sent[0].config.params.messageText, "Yes, it is.");
    assert.equal(first.json.data.sentBy.id, owner.user.id);
    assert.doesNotMatch(JSON.stringify(first.json), /test-token|localIds|messageKey/);
    const receipt = (eventType, extra = {}) => post("wati", { eventType, id: "wati-out-1", whatsappMessageId: "wamid.reply1", channelPhoneNumber: env.WATI_PHONE_NUMBER.slice(1), waId: asha.slice(1), timestamp: seconds(), ...extra });
    // Out of order: "delivered" after "read" must not move the status back.
    assert.equal((await receipt("sentMessageREAD_v2")).json.receipts, 1); await receipt("sentMessageDELIVERED_v2"); await receipt("sentMessageREAD_v2");
    const saved = await Message.findById(first.json.data.id).lean();
    assert.equal(saved.status, "read"); assert.equal((await Conversation.findById(thread).lean()).lastMessage.status, "read");
    assert.equal(await Activity.countDocuments({ lead, type: "message.read" }), 1);
    assert.equal(await Lead.countDocuments({}), 1);
  });

  await t.test("a refused message can be retried; an unanswered one only after confirmation", async () => {
    answer = () => { throw Object.assign(new Error("secret url"), { response: { status: 400, data: { message: "Bad number +919876540001" } } }); };
    const failed = (await api("POST", `${root}/${thread}/messages`, { clientKey: "client-key-0002", text: "One" })).json.data;
    assert.equal(failed.status, "failed"); assert.doesNotMatch(failed.failure.message, /9876540001|secret/);
    answer = null;
    const results = await Promise.all([1, 2, 3].map(() => api("POST", `${root}/messages/${failed.id}/retry`, {}))), before = sent.length;
    assert.equal(results.filter(result => result.status === 200).length, 1);
    assert.equal(before, 3); // first reply, refused try, one retry
    answer = () => { throw Object.assign(new Error("timeout"), { code: "ECONNABORTED" }); };
    const unclear = (await api("POST", `${root}/${thread}/messages`, { clientKey: "client-key-0003", text: "Two" })).json.data;
    assert.equal(unclear.status, "unconfirmed"); answer = null;
    assert.equal((await api("POST", `${root}/messages/${unclear.id}/retry`, {})).json.code, "CONFIRM_RETRY");
    // The receipt settles it without a second message.
    const localId = (await Message.findById(unclear.id).lean()).localIds[0];
    await post("wati", { eventType: "sentMessageDELIVERED_v2", id: "late-1", whatsappMessageId: "wamid.late1", localMessageId: localId, timestamp: seconds(), waId: asha.slice(1) });
    assert.equal((await Message.findById(unclear.id).lean()).status, "delivered");
    assert.equal((await api("POST", `${root}/messages/${unclear.id}/retry`, { confirmed: true })).json.code, "NOT_RETRYABLE");
  });

  await t.test("a receipt that overtakes the provider's own answer is not lost", async () => {
    answer = async () => { await post("wati", { eventType: "sentMessageDELIVERED_v2", id: "fast-1", whatsappMessageId: "wamid.fast1", timestamp: seconds(), waId: asha.slice(1) }); return { data: { ok: true, result: "success", message: { id: "fast-1" } } }; };
    const message = (await api("POST", `${root}/${thread}/messages`, { clientKey: "client-key-0004", text: "Quick" })).json.data; answer = null;
    assert.equal(message.status, "delivered");
  });

  await t.test("outside 24 hours only a complete approved template is sent; opting out stops templates", async () => {
    await Conversation.updateOne({ _id: thread }, { lastIncomingAt: new Date(Date.now() - 25 * 3600000) });
    const count = sent.length;
    assert.equal((await api("POST", `${root}/${thread}/messages`, { clientKey: "client-key-0005", text: "Hello?" })).json.code, "TEMPLATE_REQUIRED");
    const templates = (await api("GET", `${root}/${thread}/templates`)).json.data;
    assert.deepEqual(templates.map(item => [item.name, item.parameters]), [["follow_up", ["name"]]]);
    assert.equal((await api("POST", `${root}/${thread}/messages`, { clientKey: "client-key-0006", template: { name: "follow_up", language: "en", parameters: {} } })).status, 400);
    assert.equal(sent.length, count);
    const message = (await api("POST", `${root}/${thread}/messages`, { clientKey: "client-key-0007", template: { name: "follow_up", language: "en", parameters: { name: "Asha" } } })).json.data;
    assert.equal(message.text, "Hi Asha, still looking?"); assert.deepEqual(sent.at(-1).body.parameters, [{ name: "name", value: "Asha" }]);
    await post("wati", wati("stop", asha, { text: "STOP" }));
    assert.equal((await api("POST", `${root}/${thread}/messages`, { clientKey: "client-key-0008", template: { name: "follow_up", language: "en", parameters: { name: "Asha" } } })).json.code, "OPTED_OUT");
    await post("wati", wati("start", asha, { text: "START" }));
  });

  await t.test("files are checked by content, stored privately and read only by authorised users", async () => {
    const form = (bytes, name, key) => { const data = new FormData(); data.append("clientKey", key); data.append("text", "The scooter"); data.append("file", new Blob([bytes]), name); return data; };
    assert.equal((await api("POST", `${root}/${thread}/files`, form(Buffer.from("<script>alert(1)</script>"), "photo.png", "client-key-0009"))).status, 400);
    const upload = await api("POST", `${root}/${thread}/files`, form(PNG, "../photo.png", "client-key-0010"));
    assert.deepEqual([upload.status, upload.json.data.type, upload.json.data.attachment.name], [201, "image", "photo.png"]); assert.match(sent.at(-1).url, /sendSessionFile/);
    const read = token => fetch(`${ctx.base}${root}/messages/${upload.json.data.id}/file`, { headers: { Authorization: `Bearer ${token}` } });
    const response = await read(owner.token);
    assert.equal(response.headers.get("content-type"), "image/png"); assert.equal(response.headers.get("x-content-type-options"), "nosniff"); assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG);
    assert.equal((await read(foreign.token)).status, 404);
    await post("wati", wati("photo", asha, { type: "image", text: "My licence", data: "https://files.invalid/x?fileName=licence.png" }));
    const incoming = await Message.findOne({ whatsappMessageId: "wamid.photo" }).lean();
    assert.equal(incoming.attachment.state, "pending"); await service.storeIncomingMedia();
    assert.equal((await Message.findById(incoming._id).lean()).attachment.state, "stored");
  });

  await t.test("Meta messages open their own thread, send through Meta, and signatures are required", async () => {
    assert.equal((await post("whatsapp-business", meta("m1", ravi))).json.created, 1);
    const row = (await api("GET", `${root}?provider=whatsapp-business`)).json.data[0];
    assert.deepEqual([row.phoneNumber, row.provider, row.lead.source], [ravi, "whatsapp-business", "whatsapp_business"]);
    const message = (await api("POST", `${root}/${row.id}/messages`, { clientKey: "client-key-0011", text: "Hi Ravi" })).json.data;
    assert.match(sent.at(-1).url, /^https:\/\/graph\.facebook\.com\/v23\.0\/100000001\/messages$/); assert.equal(sent.at(-1).body.text.body, "Hi Ravi");
    const wamid = (await Message.findById(message.id).lean()).whatsappMessageId;
    await post("whatsapp-business", metaValue({ statuses: [{ id: wamid, status: "failed", timestamp: seconds(), errors: [{ code: 131047, title: "Re-engagement message" }] }] }));
    const failed = (await api("GET", `${root}/${row.id}/messages`)).json.data[0];
    assert.equal(failed.status, "failed"); assert.match(failed.failure.message, /24 hours/);
    const unsigned = await fetch(`${ctx.base}/leads/integrations/webhooks/whatsapp-business`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(meta("m2", ravi)) });
    assert.ok(unsigned.status >= 400); assert.equal(await Message.countDocuments({ whatsappMessageId: "wamid.m2" }), 0);
  });

  await t.test("read state is personal; search, filters, archive and paging work", async () => {
    await Lead.updateOne({ _id: lead }, { leadOwner: sales.user.id });
    assert.equal((await api("POST", `${root}/${thread}/read`, { read: true })).json.unread, 0);
    assert.ok((await salesApi("GET", `${root}/${thread}`)).json.data.unread > 0);
    assert.equal((await salesApi("POST", `${root}/${thread}/messages`, { clientKey: "view-only-001", text: "hi" })).status, 403);
    assert.equal((await api("GET", `${root}?read=unread`)).json.data.some(row => row.id === thread), false);
    assert.equal((await api("POST", `${root}/${thread}/read`, { read: false })).json.unread, 1);
    assert.equal((await api("GET", `${root}?read=unread`)).json.data.some(row => row.id === thread), true);
    for (const q of ["987654 0001", "Asha", "available tomorrow"]) assert.deepEqual((await api("GET", `${root}?q=${encodeURIComponent(q)}`)).json.data.map(row => row.id), [thread], q);
    assert.deepEqual((await salesApi("GET", root)).json.data.map(row => row.id), [thread]);
    assert.deepEqual((await api("GET", `${root}?leadOwner=unassigned`)).json.data.map(row => row.phoneNumber), [ravi]);
    assert.equal((await api("GET", `${root}?bogus=1`)).status, 400); assert.equal((await api("GET", `${root}?cursor=bad`)).status, 400);
    await api("POST", `${root}/${thread}/archive`, { archived: true });
    assert.equal((await api("GET", root)).json.data.some(row => row.id === thread), false); assert.equal((await api("GET", `${root}?archived=true`)).json.data[0].id, thread);
    // WATI timestamps have second precision; a later arrival can otherwise tie
    // a different thread's newer millisecond-precision outgoing message.
    const latest = await Conversation.findOne({ businessName: owner.user.businessName }).sort({ lastMessageAt: -1 }).lean();
    await until(() => Math.floor(Date.now() / 1000) * 1000 > +latest.lastMessageAt, "next provider timestamp");
    await post("wati", wati("back", asha, { text: "I am back" })); // A new message reopens it.
    assert.equal((await api("GET", root)).json.data[0].id, thread);
    const conversation = await Conversation.findById(thread).lean();
    await Message.insertMany(Array.from({ length: 90 }, (_, index) => ({ conversation: thread, businessName: conversation.businessName, lead, provider: "wati", account: conversation.account, direction: "incoming", type: "text", text: `bulk ${index}`, status: "received", sentAt: new Date(1700000000000 + Math.floor(index / 5) * 1000) })));
    const seen = []; let cursor = "";
    do { const page = (await api("GET", `${root}/${thread}/messages?cursor=${cursor}`)).json; seen.push(...page.data.map(item => item.id)); cursor = page.nextCursor; } while (cursor);
    assert.equal(seen.length, new Set(seen).size); assert.equal(seen.length, await Message.countDocuments({ conversation: thread }));
  });

  await t.test("lead edits and follow-ups leave a per-field history that cannot be rewritten", async () => {
    let current = (await api("GET", `/leads/manage/${lead}`)).json.data;
    const saved = await api("PUT", `/leads/manage/${lead}`, { version: current.version, status: "Enquiry", priority: current.priority === "High" ? "Low" : "High" });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal((await api("PUT", `/leads/manage/${lead}`, { version: current.version, priority: "Medium" })).status, 409);
    current = (await api("GET", `/leads/manage/${lead}`)).json.data;
    assert.equal((await api("POST", `/leads/manage/${lead}/followups`, { version: current.version, type: "call", message: "Will confirm tonight" })).status, 201);
    const entries = (await api("GET", `/leads/manage/${lead}/activity`)).json.data, priority = entries.find(item => item.field === "priority");
    assert.ok(priority && priority.oldValue !== priority.newValue && priority.actorName); assert.ok(entries.some(item => item.type === "followup.call" && /tonight/.test(item.detail)));
    assert.ok((await api("GET", `/leads/manage/${lead}/activity?category=followup`)).json.data.every(item => item.category === "followup"));
    await assert.rejects(Activity.updateOne({ _id: priority.id }, { detail: "x" }), /append-only/);
  });

  await t.test("open pages receive only what they may see, and lose a thread that is reassigned", async t => {
    realtime.startRealtime(ctx.server); t.after(() => realtime.stopRealtime());
    await until(() => realtime.isChangeStreamActive(), "change stream");
    const listen = async token => { const events = [], socket = connect(ctx.base.replace("/api/v1", ""), { auth: { token }, transports: ["websocket"] }); t.after(() => socket.close()); socket.onAny((name, data) => events.push({ name, data })); await until(() => events.some(event => event.name === "realtime:ready"), "socket"); return events; };
    const [mine, theirs, others] = [await listen(owner.token), await listen(sales.token), await listen(foreign.token)];
    await post("wati", wati("live", asha, { text: "Live message" }));
    const arrived = events => until(() => events.find(({ name, data }) => name === "LEAD_MESSAGE" && data.message.text === "Live message"), "live message");
    await arrived(mine); await arrived(theirs);
    await until(() => mine.find(({ name, data }) => name === "LEAD_CONVERSATION" && data.conversation.lastMessage.preview === "Live message" && data.conversation.unread > 0), "inbox row");
    const sentNow = (await api("POST", `${root}/${thread}/messages`, { clientKey: "client-key-0012", text: "Seen by colleagues" })).json.data;
    await until(() => theirs.find(({ name, data }) => name === "LEAD_MESSAGE" && data.message.id === sentNow.id && data.message.status === "sent"), "colleague update");
    const beforeHistory = await service.unreadFor([owner.user.id], [await Conversation.findById(thread).lean()]);
    const historical = await Message.create({ conversation: thread, businessName: owner.user.businessName, lead, provider: "wati", account: env.WATI_PHONE_NUMBER,
      direction: "incoming", type: "text", text: "Historical socket fixture", status: "received", sentAt: new Date(Date.now() - 7 * 86400000), historical: true, providerRecordId: "historical-socket-fixture" });
    const syncedAt = new Date();
    await Conversation.updateOne({ _id: thread }, { $set: { "watiHistory.conversationId": "socket-history-fixture", "watiHistory.lastSyncedAt": syncedAt, "watiHistory.complete": true }, $inc: { rev: 1 } });
    await until(() => mine.some(({ name, data }) => name === "LEAD_CONVERSATION" && data.conversation.history?.lastSyncedAt === syncedAt.toISOString()), "history refresh");
    assert.equal(mine.some(({ name, data }) => name === "LEAD_MESSAGE" && data.message.id === String(historical._id)), false, "history is not replayed as a new incoming socket message");
    assert.deepEqual(await service.unreadFor([owner.user.id], [await Conversation.findById(thread).lean()]), beforeHistory);
    const version = (await api("GET", `/leads/manage/${lead}`)).json.data.version;
    assert.equal((await api("PUT", `/leads/manage/${lead}`, { version, leadOwner: colleague.user.id })).status, 200);
    await until(() => theirs.find(({ name, data }) => name === "LEAD_CONVERSATION_REMOVED" && data.conversation === thread), "removal");
    await until(() => mine.find(({ name, data }) => name === "LEAD_ACTIVITY" && data.lead === lead), "history notice");
    const before = theirs.length; await post("wati", wati("private", asha, { text: "Only for the owner" }));
    await until(() => mine.find(({ name, data }) => name === "LEAD_MESSAGE" && data.message.text === "Only for the owner"), "owner message");
    assert.doesNotMatch(JSON.stringify(theirs.slice(before)), /Only for the owner/);
    assert.equal(others.some(({ name }) => /^LEAD_(MESSAGE|CONVERSATION|ACTIVITY)/.test(name)), false);
  });
});
