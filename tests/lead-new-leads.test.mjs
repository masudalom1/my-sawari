import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";
import { applyLeadEventIndexes } from "../scripts/migrate-lead-event-indexes.mjs";
import { contactDates, bookingPeriod, customerRecord } from "../src/services/leadContacts.service.js";

const secret = "new-leads-fixture-secret-000000000001", line = "+919876500001", wati = "+919876500005";
const env = { KNOWLARITY_ENABLED: "true", KNOWLARITY_NUMBER: line, KNOWLARITY_WEBHOOK_SECRET: secret, WATI_ENABLED: "true", WATI_WEBHOOK_SECRET: secret, WATI_PHONE_NUMBER: wati };
const phone = n => `+91987652${String(n).padStart(4, "0")}`;
const DAY = 86400000, india = time => new Date(time + 19800000).toISOString().slice(0, 19).replace("T", " ") + "+05:30";
const dayKey = offset => india(Date.now() + offset * DAY).slice(0, 10);
const ist = (day, clock = "12:00") => new Date(`${day}T${clock}:00+05:30`);

test("booking dates are inclusive India dates; the next day makes one new lead", () => {
  const lead = { _id: "a", status: "Booking confirmed", fromDate: new Date("2027-01-10"), toDate: new Date("2027-01-15"), firstContactAt: ist("2027-01-05"), newLeadAt: ist("2027-01-05") };
  const counted = (at, record = lead) => contactDates({ leads: [record], target: record, at }).newLeadAt.getTime() === at.getTime();
  for (const [day, clock] of [["2027-01-08"], ["2027-01-10", "00:00"], ["2027-01-12"], ["2027-01-15", "23:59"]]) assert.equal(counted(ist(day, clock)), false, day);
  assert.equal(counted(ist("2027-01-16", "00:00")), true, "midnight in India, still 15 January in UTC");
  const again = { ...lead, newLeadAt: ist("2027-01-16", "00:00") };
  assert.equal(counted(ist("2027-01-16", "18:00"), again), false); assert.equal(counted(ist("2027-01-17"), again), false);
  // The next booking of the same customer starts the rule again.
  assert.equal(counted(ist("2027-02-06"), { ...again, fromDate: new Date("2027-02-01"), toDate: new Date("2027-02-05") }), true);
  for (const dates of [{ fromDate: null }, { toDate: null }, { toDate: new Date(NaN) }, { fromDate: new Date("2027-01-20") }]) {
    assert.equal(bookingPeriod({ ...lead, ...dates }), null); assert.equal(counted(ist("2027-03-01"), { ...lead, ...dates }), false);
  }
  assert.equal(counted(ist("2027-01-16"), { ...lead, status: "Deal lost" }), false);
  // Times stored near midnight belong to their India date.
  assert.deepEqual(bookingPeriod({ ...lead, fromDate: new Date("2027-01-09T20:00:00Z"), toDate: new Date("2027-01-14T19:00:00Z") }), { from: "2027-01-10", to: "2027-01-15" });
});

test("the first contact only moves earlier, and unworked repeat records stand for the original", () => {
  const first = ist("2026-12-20"), lead = { _id: "a", status: "Enquiry", firstContactAt: first, newLeadAt: first };
  assert.deepEqual(contactDates({ leads: [lead], target: lead, at: ist("2026-12-25") }), { firstContactAt: first, newLeadAt: first });
  const older = ist("2026-12-01"); assert.deepEqual(contactDates({ leads: [lead], target: lead, at: older }), { firstContactAt: older, newLeadAt: older });
  const original = { _id: "1", externalLeadId: "x", status: "Negotiation", createdAt: ist("2026-12-01") }, repeat = { _id: "2", externalLeadId: "y", status: "Enquiry", __v: 0, createdAt: ist("2026-12-09") };
  assert.equal(customerRecord([repeat, original])._id, "1"); assert.equal(customerRecord([repeat, { ...original, status: "Enquiry" }])._id, "1");
  assert.equal(customerRecord([{ ...repeat, __v: 1 }, original])._id, "1"); assert.equal(customerRecord([{ ...repeat, notes: [{ message: "Lead updated: priority." }] }, original])._id, "2"); assert.equal(customerRecord([{ ...original, isDeleted: true }]), null);
});

test("New Leads through the real webhooks, list, counts and backfill", async t => {
  const ctx = await startTestApp(env); t.after(() => ctx.stop());
  const db = ctx.mongoose.connection.db; await applyLeadManagementIndexes(db); await applyLeadEventIndexes(db);
  const { default: Lead } = await import("../src/models/vercelLead.model.js"), { default: Event } = await import("../src/models/leadIntegrationEvent.model.js");
  const owner = await createUserAndLogin(ctx.base, { businessName: "New Lead Fleet" }), sales = await createUserAndLogin(ctx.base, { businessName: "New Lead Fleet", role: "SALES_EXECUTIVE" });
  process.env.LEAD_INTEGRATION_USER_ID = owner.user.id;
  const api = client(ctx.base, owner.token), salesApi = client(ctx.base, sales.token), root = "/leads/manage";
  let sequence = 0;
  const post = async (provider, body) => { const response = await fetch(`${ctx.base}/leads/integrations/webhooks/${provider}?token=${secret}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(response.status, 200); return response.json(); };
  const call = (number, at = Date.now(), uuid = `call-${++sequence}`) => post("knowlarity", { type: "CDR", Call_Type: "Incoming", uuid, caller_id: number, dispnumber: line, start_time: india(at), business_call_type: "Phone", call_duration: 20 });
  const message = (number, at = Date.now(), n = ++sequence) => post("wati", { id: `wati-${n}`, whatsappMessageId: `wamid.new-${n}`, eventType: "message", owner: false, channelPhoneNumber: wati.slice(1), type: "text", text: "Hello",
    waId: number.slice(1), timestamp: String(Math.floor(at / 1000)), created: new Date(at).toISOString(), conversationId: `chat-${number}` });
  const list = async (query = "", as = api) => (await as("GET", `${root}?view=new&limit=100${query}`)).json;
  // The badge must equal the rows, whichever tab is open.
  const newPhones = async (query = "") => {
    const page = await list(query), all = await api("GET", `${root}/stats?view=missed${query}`), own = await api("GET", `${root}/stats?view=new${query}`);
    assert.equal(all.status, 200); assert.equal(page.pagination.total, page.data.length);
    assert.equal(all.json.data.newLeads, page.data.length); assert.equal(own.json.data.newLeads, page.data.length); assert.equal(own.json.data.totalLeads, page.data.length);
    return page.data.map(lead => lead.phoneNumber).sort();
  };
  const record = async number => { const found = await Lead.find({ mobileNumber: number }).lean(); assert.equal(found.length, 1, `one record for ${number}`); return found[0]; };
  const edit = async (number, values) => { const lead = await record(number), result = await api("PUT", `${root}/${lead._id}`, { ...values, version: lead.__v }); assert.equal(result.status, 200, JSON.stringify(result.json)); };
  const onlyChanged = (before, after) => { const keys = new Set([...Object.keys(before), ...Object.keys(after)]); return [...keys].filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key])).sort(); };
  const ACTIVITY = ["__v", "firstContactAt", "lastActivityAt", "lastContactedDate", "lastIncomingContactAt", "newLeadAt", "updatedAt"];

  await t.test("first call and first WhatsApp message count; repeats on any channel do not", async () => {
    assert.equal((await call(phone(1))).created, 1); assert.equal((await message(phone(2))).created, 1);
    assert.deepEqual(await newPhones(), [phone(1), phone(2)]);
    const before = await record(phone(1));
    for (let n = 0; n < 3; n++) assert.deepEqual(await call(phone(1)).then(result => [result.created, result.attached]), [0, 1]);
    assert.equal((await message(phone(1))).attached, 1); assert.equal((await call(phone(2))).attached, 1);
    const after = await record(phone(1)); assert.deepEqual(after.newLeadAt, before.newLeadAt); assert.deepEqual(after.firstContactAt, before.firstContactAt);
    assert.equal(after.status, "Enquiry"); assert.deepEqual(await newPhones(), [phone(1), phone(2)]);
    const detail = (await api("GET", `${root}/${after._id}`)).json.data; assert.equal(detail.integrationActivity.length, 5, "every call and message stays in the history");
  });

  await t.test("returning customers keep status, priority, owner and booking and are not new", async () => {
    const old = Date.now() - 20 * DAY, statuses = ["Negotiation", "Deal lost", "Quotation sent"];
    for (const [index, status] of statuses.entries()) {
      const number = phone(10 + index); await call(number, old); await edit(number, { status, priority: "high", leadOwner: sales.user.id });
      const before = await record(number); await call(number); await message(number);
      const after = await record(number); assert.equal(after.status, status); assert.ok(onlyChanged(before, after).every(key => ACTIVITY.includes(key)), onlyChanged(before, after).join());
    }
    await call(phone(15), old); await call(phone(15)); // still Enquiry
    assert.deepEqual(await newPhones(), [phone(1), phone(2)]);
    assert.deepEqual(await newPhones(`&from=${dayKey(-20)}&to=${dayKey(-20)}`), [...statuses.map((_, index) => phone(10 + index)), phone(15)]);
  });

  await t.test("a confirmed booking hides the customer until the day after Booking To", async () => {
    const number = phone(20), book = (from, to) => edit(number, { status: "Booking confirmed", fromDate: dayKey(from), toDate: dayKey(to) });
    await call(number, Date.now() - 20 * DAY); await book(-3, 0);
    await call(number); await message(number); assert.equal((await newPhones()).includes(number), false, "Booking To is today");
    await book(-6, -1); const before = await record(number);
    await call(number); await call(number); await message(number); assert.equal((await newPhones()).includes(number), true);
    const after = await record(number); assert.equal(after.status, "Booking confirmed"); assert.ok(onlyChanged(before, after).every(key => ACTIVITY.includes(key)));
    // Confirmed on the day of the first call: not a New Lead during the booked days.
    await call(phone(21)); assert.ok((await newPhones()).includes(phone(21)));
    await edit(phone(21), { status: "Booking confirmed", fromDate: dayKey(0), toDate: dayKey(2) }); assert.equal((await newPhones()).includes(phone(21)), false);
    await edit(phone(21), { fromDate: dayKey(1) }); assert.ok((await newPhones()).includes(phone(21)), "the booking starts tomorrow");
  });

  await t.test("simultaneous calls and messages make one record, counted once", async () => {
    const number = phone(30), at = Date.now();
    const results = await Promise.all([call(number, at), call(number, at), message(number, at), message(number, at), call(number, at, "same-id"), call(number, at, "same-id")]);
    assert.equal(results.reduce((sum, item) => sum + item.created, 0), 1); await record(number);
    assert.equal(await Event.countDocuments({ kind: "event", phoneNumber: number }), 5); assert.equal((await newPhones()).filter(item => item === number).length, 1);
  });

  await t.test("a staff record is reused; stored number formats match; earlier duplicates stay untouched", async () => {
    await api("POST", root, { source: "manual", phoneNumber: phone(40), name: "Typed in" }); assert.equal((await newPhones()).includes(phone(40)), false, "adding a record is not a contact");
    await call(phone(40)); assert.equal((await record(phone(40))).customerName, "Typed in"); assert.ok((await newPhones()).includes(phone(40)));
    const base = { source: "knowlarity", company: new ctx.mongoose.Types.ObjectId(owner.user.id), createdBy: new ctx.mongoose.Types.ObjectId(owner.user.id), isDeleted: false, __v: 0 }, number = phone(41);
    const { insertedIds } = await Lead.collection.insertMany([{ ...base, leadId: "OLD1", mobileNumber: number.slice(3), externalLeadId: "old-1", status: "Negotiation", leadDate: new Date(Date.now() - 9 * DAY), createdAt: new Date(Date.now() - 9 * DAY) },
      { ...base, leadId: "OLD2", mobileNumber: number, externalLeadId: "old-2", status: "Enquiry", leadDate: new Date(Date.now() - 5 * DAY), createdAt: new Date(Date.now() - 5 * DAY) }]);
    const repeat = await Lead.collection.findOne({ _id: insertedIds[1] }); await call(number);
    assert.deepEqual(await Lead.collection.findOne({ _id: insertedIds[1] }), repeat); assert.equal(String((await Event.findOne({ kind: "event", phoneNumber: number }).lean()).lead), String(insertedIds[0]));
    assert.equal((await newPhones()).includes(number), false);
  });

  await t.test("search, filters, paging and lead access still apply", async () => {
    const all = await newPhones(); assert.deepEqual(await newPhones(`&q=${phone(1).slice(3)}`), [phone(1)]); assert.deepEqual(await newPhones("&status=Deal lost"), []);
    const page = (await api("GET", `${root}?view=new&limit=2&page=2&sort=oldest`)).json; assert.equal(page.data.length, 2); assert.equal(page.pagination.total, all.length);
    assert.equal((await api("PUT", `${root}/${(await record(phone(1)))._id}`, { newLeadAt: null, version: (await record(phone(1))).__v })).status, 400, "only the server sets it");
    const { PERMISSIONS } = await import("../src/config/rbacPermissions.js"); await api("PUT", "/auth/roles/SALES_EXECUTIVE/permissions", { permissions: { [PERMISSIONS.leads.view]: true, [PERMISSIONS.leads.viewAll]: false, [PERMISSIONS.leads.viewUnassigned]: false } });
    await edit(phone(2), { leadOwner: sales.user.id });
    assert.deepEqual((await list("", salesApi)).data.map(lead => lead.phoneNumber), [phone(2)]); assert.equal((await salesApi("GET", `${root}/stats`)).json.data.newLeads, 1);
  });

  await t.test("the backfill restores the contact dates from history and changes nothing else", async () => {
    const { backfillNewLeads } = await import("../scripts/backfill-new-leads.mjs");
    // A customer staff already moved on, and one whose last call followed their booking.
    const expected = new Map((await Lead.find({ mobileNumber: { $in: [phone(1), phone(10), phone(15), phone(20)] } }).lean()).map(lead => [lead.mobileNumber, lead]));
    await Lead.collection.updateMany({}, { $unset: { firstContactAt: "", newLeadAt: "", lastIncomingContactAt: "" } });
    const before = await Lead.collection.find({}).sort({ _id: 1 }).toArray();
    const contacts = new Map([...expected.values()].map(lead => [String(lead._id), lead.lastIncomingContactAt]));
    const plan = await backfillNewLeads(ctx.mongoose); assert.ok(plan.updated); assert.deepEqual(await Lead.collection.find({}).sort({ _id: 1 }).toArray(), before);
    assert.deepEqual(await backfillNewLeads(ctx.mongoose, { apply: true }), plan);
    for (const [number, lead] of expected) { const now = await record(number); assert.deepEqual([now.firstContactAt, india(now.newLeadAt.getTime()).slice(0, 10)], [lead.firstContactAt, india(lead.newLeadAt.getTime()).slice(0, 10)], number); }
    assert.deepEqual((await Lead.collection.find({}, { projection: { firstContactAt: 0, newLeadAt: 0, lastIncomingContactAt: 0 } }).sort({ _id: 1 }).toArray()), before);
    for (const lead of await Lead.find({ _id: { $in: [...contacts.keys()] } }).lean()) assert.deepEqual(lead.lastIncomingContactAt, contacts.get(String(lead._id)), lead.mobileNumber);
    const again = await backfillNewLeads(ctx.mongoose, { apply: true }); assert.deepEqual([again.updated, again.contactTimes], [0, 0]);
  });
});
