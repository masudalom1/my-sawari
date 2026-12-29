import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { PERMISSIONS } from "../shared/rbacPermissionRegistry.mjs";
import { leadListFilter, leadListSort, indiaLeadDay } from "../src/services/leadManagement.service.js";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";

const root = "/leads/manage";
const allGrants = Object.fromEntries(["view", "create", "edit"].map(action => [PERMISSIONS.leads[action], true]));

test("lead query validation preserves authorization predicates and bounds inputs", () => {
  const base = { company: "company", isDeleted: false, $and: [{ leadOwner: "self" }] };
  const filter = leadListFilter({ leadOwner: "unassigned", unassigned: "true", residents: "local", needToCallAgain: "false" }, base);
  assert.deepEqual(base.$and, [{ leadOwner: "self" }]);
  assert.deepEqual(filter.$and, [{ leadOwner: "self" }, { leadOwner: null }, { leadOwner: null }]);
  assert.equal(filter.residents, "Local"); assert.equal(filter.needsCallAgain, false);
  const now = new Date("2026-12-25T20:00:00Z");
  assert.equal(indiaLeadDay(now).start.toISOString(), "2026-12-25T18:30:00.000Z");
  const range = leadListFilter({ createdFrom: "2026-12-26", createdTo: "2026-12-26", followUpDate: "2026-12-26" }, base);
  assert.equal(range.createdAt.$gte.toISOString(), "2026-12-25T18:30:00.000Z");
  assert.equal(range.createdAt.$lt.toISOString(), "2026-12-26T18:30:00.000Z");
  for (const query of [
    { q: ["a", "b"] }, { status: { $ne: null } }, { $where: "true" }, { residents: "unknown" },
    { missedCall: "yes" }, { needToCallAgain: "0" }, { unassigned: "1" }, { leadOwner: "bad" },
    { followUpDate: "2026-02-30" }, { followUpDate: "2026-01-01", followUpFrom: "2026-01-01" },
    { createdFrom: "2026-12-26", createdTo: "2026-12-25" }, { createdTo: "2026-01-01T10:00:00Z" },
  ]) assert.throws(() => leadListFilter(query, base), { statusCode: 400 }, JSON.stringify(query));
  assert.deepEqual(leadListSort(), { leadDate: -1, leadTime: -1, _id: -1 });
  assert.deepEqual(leadListSort("followup_desc"), { nextFollowupDate: -1, _id: -1 });
  assert.throws(() => leadListSort("$natural"), { statusCode: 400 });
});

test("fleet lead APIs cover CRUD, filters, statistics, permissions and assignment policy", async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  const { default: Lead } = await import("../src/models/vercelLead.model.js");
  const { default: User } = await import("../src/models/user.model.js");
  await applyLeadManagementIndexes(ctx.mongoose.connection.db);
  await applyLeadManagementIndexes(ctx.mongoose.connection.db);
  const indexes = await Lead.collection.indexes();
  assert.ok(indexes.some(index => index.name === "lead_management_list"));
  assert.equal(indexes.some(index => index.unique && index.key.mobileNumber), false);
  const businessName = "Fleet Lead API Rentals";
  const owner = await createUserAndLogin(ctx.base, { businessName });
  const admin = await createUserAndLogin(ctx.base, { businessName, role: "ADMIN" });
  const sales = await createUserAndLogin(ctx.base, { businessName, role: "SALES_EXECUTIVE" });
  const secondSales = await createUserAndLogin(ctx.base, { businessName, role: "SALES_EXECUTIVE" });
  const manager = await createUserAndLogin(ctx.base, { businessName, role: "SALES_MANAGER" });
  const viewer = await createUserAndLogin(ctx.base, { businessName, role: "CUSTOMER_SUPPORT" });
  const foreign = await createUserAndLogin(ctx.base, { businessName: "Other Fleet API Rentals" });
  const foreignSales = await createUserAndLogin(ctx.base, { businessName: "Other Fleet API Rentals", role: "SALES_EXECUTIVE" });
  const ownerApi = client(ctx.base, owner.token), api = client(ctx.base, admin.token);
  const salesApi = client(ctx.base, sales.token), secondApi = client(ctx.base, secondSales.token);
  const managerApi = client(ctx.base, manager.token), viewerApi = client(ctx.base, viewer.token);
  const foreignApi = client(ctx.base, foreign.token);
  const grant = (role, permissions) => ownerApi("PUT", `/auth/roles/${role}/permissions`, { permissions });
  const create = async (values = {}, who = api) => {
    const response = await who("POST", root, { phoneNumber: "9876543210", source: "Manual", ...values });
    assert.equal(response.status, 201, JSON.stringify(response.json));
    return response.json.data.id;
  };
  const detail = async (id, who = api) => {
    const response = await who("GET", `${root}/${id}`);
    assert.equal(response.status, 200, JSON.stringify(response.json)); return response.json.data;
  };
  const list = async (params = {}, who = api) => {
    const response = await who("GET", root + "?" + new URLSearchParams(params));
    assert.equal(response.status, 200, JSON.stringify(response.json)); return response.json;
  };
  let crudId;
  await t.test("all endpoints use authentication and existing independent action grants", async () => {
    for (const path of [root, `${root}/stats`, `${root}/sales-executives`, `${root}/options`, `${root}/000000000000000000000001`]) {
      const response = await client(ctx.base)("GET", path);
      assert.equal(response.status, 401); assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal((await salesApi("GET", path)).status, 403);
    }
    assert.equal((await client(ctx.base)("POST", root, { phoneNumber: "9876543210", source: "Manual" })).status, 401);
    assert.equal((await client(ctx.base)("PATCH", `${root}/000000000000000000000001`, { version: 0, name: "Unauthenticated" })).status, 401);
    assert.equal((await client(ctx.base, "invalid-token")("GET", root)).status, 401);
    assert.equal((await api("GET", root)).status, 403, "an admin still needs the registered lead grant");
    for (const role of ["ADMIN", "SALES_EXECUTIVE", "SALES_MANAGER"]) assert.equal((await grant(role, allGrants)).status, 200);
    assert.equal((await grant("CUSTOMER_SUPPORT", { ...allGrants, [PERMISSIONS.leads.create]: false, [PERMISSIONS.leads.edit]: false })).status, 200);
    assert.equal((await viewerApi("POST", root, { phoneNumber: "9876543210", source: "Manual" })).status, 403);
    assert.equal((await grant("CUSTOMER_SUPPORT", { ...allGrants, [PERMISSIONS.leads.viewAll]: false })).status, 200);
    assert.equal((await viewerApi("POST", root, { phoneNumber: "9876543210", source: "Manual" })).status, 403, "assigned-only non-sales roles cannot create unassigned leads");
    assert.equal((await grant("CUSTOMER_SUPPORT", { ...allGrants, [PERMISSIONS.leads.create]: false, [PERMISSIONS.leads.edit]: false })).status, 200);
    assert.equal((await secondApi("GET", "/leads/booking")).status, 403, "lead permissions do not grant bookings access");
  });

  await t.test("create/detail/PATCH/PUT validate bodies, protect metadata and retain independent enquiries", async () => {
    crudId = await create({ leadOwner: sales.user.id, strategyPreparedBy: sales.user.id });
    let lead = await detail(crudId);
    assert.equal(lead.name, null); assert.equal(lead.status, "Enquiry"); assert.equal(lead.priority, "medium");
    assert.equal(lead.phoneNumber, "+919876543210"); assert.equal(lead.createdBy, admin.user.id);
    assert.equal(lead.leadOwner, sales.user.id); assert.equal(lead.strategyPreparedBy, sales.user.id);
    assert.equal(typeof lead.leadOwnerName, "string"); assert.ok(lead.leadOwnerName);
    assert.equal(lead.strategyPreparedByName, lead.leadOwnerName);
    assert.equal(lead.company, undefined); assert.equal(lead.booking, undefined); assert.equal(lead.legacyLeadValues, undefined);
    assert.equal(lead.permissionOverrides, undefined); assert.equal(lead.providerCredentials, undefined);
    assert.equal((await api("PATCH", `${root}/${crudId}`, { version: lead.version, name: "CRUD customer", fromDate: "2027-02-01", toDate: "2027-02-03" })).status, 200);
    assert.equal((await api("PATCH", `${root}/${crudId}`, { version: lead.version, name: "stale overwrite" })).status, 409);
    lead = await detail(crudId); assert.equal(lead.name, "CRUD customer"); assert.equal(lead.days, 2);
    assert.equal((await api("PUT", `${root}/${crudId}`, { version: lead.version, remarksFeedback: "Existing client compatibility" })).status, 200);
    lead = await detail(crudId);
    const noChange = await api("PATCH", `${root}/${crudId}`, { version: lead.version, name: lead.name });
    assert.equal(noChange.status, 200); assert.equal(noChange.json.data.id, crudId); assert.equal(noChange.json.data.version, lead.version);
    await Lead.collection.updateOne({ _id: new ctx.mongoose.Types.ObjectId(crudId) }, { $set: { providerCredentials: { token: "test-only-provider-secret" } } });
    assert.equal((await detail(crudId)).providerCredentials, undefined);
    for (const payload of [
      { company: foreign.user.id }, { createdBy: foreign.user.id }, { updatedBy: foreign.user.id },
      { createdAt: "2020-01-01" }, { updatedAt: "2020-01-01" }, { lastActivityAt: "2020-01-01" },
      { isDeleted: true }, { __v: 999 }, { days: 999 }, { $set: { name: "forged" } },
    ]) {
      lead = await detail(crudId);
      assert.equal((await api("PATCH", `${root}/${crudId}`, { version: lead.version, ...payload })).status, 400, JSON.stringify(payload));
    }
    for (const payload of [[], null, { source: "Manual" }, { phoneNumber: "bad", source: "Manual" }, { phoneNumber: "9876543210" }, { phoneNumber: "9876543210", source: "Manual", version: 0 }]) {
      assert.equal((await api("POST", root, payload)).status, 400, JSON.stringify(payload));
    }
    lead = await detail(crudId);
    for (const payload of [{ name: 123 }, { phoneNumber: { $ne: null } }, { needToCallAgain: "true" }, { toDate: "2027-01-01" }]) {
      assert.equal((await api("PATCH", `${root}/${crudId}`, { version: lead.version, ...payload })).status, 400);
    }
    assert.equal((await api("PATCH", `${root}/${crudId}`, { name: "no version" })).status, 400);
    assert.equal((await api("GET", `${root}/not-an-id`)).status, 400);
    assert.equal((await api("GET", `${root}/000000000000000000000001`)).status, 404);
    const independent = await create({ name: "Independent enquiry" }); assert.notEqual(independent, crudId);
    assert.equal((await api("DELETE", `${root}/${crudId}`)).status, 400, "deleting needs the lead's version");
    assert.ok(await Lead.exists({ _id: crudId, isDeleted: false }), "the refused delete changed nothing");
  });

  await t.test("sales access is assigned-only for list, detail, updates, follow-ups and statistics", async () => {
    assert.equal((await salesApi("GET", `${root}/${crudId}`)).status, 200);
    assert.equal((await secondApi("GET", `${root}/${crudId}`)).status, 404);
    assert.equal((await secondApi("PATCH", `${root}/${crudId}`, { version: 2, name: "stolen" })).status, 404);
    assert.equal((await secondApi("POST", `${root}/${crudId}/followups`, { version: 2, message: "stolen" })).status, 404);
    assert.equal((await viewerApi("PATCH", `${root}/${crudId}`, { version: 2, name: "forbidden" })).status, 403);
    for (const params of [{ leadOwner: secondSales.user.id }, { unassigned: "true" }, { leadOwner: "unassigned" }]) {
      assert.equal((await list(params, salesApi)).pagination.total, 0);
    }
    assert.equal((await list({}, viewerApi)).pagination.total, 0);
    assert.ok((await list({}, managerApi)).pagination.total >= 2);
    assert.equal((await list({}, foreignApi)).pagination.total, 0);
    for (const method of ["GET", "PATCH", "PUT"]) assert.equal((await foreignApi(method, `${root}/${crudId}`, method === "GET" ? undefined : { version: 2, name: "foreign" })).status, 404);
    const ownId = await create({ name: "Executive-created enquiry", leadOwner: null }, salesApi);
    assert.equal((await detail(ownId)).leadOwner, sales.user.id);
    const omittedOwner = await create({ name: "Executive enquiry without an owner field" }, salesApi);
    assert.equal((await detail(omittedOwner)).leadOwner, sales.user.id);
    const own = await detail(ownId, salesApi);
    for (const leadOwner of [null, secondSales.user.id]) {
      assert.equal((await salesApi("PATCH", `${root}/${ownId}`, { version: own.version, leadOwner })).status, 403);
      if (leadOwner) assert.equal((await salesApi("POST", root, { phoneNumber: "9999999999", source: "Manual", leadOwner })).status, 403);
    }
    const foreignStats = await foreignApi("GET", `${root}/stats`);
    assert.deepEqual(Object.values(foreignStats.json.data), [0, 0, 0, 0, 0, 0, 0, 0]);
  });

  await t.test("every requested filter intersects scope; name and normalized international phone search work", async () => {
    const a = await create({ name: "Filter Asha (VIP)", source: "Knowlarity", priority: "High", residents: "Local", leadOwner: sales.user.id,
      missedCall: true, needToCallAgain: true, date: "2026-12-20T03:30:00Z", time: "09:00", nextFollowUpDate: "2027-01-01T18:29:59.999Z" });
    const b = await create({ name: "Filter Bimal", phoneNumber: "+44 20 7946 0958", source: "Wati", status: "Booking Confirmed", priority: "Low", residents: "Outsider", leadOwner: secondSales.user.id,
      missedCall: false, needToCallAgain: false, date: "2026-12-20T12:00:00Z", time: "17:30" });
    const c = await create({ name: "Filter Chitra", source: "Manual", status: "Deal Lost", date: "2026-12-21", time: "08:00" });
    const d = await create({ name: "Filter Dev", source: "WhatsApp Business", residents: "Outsider", leadOwner: sales.user.id,
      missedCall: false, needToCallAgain: true, date: "2026-12-20", time: "17:30", nextFollowUpDate: "2027-01-01T18:30:00Z" });
    const e = await create({ name: "Filter Esha", source: "Knowlarity (New)", residents: "Local", date: "2026-12-19", time: "10:00" });
    const ids = async params => (await list({ customerName: "Filter", ...params })).data.map(row => row.id).sort();
    for (const [params, expected] of [
      [{ source: "Knowlarity" }, [a]], [{ status: "Booking Confirmed" }, [b]], [{ priority: "High" }, [a]],
      [{ leadOwner: sales.user.id }, [a, d]], [{ residents: "Local" }, [a, e]], [{ residents: "Outsider" }, [b, d]],
      [{ missedCall: "true" }, [a]], [{ missedCall: "false" }, [b, c, d]], [{ needToCallAgain: "true" }, [a, d]],
      [{ needToCallAgain: "false" }, [b, c]], [{ unassigned: "true" }, [c, e]], [{ unassigned: "false" }, [a, b, d]],
      [{ leadOwner: "unassigned" }, [c, e]], [{ followUpDate: "2027-01-01" }, [a]], [{ followUpDate: "2027-01-02" }, [d]],
      [{ followUpFrom: "2027-01-01", followUpTo: "2027-01-02" }, [a, d]],
      [{ source: "Knowlarity", status: "Enquiry", priority: "High", residents: "Local", missedCall: "true", leadOwner: sales.user.id }, [a]],
      [{ q: "(VIP)" }, [a]], [{ q: "0044 20 7946 0958" }, [b]], [{ phoneNumber: "+44 (20) 7946-0958" }, [b]],
      [{ phoneNumber: "7946" }, [b]], [{ from: "2026-12-21", to: "2026-12-21" }, [c]],
    ]) assert.deepEqual(await ids(params), expected.sort(), JSON.stringify(params));
    assert.equal((await list({ customerName: "filter asha" })).data[0].id, a);
    const newest = await list({ customerName: "Filter" });
    assert.deepEqual(newest.data.map(row => row.id), [c, d, b, a, e]);
    assert.deepEqual((await list({ customerName: "Filter", sort: "oldest" })).data.map(row => row.id), [e, a, b, d, c]);
    assert.deepEqual((await list({ customerName: "Filter", followUpFrom: "2027-01-01", sort: "followup" })).data.map(row => row.id), [a, d]);
    assert.deepEqual((await list({ customerName: "Filter", followUpFrom: "2027-01-01", sort: "followup_desc" })).data.map(row => row.id), [d, a]);
    await Lead.collection.updateOne({ _id: new ctx.mongoose.Types.ObjectId(a) }, { $set: { createdAt: new Date("2026-12-25T18:30:00Z") } });
    await Lead.collection.updateOne({ _id: new ctx.mongoose.Types.ObjectId(b) }, { $set: { createdAt: new Date("2026-12-26T18:29:59.999Z") } });
    for (const id of [c, d, e]) await Lead.collection.updateOne({ _id: new ctx.mongoose.Types.ObjectId(id) }, { $set: { createdAt: new Date("2026-12-26T18:30:00Z") } });
    assert.deepEqual(await ids({ createdFrom: "2026-12-26", createdTo: "2026-12-26" }), [a, b].sort());
    for (const params of [{ page: "0" }, { page: "1.5" }, { limit: "101" }, { sort: "unknown" }, { status: "bad" }, { source: "bad" }, { priority: "bad" }, { missedCall: "yes" }, { residents: "bad" }, { unassigned: "maybe" }, { createdFrom: "2026-02-30" }, { followUpDate: "bad" }]) {
      const response = await api("GET", root + "?" + new URLSearchParams(params));
      assert.equal(response.status, 400, JSON.stringify(params)); assert.equal(response.json.success, false);
    }
    assert.equal((await api("GET", `${root}?q=a&q=b`)).status, 400);
    assert.equal((await api("GET", `${root}?leadOwner[$ne]=null`)).status, 400);
  });

  await t.test("ingestion retries cannot regain reassigned or archived leads", async () => {
    const incoming = { phoneNumber: "9999999999", source: "Knowlarity", externalLeadId: "executive-event-1", eventTime: new Date().toISOString() };
    const created = await salesApi("POST", `${root}/ingest`, incoming);
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const id = created.json.data.id;
    assert.equal((await detail(id)).leadOwner, sales.user.id);
    assert.equal((await salesApi("POST", `${root}/ingest`, incoming)).status, 200);
    assert.equal((await api("PATCH", `${root}/${id}`, { version: 0, leadOwner: secondSales.user.id })).status, 200);
    assert.equal((await salesApi("POST", `${root}/ingest`, incoming)).status, 404);
    assert.equal((await secondApi("GET", `${root}/${id}`)).status, 200);
    assert.equal(await Lead.countDocuments({ company: sales.user.id, externalLeadId: incoming.externalLeadId }), 1);
    const retained = await api("POST", `${root}/ingest`, { ...incoming, externalLeadId: "retained-event-1" });
    assert.equal(retained.status, 201);
    await Lead.collection.updateOne({ _id: new ctx.mongoose.Types.ObjectId(retained.json.data.id) }, { $set: { isDeleted: true } });
    assert.equal((await api("POST", `${root}/ingest`, { ...incoming, externalLeadId: "retained-event-1" })).status, 404);
    assert.equal(await Lead.countDocuments({ company: admin.user.id, externalLeadId: "retained-event-1" }), 1);
  });

  await t.test("pagination defaults to 25, remains deterministic and omits heavy or private data", async () => {
    await Lead.create(Array.from({ length: 27 }, (_, index) => ({ company: admin.user.id, createdBy: admin.user.id,
      source: "manual", phoneNumber: "9999999999", name: `Page customer ${index}`, date: "2027-03-01", time: "10:00" })));
    const first = await list({ q: "Page customer" });
    const second = await list({ q: "Page customer", page: "2" });
    assert.deepEqual(first.pagination, { page: 1, limit: 25, total: 27, pages: 2 });
    assert.equal(first.data.length, 25); assert.equal(second.data.length, 2);
    assert.equal(new Set([...first.data, ...second.data].map(row => row.id)).size, 27);
    assert.equal((await list({ q: "Page customer", page: "3" })).data.length, 0);
    assert.deepEqual((await list({ q: "Page customer", limit: "10", page: "2" })).data.map(row => row.id), first.data.slice(10, 20).map(row => row.id));
    for (const row of first.data) for (const field of ["notes", "detailedConversation", "company", "booking", "externalContactId", "legacyLeadValues", "createdBy", "updatedBy"]) assert.equal(row[field], undefined, field);
  });

  await t.test("statistics are scoped, use IST creation dates and exclude closed reminders", async () => {
    const now = new Date(), { start } = indiaLeadDay(now);
    const past = new Date(now.getTime() - 86400000).toISOString(), future = new Date(now.getTime() + 86400000).toISOString();
    const values = [
      { leadOwner: sales.user.id, nextFollowUpDate: future },
      { leadOwner: sales.user.id, nextFollowUpDate: past, missedCall: true },
      { leadOwner: secondSales.user.id, status: "Booking Confirmed", missedCall: false },
      { status: "Deal Lost", missedCall: true },
      { leadOwner: secondSales.user.id },
      { status: "Disqualified" },
      { missedCall: false },
      { leadOwner: sales.user.id, nextFollowUpDate: past },
    ];
    const ids = [];
    for (const [index, fields] of values.entries()) {
      const id = await create({ name: `Stats customer ${index}`, ...fields }); ids.push(id);
      await Lead.collection.updateOne({ _id: new ctx.mongoose.Types.ObjectId(id) }, { $set: {
        createdAt: new Date(start.getTime() + (index === 4 ? -1 : 3600000)),
        ...([2, 3, 5].includes(index) ? { nextFollowupDate: new Date(past) } : {}),
        ...([6, 7].includes(index) ? { missedCalls: 3 } : {}),
      } });
    }
    const response = await api("GET", `${root}/stats?customerName=Stats`);
    assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(response.json.data, { totalLeads: 8, todaysLeads: 7, bookingConfirmed: 1, pendingFollowUps: 3, overdueFollowUps: 2, missedCalls: 2, dealLost: 1, newLeads: 0 });
    const own = await salesApi("GET", `${root}/stats?customerName=Stats`);
    assert.deepEqual(own.json.data, { totalLeads: 3, todaysLeads: 3, bookingConfirmed: 0, pendingFollowUps: 3, overdueFollowUps: 2, missedCalls: 2, dealLost: 0, newLeads: 0 });
    assert.equal((await salesApi("GET", `${root}/stats?customerName=Stats&leadOwner=${secondSales.user.id}`)).json.data.totalLeads, 0);
    await Lead.collection.updateOne({ _id: new ctx.mongoose.Types.ObjectId(ids[0]) }, { $set: { isDeleted: true } });
    assert.equal((await api("GET", `${root}/stats?customerName=Stats`)).json.data.totalLeads, 7);
    assert.equal((await api("GET", `${root}/${ids[0]}`)).status, 404);
    assert.equal((await api("PATCH", `${root}/${ids[0]}`, { version: 0, name: "resurrect" })).status, 404);
    assert.equal((await api("GET", `${root}/stats?missedCall=invalid`)).status, 400);
  });

  await t.test("executives are dynamic, minimal and business-scoped; inactive historical assignments survive", async () => {
    const historical = await createUserAndLogin(ctx.base, { businessName, role: "SALES_EXECUTIVE" });
    const id = await create({ name: "Historical assignment", leadOwner: historical.user.id, strategyPreparedBy: historical.user.id });
    await User.updateOne({ _id: historical.user.id }, { $set: { accountStatus: "SUSPENDED" } });
    const deleted = await createUserAndLogin(ctx.base, { businessName, role: "SALES_EXECUTIVE" });
    await User.updateOne({ _id: deleted.user.id }, { $set: { deletedAt: new Date() } });
    const response = await api("GET", `${root}/sales-executives`);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.data.map(row => row.id).sort(), [sales.user.id, secondSales.user.id].sort());
    for (const row of response.json.data) { assert.deepEqual(Object.keys(row).sort(), ["displayName", "id"]); assert.ok(row.displayName); }
    const previous = await detail(id);
    const edit = await api("PATCH", `${root}/${id}`, { version: previous.version, leadOwner: historical.user.id, strategyPreparedBy: historical.user.id, remarksFeedback: "Preserve historical owners" });
    assert.equal(edit.status, 200, JSON.stringify(edit.json));
    const savedHistorical = await detail(id);
    assert.equal(savedHistorical.leadOwner, historical.user.id);
    assert.ok(savedHistorical.leadOwnerName); assert.equal(savedHistorical.strategyPreparedByName, savedHistorical.leadOwnerName);
    const row = (await list({ leadOwner: historical.user.id })).data.find(lead => lead.id === id);
    assert.equal(row.leadOwner._id, historical.user.id); assert.ok(row.leadOwner.fullName); assert.equal(row.leadOwner.email, undefined);
    for (const field of ["leadOwner", "strategyPreparedBy"]) for (const userId of [historical.user.id, deleted.user.id, admin.user.id, foreignSales.user.id, "000000000000000000000001"]) {
      assert.equal((await api("POST", root, { phoneNumber: "9876543210", source: "Manual", [field]: userId })).status, 400, `${field}: ${userId}`);
      const current = await detail(crudId);
      assert.equal((await api("PATCH", `${root}/${crudId}`, { version: current.version, [field]: userId })).status, 400, `${field}: ${userId}`);
    }
    const legacy = await create({ name: "Legacy assignment scope" });
    await Lead.collection.updateOne({ _id: new ctx.mongoose.Types.ObjectId(legacy) }, { $set: {
      leadOwner: new ctx.mongoose.Types.ObjectId(foreignSales.user.id), strategyPreparedBy: new ctx.mongoose.Types.ObjectId(foreignSales.user.id),
    } });
    const legacyDetail = await detail(legacy);
    assert.equal(legacyDetail.leadOwnerName, null); assert.equal(legacyDetail.strategyPreparedByName, null);
  });
});
