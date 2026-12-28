import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";
import { PERMISSIONS } from "../shared/rbacPermissionRegistry.mjs";
import { leadListFilter, parseLeadDate, validateLeadInput } from "../src/services/leadManagement.service.js";

test("lead validation rejects malformed input and respects India day boundaries", async () => {
  for (const value of ["2026-02-30", "not-a-date", "2026-01-01T10:30", {}, 123]) assert.throws(() => parseLeadDate(value, "date"), { statusCode: 400 });
  for (const payload of [{ company: "forged" }, { customerName: "Name", mobileNumber: "bad", vehicleType: "car" }, { customerName: "Name", mobileNumber: "9999999999", vehicleType: "car", whatsappSent: "false" }]) {
    await assert.rejects(validateLeadInput(payload), { statusCode: 400 });
  }
  const filter = leadListFilter({ q: "+91 (", view: "due" }, { company: "test" }, new Date("2026-12-25T20:00:00Z"));
  assert.equal(filter.company, "test");
  assert.equal(filter.nextFollowupDate.$gte.toISOString(), "2026-12-25T18:30:00.000Z");
  assert.equal(filter.nextFollowupDate.$lt.toISOString(), "2026-12-26T18:30:00.000Z");
  assert.equal(new RegExp(filter.$or[1].customerName.$regex, "i").test("+91 ("), true);
});

test("Lead Management APIs enforce access, scope, concurrency and ingestion idempotency", async t => {
  const ctx = await startTestApp();
  t.after(() => ctx.stop());
  const { default: Lead } = await import("../src/models/vercelLead.model.js");
  const { default: User } = await import("../src/models/user.model.js");
  const admin = await createUserAndLogin(ctx.base, { businessName: "Lead Rentals" });
  const sales = await createUserAndLogin(ctx.base, { businessName: "Lead Rentals", role: "SALES_EXECUTIVE" });
  const viewer = await createUserAndLogin(ctx.base, { businessName: "Lead Rentals", role: "CUSTOMER_SUPPORT" });
  const foreign = await createUserAndLogin(ctx.base, { businessName: "Foreign Lead Rentals" });
  const foreignSales = await createUserAndLogin(ctx.base, { businessName: "Foreign Lead Rentals", role: "SALES_EXECUTIVE" });
  const api = client(ctx.base, admin.token), salesApi = client(ctx.base, sales.token), viewApi = client(ctx.base, viewer.token), foreignApi = client(ctx.base, foreign.token);
  const body = { customerName: "Lead Customer", mobileNumber: "+91 9999999999", vehicleType: "car", source: "knowlarity", residency: "local", fromDate: "2027-01-01", toDate: "2027-01-03" };
  const get = async (id, who = api, suffix = "") => { const r = await who("GET", `/leads/manage/${id}${suffix}`); assert.equal(r.status, 200, JSON.stringify(r.json)); return r.json.data; };
  let id;
  await t.test("authentication and separate View/Create/Edit grants", async () => {
    assert.equal((await client(ctx.base)("GET", "/leads/manage")).status, 401);
    assert.equal((await salesApi("GET", "/leads/manage")).status, 403);
    const grant = (role, permissions) => api("PUT", `/auth/roles/${role}/permissions`, { permissions });
    assert.equal((await grant("SALES_EXECUTIVE", Object.fromEntries(["view", "create", "edit"].map(action => [PERMISSIONS.leads[action], true])))).status, 200);
    assert.equal((await grant("CUSTOMER_SUPPORT", { [PERMISSIONS.leads.view]: true })).status, 200);
    assert.equal((await viewApi("POST", "/leads/manage", body)).status, 403);
    assert.equal((await salesApi("GET", "/leads/booking")).status, 403);
  });
  await t.test("create, derived duration, protected ownership and Sales Executive assignment", async () => {
    assert.equal((await api("POST", "/leads/manage", { ...body, company: foreign.user.id })).status, 400);
    assert.equal((await api("POST", "/leads/manage", { ...body, leadOwner: foreignSales.user.id })).status, 400);
    assert.equal((await api("POST", "/leads/manage", { ...body, leadOwner: viewer.user.id })).status, 400);
    assert.equal((await api("POST", "/leads/manage", { ...body, fromDate: "2027-01-04" })).status, 400);
    const created = await api("POST", "/leads/manage", { ...body, leadOwner: sales.user.id });
    assert.equal(created.status, 201, JSON.stringify(created.json)); id = created.json.data._id;
    const lead = await get(id, salesApi);
    assert.equal(lead.totalDays, 2); assert.equal(lead.residency, "local"); assert.equal(lead.version, 0);
    assert.equal(lead.leadOwner, sales.user.id); assert.equal(lead.mobileNumber, "+919999999999");
    assert.equal(lead.company, undefined); assert.equal(lead.booking, undefined);
    const options = await salesApi("GET", "/leads/manage/options");
    assert.deepEqual(options.json.data.salesExecutives.map(row => row._id), [sales.user.id]);
    assert.equal(options.json.data.salesExecutives[0].email, undefined);
  });
  await t.test("list, detail, update and follow-up cannot cross business boundaries", async () => {
    const foreignList = await foreignApi("GET", "/leads/manage"); assert.equal(foreignList.json.pagination.total, 0);
    for (const [method, suffix, data] of [["GET", ""], ["PUT", "", { version: 0, customerName: "Stolen" }], ["POST", "/followups", { version: 0, message: "Wrong business" }]]) {
      assert.equal((await foreignApi(method, `/leads/manage/${id}${suffix}`, data)).status, 404);
    }
    assert.equal((await viewApi("PUT", `/leads/manage/${id}`, { version: 0, status: "Negotiation" })).status, 403);
    assert.equal((await api("GET", "/leads/manage/bad-id")).status, 400);
  });
  await t.test("legacy lead routes cannot bypass business isolation", async () => {
    const grant = await foreignApi("PUT", "/auth/roles/SALES_EXECUTIVE/permissions", { permissions: {
      [PERMISSIONS.bookings.view]: true, [PERMISSIONS.bookings.create]: true, [PERMISSIONS.bookings.edit]: true,
    } });
    assert.equal(grant.status, 200);
    const staffApi = client(ctx.base, foreignSales.token);
    for (const suffix of ["", "/activity", "/history", "/create-booking", "/bookings"]) assert.equal((await staffApi("GET", `/leads/${id}${suffix}`)).status, 404);
    assert.equal((await staffApi("PUT", `/leads/${id}`, { customerName: "Wrong business" })).status, 404);
    assert.equal((await staffApi("POST", `/leads/${id}/activity`, { contactType: "call", activitySummary: "Wrong business" })).status, 404);
    assert.equal((await staffApi("GET", "/leads/check/%2B919999999999")).json.exists, false);
    assert.equal((await staffApi("GET", "/leads")).json.data.length, 0);
  });
  await t.test("optimistic edits preserve data and append author-attributed history", async () => {
    const results = await Promise.all([api("PUT", `/leads/manage/${id}`, { version: 0, status: "Negotiation" }), salesApi("PUT", `/leads/manage/${id}`, { version: 0, status: "Quotation sent" })]);
    assert.deepEqual(results.map(row => row.status).sort(), [200, 409]);
    const lead = await get(id); assert.equal(lead.version, 1); assert.equal(lead.notes.length, 2);
    assert.ok(lead.notes[0].addedBy.fullName);
    assert.equal((await api("PUT", `/leads/manage/${id}`, { status: "Deal lost" })).status, 400);
    assert.equal((await api("PUT", `/leads/manage/${id}`, { version: 1, missedCalls: 999 })).status, 400);
    assert.equal((await api("PUT", `/leads/manage/${id}`, { version: 1, fromDate: null })).status, 200);
    assert.equal((await get(id)).totalDays, null);
  });
  await t.test("missed calls, scheduling, reminder completion and closed statuses are atomic", async () => {
    let lead = await get(id);
    const next = new Date(Date.now() + 86400000).toISOString();
    let r = await api("POST", `/leads/manage/${id}/followups`, { version: lead.version, type: "call", message: "Customer could not answer", missedCall: true, nextFollowupDate: next });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.equal((await api("POST", `/leads/manage/${id}/followups`, { version: lead.version, message: "Retry", missedCall: true })).status, 409);
    lead = await get(id); assert.equal(lead.missedCalls, 1); assert.equal(lead.needsCallAgain, true);
    assert.equal(lead.lastContactedDate, null); assert.equal(lead.notes[0].missedCall, true);
    assert.equal((await api("POST", `/leads/manage/${id}/followups`, { version: lead.version, message: "Invalid", nextFollowupDate: "2020-01-01" })).status, 400);
    r = await api("POST", `/leads/manage/${id}/followups`, { version: lead.version, type: "whatsapp", message: "Booking confirmed by customer", status: "Booking confirmed", nextFollowupDate: next, needsCallAgain: true });
    assert.equal(r.status, 201);
    lead = await get(id); assert.equal(lead.nextFollowupDate, null); assert.equal(lead.needsCallAgain, false); assert.ok(lead.lastContactedDate);
    const due = await api("GET", "/leads/manage?view=overdue&status=Booking%20confirmed"); assert.equal(due.json.pagination.total, 0);
  });
  await t.test("search, filters and pagination validate input without leaking heavy fields", async () => {
    await api("POST", "/leads/manage", { ...body, customerName: "Second Customer", source: "wati" });
    const list = await api("GET", "/leads/manage?limit=1&source=knowlarity&q=Lead");
    assert.equal(list.json.pagination.total, 1); assert.equal(list.json.data.length, 1); assert.equal(list.json.data[0].notes, undefined);
    assert.equal((await api("GET", "/leads/manage?view=missed")).json.pagination.total, 0);
    assert.equal((await api("GET", "/leads/manage?limit=0")).status, 400);
    assert.equal((await api("GET", "/leads/manage?status=made-up")).status, 400);
    assert.equal((await api("GET", "/leads/manage?q=%2B91%20%28")).status, 200);
    assert.equal((await api("GET", "/leads/manage?from=2026-02-30")).status, 400);
  });
  await t.test("authenticated ingestion fails closed without indexes, then deduplicates concurrent retries", async () => {
    const incoming = { source: "knowlarity", externalLeadId: "vendor-call-42", mobileNumber: "9999999999", missedCall: true, eventTime: "2026-12-25T20:30:00Z" };
    assert.equal((await api("POST", "/leads/manage/ingest", incoming)).status, 503);
    await applyLeadManagementIndexes(ctx.mongoose.connection.db);
    const responses = await Promise.all(Array.from({ length: 3 }, () => api("POST", "/leads/manage/ingest", incoming)));
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 200, 201]);
    assert.equal(new Set(responses.map(r => r.json.data._id)).size, 1);
    const ingestedId = responses[0].json.data._id;
    let lead = await get(ingestedId); assert.equal(lead.customerName, null); assert.equal(lead.vehicleType, null); assert.equal(lead.missedCalls, 1);
    await api("PUT", `/leads/manage/${ingestedId}`, { version: lead.version, customerName: "Human edited" });
    await api("POST", "/leads/manage/ingest", { ...incoming, customerName: "Vendor retry" });
    lead = await get(ingestedId); assert.equal(lead.customerName, "Human edited"); assert.equal(lead.missedCalls, 1);
    assert.equal((await api("PUT", `/leads/manage/${ingestedId}`, { version: lead.version, source: "wati" })).status, 400);
    assert.equal(await Lead.countDocuments({ company: admin.user.id, externalLeadId: "vendor-call-42" }), 1);
    assert.equal((await viewApi("POST", "/leads/manage/ingest", incoming)).status, 403);
  });
  await t.test("inactive owners cannot receive assignments and activity history is paginated", async () => {
    await User.updateOne({ _id: sales.user.id }, { $set: { accountStatus: "SUSPENDED" } });
    assert.equal((await api("POST", "/leads/manage", { ...body, leadOwner: sales.user.id })).status, 400);
    const notes = Array.from({ length: 24 }, (_, index) => ({ type: "call", message: `History ${index}`, addedBy: admin.user.id, createdAt: new Date(Date.now() + index) }));
    await Lead.updateOne({ _id: id }, { $push: { notes: { $each: notes } } });
    await Lead.updateOne({ _id: id }, { $push: { detailedConversation: { message: "Earlier conversation", addedBy: admin.user.id } } });
    const history = await get(id); assert.equal(history.notes.length, 20); assert.ok(history.history.pages > 1);
    assert.equal(history.legacyConversation[0].message, "Earlier conversation");
    assert.ok((await get(id, api, "?historyPage=2")).notes.length > 0);
  });
});
