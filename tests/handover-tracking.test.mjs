import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, createUserAndLogin, client } from "./helpers/harness.mjs";

let ctx, reader, admin, legacy, outsider, anonymous, Handover, User, Vehicle, Booking, PaymentHistory, Return;
let owner, otherOwner, inactive, vehicle, booking, rows, foreign, deleted, receipts;
const route = "/handover/list?view=tracking", commands = [];
before(async () => {
  ctx = await startTestApp({}, { monitorCommands: true });
  ({ default: Handover } = await import("../src/models/handover.model.js"));
  ({ default: User } = await import("../src/models/user.model.js"));
  ({ default: Vehicle } = await import("../src/models/vehicle.model.js"));
  ({ default: Booking } = await import("../src/models/booking.model.js"));
  ({ default: PaymentHistory } = await import("../src/models/paymentHistory.model.js"));
  ({ default: Return } = await import("../src/models/vehicleReturn.model.js"));
  const { default: Policy } = await import("../src/models/rolePermission.model.js");
  const supervisor = await createUserAndLogin(ctx.base);
  admin = client(ctx.base, supervisor.token);
  const staff = await createUserAndLogin(ctx.base, { role: "OPERATIONS", businessName: "Handover fixture" });
  owner = await User.findOne({ email: staff.email });
  await User.updateOne({ _id: owner._id }, { $set: { fullName: "Handover operator" } });
  await Policy.create({ businessName: owner.businessName, role: owner.role, updatedBy: owner._id, permissions: { "page.vehicleHandovers.view": true } });
  reader = client(ctx.base, staff.token);
  const old = await createUserAndLogin(ctx.base, { role: "FLEET_MANAGER", businessName: owner.businessName });
  await Policy.create({ businessName: owner.businessName, role: "FLEET_MANAGER", updatedBy: owner._id, permissions: { "page.bookings.view": true } });
  legacy = client(ctx.base, old.token);
  const outside = await createUserAndLogin(ctx.base, { role: "OPERATIONS", businessName: "Other handover business" });
  otherOwner = await User.findOne({ email: outside.email });
  await Policy.create({ businessName: otherOwner.businessName, role: otherOwner.role, updatedBy: otherOwner._id, permissions: { "page.vehicleHandovers.view": true } });
  outsider = client(ctx.base, outside.token); anonymous = client(ctx.base);
  const oid = () => new ctx.mongoose.Types.ObjectId();
  vehicle = oid(); booking = oid(); inactive = oid();
  await User.collection.insertOne({ _id: inactive, fullName: "Historical operator", businessName: owner.businessName, role: "OPERATIONS", accountStatus: "DELETED" });
  await Vehicle.collection.insertOne({ _id: vehicle, company: owner._id, vehicleName: "Current renamed vehicle", vehicleNumber: "AS-25 X1052", manufacturer: "Honda", model: "Activa", category: "bike", color: "Blue", internalSecret: "private-vehicle" });
  await Booking.collection.insertOne({ _id: booking, company: owner._id, bookingCode: "BK-HANDOVER-1", status: "vehicle_handover" });
  const base = { company: owner._id, createdBy: owner._id, createdAt: new Date("2026-12-01T04:45:00Z"), updatedAt: new Date("2026-12-01T04:46:00Z"), isDeleted: false,
    customer: { fullName: "Snapshot customer", mobileNumber: "7899530530", alternateMobileNumber: "7349529579", occupation: "Engineer", destination: "Sualkuchi" },
    vehicle: { vehicleId: vehicle, vehicleName: "Activa stored name", vehicleNumber: "AS25X1052", vehicleColor: "Pearl blue", handoverKm: 0, spareAvailable: false, toolkitAvailable: true },
    trip: { tripType: "local", pickupDateTime: new Date("2026-11-28T02:30:00Z"), dropDateTime: new Date("2026-12-04T02:30:00Z"), numberOfDays: 6 },
    bookingStatus: "confirmed", handoverStatus: "active", payment: { paymentStatus: "pending", totalAmount: 0, balanceAmount: 0 },
  };
  rows = [
    { ...base, _id: oid(), bookingId: booking, assignedDriver: inactive, otpStatus: "VERIFIED", otpVerifiedAt: new Date("2026-12-01T04:44:00Z"), otpVerifiedBy: inactive, hasUploadedImages: true,
      identity: { aadhaarNumber: "123456789012", drivingLicenseNumber: "KA092011001626" },
      payment: { totalFare: 9999, totalAmount: 9999, balanceAmount: 9999, bookingAmountPaid: 500, amountReceivedNow: 200, refundedAmount: 50, paymentMethod: "mixed", paymentStatus: "partial", fuelLevel: 0, fastTagBalance: 0,
        paymentBreakdown: { cash: 100, gpay: 100 }, billSummary: { totalFare: 800, totalAmount: 800, totalCollected: 650, balanceAmount: 150, bookingAmountPaid: 500, amountReceivedNow: 200, refundedAmount: 50, refundDue: 0, returnCharges: { total: 0 } } },
      extensionBills: [{ _id: oid(), billNumber: 1, billType: "extension", extensionAmount: 300, amountCollected: 100, totalFareAfterThisBill: 900, extraDays: 2, createdBy: owner._id, createdAt: new Date("2026-12-01T06:00:00Z"), previousDropDateTime: new Date("2026-12-02T02:30:00Z"), newDropDateTime: new Date("2026-12-04T02:30:00Z") },
        { _id: oid(), billNumber: 2, billType: "reduction", extensionAmount: 100, amountRefunded: 50, totalFareAfterThisBill: 800, extraDays: -1, createdBy: inactive, createdAt: new Date("2026-12-01T07:00:00Z") }],
      vehicleHistory: [{ _id: oid(), oldVehicle: { vehicleName: "Stored old vehicle", vehicleNumber: "AS01OLD" }, newVehicle: { vehicleName: "Stored replacement", vehicleNumber: "AS25X1052" }, changedBy: inactive, changedAt: new Date("2026-12-01T05:00:00Z"), reason: "Recorded exchange", exchangeImages: { vehicleFront: "https://example.test/exchange.jpg" } }],
      images: { idCardFront: "https://example.test/id.jpg", drivingLicenseFront: "https://example.test/licence.jpg", vehicleFront: "https://example.test/front.jpg", customerProfileImage: "https://example.test/face.jpg", damageImages: ["https://example.test/damage.jpg"], privateImage: "private-secret" }, notes: "Complete recorded note",
    },
    { ...base, _id: oid(), bookingStatus: "draft", createdAt: new Date("2026-11-30T18:29:59.999Z") },
    { ...base, _id: oid(), bookingStatus: "completed", handoverStatus: "returned", createdAt: new Date("2026-11-30T18:30:00Z"), returnDetails: { returnedAt: new Date("2026-12-01T08:00:00Z"), returnedBy: inactive, remarks: "Recorded return" } },
    { ...base, _id: oid(), company: inactive, createdBy: inactive, vehicle: { vehicleId: oid(), vehicleName: "Retired snapshot", vehicleNumber: "AS-01 OLD" }, customer: { fullName: "Legacy customer" }, bookingStatus: "cancelled", handoverStatus: "cancelled", payment: {} },
    ...Array.from({ length: 21 }, (_, i) => ({ ...base, _id: oid(), customer: { ...base.customer, fullName: `Pagination ${i}` }, createdAt: new Date(`2026-11-${String(i + 1).padStart(2, "0")}T06:00:00Z`) })),
  ];
  foreign = { ...base, _id: oid(), company: otherOwner._id, createdBy: owner._id, customer: { fullName: "Outside private customer" } };
  deleted = { ...base, _id: oid(), isDeleted: true };
  await Handover.collection.insertMany([...rows, foreign, deleted]);
  const pay = { company: owner._id, handoverId: rows[0]._id, bookingId: booking, createdBy: owner._id, createdAt: new Date("2026-12-01T04:45:00Z"), amount: 100, type: "handover", paymentMethod: "mixed", paymentBreakdown: { phonePe: 40, gpay: 60 }, collectionHistory: [{ amount: 100 }], accountNumber: "private-account" };
  receipts = [{ ...pay, _id: oid(), handoverId: null, type: "booking", amount: 500 }, { ...pay, _id: oid() }, { ...pay, _id: oid(), type: "extension" }, { ...pay, _id: oid(), type: "refund", amount: 50 }, ...Array.from({ length: 21 }, () => ({ ...pay, _id: oid(), type: "extension", amount: 1 }))];
  await PaymentHistory.collection.insertMany([...receipts, { ...pay, _id: oid(), company: otherOwner._id, note: "Outside payment" }, { ...pay, _id: oid(), bookingId: oid(), note: "Mismatched booking" }, { ...pay, _id: oid(), handoverId: oid(), type: "booking", note: "Other handover advance" }]);
  await Return.collection.insertOne({ _id: oid(), company: owner._id, handover: rows[2]._id, returnStatus: "completed", receivingTime: new Date("2026-12-01T08:00:00Z"), settlementDetails: { finalBalance: 0 } });
  ctx.mongoose.connection.getClient().on("commandStarted", event => commands.push(event));
}, { timeout: 120000 });
after(async () => { await ctx?.stop(); });

test("handover tracking requires its own read grant and never grants legacy reads or mutations", async () => {
  for (const url of [route, `/handover/single/${rows[0]._id}?view=tracking`]) {
    assert.equal((await anonymous("GET", url)).status, 401);
    assert.equal((await legacy("GET", url)).status, 403);
    assert.equal((await reader("GET", url)).status, 200);
  }
  assert.equal((await reader("GET", "/handover/list")).status, 403);
  for (const [method, path] of [["POST", "/handover/create"], ["PUT", `/handover/rentals/edit/${rows[0]._id}`], ["PUT", `/handover/update/${rows[0]._id}`], ["DELETE", `/handover/delete/${rows[0]._id}`], ["PATCH", `/handover/discard/${rows[0]._id}`]]) assert.equal((await reader(method, path, {})).status, 403);
});

test("existing mobile list contract is preserved and tracking responses stay bounded", async () => {
  assert.equal(Handover.collection.name, "handovers");
  const old = await legacy("GET", "/handover/list?tab=all");
  assert.equal(old.status, 200); assert.equal(old.json.count, rows.length + 1);
  assert.equal(old.json.pagination, undefined);
  commands.length = 0;
  const response = await reader("GET", route);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.json.data.length, 20); assert.equal(response.json.stats.total, rows.length);
  assert.equal(response.json.pagination.total, rows.length);
  assert.equal(response.json.meta.scope, "global_authorized");
  assert.equal(commands.filter(v => v.commandName === "aggregate" && v.command.aggregate === "handovers").length, 1);
  assert.ok(!commands.some(v => ["insert", "update", "delete", "findAndModify"].includes(v.commandName)));
  assert.ok(response.json.data.every(v => v.identity === undefined && v.images === undefined && v.extensions === undefined));
  assert.ok(!JSON.stringify(response.json.data).includes("123456789012"));
  assert.ok(!JSON.stringify(response.json.data).includes("https://example.test/id.jpg"));
  const listQuery = commands.find(v => v.commandName === "aggregate" && v.command.aggregate === "handovers").command;
  const projection = listQuery.pipeline.find(stage => stage.$project).$project;
  assert.equal(projection.identity, undefined);
  assert.equal(projection["identity.aadhaarNumber"], undefined);
  assert.equal(projection.images, undefined);
  const second = await reader("GET", `${route}&page=2`);
  assert.equal(second.json.data.length, 5);
  assert.equal(new Set([...response.json.data, ...second.json.data].map(v => v.id)).size, rows.length);
});

test("search spans snapshot contacts, destination, normalized plates, creator, vehicle and booking before pagination", async () => {
  for (const [search, total] of [["7899530530", 24], ["SUAlkuchi", 24], ["AS 25-X1052", 24], ["Honda", 24], ["ACTIVA", 24], ["Handover operator", 24], ["BK-HANDOVER-1", 1], [String(rows[0]._id).slice(-6), 1], ["Pagination 0", 1], [".*", 0]]) {
    const response = await reader("GET", `${route}&search=${encodeURIComponent(search)}&limit=100`);
    assert.equal(response.status, 200);
    assert.equal(response.json.pagination.total, total, search);
    assert.equal(response.json.stats.total, rows.length);
  }
  const page = await reader("GET", `${route}&search=Honda&page=2`);
  assert.equal(page.json.data.length, 4);
});

test("IST tabs use creation time independently of pickup dates and include the full selected end day", async () => {
  const { getHandoverTrackingList } = await import("../src/services/handoverRead.service.js");
  const now = new Date("2026-12-01T04:45:00Z");
  const response = await getHandoverTrackingList(owner, { tab: "today", fromDate: "2026-12-01", toDate: "2026-12-01" }, now);
  assert.equal(response.stats.today, 3); assert.equal(response.stats.yesterday, 1);
  assert.equal(response.pagination.total, 3);
  const yesterday = await getHandoverTrackingList(owner, { tab: "yesterday" }, now);
  assert.equal(yesterday.data[0].id, String(rows[1]._id));
  assert.equal(yesterday.stats.total, rows.length);
  const pickup = await getHandoverTrackingList(owner, { dateField: "pickup", fromDate: "2026-11-28", toDate: "2026-11-28" }, now);
  assert.equal(pickup.pagination.total, rows.length);
});

test("filters combine, sorting is stable and missing financial values do not become zero", async () => {
  const response = await reader("GET", `${route}&bookingStatus=confirmed&handoverStatus=active&paymentStatus=partial&vehicleCategory=bike&tripType=local&createdBy=${owner._id}&search=Sualkuchi&sort=balance`);
  assert.equal(response.json.pagination.total, 1);
  assert.equal(response.json.data[0].id, String(rows[0]._id));
  assert.equal(response.json.stats.total, rows.length);
  const sorted = await reader("GET", `${route}&sort=balance&limit=100`);
  assert.equal(sorted.json.data[0].bill.balanceAmount, 150);
  assert.equal(sorted.json.data.at(-1).bill.balanceAmount, null);
  const ascending = await reader("GET", `${route}&sort=balanceAsc&limit=100`);
  assert.equal(ascending.json.data[0].bill.balanceAmount, 0);
  assert.equal(ascending.json.data.at(-1).bill.balanceAmount, null);
  assert.deepEqual((await reader("GET", `${route}&sort=balance&limit=100`)).json.data.map(v => v.id), sorted.json.data.map(v => v.id));
});

test("active and pending summary tabs exclude drafts and cancellations and use verified saved balances", async () => {
  const cases = [
    { name: "draft default active", bookingStatus: "draft", balance: 50 },
    { name: "cancelled booking", bookingStatus: "cancelled", balance: 50 },
    { name: "cancelled handover", handoverStatus: "cancelled", balance: 50 },
    { name: "completed rental", bookingStatus: "completed", handoverStatus: "returned", balance: 50, pending: true },
    { name: "zero saved balance", balance: 0, legacy: 99, status: "pending", active: true },
    { name: "positive saved balance", balance: 7, legacy: 0, status: "paid", active: true, pending: true },
    { name: "legacy positive balance", legacy: 5, status: "paid", active: true, pending: true },
    { name: "missing balance", status: "pending", active: true },
    { name: "negative balance", balance: -1, active: true },
    { name: "string saved balance", balance: "10", legacy: 99, active: true },
    { name: "infinite balance", balance: Infinity, active: true },
    { name: "NaN balance", balance: NaN, active: true },
    { name: "unknown booking status", bookingStatus: "historical-unknown", balance: 50 },
    { name: "active booking", bookingStatus: "active", balance: 0, active: true },
    { name: "returned unpaid", handoverStatus: "returned", balance: 3, pending: true },
  ];
  const extra = cases.map(value => ({ ...rows[4], _id: new ctx.mongoose.Types.ObjectId(),
    customer: { ...rows[4].customer, fullName: `Summary case ${value.name}` }, bookingStatus: value.bookingStatus ?? "confirmed", handoverStatus: value.handoverStatus ?? "active",
    payment: { paymentStatus: value.status ?? "partial", ...(value.legacy === undefined ? {} : { balanceAmount: value.legacy }), ...(value.balance === undefined ? {} : { billSummary: { balanceAmount: value.balance } }) },
  }));
  await Handover.collection.insertMany(extra);
  try {
    for (const [tab, key, baseline] of [["active", "active", 22], ["pending", "pendingPayment", 1]]) {
      const expected = extra.filter((_, index) => cases[index][tab]);
      const response = await reader("GET", `${route}&tab=${tab}&search=Summary%20case&limit=100`);
      assert.equal(response.status, 200);
      assert.deepEqual(response.json.data.map(v => v.id).sort(), expected.map(v => String(v._id)).sort());
      assert.equal(response.json.pagination.total, expected.length);
      assert.equal(response.json.stats[key], baseline + expected.length);
      assert.equal(response.json.stats.total, rows.length + extra.length);
      const all = await reader("GET", `${route}&tab=${tab}&limit=100`);
      assert.equal(all.json.pagination.total, all.json.stats[key]);
      const impossible = await reader("GET", `${route}&tab=${tab}&bookingStatus=draft`);
      assert.equal(impossible.json.pagination.total, 0); assert.equal(impossible.json.stats[key], response.json.stats[key]);
    }
    const scoped = await outsider("GET", `${route}&tab=active`);
    assert.equal(scoped.json.stats.active, 1); assert.equal(scoped.json.stats.pendingPayment, 0);
  } finally { await Handover.collection.deleteMany({ _id: { $in: extra.map(v => v._id) } }); }
});

test("details preserve saved bills, extensions, reductions, exchanges and masked identifiers without writes", async () => {
  commands.length = 0;
  const response = await reader("GET", `/handover/single/${rows[0]._id}?view=tracking`);
  assert.equal(response.status, 200);
  const data = response.json.data;
  assert.equal(data.bill.totalAmount, 800); assert.equal(data.bill.totalFare, 800);
  assert.equal(data.bill.totalCollected, 650); assert.equal(data.bill.balanceAmount, 150);
  assert.equal(data.bill.refundedAmount, 50);
  assert.equal(data.vehicle.name, "Activa stored name");
  assert.equal(data.vehicle.handoverKm, 0); assert.equal(data.payment.fuelLevel, 0);
  assert.equal(data.identity.aadhaar, "•••• 9012"); assert.equal(data.identity.drivingLicence, "•••• 1626");
  assert.equal(data.extensions[1].type, "reduction"); assert.equal(data.extensions[1].extensionAmount, 100);
  assert.equal(data.extensions[1].totalFareAfterThisBill, 800);
  assert.equal(data.extensions[1].createdBy.name, "Historical operator");
  assert.equal(data.exchanges[0].oldVehicle.name, "Stored old vehicle");
  assert.equal(data.exchanges[0].changedBy.name, "Historical operator");
  assert.equal(data.assignedDriver.name, "Historical operator");
  assert.equal(data.company.id, String(owner._id)); assert.equal(data.company.name, "Handover operator");
  assert.equal(data.company.businessName, owner.businessName); assert.equal(data.company.found, true);
  assert.equal(data.hasUploadedImages, true);
  assert.equal(data.verification.status, "VERIFIED"); assert.equal(data.verification.at, "2026-12-01T04:44:00.000Z");
  assert.equal(data.verification.by.id, String(inactive)); assert.equal(data.verification.by.name, "Historical operator");
  assert.equal(data.photos.identity.length, 2); assert.equal(data.photos.damage.length, 1);
  assert.equal(data.timeline.filter(v => v.label === "Rental reduced").length, 1);
  assert.ok(!JSON.stringify(data).includes("123456789012"));
  assert.ok(!JSON.stringify(data).includes("private-"));
  assert.ok(!commands.some(v => ["insert", "update", "delete", "findAndModify"].includes(v.commandName)));
});

test("receipt pagination uses verified relationships, includes advances once and never alters bill totals", async () => {
  const first = (await reader("GET", `/handover/single/${rows[0]._id}?view=tracking`)).json.data;
  const next = (await reader("GET", `/handover/single/${rows[0]._id}?view=tracking&paymentsPage=2`)).json.data;
  assert.equal(first.paymentsPagination.total, receipts.length);
  assert.equal(first.payments.length, 20); assert.equal(next.payments.length, 5);
  assert.equal(new Set([...first.payments, ...next.payments].map(v => v.id)).size, receipts.length);
  assert.equal([...first.payments, ...next.payments].filter(v => v.type === "booking").length, 1);
  assert.equal(first.bill.totalCollected, next.bill.totalCollected);
  assert.equal(first.payments.find(v => v.type === "handover").breakdown.gpay, 60);
  assert.ok(!JSON.stringify(first.payments).includes("collectionHistory"));
});

test("tenant scope covers statistics, options, searches, details and payment joins", async () => {
  for (const query of ["search=Outside", "bookingStatus=confirmed", `createdBy=${owner._id}&sort=oldest`]) {
    const response = await reader("GET", `${route}&${query}`);
    assert.equal(response.json.stats.total, rows.length);
    assert.ok(!response.json.data.some(v => v.id === String(foreign._id)));
  }
  assert.equal((await reader("GET", `/handover/single/${foreign._id}?view=tracking`)).status, 404);
  assert.equal((await reader("GET", `/handover/single/${deleted._id}?view=tracking`)).status, 404);
  assert.equal((await outsider("GET", route)).json.stats.total, 1);
  assert.equal((await admin("GET", route)).json.stats.total, rows.length + 1);
  const options = (await reader("GET", `${route}&search=nothing`)).json.filterOptions.createdBy;
  assert.deepEqual(options.map(v => v.name), ["Handover operator", "Historical operator"]);
});

test("deleted relationships retain stored snapshots, missing bills and legacy adjustment types stay unavailable", async () => {
  const response = await reader("GET", `/handover/single/${rows[3]._id}?view=tracking`);
  assert.equal(response.status, 200);
  assert.equal(response.json.data.vehicle.found, false);
  assert.equal(response.json.data.vehicle.name, "Retired snapshot");
  assert.equal(response.json.data.bill.totalAmount, null);
  assert.equal(response.json.data.booking.id, null);
  assert.deepEqual(response.json.data.payments, []);
  assert.deepEqual(response.json.data.photos.identity, []);
  const returned = (await reader("GET", `/handover/single/${rows[2]._id}?view=tracking`)).json.data;
  assert.equal(returned.vehicleReturn.finalBalance, 0);
  assert.equal(returned.returnDetails.by.name, "Historical operator");
  assert.equal(returned.returnDetails.remarks, "Recorded return");
  assert.equal(returned.timeline.filter(v => v.label === "Vehicle returned").length, 1);
});

test("historical top-level benefits are available without overriding saved bill or payment values", async () => {
  const path = `/handover/single/${rows[0]._id}?view=tracking`;
  const read = async () => { const response = await reader("GET", path); assert.equal(response.status, 200); return response.json.data; };
  await Handover.collection.updateOne({ _id: rows[0]._id }, { $set: { membershipDiscount: 40, sawariCashUsed: 20 } });
  try {
    let data = await read();
    assert.equal(data.membershipDiscount, 40); assert.equal(data.sawariCashUsed, 20);
    assert.equal(data.bill.membershipDiscount, 40); assert.equal(data.bill.sawariCashUsed, 20);
    assert.equal(data.bill.totalAmount, 800); assert.equal(data.bill.totalCollected, 650);
    await Handover.collection.updateOne({ _id: rows[0]._id }, { $set: { "payment.membershipDiscount": 30, "payment.sawariCashUsed": 0 } });
    data = await read();
    assert.equal(data.bill.membershipDiscount, 30); assert.equal(data.bill.sawariCashUsed, 0);
    await Handover.collection.updateOne({ _id: rows[0]._id }, { $set: { "payment.billSummary.membershipDiscount": 0, "payment.billSummary.sawariCashUsed": 5 } });
    data = await read();
    assert.equal(data.bill.membershipDiscount, 0); assert.equal(data.bill.sawariCashUsed, 5);
    assert.equal(data.membershipDiscount, 40); assert.equal(data.sawariCashUsed, 20);
    await Handover.collection.updateOne({ _id: rows[0]._id }, { $set: { "payment.billSummary.membershipDiscount": "invalid" } });
    data = await read(); assert.equal(data.bill.membershipDiscount, null);
    assert.equal(data.bill.totalAmount, 800); assert.equal(data.bill.totalCollected, 650);
  } finally {
    await Handover.collection.updateOne({ _id: rows[0]._id }, { $unset: { membershipDiscount: "", sawariCashUsed: "", "payment.membershipDiscount": "", "payment.sawariCashUsed": "", "payment.billSummary.membershipDiscount": "", "payment.billSummary.sawariCashUsed": "" } });
  }
});

test("query whitelisting rejects operators, duplicate values, invalid ranges and unknown projection/scope keys", async () => {
  for (const query of ["search[$ne]=x", "search=x&search=y", "page=0", "limit=1000", "sort=constructor", "dateField=identity.aadhaarNumber", "fromDate=2026-02-30", "fromDate=2026-12-02&toDate=2026-12-01", "tripType=__proto__", "vehicleCategory=truck", "createdBy=bad", "company=x", "fields=identity", "bookingStatus=all&bookingStatus=draft"]) assert.equal((await reader("GET", `${route}&${query}`)).status, 400, query);
  assert.equal((await reader("GET", "/handover/single/EXP-1?view=tracking")).status, 400);
  assert.equal((await reader("GET", `/handover/single/${rows[0]._id}?view=tracking&paymentsLimit=999`)).status, 400);
});

test("API errors fail closed and do not become successful empty results", async () => {
  const original = Handover.aggregate;
  Handover.aggregate = () => { throw new Error("private-driver-credentials"); };
  try {
    const response = await reader("GET", route);
    assert.equal(response.status, 500); assert.equal(response.json.message, "Internal Server Error");
    assert.equal(response.json.stack, null); assert.equal(response.json.data, undefined);
  } finally { Handover.aggregate = original; }
});

test("historical receipt fallback respects recorded refunds and missing inputs remain unavailable", async () => {
  await Handover.collection.updateOne({ _id: rows[0]._id }, { $unset: { "payment.billSummary.totalCollected": "" } });
  try {
    let data = (await reader("GET", `/handover/single/${rows[0]._id}?view=tracking`)).json.data;
    assert.equal(data.bill.totalCollected, 650);
    assert.equal(data.bill.balanceAmount, 150);
    await Handover.collection.updateOne({ _id: rows[0]._id }, { $unset: { "payment.refundedAmount": "" } });
    data = (await reader("GET", `/handover/single/${rows[0]._id}?view=tracking`)).json.data;
    assert.equal(data.bill.totalCollected, 650, "The saved refund retains precedence when the legacy flat field is missing");
    await Handover.collection.updateOne({ _id: rows[0]._id }, { $set: { "payment.billSummary.refundedAmount": "invalid" } });
    data = (await reader("GET", `/handover/single/${rows[0]._id}?view=tracking`)).json.data;
    assert.equal(data.bill.totalCollected, null, "An invalid recorded refund must not silently become zero");
    await Handover.collection.updateOne({ _id: rows[0]._id }, { $set: { "payment.billSummary.refundedAmount": 50 } });
    await Handover.collection.updateOne({ _id: rows[0]._id }, { $unset: { "payment.amountReceivedNow": "" } });
    data = (await reader("GET", `/handover/single/${rows[0]._id}?view=tracking`)).json.data;
    assert.equal(data.bill.totalCollected, null);
    assert.equal(data.bill.totalAmount, 800);
  } finally { await Handover.collection.updateOne({ _id: rows[0]._id }, { $set: { "payment.billSummary.totalCollected": 650, "payment.amountReceivedNow": 200, "payment.refundedAmount": 50, "payment.billSummary.refundedAmount": 50 } }); }
});

test("foreign related records cannot leak actor names or vehicle data through an authorized handover", async () => {
  const foreignVehicle = new ctx.mongoose.Types.ObjectId();
  await Vehicle.collection.insertOne({ _id: foreignVehicle, company: otherOwner._id, vehicleName: "Outside secret vehicle" });
  await Handover.collection.updateOne({ _id: rows[0]._id }, { $set: { "vehicle.vehicleId": foreignVehicle, createdBy: otherOwner._id, "extensionBills.0.createdBy": otherOwner._id, "extensionBills.0.billType": null } });
  try {
    const data = (await reader("GET", `/handover/single/${rows[0]._id}?view=tracking`)).json.data;
    assert.equal(data.vehicle.name, "Activa stored name"); assert.equal(data.vehicle.found, false);
    assert.equal(data.createdBy.name, null); assert.equal(data.extensions[0].createdBy.name, null);
    assert.equal(data.extensions[0].type, null, "Legacy records do not get a fabricated adjustment type");
    assert.ok(!JSON.stringify(data).includes("Outside secret vehicle"));
    const list = (await reader("GET", `${route}&search=Outside%20secret`)).json;
    assert.equal(list.pagination.total, 0);
    assert.ok(!list.filterOptions.createdBy.some(v => v.id === String(otherOwner._id)));
  } finally {
    await Handover.collection.updateOne({ _id: rows[0]._id }, { $set: { "vehicle.vehicleId": vehicle, createdBy: owner._id, "extensionBills.0.createdBy": owner._id, "extensionBills.0.billType": "extension" } });
    await Vehicle.collection.deleteOne({ _id: foreignVehicle });
  }
});

test("an empty authorized dataset returns genuine zero counts and no employee options", async () => {
  const { getHandoverTrackingList } = await import("../src/services/handoverRead.service.js");
  const data = await getHandoverTrackingList({ _id: owner._id, role: "OPERATIONS", businessName: "Empty fixture business" }, {});
  assert.deepEqual(data.stats, { total: 0, today: 0, yesterday: 0, drafts: 0, active: 0, pendingPayment: 0 });
  assert.equal(data.pagination.total, 0); assert.equal(data.pagination.hasMore, false);
  assert.deepEqual(data.data, []); assert.deepEqual(data.filterOptions.createdBy, []);
});
