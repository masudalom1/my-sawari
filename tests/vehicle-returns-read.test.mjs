import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";

let ctx, viewer, denied, admin, anon, legacy, outsider, Return, Handover, Vehicle, Booking, User;
let rows, handover, foreignHandover, vehicle, booking, receiver, company, outsideOwner, foreignReturn, orphanReturn, inactiveOwner;
const commands = [];
const route = "/vehicle-return/dashboard?view=tracking";
before(async () => {
  ctx = await startTestApp({}, { monitorCommands: true });
  ({ default: Return } = await import("../src/models/vehicleReturn.model.js"));
  ({ default: Handover } = await import("../src/models/handover.model.js"));
  ({ default: Vehicle } = await import("../src/models/vehicle.model.js"));
  ({ default: Booking } = await import("../src/models/booking.model.js"));
  ({ default: User } = await import("../src/models/user.model.js"));
  const { default: RolePermission } = await import("../src/models/rolePermission.model.js");
  const supervisor = await createUserAndLogin(ctx.base);
  admin = client(ctx.base, supervisor.token);
  const staff = await createUserAndLogin(ctx.base, { role: "OPERATIONS", businessName: "Returns fixture" });
  receiver = await User.findOne({ email: staff.email });
  await User.updateOne({ _id: receiver._id }, { $set: { fullName: "Return receiver" } });
  await RolePermission.create({ businessName: "Returns fixture", role: "OPERATIONS", permissions: { "page.vehicleReturns.view": true }, updatedBy: receiver._id });
  viewer = client(ctx.base, staff.token);
  const other = await createUserAndLogin(ctx.base, { role: "FINANCE_EXECUTIVE", businessName: "Returns fixture" });
  denied = client(ctx.base, other.token);
  const old = await createUserAndLogin(ctx.base, { role: "FLEET_MANAGER", businessName: "Legacy returns" });
  const oldUser = await User.findOne({ email: old.email });
  await RolePermission.create({ businessName: "Legacy returns", role: "FLEET_MANAGER", permissions: { "page.dashboard.view": true, "page.bookings.view": true }, updatedBy: oldUser._id });
  legacy = client(ctx.base, old.token);
  const outside = await createUserAndLogin(ctx.base, { role: "OPERATIONS", businessName: "Another returns business" });
  outsideOwner = await User.findOne({ email: outside.email });
  await RolePermission.create({ businessName: outsideOwner.businessName, role: "OPERATIONS", permissions: { "page.vehicleReturns.view": true }, updatedBy: outsideOwner._id });
  outsider = client(ctx.base, outside.token);
  anon = client(ctx.base);
  const oid = () => new ctx.mongoose.Types.ObjectId();
  company = receiver._id; vehicle = oid(); handover = oid(); foreignHandover = oid(); booking = oid();
  inactiveOwner = oid();
  await User.collection.insertOne({ _id: inactiveOwner, fullName: "Historical employee", businessName: receiver.businessName, role: "OPERATIONS", accountStatus: "DELETED", deletedAt: new Date("2026-11-29T00:00:00Z") });
  await Vehicle.collection.insertOne({ _id: vehicle, company, vehicleName: "Alto return fixture", vehicleNumber: "AS01TEST01", manufacturer: "Maruti Suzuki", model: "Alto", variant: "LXI", color: "White", images: [{ url: "https://example.test/catalog.jpg", publicId: "private-cloud-id" }], internalSecret: "do-not-expose" });
  await Booking.collection.insertOne({ _id: booking, company, bookingCode: "BK-RETURN-1", createdAt: new Date("2026-11-27T05:00:00Z"), status: "completed", internalSecret: "do-not-expose" });
  await Handover.collection.insertMany([
    { _id: handover, company, bookingId: booking, createdAt: new Date("2026-11-28T06:00:00Z"), customer: { fullName: "Snapshot customer", mobileNumber: "9876543210", aadhaarNumber: "private-identity" }, vehicle: { vehicleName: "Stored Alto", vehicleNumber: "AS01STORED", vehicleColor: "White" }, trip: { dropDateTime: new Date("2026-12-01T02:30:00Z") }, payment: { paymentStatus: "paid", accountNumber: "private-account", refundedAmount: 0, billSummary: { totalFare: 3200, discountAmount: 900, manualDiscount: 900, totalAmount: 2400, extraCharges: 0, returnCharges: { total: 100 }, bookingAmountPaid: 500, amountReceivedNow: 1900, totalCollected: 2400, balanceAmount: 0 } } },
    { _id: foreignHandover, company: outsideOwner._id, customer: { fullName: "Wrong company customer", mobileNumber: "1000000000" }, payment: { billSummary: { totalAmount: 999999 } } },
  ]);
  const base = { company, createdBy: receiver._id, receivedBy: receiver._id, vehicle, customerName: "Tracking customer", fuelLevel: 0, kilometersAtReturn: 0, hasDamage: false, returnStatus: "completed", timeStatus: "Before Time", delayText: "Received Early", createdAt: new Date("2026-11-30T09:49:00Z"), receivingTime: new Date("2026-11-30T09:49:00Z"), updatedAt: new Date("2026-11-30T10:00:00Z") };
  rows = [
    { ...base, _id: oid(), handover, settlementDetails: { pendingAmount: 300, lateReturnFine: 100, totalBalanceAmount: 400, amountCollected: 400, finalBalance: 0, status: "Collected", paymentMode: "GPay", paymentBreakdown: { cash: 0, gpay: 400 }, settledAt: new Date("2026-11-30T09:50:00Z"), transactionId: "private-payment-id" }, images: { vehicleFront: "https://example.test/front.jpg", tyreFrontLeft: "https://example.test/old-tyre.jpg", tyreFront: "https://example.test/new-tyre.jpg", helmet: "https://example.test/helmet.jpg" }, maintenanceDetails: { required: true, reason: "Service inspection", estimatedDays: 2, estimatedCompletionDate: new Date("2026-12-02T00:00:00Z") }, damageImages: ["https://example.test/damage.jpg"], additionalImages: ["https://example.test/additional.jpg"] },
    { ...base, _id: oid(), handover: oid(), receivingTime: new Date("2026-11-30T18:29:59.999Z"), settlementDetails: { finalBalance: 75, amountCollected: 25 }, timeStatus: "Delayed", hasDamage: true, isDue: false },
    { ...base, _id: oid(), handover: oid(), receivingTime: new Date("2026-11-30T18:30:00Z"), settlementDetails: { finalBalance: 200, amountCollected: 0 }, timeStatus: "On Time", isDue: false },
    { ...base, _id: oid(), handover: oid(), receivingTime: undefined, createdAt: new Date("2026-11-29T18:29:59.999Z"), settlementDetails: {}, timeStatus: undefined, fuelLevel: undefined, kilometersAtReturn: undefined, hasDamage: undefined, receivedBy: oid(), vehicle: oid() },
    { ...base, _id: oid(), handover: foreignHandover, customerName: undefined, settlementDetails: { finalBalance: 0 }, mobileNumber: "9123456789" },
    { ...base, _id: oid(), handover: oid(), customerName: "Tracking literal .* customer", settlementDetails: { finalBalance: "0" }, isDue: true, balanceAmount: 9999 },
    ...Array.from({ length: 21 }, (_, i) => ({ ...base, _id: oid(), company: i === 0 ? inactiveOwner : company, handover: oid(), customerName: `Pagination ${i}`, receivingTime: new Date(`2026-11-${String(i + 1).padStart(2, "0")}T06:00:00Z`), settlementDetails: { finalBalance: 0 } })),
  ];
  await Return.collection.insertMany(rows);
  // Owning company is authoritative even if the current tenant's employee is
  // recorded as creator or receiver. Neither relationship grants tenant access.
  foreignReturn = { ...base, _id: oid(), company: outsideOwner._id, handover: oid(), customerName: "Outside private customer", settlementDetails: { finalBalance: 9000 } };
  orphanReturn = { ...base, _id: oid(), company: oid(), handover: oid(), customerName: "Unresolved company owner", settlementDetails: { finalBalance: 8000 } };
  await Return.collection.insertMany([foreignReturn, orphanReturn]);
  ctx.mongoose.connection.getClient().on("commandStarted", event => commands.push(event));
}, { timeout: 120000 });
after(async () => { await ctx?.stop(); });

test("tracking requires its own view grant for both reads and does not grant writes or mobile access", async () => {
  for (const url of [route, `/vehicle-return/details/${handover}?view=tracking`]) {
    assert.equal((await anon("GET", url)).status, 401);
    assert.equal((await denied("GET", url)).status, 403);
    assert.equal((await legacy("GET", url)).status, 403);
    assert.equal((await viewer("GET", url)).status, 200);
  }
  assert.equal((await viewer("GET", "/vehicle-return/dashboard")).status, 403);
  assert.equal((await viewer("POST", `/vehicle-return/receive/${handover}`, {})).status, 403);
  assert.equal((await viewer("PUT", `/vehicle-return/service/complete/${vehicle}`, {})).status, 403);
  assert.equal((await admin("GET", route)).status, 200);
});

test("existing mobile dashboard response and legacy read permissions stay intact", async () => {
  assert.equal(Return.collection.name, "vehiclereturns");
  const result = await legacy("GET", "/vehicle-return/dashboard?limit=1&tab=All");
  assert.equal(result.status, 200);
  assert.equal(result.json.limit, 1);
  assert.ok(Array.isArray(result.json.returns));
  assert.equal(result.json.data, undefined);
  assert.equal(result.json.stats.total, rows.length + 2);
  const defaults = await legacy("GET", "/vehicle-return/dashboard");
  assert.equal(defaults.json.limit, 15);
  assert.equal(defaults.json.page, 1);
  assert.equal(defaults.json.returns.length, 15);
  assert.equal(typeof defaults.json.hasMore, "boolean");
  assert.equal((await legacy("GET", "/vehicle-return/dashboard?limit=100")).json.limit, 50);
  for (const tab of ["All", "Today", "Yesterday", "Due"]) {
    assert.equal((await legacy("GET", `/vehicle-return/dashboard?tab=${tab}`)).status, 200);
  }
});

test("paginated list has complete overview, stable sorting, bounded payload and a single aggregation", async () => {
  commands.length = 0;
  const first = await viewer("GET", route);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.equal(first.json.data.length, 20);
  assert.equal(first.json.pagination.total, rows.length);
  assert.equal(first.json.pagination.hasMore, true);
  assert.equal(first.json.stats.total, rows.length);
  assert.equal(first.json.stats.due, 2);
  assert.equal(first.json.stats.unavailableBalances, 2);
  assert.equal(first.json.meta.accessScope, "business");
  assert.equal(commands.filter(e => e.commandName === "aggregate" && e.command.aggregate === Return.collection.name).length, 1);
  const pipeline = commands.find(e => e.commandName === "aggregate" && e.command.aggregate === Return.collection.name).command.pipeline;
  assert.ok(pipeline[0].$match.company.$in.some(owner => String(owner) === String(inactiveOwner)));
  const next = await viewer("GET", `${route}&page=2`);
  assert.equal(next.json.data.length, 7);
  assert.equal(next.json.pagination.hasMore, false);
  assert.equal(new Set([...first.json.data, ...next.json.data].map(row => row.id)).size, rows.length);
  assert.ok(first.json.data.every(row => row.photos === undefined && row.settlement.transactionId === undefined));
  const sorted = await viewer("GET", `${route}&sort=balance&limit=100`);
  assert.deepEqual(sorted.json.data.filter(row => row.settlement.finalBalance > 0).map(row => row.settlement.finalBalance), [200, 75]);
  const oldest = await viewer("GET", `${route}&sort=oldest`);
  assert.equal(oldest.json.data[0].customer.name, "Pagination 0");
});

test("safe backend search spans customer snapshots, mobile, vehicle, receiver and booking references", async () => {
  for (const [search, count] of [["Snapshot customer", 1], ["9876543210", 1], ["9123456789", 1], ["BK-RETURN-1", 1], ["Pagination 0", 1], [".*", 1], ["no results", 0]]) {
    const result = await viewer("GET", `${route}&search=${encodeURIComponent(search)}`);
    assert.equal(result.status, 200);
    assert.equal(result.json.pagination.total, count, search);
    assert.equal(result.json.stats.total, rows.length, search);
  }
  for (const search of ["as01-test 01", "Return RECEIVER", "maruti suzuki", "ALTO"]) {
    const result = await viewer("GET", `${route}&search=${encodeURIComponent(search)}&page=2`);
    assert.ok(result.json.pagination.total > 20, search);
    assert.ok(result.json.data.length > 0, search);
  }
});

test("IST date filtering includes the entire end day and handles historical receiving-time fallback", async () => {
  const { getReturnTrackingDashboard } = await import("../src/services/vehicleReturnRead.service.js");
  const now = new Date("2026-11-30T09:00:00Z");
  const all = await getReturnTrackingDashboard(receiver, { fromDate: "2026-11-30", toDate: "2026-11-30", limit: "100" }, now);
  assert.equal(all.pagination.total, 4);
  assert.equal(all.stats.today, 4);
  assert.ok(all.data.some(row => row.id === String(rows[1]._id)));
  assert.ok(!all.data.some(row => row.id === String(rows[2]._id)));
  const yesterday = await getReturnTrackingDashboard(receiver, { tab: "yesterday" }, now);
  assert.equal(yesterday.pagination.total, 1);
  assert.equal(yesterday.data[0].returnAt, null);
  assert.equal(yesterday.stats.total, rows.length);
  const due = await getReturnTrackingDashboard(receiver, { tab: "due" }, now);
  assert.equal(due.pagination.total, 2);
  assert.equal(due.stats.total, rows.length);
});

test("filters combine while overview remains global across search, filters and tabs", async () => {
  const result = await viewer("GET", `${route}&settlement=partial&timeStatus=Delayed&damage=yes&fromDate=2026-11-30&toDate=2026-11-30&tab=due`);
  assert.equal(result.status, 200);
  assert.equal(result.json.pagination.total, 1);
  assert.equal(result.json.data[0].id, String(rows[1]._id));
  assert.equal(result.json.stats.total, rows.length);
  assert.equal(result.json.stats.due, 2);
  assert.equal(result.json.meta.scope, "global_authorized");
  assert.equal(result.json.meta.resultsScope, "matching_filters");
  const none = await viewer("GET", `${route}&settlement=unknown&tab=due`);
  assert.equal(none.json.pagination.total, 0);
  assert.equal(none.json.stats.total, rows.length);
});

test("IST presets and global cards use receiving time with an exclusive next-day boundary", async () => {
  const { getReturnTrackingDashboard } = await import("../src/services/vehicleReturnRead.service.js");
  const now = new Date("2026-11-30T18:30:00Z"); // Already 1 December in IST.
  const today = await getReturnTrackingDashboard(receiver, { datePreset: "today" }, now);
  assert.equal(today.pagination.total, 1);
  assert.equal(today.data[0].id, String(rows[2]._id));
  assert.equal(today.stats.today, 1);
  assert.equal(today.stats.yesterday, 4);
  const yesterday = await getReturnTrackingDashboard(receiver, { datePreset: "yesterday", tab: "due" }, now);
  assert.equal(yesterday.pagination.total, 1);
  assert.equal(yesterday.data[0].id, String(rows[1]._id));
  assert.deepEqual(yesterday.stats, today.stats);
});

test("category, receiver and recorded maintenance filters combine without assuming missing maintenance is false", async () => {
  await Return.collection.updateOne({ _id: rows[0]._id }, { $set: { vehicleCategory: "bike" } });
  await Return.collection.updateOne({ _id: rows[2]._id }, { $set: { "maintenanceDetails.required": false } });
  try {
    const result = await viewer("GET", `${route}&vehicleCategory=bike&receivedBy=${receiver._id}&maintenance=yes&damage=no&settlement=settled&timeStatus=Before%20Time&search=Snapshot&fromDate=2026-11-30&toDate=2026-11-30`);
    assert.equal(result.status, 200);
    assert.equal(result.json.pagination.total, 1);
    assert.equal(result.json.data[0].id, String(rows[0]._id));
    assert.equal(result.json.stats.total, rows.length);
    const cars = await viewer("GET", `${route}&vehicleCategory=car&limit=100`);
    assert.equal(cars.json.pagination.total, rows.length - 1);
    assert.ok(cars.json.data.some(row => row.id === String(rows[3]._id)), "Deleted vehicles retain the legacy car classification");
    const noMaintenance = await viewer("GET", `${route}&maintenance=no`);
    assert.equal(noMaintenance.json.pagination.total, 1);
    assert.equal(noMaintenance.json.data[0].id, String(rows[2]._id));
  } finally {
    await Return.collection.updateOne({ _id: rows[0]._id }, { $unset: { vehicleCategory: "" } });
    await Return.collection.updateOne({ _id: rows[2]._id }, { $unset: { maintenanceDetails: "" } });
  }
});

test("employee options use all authorized return receivers, including inactive staff, independent of filters", async () => {
  await Return.collection.updateOne({ _id: rows[6]._id }, { $set: { receivedBy: inactiveOwner } });
  try {
    const result = await viewer("GET", `${route}&search=no-results&receivedBy=${receiver._id}`);
    assert.equal(result.json.pagination.total, 0);
    assert.deepEqual(result.json.filterOptions.receivedBy, [
      { id: String(inactiveOwner), name: "Historical employee" }, { id: String(receiver._id), name: "Return receiver" },
    ]);
    const other = await outsider("GET", route);
    assert.deepEqual(other.json.filterOptions.receivedBy, [], "A receiver from another business cannot leak through an authorized parent return");
  } finally { await Return.collection.updateOne({ _id: rows[6]._id }, { $set: { receivedBy: receiver._id } }); }
});

test("registration separators normalize in both directions and model search uses populated fields", async () => {
  await Vehicle.collection.updateOne({ _id: vehicle }, { $set: { vehicleNumber: "AS 01-TEST 01", model: "ModelOnly" } });
  try {
    for (const term of ["as01test01", "AS-01 TEST-01", "modelonly", "MARUTI SUZUKI"]) {
      const result = await viewer("GET", `${route}&search=${encodeURIComponent(term)}&page=2`);
      assert.equal(result.status, 200);
      assert.equal(result.json.pagination.total, rows.length - 1, term);
      assert.equal(result.json.data.length, rows.length - 21, term);
    }
  } finally { await Vehicle.collection.updateOne({ _id: vehicle }, { $set: { vehicleNumber: "AS01TEST01", model: "Alto" } }); }
});

test("outstanding and delay sorting are stable, exclude malformed balances from ranking and preserve stored timing", async () => {
  await Return.collection.updateOne({ _id: rows[1]._id }, { $set: { delayInMinutes: 130 } });
  await Return.collection.updateOne({ _id: rows[2]._id }, { $set: { delayInMinutes: 999 } });
  try {
    const ascending = await viewer("GET", `${route}&sort=balanceAsc&limit=100`);
    assert.deepEqual(ascending.json.data.filter(row => row.settlement.finalBalance > 0).map(row => row.settlement.finalBalance), [75, 200]);
    assert.ok(ascending.json.data.slice(-2).every(row => row.settlement.key === "unknown"));
    assert.equal(ascending.json.data[0].settlement.finalBalance, 0);
    const descending = await viewer("GET", `${route}&sort=balance&limit=100`);
    assert.deepEqual(descending.json.data.slice(0, 2).map(row => row.settlement.finalBalance), [200, 75]);
    assert.ok(descending.json.data.slice(-2).every(row => row.settlement.key === "unknown"));
    const delay = await viewer("GET", `${route}&sort=delay&limit=100`);
    assert.equal(delay.json.data[0].id, String(rows[1]._id));
    assert.equal(delay.json.data.find(row => row.id === String(rows[2]._id)).timeStatus, "On Time");
    assert.deepEqual((await viewer("GET", `${route}&sort=balance&limit=100`)).json.data.map(row => row.id), descending.json.data.map(row => row.id));
  } finally { await Return.collection.updateMany({ _id: { $in: [rows[1]._id, rows[2]._id] } }, { $unset: { delayInMinutes: "" } }); }
});

test("details use the handover ObjectId, verified snapshots and original financial values without writes", async () => {
  commands.length = 0;
  const response = await viewer("GET", `/vehicle-return/details/${handover}?view=tracking`);
  assert.equal(response.status, 200);
  const r = response.json.data;
  assert.equal(r.id, String(rows[0]._id));
  assert.equal(r.handoverId, String(handover));
  assert.equal(r.customer.mobileNumber, "9876543210");
  assert.equal(r.vehicle.manufacturer, "Maruti Suzuki");
  assert.equal(r.receivedBy.name, "Return receiver");
  assert.equal(r.createdBy.name, "Return receiver");
  assert.equal(r.createdBy.role, "OPERATIONS");
  assert.equal(r.returnStatus, "completed");
  assert.equal(r.fuelLevel, 0);
  assert.equal(r.kilometersAtReturn, 0);
  assert.equal(r.bill.totalAmount, 2400);
  assert.equal(r.bill.returnChargesTotal, 100);
  assert.equal(r.bill.totalCollected, 2400);
  assert.equal(r.bill.bookingAmountPaid, 500);
  assert.equal(r.settlement.pendingAmount, 300);
  assert.equal(r.settlement.amountCollected, 400);
  assert.equal(r.settlement.finalBalance, 0);
  assert.equal(r.settlement.paymentBreakdown.gpay, 400);
  assert.equal(r.settlement.key, "settled");
  assert.equal(r.photos.condition.length, 4);
  assert.equal(r.photos.damage.length, 1);
  assert.equal(r.photos.additional.length, 1);
  assert.equal(r.photos.catalog.length, 1);
  assert.equal(r.maintenance.reason, "Service inspection");
  assert.equal(r.timeline.find(e => e.label === "Booking created").at, "2026-11-27T05:00:00.000Z");
  assert.equal(r.timeline.find(e => e.label === "Handover recorded").at, "2026-11-28T06:00:00.000Z");
  assert.equal(r.timeline.find(e => e.label === "Scheduled return").planned, true);
  assert.ok(!JSON.stringify(r).includes("private-"));
  assert.ok(!commands.some(e => ["insert", "update", "delete", "findAndModify"].includes(e.commandName)));
  assert.equal((await viewer("GET", `/vehicle-return/details/${rows[0]._id}?view=tracking`)).status, 404);
});

test("missing and mismatched references preserve unavailable information and cannot expose unrelated snapshots", async () => {
  const orphan = (await viewer("GET", `/vehicle-return/details/${rows[3].handover}?view=tracking`)).json.data;
  assert.equal(orphan.handoverFound, false);
  assert.equal(orphan.vehicle.found, false);
  assert.equal(orphan.customer.name, "Tracking customer");
  assert.equal(orphan.receivedBy.name, null);
  assert.equal(orphan.bill, null);
  assert.equal(orphan.fuelLevel, null);
  assert.equal(orphan.settlement.finalBalance, null);
  assert.equal(orphan.settlement.key, "unknown");
  assert.ok(!orphan.timeline.some(e => e.label === "Vehicle received"));
  const mismatch = (await viewer("GET", `/vehicle-return/details/${foreignHandover}?view=tracking`)).json.data;
  assert.equal(mismatch.handoverFound, false);
  assert.equal(mismatch.bill, null);
  assert.equal(mismatch.customer.name, null);
  assert.equal(mismatch.customer.mobileNumber, "9123456789");
  assert.ok(!JSON.stringify(mismatch).includes("Wrong company"));
});

test("invalid filters, duplicate parameters, operators, bad dates and IDs fail closed", async () => {
  for (const query of ["limit=1000", "page=0", "page=100001", "sort=constructor", "tab=All", "damage=maybe", "settlement=no", "search=x&search=y", "search[$ne]=x", "fromDate=2026-02-30", "fromDate=2026-12-01&toDate=2026-11-01", "datePreset=tomorrow", "vehicleCategory=truck", "receivedBy=all", "receivedBy[$ne]=x", "receivedBy=x&receivedBy=y", "maintenance=maybe", "unknown=x", `search=${"x".repeat(101)}`, `company=${outsideOwner._id}`, "companyId=x", "businessName=Another", "userId=x", "includeAll=true"]) {
    assert.equal((await viewer("GET", `${route}&${query}`)).status, 400, query);
  }
  assert.equal((await viewer("GET", "/vehicle-return/details/not-an-id?view=tracking")).status, 400);
  assert.equal((await viewer("GET", `/vehicle-return/details/${handover}?view=tracking&search=x`)).status, 400);
});

test("statistics, search, filters, pagination and details share the authenticated tenant scope", async () => {
  const list = await viewer("GET", `${route}&limit=100`);
  assert.equal(list.json.stats.total, rows.length);
  assert.equal(list.json.stats.due, 2);
  assert.ok(!list.json.data.some(row => [String(foreignReturn._id), String(orphanReturn._id)].includes(row.id)));
  for (const query of ["search=Outside", "search=Unresolved", "settlement=pending&sort=balance&fromDate=2026-11-30&toDate=2026-11-30"]) {
    const response = await viewer("GET", `${route}&${query}`);
    assert.ok(response.json.data.every(row => ![String(foreignReturn._id), String(orphanReturn._id)].includes(row.id)));
    if (query.startsWith("search=")) { assert.equal(response.json.stats.total, rows.length); assert.equal(response.json.pagination.total, 0); }
  }
  for (const row of [foreignReturn, orphanReturn]) {
    assert.equal((await viewer("GET", `/vehicle-return/details/${row.handover}?view=tracking`)).status, 404);
  }
  const other = await outsider("GET", route);
  assert.equal(other.json.stats.total, 1);
  assert.equal(other.json.stats.due, 1);
  assert.equal(other.json.data[0].id, String(foreignReturn._id));
  assert.equal((await outsider("GET", `/vehicle-return/details/${handover}?view=tracking`)).status, 404);
  const privileged = await admin("GET", route);
  assert.equal(privileged.json.meta.accessScope, "global");
  assert.equal(privileged.json.stats.total, rows.length + 2);
  assert.equal((await admin("GET", `/vehicle-return/details/${orphanReturn.handover}?view=tracking`)).status, 200);
});

test("historical returns remain visible for inactive or deleted staff and retired vehicles", async () => {
  await Vehicle.collection.updateOne({ _id: vehicle }, { $set: { isDeleted: true, status: "retired" } });
  try {
    const first = await viewer("GET", `/vehicle-return/details/${handover}?view=tracking`);
    assert.equal(first.status, 200);
    assert.equal(first.json.data.vehicle.found, true);
    const historical = await viewer("GET", `${route}&search=Pagination%200`);
    assert.equal(historical.json.stats.total, rows.length);
    assert.equal(historical.json.data[0].id, String(rows[6]._id));
    await Return.collection.updateOne({ _id: rows[6]._id }, { $set: { createdBy: inactiveOwner, receivedBy: inactiveOwner } });
    const detail = await viewer("GET", `/vehicle-return/details/${rows[6].handover}?view=tracking`);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.data.createdBy.name, "Historical employee");
    assert.equal(detail.json.data.receivedBy.name, "Historical employee");
  } finally {
    await Vehicle.collection.updateOne({ _id: vehicle }, { $unset: { isDeleted: "", status: "" } });
    await Return.collection.updateOne({ _id: rows[6]._id }, { $set: { createdBy: receiver._id, receivedBy: receiver._id } });
  }
});

test("related vehicles, users, bookings and bill snapshots cannot bypass the parent scope", async () => {
  const oid = () => new ctx.mongoose.Types.ObjectId();
  const outsideVehicle = oid(), outsideBooking = oid();
  await Vehicle.collection.insertOne({ _id: outsideVehicle, company: outsideOwner._id, vehicleName: "Outside secret vehicle", images: [{ url: "https://example.test/outside-private.jpg" }] });
  await Booking.collection.insertOne({ _id: outsideBooking, company: outsideOwner._id, bookingCode: "OUTSIDE-SECRET-BOOKING" });
  await Return.collection.updateOne({ _id: rows[0]._id }, { $set: { vehicle: outsideVehicle, createdBy: outsideOwner._id, receivedBy: outsideOwner._id } });
  await Handover.collection.updateOne({ _id: handover }, { $set: { bookingId: outsideBooking } });
  try {
    const response = await viewer("GET", `/vehicle-return/details/${handover}?view=tracking`);
    assert.equal(response.status, 200);
    const row = response.json.data;
    assert.equal(row.vehicle.found, false);
    assert.equal(row.vehicle.name, "Stored Alto");
    assert.deepEqual(row.photos.catalog, []);
    assert.equal(row.createdBy.name, null);
    assert.equal(row.receivedBy.name, null);
    assert.equal(row.booking.id, null);
    assert.equal(row.booking.reference, null);
    assert.equal(row.bill.totalAmount, 2400);
    const search = await viewer("GET", `${route}&search=OUTSIDE-SECRET`);
    assert.equal(search.json.stats.total, rows.length);
    assert.equal(search.json.pagination.total, 0);
    assert.ok(!search.json.filterOptions.receivedBy.some(employee => employee.id === String(outsideOwner._id)));
    assert.ok(!JSON.stringify(row).includes("Outside secret"));
  } finally {
    await Return.collection.updateOne({ _id: rows[0]._id }, { $set: { vehicle, createdBy: receiver._id, receivedBy: receiver._id } });
    await Handover.collection.updateOne({ _id: handover }, { $set: { bookingId: booking } });
    await Vehicle.collection.deleteOne({ _id: outsideVehicle });
    await Booking.collection.deleteOne({ _id: outsideBooking });
  }
});

test("database failure is an HTTP error, not an empty successful overview", async () => {
  const original = Return.aggregate;
  Return.aggregate = () => { throw new Error("Simulated tracking read failure"); };
  try {
    const response = await viewer("GET", route);
    assert.equal(response.status, 500);
    assert.equal(response.json.success, false);
    assert.equal(response.json.stats, undefined);
    assert.equal(response.json.message, "Internal Server Error");
    assert.equal(response.json.stack, null);
  } finally { Return.aggregate = original; }
});
