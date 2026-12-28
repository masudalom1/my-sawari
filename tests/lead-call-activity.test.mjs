import { test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { io as connectSocket } from "socket.io-client";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";
import { applyLeadEventIndexes } from "../scripts/migrate-lead-event-indexes.mjs";
import { PERMISSIONS } from "../src/config/rbacPermissions.js";

const secret = "call-activity-fixture-secret-0000000001", line = "+919876500001";
const env = { KNOWLARITY_ENABLED: "true", KNOWLARITY_NUMBER: line, KNOWLARITY_WEBHOOK_SECRET: secret, KNOWLARITY_SYNC_ENABLED: "true",
  KNOWLARITY_SYNC_API_BASE_URL: "https://kpi.knowlarity.com", KNOWLARITY_API_CHANNEL: "Basic", KNOWLARITY_API_KEY: "fixture-key",
  KNOWLARITY_API_AUTHORIZATION: "fixture-authorization", WATI_ENABLED: "true", WATI_WEBHOOK_SECRET: secret, WATI_PHONE_NUMBER: "+919876500005", LEAD_AUTO_SYNC_ENABLED: "true" };
const phone = n => `+91987653${String(n).padStart(4, "0")}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { const value = await check(); if (value) return value; await sleep(30); } assert.fail(message); }
const india = time => new Date(time + 19800000).toISOString().slice(0, 19).replace("T", " ") + "+05:30";

test("every unique call is its own lead, pushed live to authorized users only; history imports run on the server", async t => {
  const ctx = await startTestApp(env), sockets = [];
  const db = ctx.mongoose.connection.db;
  await applyLeadManagementIndexes(db); await applyLeadEventIndexes(db);
  const realtime = await import("../src/realtime/changeFeed.js"), auto = await import("../src/integrations/auto-sync.service.js"), history = await import("../src/integrations/history-sync.service.js");
  const { default: Lead } = await import("../src/models/vercelLead.model.js"), { default: Event } = await import("../src/models/leadIntegrationEvent.model.js");
  const { default: User } = await import("../src/models/user.model.js"), { default: Job } = await import("../src/models/leadSyncJob.model.js");
  realtime.startRealtime(ctx.server);
  // In this order: the server cannot close while sockets are connected.
  t.after(async () => { sockets.forEach(socket => socket.close()); await realtime.stopRealtime(); await ctx.stop(); });
  const owner = await createUserAndLogin(ctx.base, { businessName: "Call Fleet" }), foreign = await createUserAndLogin(ctx.base, { businessName: "Other Fleet" });
  const sales = await createUserAndLogin(ctx.base, { businessName: "Call Fleet", role: "SALES_EXECUTIVE" }), viewer = await createUserAndLogin(ctx.base, { businessName: "Call Fleet", role: "ADMIN" });
  // Like the real accounts: the executive and second manager are registered separately,
  // so they share the business but not the owner's live-update room.
  const partner = await createUserAndLogin(ctx.base, { businessName: "Call Fleet" });
  await User.updateMany({ _id: { $in: [viewer.user.id] } }, { $set: { createdBy: owner.user.id } });
  process.env.LEAD_INTEGRATION_USER_ID = owner.user.id;
  const api = client(ctx.base, owner.token), root = "/leads/integrations";
  await sleep(300); // Access changes above must settle before the next change.
  const allow = async (role, permissions) => assert.equal((await api("PUT", `/auth/roles/${role}/permissions`, { permissions })).status, 200);
  await until(() => realtime.isChangeStreamActive(), "change stream"); await sleep(500);
  await allow("SALES_EXECUTIVE", { [PERMISSIONS.leads.view]: true, [PERMISSIONS.leads.create]: true });
  await sleep(300); await allow("ADMIN", { [PERMISSIONS.leads.view]: false });

  const listen = async token => {
    const socket = connectSocket(`http://127.0.0.1:${ctx.server.address().port}`, { transports: ["websocket"], auth: { token }, reconnection: false });
    sockets.push(socket); const seen = { leads: [], syncs: [], changed: [] };
    socket.on("NEW_LEAD_RECEIVED", payload => seen.leads.push(["received", payload])); socket.on("LEAD_CREATED", payload => seen.leads.push(["created", payload]));
    for (const name of ["STARTED", "PROGRESS", "COMPLETED", "FAILED"]) socket.on(`LEAD_SYNC_${name}`, payload => seen.syncs.push([name, payload.sync]));
    socket.on("dashboard:changed", payload => { if (payload.topics.includes("leads")) seen.changed.push(payload); });
    await new Promise((resolve, reject) => { socket.once("realtime:ready", resolve); socket.once("connect_error", reject); });
    return seen;
  };
  const [manager, second, executive, blind, outsider] = await Promise.all([owner, partner, sales, viewer, foreign].map(user => listen(user.token)));
  await sleep(2500); for (const seen of [manager, second, executive, blind, outsider]) { seen.changed.length = 0; seen.leads.length = 0; }

  const base = Date.now() - 3600000;
  const post = async (provider, body) => { const response = await fetch(`${ctx.base}${root}/webhooks/${provider}?token=${secret}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(response.status, 200); return response.json(); };
  const call = (uuid, number, at = Date.now(), extra = {}) => post("knowlarity", { type: "CDR", Call_Type: "Incoming", uuid, caller_id: number, dispnumber: line, start_time: india(at), business_call_type: "Agent Missed", call_duration: 0, ...extra });
  const rows = async () => (await api("GET", "/leads/manage?sort=created&limit=100")).json;

  await t.test("the same number calling five times makes five leads; the same call ID only one", async () => {
    for (let n = 1; n <= 5; n++) assert.equal((await call(`repeat-${n}`, phone(1), base + n * 1000)).created, 1);
    const twice = await Promise.all([call("repeat-5", phone(1)), call("repeat-5", phone(1)), call("at-once", phone(2)), call("at-once", phone(2))]);
    assert.equal(twice.reduce((sum, item) => sum + item.created, 0), 1); assert.equal(twice.reduce((sum, item) => sum + item.replayed, 0), 3);
    assert.equal(await Lead.countDocuments({ mobileNumber: phone(1) }), 5); assert.equal(await Lead.countDocuments({ mobileNumber: phone(2) }), 1);
    const together = await Promise.all([call("race-a", phone(3)), call("race-b", phone(3))]); assert.ok(together.every(item => item.created === 1));
    assert.equal(await Event.countDocuments({ kind: "event" }), 8);
    const last = await Event.findOne({ externalEventId: "repeat-5" }).lean(); assert.equal(last.candidateLeads.length, 4, "earlier leads stay linked");
    const first = await Lead.findOne({ externalLeadId: "repeat-1" }).lean(); assert.equal(first.missedCalls, 1); assert.equal(first.__v, 0, "earlier leads are not changed");
  });

  await t.test("each saved lead is pushed once, newest on top, without a list re-fetch notice", async () => {
    await until(() => manager.leads.length >= 8, "live leads"); await sleep(600);
    assert.equal(manager.leads.length, 8); assert.equal(second.leads.length, 8); assert.equal(second.leads[0][1].companyId, partner.user.id); assert.equal(manager.changed.length, 0);
    const ids = manager.leads.map(([, payload]) => payload.lead._id); assert.equal(new Set(ids).size, 8);
    const list = await rows(); assert.equal(list.pagination.total, 8); assert.deepEqual(list.data.map(lead => lead._id).sort(), [...ids].sort());
    const [kind, payload] = manager.leads[0], row = list.data.find(lead => lead._id === payload.lead._id);
    assert.equal(kind, "received"); assert.equal(payload.companyId, owner.user.id); assert.deepEqual(payload.lead, row, "the event is the stored list row");
    for (const hidden of ["externalLeadId", "notes", "company", "createdBy"]) assert.equal(Object.hasOwn(payload.lead, hidden), false);
    assert.equal(executive.leads.length, 0, "unowned lead"); assert.equal(blind.leads.length, 0, "no leads.view"); assert.equal(outsider.leads.length, 0, "other business");
  });

  await t.test("a manual lead reaches its owner; access changes apply to the next lead", async () => {
    const made = await api("POST", "/leads/manage", { phoneNumber: phone(20), name: "Known Customer", source: "manual", leadOwner: sales.user.id }); assert.equal(made.status, 201);
    await until(() => executive.leads.length === 1 && manager.leads.length === 9, "manual lead"); assert.equal(executive.leads[0][0], "created"); assert.equal(blind.leads.length, 0);
    await allow("ADMIN", { [PERMISSIONS.leads.view]: true }); await sleep(400);
    // A repeat caller keeps the known name on the new entry; the old one is untouched.
    assert.equal((await call("known-1", phone(20))).created, 1); await until(() => blind.leads.length === 1, "newly granted access");
    assert.equal(blind.leads[0][1].lead.customerName, "Known Customer"); assert.equal(await Lead.countDocuments({ mobileNumber: phone(20) }), 2); assert.equal(executive.leads.length, 1);
  });

  await t.test("a Wati message still joins the open enquiry of a customer with several calls", async () => {
    const before = await Lead.countDocuments(), event = { id: "wati-1", whatsappMessageId: "wamid.call-1", eventType: "message", owner: false, channelPhoneNumber: env.WATI_PHONE_NUMBER.slice(1), type: "text", text: "Hello", waId: phone(1).slice(1), timestamp: String(Math.floor(Date.now() / 1000)), created: new Date().toISOString(), conversationId: "chat-1" };
    const result = await post("wati", event); assert.deepEqual([result.created, result.attached, result.needsReview], [0, 1, 0], JSON.stringify(result));
    assert.equal(await Lead.countDocuments(), before);
    assert.equal(String((await Event.findOne({ provider: "wati" }).lean()).lead), String((await Lead.findOne({ externalLeadId: "repeat-1" }).lean())._id));
  });

  const original = axios.get; t.after(() => { axios.get = original; });
  let calls = [], failures = 0, gate = null, requests = 0;
  axios.get = async url => { requests++; if (failures) { failures--; throw { response: { status: 429 } }; } if (gate) await gate;
    const offset = Number(new URL(url).searchParams.get("offset")); return { data: { objects: calls.slice(offset, offset + 100), meta: { total_count: calls.length, next: offset + 100 < calls.length ? `/api/kcdr-sr?offset=${offset + 100}` : "" } } }; };
  const record = (uuid, number, at, extra = {}) => ({ customer_number: number, uuid, agent_number: "+919876500009", call_duration: 30, business_call_type: "Phone", Call_Type: 0, knowlarity_number: line, start_time: india(at), timezone_offset: "+0530", ...extra });
  const today = india(Date.now()).slice(0, 10), body = { provider: "knowlarity", from: india(Date.now() - 86400000).slice(0, 10), to: today };
  const finished = () => until(async () => { const { job } = (await api("GET", `${root}/sync/history`)).json; return job?.state !== "running" && job; }, "import finished", 60000);

  await t.test("a history import runs on the server, reports progress and puts the newest call on top", async () => {
    // 230 calls over three pages, five of them already received, from ten callers.
    calls = [...Array.from({ length: 225 }, (_, i) => record(`hist-${i}`, phone(100 + i % 10), Date.now() - 60000 - i * 1000)), ...Array.from({ length: 5 }, (_, i) => record(`repeat-${i + 1}`, phone(1), base + (i + 1) * 1000)), record("outgoing", phone(1), base, { Call_Type: 1 })];
    assert.equal((await client(ctx.base, sales.token)("POST", `${root}/sync/history`, body)).status, 403); assert.equal((await client(ctx.base, foreign.token)("POST", `${root}/sync/history`, body)).status, 403);
    assert.equal((await api("POST", `${root}/sync/history`, { ...body, from: "2020-01-01" })).status, 400); assert.equal((await api("POST", `${root}/sync/history`, { ...body, cursor: "x" })).status, 400); assert.equal(requests, 0);
    manager.leads.length = 0; const before = await Lead.countDocuments();
    let open; gate = new Promise(resolve => { open = resolve; });
    const [a, b] = await Promise.all([api("POST", `${root}/sync/history`, body), api("POST", `${root}/sync/history`, body)]);
    assert.deepEqual([a.status, b.status].sort(), [200, 202], "a second request joins the first"); gate = null; open();
    const job = await finished();
    assert.deepEqual([job.state, job.total, job.fetched, job.processed, job.imported, job.alreadyProcessed, job.ignored, job.failed], ["completed", 231, 231, 231, 225, 5, 1, 0]);
    assert.equal(await Lead.countDocuments(), before + 225); assert.equal(await Lead.countDocuments({ mobileNumber: phone(100) }), 23);
    assert.deepEqual((await rows()).data.slice(0, 50).map(lead => lead.phoneNumber), Array.from({ length: 50 }, (_, i) => phone(100 + i % 10)));
    await until(() => manager.syncs.some(([name]) => name === "COMPLETED"), "completion event");
    const names = manager.syncs.map(([name]) => name); assert.equal(names[0], "STARTED"); assert.ok(names.includes("PROGRESS")); assert.equal(names.filter(name => name === "COMPLETED").length, 1);
    assert.equal(JSON.stringify(manager.syncs).includes("98765"), false, "progress has counts only"); assert.equal(executive.syncs.length + outsider.syncs.length, 0); assert.ok(second.syncs.length);
    await until(() => manager.leads.length + (manager.changed.length ? 225 : 0) >= 225, "imported leads announced");
    const status = (await api("GET", `${root}/status`)).json; assert.equal(status.historySync.imported, 225);
    // A repeat import recognises the same call IDs only.
    await api("POST", `${root}/sync/history`, body); const again = await finished(); assert.deepEqual([again.imported, again.alreadyProcessed], [0, 230]);
  });

  await t.test("an import can be stopped, survives rate limits and resumes after a server restart", async () => {
    calls = Array.from({ length: 60 }, (_, i) => record(`stop-${i}`, phone(200), Date.now() - 1000 - i * 1000));
    let open; gate = new Promise(resolve => { open = resolve; });
    await api("POST", `${root}/sync/history`, body); assert.equal((await api("POST", `${root}/sync/history/stop`)).json.job.stopping, true); gate = null; open();
    assert.equal((await finished()).state, "stopped");
    // The record of an import whose server disappeared.
    await Job.updateOne({ _id: "Call Fleet" }, { $set: { state: "running", stopRequested: false, heartbeatAt: new Date(Date.now() - history.ABANDONED_MS - 1000) } });
    assert.match((await api("GET", `${root}/sync/history`)).json.job.error, /interrupted/); failures = 2;
    const resumed = await history.resumeHistorySync({ wait: async () => {} }); await resumed.promise;
    const job = await finished(); assert.equal(job.state, "completed"); assert.equal(await Lead.countDocuments({ mobileNumber: phone(200) }), 60); assert.equal(await history.resumeHistorySync(), null);
  });

  await t.test("the server's own schedule saves and pushes new calls with no dashboard request", async () => {
    calls = [record("auto-2", phone(1), Date.now()), record("auto-1", phone(1), Date.now()), ...calls]; await sleep(400); manager.leads.length = 0; manager.syncs.length = 0;
    const [one, two] = await Promise.all([auto.runAutoSync(null, { providers: ["knowlarity"] }), auto.runAutoSync(null, { providers: ["knowlarity"] })]);
    assert.equal(one, two); assert.deepEqual(one.providers.map(item => [item.state, item.created]), [["synced", 2]]);
    await until(() => manager.leads.length === 2 && manager.syncs.length === 1, "automatic leads"); assert.equal(manager.syncs[0][1].kind, "auto");
    const top = (await rows()).data; assert.deepEqual(top.slice(0, 2).map(lead => lead._id), manager.leads.map(([, payload]) => payload.lead._id).reverse());
    assert.equal((await api("GET", `${root}/status`)).json.autoSyncState.state, "synced");
  });

  await t.test("a large burst asks for one re-fetch instead of sending every lead", async () => {
    await sleep(2200); manager.leads.length = 0; manager.changed.length = 0;
    await Lead.collection.insertMany(Array.from({ length: 300 }, (_, i) => ({ mobileNumber: phone(3000 + i), source: "wati", externalLeadId: `bulk-${i}`, company: new ctx.mongoose.Types.ObjectId(owner.user.id), createdBy: new ctx.mongoose.Types.ObjectId(owner.user.id), isDeleted: false, createdAt: new Date() })));
    await until(() => manager.changed.length && second.changed.length, "re-fetch notice"); assert.ok(manager.leads.length < 300); assert.equal(outsider.changed.length, 0);
    await sleep(2500); second.changed.length = 0; const [row] = (await rows()).data; await Lead.updateOne({ _id: row._id }, { $set: { priority: "high" } }); await until(() => second.changed.length, "an edit reaches the whole business"); assert.equal(outsider.changed.length, 0);
  });
});

test("calls merged by the earlier rule can be split into their own leads, once, without touching existing leads", async t => {
  const ctx = await startTestApp({ LEAD_INTEGRATION_USER_ID: "" }); t.after(() => ctx.stop());
  const { splitRepeatCalls } = await import("../scripts/split-repeat-calls.mjs");
  const { default: Lead } = await import("../src/models/vercelLead.model.js"), { default: Event } = await import("../src/models/leadIntegrationEvent.model.js");
  const company = new ctx.mongoose.Types.ObjectId(), number = phone(900);
  const lead = await Lead.create({ mobileNumber: number, source: "knowlarity", externalLeadId: "old-1", customerName: "Kept", status: "Negotiation", missedCalls: 3, company, createdBy: company });
  const at = n => new Date(Date.now() - 86400000 + n * 1000), event = (n, extra = {}) => ({ kind: "event", businessName: "Old Fleet", provider: "knowlarity", source: "knowlarity", externalEventId: `old-${n}`,
    phoneNumber: number, eventType: "incoming_call", eventTimestamp: at(n), createdAt: at(n), isMissedCall: true, status: "processed", lead: lead._id, createdBy: company, ...extra });
  await Event.create([event(1), event(2), event(3), event(4, { resolvedBy: company }), event(5, { eventType: "incoming_message", provider: "wati", source: "wati" })]);
  const before = await Lead.findById(lead._id).lean(), plan = { calls: 4, alreadySeparate: 1, linkedByHand: 1, toSplit: 2, created: 0, skipped: 0 };
  assert.deepEqual(await splitRepeatCalls(ctx.mongoose), plan); assert.equal(await Lead.countDocuments(), 1);
  assert.equal((await splitRepeatCalls(ctx.mongoose, { apply: true })).created, 2); assert.equal((await splitRepeatCalls(ctx.mongoose, { apply: true })).toSplit, 0);
  assert.deepEqual(await Lead.findById(lead._id).lean(), before); const made = await Lead.findOne({ externalLeadId: "old-3" }).lean();
  assert.deepEqual([made.customerName, made.missedCalls, made.needsCallAgain], ["Kept", 1, null]);
  const moved = await Event.findOne({ externalEventId: "old-3" }).lean(); assert.equal(String(moved.lead), String(made._id)); assert.deepEqual(moved.candidateLeads.map(String), [String(lead._id)]); assert.equal(made.createdAt.getTime(), moved.createdAt.getTime());
});
