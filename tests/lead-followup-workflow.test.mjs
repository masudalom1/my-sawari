import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { LEAD_QUICK_VIEWS, CLOSED_LEAD_STATUSES } from "../shared/leadManagement.mjs";
import { PERMISSIONS } from "../shared/rbacPermissionRegistry.mjs";
import { leadListFilter, indiaLeadDay } from "../src/services/leadManagement.service.js";

const root = "/leads/manage";
test("follow-up quick views use IST calendar boundaries and keep owner scope intersected", () => {
  const now = new Date("2026-12-25T20:30:00Z"), base = { company: "business", isDeleted: false, $and: [{ leadOwner: "self" }] };
  const overdue = leadListFilter({ view: "overdue" }, base, now);
  assert.equal(overdue.nextFollowupDate.$lt.toISOString(), "2026-12-25T18:30:00.000Z");
  const due = leadListFilter({ view: "due" }, base, now);
  assert.equal(due.nextFollowupDate.$gte.toISOString(), "2026-12-25T18:30:00.000Z");
  assert.equal(due.nextFollowupDate.$lt.toISOString(), "2026-12-26T18:30:00.000Z");
  const mine = leadListFilter({ view: "mine" }, base, now, { _id: "self" });
  assert.deepEqual(mine.$and, [{ leadOwner: "self" }, { leadOwner: "self" }]);
  assert.throws(() => leadListFilter({ view: "mine" }, base, now), { statusCode: 401 });
  const today = leadListFilter({ view: "today", createdTo: "2026-12-25" }, base, now);
  assert.ok(today.createdAt.$lt <= today.$and.at(-1).createdAt.$gte, "creation filters intersect rather than replace each other");
  assert.deepEqual(base.$and, [{ leadOwner: "self" }]);
});

test("Lead follow-up workflow keeps filters, permissions, reminders and history consistent", async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  const { default: Lead } = await import("../src/models/vercelLead.model.js");
  const { default: User } = await import("../src/models/user.model.js");
  const manager = await createUserAndLogin(ctx.base, { businessName: "Followup workflow" });
  const sales = await createUserAndLogin(ctx.base, { businessName: "Followup workflow", role: "SALES_EXECUTIVE" });
  const other = await createUserAndLogin(ctx.base, { businessName: "Followup workflow", role: "SALES_EXECUTIVE" });
  const foreign = await createUserAndLogin(ctx.base, { businessName: "Other workflow", role: "SALES_EXECUTIVE" });
  const viewer = await createUserAndLogin(ctx.base, { businessName: "Followup workflow", role: "CUSTOMER_SUPPORT" });
  const api = client(ctx.base, manager.token), own = client(ctx.base, sales.token), otherApi = client(ctx.base, other.token), viewerApi = client(ctx.base, viewer.token);
  const grants = Object.fromEntries(["view", "create", "edit"].map(action => [PERMISSIONS.leads[action], true]));
  await api("PUT", "/auth/roles/SALES_EXECUTIVE/permissions", { permissions: grants });
  await api("PUT", "/auth/roles/CUSTOMER_SUPPORT/permissions", { permissions: { [PERMISSIONS.leads.view]: true } });
  const detail = async (id, who = api) => { const result = await who("GET", `${root}/${id}`); assert.equal(result.status, 200); return result.json.data; };
  const create = async values => {
    const result = await api("POST", root, { source: "Manual", phoneNumber: "9876543210", ...values });
    assert.equal(result.status, 201, JSON.stringify(result.json)); return result.json.data.id;
  };
  const { start, end } = indiaLeadDay();
  const range = { today: new Date(start.getTime() + 1), yesterday: new Date(start.getTime() - 1), tomorrow: end, laterToday: new Date(end.getTime() - 1) };
  const specifications = [
    { leadOwner: sales.user.id, nextFollowupDate: range.today, missedCall: true, needsCallAgain: true, missedCalls: 3, createdAt: range.yesterday },
    { leadOwner: other.user.id, nextFollowupDate: range.yesterday, missedCall: false, missedCalls: 4, createdAt: range.today },
    { nextFollowupDate: range.tomorrow, missedCall: null, missedCalls: 2, createdAt: range.today },
    { leadOwner: sales.user.id, status: "Booking confirmed", nextFollowupDate: range.yesterday, missedCall: true, needsCallAgain: true, createdAt: range.today },
    { status: "Deal lost", nextFollowupDate: range.yesterday, missedCall: true, needsCallAgain: true, createdAt: range.today },
    { leadOwner: sales.user.id, missedCall: false, createdAt: range.tomorrow },
    { leadOwner: sales.user.id, nextFollowupDate: range.yesterday, missedCall: true, needsCallAgain: true, createdAt: range.yesterday },
    { nextFollowupDate: range.laterToday, createdAt: range.today },
  ];
  const ids = [];
  for (const [index, specification] of specifications.entries()) {
    const lead = await Lead.create({ source: "manual", mobileNumber: "+919876543210", customerName: `Workflow fixture ${index}`, company: manager.user.id,
      createdBy: manager.user.id, notes: [{ type: "call", message: "Original call history", missedCall: true, addedBy: manager.user.id }] });
    await Lead.collection.updateOne({ _id: lead._id }, { $set: { ...specification,
      ...(specification.leadOwner ? { leadOwner: new ctx.mongoose.Types.ObjectId(specification.leadOwner) } : {}) } }); ids.push(String(lead._id));
  }

  await t.test("every tab, list statistics and assigned visibility share the same query rules", async () => {
    const expected = { all: ids, new: [], today: [1, 2, 3, 4, 7].map(i => ids[i]), mine: [], unassigned: [2, 4, 7].map(i => ids[i]),
      due: [0, 7].map(i => ids[i]), overdue: [1, 6].map(i => ids[i]), missed: [0, 2, 6].map(i => ids[i]), booked: [ids[3]], lost: [ids[4]] };
    for (const [view] of LEAD_QUICK_VIEWS) {
      const result = await api("GET", `${root}?q=Workflow%20fixture&view=${view}&limit=100`); assert.equal(result.status, 200);
      assert.deepEqual(result.json.data.map(row => row.id).sort(), expected[view].slice().sort(), view);
    }
    const pending = await api("GET", `${root}?q=Workflow%20fixture&view=pending`); assert.equal(pending.json.pagination.total, 5);
    const stats = await api("GET", `${root}/stats?q=Workflow%20fixture`);
    assert.deepEqual(stats.json.data, { totalLeads: 8, todaysLeads: 5, bookingConfirmed: 1, pendingFollowUps: 5, overdueFollowUps: 2, missedCalls: 3, dealLost: 1, newLeads: 0 });
    const mine = await own("GET", `${root}?q=Workflow%20fixture&view=mine`);
    assert.deepEqual(mine.json.data.map(row => row.id).sort(), [0, 3, 5, 6].map(i => ids[i]).sort());
    assert.equal((await own("GET", `${root}?view=unassigned`)).json.pagination.total, 0);
    assert.equal((await own("GET", `${root}?view=mine&leadOwner=${other.user.id}`)).json.pagination.total, 0);
    assert.equal((await own("GET", `${root}/stats?view=mine&leadOwner=${other.user.id}`)).json.data.totalLeads, 0);
  });

  await t.test("Mark Contacted is authorized, versioned and resolves reminders without deleting call history", async () => {
    const before = await detail(ids[0]), started = Date.now();
    assert.equal((await client(ctx.base)("POST", `${root}/${ids[0]}/contacted`, { version: before.version })).status, 401);
    assert.equal((await viewerApi("POST", `${root}/${ids[0]}/contacted`, { version: before.version })).status, 403);
    assert.equal((await otherApi("POST", `${root}/${ids[0]}/contacted`, { version: before.version })).status, 404);
    assert.equal((await own("POST", `${root}/${ids[0]}/contacted`, { version: before.version, missedCalls: 0 })).status, 400);
    assert.equal((await own("POST", `${root}/${ids[0]}/contacted`, { version: before.version })).status, 200);
    const after = await detail(ids[0]); assert.ok(Date.parse(after.lastContactedDate) >= started);
    assert.equal(after.needsCallAgain, false); assert.equal(after.missedCall, false); assert.equal(after.nextFollowupDate, null);
    assert.equal(after.missedCalls, before.missedCalls); assert.equal(after.updatedBy, sales.user.id);
    assert.equal(after.notes[0].addedBy._id, sales.user.id); assert.equal(after.notes[0].outcome, "Contacted");
    assert.deepEqual(after.notes.at(-1), before.notes.at(-1));
    assert.equal((await own("POST", `${root}/${ids[0]}/contacted`, { version: before.version })).status, 409);
    const race = await Promise.all([own("POST", `${root}/${ids[0]}/contacted`, { version: after.version }), own("POST", `${root}/${ids[0]}/contacted`, { version: after.version })]);
    assert.deepEqual(race.map(result => result.status).sort(), [200, 409]);
    assert.equal((await detail(ids[0])).notes.length, after.notes.length + 1);
    const future = await detail(ids[2]);
    assert.equal((await api("POST", `${root}/${ids[2]}/contacted`, { version: future.version })).status, 200);
    const contacted = await detail(ids[2]); assert.equal(contacted.nextFollowupDate, future.nextFollowupDate); assert.equal(contacted.missedCalls, 2); assert.equal(contacted.missedCall, false);
  });

  await t.test("successful follow-ups resolve missed status while preserving deliberate future callback requests", async () => {
    let lead = await detail(ids[6]);
    assert.equal((await own("POST", `${root}/${lead.id}/followups`, { version: lead.version, type: "whatsapp", message: "Customer replied", needsCallAgain: true,
      nextFollowupDate: range.tomorrow.toISOString() })).status, 201);
    lead = await detail(ids[6]); assert.equal(lead.missedCall, false); assert.equal(lead.needsCallAgain, true); assert.ok(lead.lastContactedDate);
    assert.equal((await own("POST", `${root}/${lead.id}/followups`, { version: lead.version, type: "call", message: "Customer contacted" })).status, 201);
    lead = await detail(ids[6]); assert.equal(lead.missedCall, false); assert.equal(lead.needsCallAgain, false);
  });

  await t.test("confirmed and lost outcomes keep optional handover/remarketing data and never create bookings or send messages", async () => {
    let lead = await detail(ids[1]);
    assert.equal((await api("PATCH", `${root}/${lead.id}`, { version: lead.version, status: "Booking Confirmed", nextActionItem: "Booked - Operations handover" })).status, 200);
    lead = await detail(ids[1]); assert.equal(lead.status, "Booking confirmed"); assert.equal(lead.nextActionItem, "Booked - Operations handover");
    assert.equal(lead.nextFollowupDate, null); assert.equal(lead.missedCall, false); assert.equal(lead.needsCallAgain, false);
    lead = await detail(ids[6]);
    assert.equal((await own("PATCH", `${root}/${lead.id}`, { version: lead.version, status: "Deal Lost", reasonForDealLoss: "Price high", nextActionItem: "Lead Lost - Remarketing later" })).status, 200);
    lead = await detail(ids[6]); assert.equal(lead.status, "Deal lost"); assert.equal(lead.reasonForDealLoss, "Price high"); assert.equal(lead.nextActionItem, "Lead Lost - Remarketing later");
    const totals = (await api("GET", `${root}/stats?q=Workflow%20fixture`)).json.data; assert.equal(totals.overdueFollowUps, 0);
    assert.equal(await ctx.mongoose.connection.db.collection("bookings").countDocuments({}), 0); assert.equal(ctx.watiCalls.length, 0);
  });

  await t.test("assignments require active same-business Sales Executives and keep historical user references", async () => {
    let lead = await detail(ids[0]);
    for (const leadOwner of [manager.user.id, foreign.user.id]) assert.equal((await api("PATCH", `${root}/${lead.id}`, { version: lead.version, leadOwner })).status, 400);
    assert.equal((await own("PATCH", `${root}/${lead.id}`, { version: lead.version, leadOwner: other.user.id })).status, 403);
    assert.equal((await api("PATCH", `${root}/${lead.id}`, { version: lead.version, leadOwner: other.user.id })).status, 200);
    await User.updateOne({ _id: other.user.id }, { $set: { accountStatus: "SUSPENDED" } });
    const options = await api("GET", `${root}/sales-executives`); assert.equal(options.json.data.some(user => user.id === other.user.id), false);
    lead = await detail(ids[0]); assert.equal(lead.leadOwner, other.user.id); assert.ok(lead.leadOwnerName);
    assert.equal(lead.notes[0].leadOwnerBefore._id, sales.user.id); assert.equal(lead.notes[0].leadOwnerAfter._id, other.user.id);
    assert.equal((await api("PATCH", `${root}/${lead.id}`, { version: lead.version, leadOwner: lead.leadOwner, remarksFeedback: "Preserve historical assignment" })).status, 200);
    lead = await detail(ids[0]);
    assert.equal((await api("PATCH", `${root}/${lead.id}`, { version: lead.version, leadOwner: null })).status, 200);
    lead = await detail(ids[0]); assert.equal(lead.leadOwner, null); assert.equal(lead.notes[0].leadOwnerBefore._id, other.user.id); assert.equal(lead.notes[0].leadOwnerAfter, null);
    assert.equal((await api("PATCH", `${root}/${lead.id}`, { version: lead.version, leadOwner: other.user.id })).status, 400);
  });

  await t.test("every shared closed status is excluded from active and unresolved-call queues even for legacy data", async () => {
    for (const status of CLOSED_LEAD_STATUSES) {
      const id = await create({ name: "Closed workflow fixture", status });
      await Lead.collection.updateOne({ _id: new ctx.mongoose.Types.ObjectId(id) }, { $set: { nextFollowupDate: range.yesterday, missedCall: true, missedCalls: 3, needsCallAgain: true } });
    }
    for (const view of ["overdue", "due", "pending", "missed", "call_again"]) {
      assert.equal((await api("GET", `${root}?q=Closed%20workflow&view=${view}`)).json.pagination.total, 0, view);
    }
    const stats = (await api("GET", `${root}/stats?q=Closed%20workflow`)).json.data;
    assert.equal(stats.pendingFollowUps, 0); assert.equal(stats.overdueFollowUps, 0); assert.equal(stats.missedCalls, 0);
  });
});
