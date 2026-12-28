import { test } from "node:test";
import assert from "node:assert/strict";
import { io as connectSocket } from "socket.io-client";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";
import { applyLeadEventIndexes } from "../scripts/migrate-lead-event-indexes.mjs";
import { PERMISSIONS } from "../src/config/rbacPermissions.js";

const secret = "notification-fixture-secret-0000000001", line = "+919876500001", waLine = "+919876500005", DAY = 86400000;
const env = { KNOWLARITY_ENABLED: "true", KNOWLARITY_NUMBER: line, KNOWLARITY_WEBHOOK_SECRET: secret, WATI_ENABLED: "true", WATI_WEBHOOK_SECRET: secret, WATI_PHONE_NUMBER: waLine };
const phone = n => `+91987653${String(n).padStart(4, "0")}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { const value = await check(); if (value) return value; await sleep(30); } assert.fail(message); }
const india = time => new Date(time + 19800000).toISOString().slice(0, 19).replace("T", " ") + "+05:30";

test("notifications come from saved calls, messages, leads and follow-ups, with read state per user", async t => {
  const ctx = await startTestApp(env), sockets = [], db = ctx.mongoose.connection.db;
  await applyLeadManagementIndexes(db); await applyLeadEventIndexes(db);
  const realtime = await import("../src/realtime/changeFeed.js");
  const { default: Lead } = await import("../src/models/vercelLead.model.js"), { default: Read } = await import("../src/models/leadRead.model.js");
  realtime.startRealtime(ctx.server);
  t.after(async () => { sockets.forEach(socket => socket.close()); await realtime.stopRealtime(); await ctx.stop(); });
  const owner = await createUserAndLogin(ctx.base, { businessName: "Bell Fleet" }), partner = await createUserAndLogin(ctx.base, { businessName: "Bell Fleet" });
  const sales = await createUserAndLogin(ctx.base, { businessName: "Bell Fleet", role: "SALES_EXECUTIVE" }), foreign = await createUserAndLogin(ctx.base, { businessName: "Other Fleet" });
  process.env.LEAD_INTEGRATION_USER_ID = owner.user.id;
  const root = "/leads/manage", [api, second, executive, outsider] = [owner, partner, sales, foreign].map(user => client(ctx.base, user.token));
  await sleep(300); await until(() => realtime.isChangeStreamActive(), "change stream"); await sleep(500);
  assert.equal((await executive("GET", `${root}/notifications`)).status, 403, "leads.view is required");
  assert.equal((await api("PUT", "/auth/roles/SALES_EXECUTIVE/permissions", { permissions: { [PERMISSIONS.leads.view]: true } })).status, 200);
  const listen = async token => {
    const socket = connectSocket(`http://127.0.0.1:${ctx.server.address().port}`, { transports: ["websocket"], auth: { token }, reconnection: false }), seen = { news: [], read: [] };
    sockets.push(socket);
    socket.on("LEAD_NOTIFICATION", payload => seen.news.push(payload)); socket.on("LEAD_NOTIFICATIONS_READ", payload => seen.read.push(payload));
    await new Promise((resolve, reject) => { socket.once("realtime:ready", resolve); socket.once("connect_error", reject); });
    return seen;
  };
  await sleep(500);
  const [ownerSeen, partnerSeen, salesSeen, foreignSeen] = await Promise.all([owner, partner, sales, foreign].map(user => listen(user.token)));
  const post = async (provider, body) => { const response = await fetch(`${ctx.base}/leads/integrations/webhooks/${provider}?token=${secret}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.clone().text()); return response.json(); };
  const call = (uuid, number, at = Date.now() - 60000, extra = {}) => post("knowlarity", { type: "CDR", Call_Type: "Incoming", uuid, caller_id: number, dispnumber: line, start_time: india(at), business_call_type: "Agent Missed", call_duration: 0, ...extra });
  const message = (id, number, text = "Is the Swift free?") => post("wati", { eventType: "message", owner: false, id, whatsappMessageId: `wamid.${id}`, conversationId: "thread-1", waId: number.slice(1), channelPhoneNumber: waLine.slice(1), senderName: "Asha", timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text });
  const bell = async (as = api, query = "") => { const { status, json } = await as("GET", `${root}/notifications${query}`); assert.equal(status, 200, JSON.stringify(json)); return json; };
  const row = async (id, as = api) => (await as("GET", `${root}?limit=100`)).json.data.find(lead => lead._id === String(id));
  const read = async (body, as = api) => as("POST", `${root}/notifications/read`, body);

  await t.test("a missed call is one unread notification and a NEW lead for each authorized user, live and over REST", async () => {
    assert.deepEqual((await bell()).unread, { total: 0, messages: 0 });
    await call("call-1", phone(1));
    await until(() => ownerSeen.news.length && partnerSeen.news.length, "live notification"); await sleep(400);
    assert.equal(ownerSeen.news.length, 1); assert.equal(salesSeen.news.length, 0, "unowned lead"); assert.equal(foreignSeen.news.length, 0, "other business");
    const { data, unread } = await bell(); assert.deepEqual(unread, { total: 1, messages: 0 }); assert.equal(data.length, 1);
    assert.equal(data[0].type, "missed_call"); assert.equal(data[0].phoneNumber, phone(1)); assert.deepEqual(ownerSeen.news[0].notification, data[0], "live and stored notifications are identical");
    assert.equal(partnerSeen.news[0].companyId, partner.user.id);
    const lead = await row(data[0].lead); assert.equal(lead.isNew, true); assert.equal(lead.unreadMessages, 0); assert.equal(Object.hasOwn(lead, "__own"), false);
    await call("call-1", phone(1)); await sleep(500); assert.equal(ownerSeen.news.length, 1, "a repeated delivery is not news"); assert.equal((await bell()).unread.total, 1);
    assert.equal((await bell(executive)).data.length, 0); assert.equal((await bell(outsider)).data.length, 0);
  });

  await t.test("opening a lead marks it read for that user only, on all their devices, and survives a new session", async () => {
    const { lead } = (await bell()).data[0];
    const response = await read({ lead }); assert.equal(response.status, 200); assert.deepEqual(response.json.unread, { total: 0, messages: 0 });
    await until(() => ownerSeen.read.length, "read notice"); assert.equal(ownerSeen.read[0].lead, lead); assert.equal(partnerSeen.read.length, 0);
    assert.equal((await row(lead)).isNew, false); assert.equal((await bell()).data[0].unread, false);
    assert.equal((await row(lead, second)).isNew, true); assert.equal((await bell(second)).unread.total, 1);
    assert.equal(await Read.countDocuments({ _id: `${owner.user.id}:${lead}` }), 1, "stored on the server, not in the browser");
  });

  await t.test("messages on an existing lead are counted, previewed and cleared by opening it", async () => {
    const target = (await bell()).data[0].lead, before = ownerSeen.news.length;
    assert.equal((await message("m1", phone(1))).attached, 1); assert.equal((await message("m2", phone(1), "x".repeat(500))).attached, 1); await message("m2", phone(1), "x".repeat(500));
    await until(() => ownerSeen.news.length >= before + 2, "live messages"); await sleep(400); assert.equal(ownerSeen.news.length, before + 2);
    const live = ownerSeen.news[before].notification; assert.equal(live.type, "message"); assert.equal(live.preview, "Is the Swift free?"); assert.equal(live.lead, target); assert.equal(live.customerName, "Asha");
    const state = await bell(); assert.deepEqual(state.unread, { total: 2, messages: 2 }); assert.equal(state.data.find(item => item.preview?.startsWith("x")).preview.length, 160);
    const lead = await row(target); assert.equal(lead.unreadMessages, 2); assert.equal(lead.isNew, false, "a message does not make an opened lead new");
    await read({ lead: target }); assert.equal((await row(target)).unreadMessages, 0); assert.equal((await bell()).unread.messages, 0);
    await message("m3", phone(1)); assert.equal((await row(target)).unreadMessages, 1, "a later message is unread again");
  });

  await t.test("a lead added by a colleague is new to others only; imported history is not news", async () => {
    await read({ all: true }); await read({ all: true }, second); const before = [ownerSeen.news.length, partnerSeen.news.length];
    const created = (await api("POST", root, { phoneNumber: phone(20), source: "Manual", name: "Walk in" })).json.data;
    await call("old-call", phone(21), Date.now() - 5 * DAY);
    await until(() => partnerSeen.news.length > before[1], "colleague lead"); await sleep(400);
    assert.equal(ownerSeen.news.length, before[0]); assert.equal(partnerSeen.news.length, before[1] + 1); assert.equal(partnerSeen.news.at(-1).notification.type, "lead");
    assert.equal((await row(created._id)).isNew, false); assert.equal((await row(created._id, second)).isNew, true);
    const old = await Lead.findOne({ externalLeadId: "old-call" }).lean(); assert.equal((await row(old._id)).isNew, false);
    assert.equal((await bell()).unread.total, 0); assert.deepEqual((await bell(second)).data.find(item => item.unread), { ...partnerSeen.news.at(-1).notification });
  });

  await t.test("a due follow-up appears once it is due, for its owner as well", async () => {
    await read({ all: true }); const due = new Date(Date.now() + 1500);
    const lead = await Lead.findOne({ externalLeadId: "call-1" }).select("_id").lean();
    await Lead.collection.updateOne({ _id: lead._id }, { $set: { nextFollowupDate: due, leadOwner: new ctx.mongoose.Types.ObjectId(sales.user.id) } });
    const early = await bell(); assert.equal(early.unread.total, 0); assert.equal(early.nextFollowUpAt, due.toISOString());
    await sleep(1700);
    const item = (await bell()).data.find(entry => entry.type === "follow_up"); assert.equal(item.unread, true); assert.equal(item.lead, String(lead._id));
    assert.ok((await bell(executive)).data.some(entry => entry.type === "follow_up")); const seen = salesSeen.news.length;
    await message("m4", phone(1)); await until(() => salesSeen.news.length > seen, "owned lead message");
    await read({ lead: String(lead._id) }); assert.equal((await bell()).unread.total, 0);
  });

  await t.test("mark all read clears everything, keeps no per-lead markers, and requests are validated and scoped", async () => {
    await Promise.all(Array.from({ length: 5 }, (_, n) => call(`many-${n}`, phone(40 + n)))); assert.equal((await bell()).unread.total, 5);
    const response = await read({ all: true }); assert.deepEqual(response.json.unread, { total: 0, messages: 0 });
    assert.equal(await Read.countDocuments({ _id: { $regex: `^${owner.user.id}:` } }), 0); assert.equal((await bell(second)).unread.total > 0, true);
    assert.equal((await bell(api, "?limit=2")).data.filter(item => item.type !== "message").length, 2);
    const lead = String((await Lead.findOne({ externalLeadId: "many-1" }).lean())._id);
    assert.equal((await read({ lead }, outsider)).status, 404); assert.equal((await read({ lead }, executive)).status, 404);
    for (const body of [{}, { all: false }, { lead: "x" }, { lead, all: true }, { lead: { $ne: null } }]) assert.equal((await read(body)).status, 400);
    assert.equal((await client(ctx.base)("POST", `${root}/notifications/read`, { all: true })).status, 401);
    assert.equal((await api("GET", `${root}/notifications?limit=500`)).status, 400);
  });
});
