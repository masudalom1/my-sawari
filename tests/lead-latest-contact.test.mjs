import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";
import { applyLeadEventIndexes } from "../scripts/migrate-lead-event-indexes.mjs";
import { firstIncomingContactAt } from "../src/services/leadContacts.service.js";

const secret = "latest-contact-fixture-secret-00000001", line = "+919876500001", wati = "+919876500005";
const env = { KNOWLARITY_ENABLED: "true", KNOWLARITY_NUMBER: line, KNOWLARITY_WEBHOOK_SECRET: secret, WATI_ENABLED: "true", WATI_WEBHOOK_SECRET: secret, WATI_PHONE_NUMBER: wati };
const phone = n => `+91987653${String(n).padStart(4, "0")}`;
const india = time => new Date(time + 19800000).toISOString().slice(0, 19).replace("T", " ") + "+05:30";

test("a Wati contact saved on its own day is ordered by the saving time, an older one by its day", () => {
  const saved = new Date("2027-01-10T10:00:00Z"), day = value => ({ leadDate: new Date(`${value}T00:00:00Z`), leadTime: null });
  assert.equal(firstIncomingContactAt(day("2027-01-10"), saved), null); assert.equal(firstIncomingContactAt({ leadDate: null }, saved), null);
  assert.deepEqual(firstIncomingContactAt(day("2027-01-08"), saved), new Date("2027-01-08T00:00:00Z"));
  assert.deepEqual(firstIncomingContactAt({ leadDate: new Date("2027-01-10T09:00:00Z"), leadTime: "14:30" }, saved), new Date("2027-01-10T09:00:00Z"));
});

test("All Leads: whoever called or wrote last is first, whatever their status", async t => {
  const ctx = await startTestApp(env); t.after(() => ctx.stop());
  const db = ctx.mongoose.connection.db; await applyLeadManagementIndexes(db); await applyLeadEventIndexes(db);
  const { default: Lead } = await import("../src/models/vercelLead.model.js"), { default: Event } = await import("../src/models/leadIntegrationEvent.model.js");
  const owner = await createUserAndLogin(ctx.base, { businessName: "Contact Fleet" }), other = await createUserAndLogin(ctx.base, { businessName: "Other Fleet" });
  process.env.LEAD_INTEGRATION_USER_ID = owner.user.id;
  const api = client(ctx.base, owner.token), root = "/leads/manage"; let n = 0, clock = Date.now() - 2 * 3600000;
  const tick = () => clock += 60000;
  const post = async (provider, body) => { const response = await fetch(`${ctx.base}/leads/integrations/webhooks/${provider}?token=${secret}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(response.status, 200); return response.json(); };
  const call = (number, at = tick(), uuid = `call-${++n}`) => post("knowlarity", { type: "CDR", Call_Type: "Incoming", uuid, caller_id: number, dispnumber: line, start_time: india(at), business_call_type: "Phone", call_duration: 20 });
  const message = (number, at = tick(), id = ++n) => post("wati", { id: `wati-${id}`, whatsappMessageId: `wamid.contact-${id}`, eventType: "message", owner: false, channelPhoneNumber: wati.slice(1), type: "text", text: "Hello",
    waId: number.slice(1), timestamp: String(Math.floor(at / 1000)), created: new Date(at).toISOString(), conversationId: `chat-${number}-${id}` });
  const list = async (query = "") => { const { status, json } = await api("GET", `${root}?sort=contact${query}`); assert.equal(status, 200, JSON.stringify(json)); return json; };
  const order = async query => (await list(query)).data.map(lead => lead.phoneNumber);
  const record = number => Lead.findOne({ mobileNumber: number }).lean();
  const statuses = [[1, "Enquiry"], [2, "Booking confirmed"], [3, "Deal lost"], [4, "Negotiation"]];

  await t.test("every kind of customer moves up on a call and on a message; one row each", async () => {
    for (const [i] of statuses) assert.equal((await call(phone(i))).created, 1);
    assert.deepEqual(await order(), [4, 3, 2, 1].map(phone));
    const day = new Date(Date.now() + 19800000).toISOString().slice(0, 10);
    for (const [i, status] of statuses) await Lead.collection.updateOne({ mobileNumber: phone(i) }, { $set: { status, priority: "low", ...(i === 2 ? { fromDate: new Date(day), toDate: new Date(day) } : {}) } });
    for (const send of [call, message]) for (const [i, status] of statuses) {
      const before = await record(phone(i)); assert.equal((await send(phone(i))).attached, 1);
      const rows = await order(), after = await record(phone(i)); assert.equal(rows[0], phone(i), status); assert.equal(rows.length, 4);
      assert.deepEqual([after.status, after.priority, after.newLeadAt, after.firstContactAt], [status, "low", before.newLeadAt, before.firstContactAt]);
    }
    for (let i = 0; i < 3; i++) await call(phone(1)); assert.deepEqual(await order(), [1, 4, 3, 2].map(phone));
    assert.equal((await message(phone(5))).created, 1); assert.equal((await order())[0], phone(5));
  });

  await t.test("late, repeated and simultaneous deliveries keep the latest contact", async () => {
    const at = tick(); await call(phone(3), at, "once"); await call(phone(2)); const before = await order();
    await call(phone(3), at, "once"); await call(phone(3), at - 3600000); assert.deepEqual(await order(), before);
    const times = Array.from({ length: 6 }, tick); await Promise.all([3, 0, 5, 1, 4, 2].map((i, k) => (k % 2 ? call : message)(phone(4), times[i])));
    assert.equal((await record(phone(4))).lastIncomingContactAt.getTime(), Math.floor(times[5] / 1000) * 1000); assert.equal((await order())[0], phone(4)); assert.equal(await Lead.countDocuments({ mobileNumber: phone(4) }), 1);
    // A provider clock running ahead does not pin a lead to the top.
    await call(phone(1), Date.now() + 240000); assert.ok((await record(phone(1))).lastIncomingContactAt <= new Date());
  });

  await t.test("a message awaiting review still moves the customer and does not break an open edit", async () => {
    const add = async () => (await api("POST", root, { phoneNumber: phone(6), source: "manual" })).json.data._id;
    await add(); const newest = await add(); await call(phone(5), Date.now()); const before = await Lead.findById(newest).lean();
    assert.equal((await message(phone(6), Date.now() + 1000)).needsReview, 1);
    const after = await Lead.findById(newest).lean(); assert.ok(after.lastIncomingContactAt); assert.deepEqual({ ...after, lastIncomingContactAt: before.lastIncomingContactAt }, before);
    assert.equal((await list()).data[0]._id, newest);
  });

  await t.test("staff edits do not reorder; leads without contact use the time they were added", async () => {
    const rows = (await list()).data.map(lead => lead._id), last = await Lead.findById(rows.at(-1)).lean();
    assert.equal((await api("PUT", `${root}/${last._id}`, { priority: "high", version: last.__v })).status, 200); assert.deepEqual((await list()).data.map(lead => lead._id), rows);
    assert.equal((await api("PUT", `${root}/${last._id}`, { lastIncomingContactAt: new Date().toISOString(), version: last.__v + 1 })).status, 400);
    assert.equal((await api("POST", root, { phoneNumber: phone(7), source: "manual" })).status, 201); assert.equal((await order())[0], phone(7));
    await new Promise(resolve => setTimeout(resolve, 1100)); await call(phone(3), Date.now()); assert.deepEqual((await order()).slice(0, 2), [phone(3), phone(7)]);
  });

  await t.test("pages, filters, search and export follow the same order; other businesses see nothing", async () => {
    const all = (await list("&limit=100")).data.map(lead => lead._id), pages = [];
    for (let page = 1; page <= Math.ceil(all.length / 3); page++) { const part = await list(`&limit=3&page=${page}`); assert.equal(part.pagination.total, all.length); pages.push(...part.data.map(lead => lead._id)); assert.ok(part.data.every(lead => !("__contactOrder" in lead))); }
    assert.deepEqual(pages, all);
    assert.deepEqual(await order("&status=Deal%20lost"), [phone(3)]); assert.deepEqual(await order(`&q=${phone(2).slice(3)}`), [phone(2)]);
    const text = await (await fetch(`${ctx.base}${root}/export?sort=contact`, { headers: { Authorization: `Bearer ${owner.token}` } })).text();
    const ids = (await list("&limit=100")).data.map(lead => lead.leadId); assert.deepEqual(text.trim().split("\r\n").slice(1).map(row => row.split(",")[0]), ids);
    assert.equal((await client(ctx.base, other.token)("GET", `${root}?sort=contact`)).json.pagination.total, 0);
    assert.ok(await Event.countDocuments({ kind: "event" }));
  });
});
