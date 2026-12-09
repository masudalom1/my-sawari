import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, createUserAndLogin, client } from "./helpers/harness.mjs";

let ctx, reader, editor, outsider, legacy, admin, anonymous, owner, staffOwner, foreignOwner;
let Requests, Booking, Handover, Vehicle, User, Policy, PaymentHistory, Return, Maintenance, rows, booking, vehicle, handover, foreignRequest, orphan, adminToken;
const commands = [], route = "/extend-booking";
before(async () => {
  ctx = await startTestApp({ CUSTOMER_BACKEND_URL: "https://customer.invalid", CUSTOMER_ADMIN_API_KEY: "fake" }, { monitorCommands: true });
  ({ default: Requests } = await import("../src/models/extendBooking.model.js"));
  ({ default: Booking } = await import("../src/models/booking.model.js"));
  ({ default: Handover } = await import("../src/models/handover.model.js"));
  ({ default: Vehicle } = await import("../src/models/vehicle.model.js"));
  ({ default: User } = await import("../src/models/user.model.js"));
  ({ default: Policy } = await import("../src/models/rolePermission.model.js"));
  ({ default: PaymentHistory } = await import("../src/models/paymentHistory.model.js"));
  ({ default: Return } = await import("../src/models/vehicleReturn.model.js"));
  ({ default: Maintenance } = await import("../src/models/maintenance.model.js"));
  ctx.mongoose.connection.getClient().on("commandStarted", event => commands.push(event));
  const user = async (role, businessName, permissions) => {
    const account = await createUserAndLogin(ctx.base, { role, businessName });
    const record = await User.findOne({ email: account.email });
    if (role !== "SUPER_ADMIN") await Policy.create({ businessName, role, updatedBy: record._id, permissions });
    return { record, call: client(ctx.base, account.token), token: account.token };
  };
  ({ record: owner, call: reader } = await user("OPERATIONS", "Extensions business", { "page.extensionRequests.view": true }));
  ({ record: staffOwner, call: editor } = await user("FLEET_MANAGER", owner.businessName, { "page.extensionRequests.view": true, "page.extensionRequests.edit": true }));
  ({ record: foreignOwner, call: outsider } = await user("OPERATIONS", "Other extensions business", { "page.extensionRequests.view": true, "page.extensionRequests.edit": true }));
  ({ call: legacy } = await user("SALES_EXECUTIVE", owner.businessName, { "page.bookings.view": true, "page.bookings.edit": true }));
  ({ call: admin, token: adminToken } = await user("SUPER_ADMIN", "Admin business"));
  anonymous = client(ctx.base);
});
beforeEach(async () => {
  for (const model of [Requests, Booking, Handover, Vehicle, PaymentHistory, Return, Maintenance]) await model.deleteMany({});
  const oid = () => new ctx.mongoose.Types.ObjectId();
  booking = oid(); vehicle = oid(); handover = oid();
  const customer = oid(), foreignBooking = oid(), foreignHandover = oid(), foreignVehicle = oid();
  await Vehicle.collection.insertMany([
    { _id: vehicle, company: staffOwner._id, vehicleName: "Current renamed vehicle", vehicleNumber: "AS-25 X1052", category: "bike", pricePerDay: 600, images: [{ url: "https://example.test/vehicle.jpg" }], privateSecret: "private-vehicle" },
    { _id: foreignVehicle, company: foreignOwner._id, vehicleName: "Foreign confidential vehicle", vehicleNumber: "XX99", category: "car" },
  ]);
  await Booking.collection.insertMany([
    { _id: booking, company: owner._id, bookingCode: "MS-EXTENSION-1", customerName: "Booking snapshot", mobileNumber: "7899530530", vehicleId: vehicle, vehicleName: "Booking vehicle", vehicleNumber: "AS25X1052", fromDate: new Date("2026-12-01T02:30:00Z"), toDate: new Date("2026-12-02T02:30:00Z"), dropTime: "08:00 AM", status: "vehicle_handover", handover, aadhaarNumber: "123456789012" },
    { _id: foreignBooking, company: foreignOwner._id, customerName: "Foreign confidential customer", bookingCode: "PRIVATE-BOOKING", vehicleId: foreignVehicle },
  ]);
  await Handover.collection.insertMany([
    { _id: handover, company: staffOwner._id, bookingId: booking, customer: { fullName: "Historical customer", mobileNumber: "7899530530", identitySecret: "do-not-return" }, vehicle: { vehicleId: vehicle, vehicleName: "Historical Activa", vehicleNumber: "AS25X1052" }, trip: { pickupDateTime: new Date("2026-12-01T02:30:00Z"), dropDateTime: new Date("2026-12-02T02:30:00Z") }, handoverStatus: "active", identity: { aadhaarNumber: "123456789012" }, images: { idCardFront: "https://example.test/private-id.jpg" } },
    { _id: foreignHandover, company: foreignOwner._id, bookingId: foreignBooking, customer: { fullName: "Foreign confidential customer" }, vehicle: { vehicleId: foreignVehicle } },
  ]);
  rows = Array.from({ length: 25 }, (_, i) => ({ _id: oid(), bookingId: booking, handoverId: handover, customerId: customer, status: ["pending", "approved", "accepted", "rejected", "declined"][i] || "pending", reason: `Customer reason ${i}`, createdAt: new Date(i === 0 ? "2026-11-30T18:30:00Z" : i === 1 ? "2026-12-01T18:29:59.999Z" : i === 2 ? "2026-12-01T18:30:00Z" : "2026-11-29T04:00:00Z"), updatedAt: new Date("2026-12-01T05:00:00Z"), ...(i !== 24 ? { requestedDropDate: new Date("2026-12-03T02:30:00Z"), requestedDropTime: "08:00 AM", additionalDays: 1, additionalAmount: 600 } : { handoverId: foreignHandover, vehicleId: foreignVehicle }) }));
  foreignRequest = { _id: oid(), bookingId: foreignBooking, handoverId: foreignHandover, vehicleId: foreignVehicle, customerId: customer, status: "pending", reason: "Foreign private reason" };
  orphan = { _id: oid(), bookingId: oid(), customerId: customer, status: "pending" };
  await Requests.collection.insertMany([...rows, foreignRequest, orphan]);
  await Vehicle.collection.updateOne({ _id: vehicle }, { $set: { isDeleted: false, status: "rent" } });
  await Booking.collection.updateOne({ _id: booking }, { $set: { createdBy: owner._id, isDeleted: false, totalDays: 1, payment: { vehicleRent: 600, totalAmount: 600, bookingAmountPaid: 100, totalCollected: 150, securityDeposit: 50, discountAmount: 0 } } });
  await Handover.collection.updateOne({ _id: handover }, { $set: { createdBy: staffOwner._id, isDeleted: false, bookingStatus: "confirmed", "trip.numberOfDays": 1, createdAt: new Date("2026-12-01T02:00:00Z"), updatedAt: new Date("2026-12-01T02:00:00Z"), notes: "Preserve original notes", payment: { totalFare: 600, totalAmount: 600, bookingAmountPaid: 100, amountReceivedNow: 200, billSummary: { totalFare: 600, totalAmount: 600, bookingAmountPaid: 100, amountReceivedNow: 200, totalCollected: 300, balanceAmount: 300, discountAmount: 0 } } } });
  commands.length = 0; ctx.watiCalls.length = 0;
});
after(async () => ctx?.stop());

test("registered routes require authentication and independent View and Edit permissions", async () => {
  assert.equal((await anonymous("GET", route)).status, 401);
  assert.equal((await legacy("GET", route)).status, 403);
  assert.equal((await reader("GET", route)).status, 200);
  assert.equal((await reader("PATCH", `${route}/${rows[0]._id}/status`, { status: "approved" })).status, 403);
  assert.equal((await legacy("PATCH", `${route}/${rows[0]._id}/status`, { status: "approved" })).status, 403);
  assert.equal((await editor("POST", route, {})).status, 404);
});
test("explicit shared collection, additive requested-date fields and no new collection", () => {
  assert.equal(Requests.collection.name, "extend_booking");
  const row = new Requests({ bookingId: booking, customerId: new ctx.mongoose.Types.ObjectId(), requestedDropDate: new Date("2026-12-03T02:30:00Z"), requestedDropTime: "08:00 AM", newToDate: new Date("2026-12-04T02:30:00Z"), additionalAmount: 0, additionalDays: 0 });
  assert.equal(row.validateSync(), undefined); assert.equal(row.requestedDropTime, "08:00 AM"); assert.equal(row.additionalAmount, 0);
  assert.ok(row.requestedDropDate instanceof Date);
});
test("list is company-scoped, paginated and has global status statistics including legacy aliases", async () => {
  const response = await reader("GET", `${route}?status=all`);
  assert.equal(response.status, 200, response.json.message);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.json.data.length, 20); assert.deepEqual(response.json.stats, { total: 25, pending: 21, approved: 2, rejected: 2 });
  assert.equal(response.json.pagination.total, 25); assert.equal(response.json.pagination.hasMore, true);
  const page2 = await reader("GET", `${route}?status=all&page=2`);
  assert.equal(page2.json.data.length, 5); assert.equal(new Set([...response.json.data, ...page2.json.data].map(v => v.id)).size, 25);
  for (const status of ["pending", "approved", "rejected"]) {
    const result = await reader("GET", `${route}?status=${status}`);
    assert.equal(result.json.pagination.total, response.json.stats[status]); assert.deepEqual(result.json.stats, response.json.stats);
    assert.ok(result.json.data.every(row => row.status === status));
  }
  assert.equal((await admin("GET", `${route}?status=all`)).json.stats.total, 27);
});
test("details preserve snapshots across staff owners, permit missing historical dates and omit private documents", async () => {
  const response = await reader("GET", `${route}/${rows[0]._id}`);
  assert.equal(response.status, 200);
  assert.equal(response.json.data.customer.name, "Historical customer");
  assert.equal(response.json.data.vehicle.name, "Historical Activa");
  assert.equal(response.json.data.booking.id, String(booking));
  assert.equal(response.json.data.vehicle.currentDailyRate, 600);
  const json = JSON.stringify(response.json);
  for (const secret of ["123456789012", "private-id.jpg", "private-vehicle", "do-not-return", "walletBalance"]) assert.ok(!json.includes(secret));
  const historical = (await reader("GET", `${route}/${rows[24]._id}`)).json.data;
  assert.equal(historical.requestedReturn, null); assert.equal(historical.additionalAmount, null); assert.equal(historical.additionalDays, null);
  assert.equal(historical.handover.id, null); assert.equal(historical.vehicle.id, null);
  assert.equal(historical.vehicle.name, "Booking vehicle"); assert.ok(!JSON.stringify(historical).includes("Foreign confidential"));
  assert.ok(historical.warnings.some(v => v.includes("not recorded")));
});
test("unrelated business and unattributed requests never grant staff access or decisions", async () => {
  for (const request of [foreignRequest, orphan]) {
    assert.equal((await editor("GET", `${route}/${request._id}`)).status, 404);
    assert.equal((await editor("PATCH", `${route}/${request._id}/status`, { status: "approved", company: owner._id })).status, 404);
  }
  assert.equal((await outsider("GET", `${route}/${rows[0]._id}`)).status, 404);
  assert.equal((await outsider("PATCH", `${route}/${rows[0]._id}/status`, { status: "approved" })).status, 404);
  const missing = await admin("GET", `${route}/${orphan._id}`);
  assert.equal(missing.status, 200); assert.equal(missing.json.data.canDecide, false);
  assert.equal((await admin("PATCH", `${route}/${orphan._id}/status`, { status: "approved" })).status, 404);
});
test("legacy Handover booking links require the verified Booking back-reference and deleted bookings remain historical", async () => {
  await Handover.collection.updateOne({ _id: handover }, { $unset: { bookingId: "" } });
  await Booking.collection.updateOne({ _id: booking }, { $set: { isDeleted: true } });
  const verified = await reader("GET", `${route}/${rows[0]._id}`);
  assert.equal(verified.status, 200); assert.equal(verified.json.data.handover.id, String(handover)); assert.equal(verified.json.data.customer.name, "Historical customer");
  await Booking.collection.updateOne({ _id: booking }, { $unset: { handover: "" } });
  const unverified = await reader("GET", `${route}/${rows[0]._id}`);
  assert.equal(unverified.json.data.handover.id, null); assert.equal(unverified.json.data.customer.name, "Booking snapshot");
  assert.equal((await reader("GET", `${route}?status=all`)).json.stats.total, 25);
});
test("search runs before pagination and count with case insensitive snapshot, contact, booking, normalized plate and literal input", async () => {
  for (const [search, count] of [["Historical customer", 24], ["7899530530", 25], ["as 25-x1052", 25], ["MS-EXTENSION-1", 25], ["aCTiva", 24], ["Customer reason 23", 1], [".*", 0], ["Foreign private", 0]]) {
    const result = await reader("GET", `${route}?status=all&limit=20&search=${encodeURIComponent(search)}`);
    assert.equal(result.status, 200); assert.equal(result.json.pagination.total, count, search); assert.equal(result.json.stats.total, 25);
  }
  assert.equal((await reader("GET", `${route}?status=all&page=2&search=7899530530`)).json.data.length, 5);
});
test("request date range uses IST complete end day and filters combine", async () => {
  const response = await reader("GET", `${route}?status=all&fromDate=2026-12-01&toDate=2026-12-01`);
  assert.equal(response.json.pagination.total, 2);
  assert.deepEqual(response.json.data.map(v => v.id), [String(rows[1]._id), String(rows[0]._id)]);
  const combined = await reader("GET", `${route}?status=pending&vehicleCategory=bike&fromDate=2026-12-01&toDate=2026-12-01&search=Activa`);
  assert.equal(combined.json.pagination.total, 1); assert.equal(combined.json.data[0].id, String(rows[0]._id));
  assert.equal((await reader("GET", `${route}?status=all&vehicleCategory=car`)).json.pagination.total, 0);
});
test("whitelisted sorting is stable and malformed filters and IDs are rejected", async () => {
  const sorted = await reader("GET", `${route}?status=all&sort=oldest&limit=100`);
  const again = await reader("GET", `${route}?status=all&sort=oldest&limit=100`);
  assert.deepEqual(sorted.json.data.map(v => v.id), again.json.data.map(v => v.id));
  assert.equal(sorted.json.data.at(-1).id, String(rows[2]._id));
  for (const query of ["status=bad", "sort=company", "vehicleCategory=boat", "page=0", "limit=101", "page=1.5", "fromDate=2026-02-30", "fromDate=2026-12-03&toDate=2026-12-01", `search=${"x".repeat(101)}`]) assert.equal((await reader("GET", `${route}?${query}`)).status, 400, query);
  assert.equal((await reader("GET", `${route}/bad-id`)).status, 400);
});
test("read APIs perform no writes and use bounded aggregate results", async () => {
  await reader("GET", route); await reader("GET", `${route}/${rows[0]._id}`);
  assert.ok(!commands.some(event => ["insert", "update", "delete", "findAndModify"].includes(event.commandName)));
  const list = commands.find(event => event.commandName === "aggregate" && event.command.aggregate === "extend_booking" && event.command.pipeline.some(v => v.$facet));
  const page = list.command.pipeline.at(-1).$facet.rows;
  assert.equal(page.find(stage => stage.$limit)?.$limit, 20);
  assert.ok(page.findIndex(stage => stage.$limit) < page.findIndex(stage => stage.$lookup), "display lookups follow the page limit");
});
test("approval atomically extends Booking and Handover, preserves receipts and notifies once", async () => {
  const response = await editor("PATCH", `${route}/${rows[0]._id}/status`, { status: "approved", processedBy: foreignOwner._id, company: foreignOwner._id });
  assert.equal(response.status, 200, response.json.message); assert.equal(response.json.data.status, "approved");
  assert.equal(response.json.data.processedBy.id, String(staffOwner._id)); assert.ok(response.json.data.processedAt);
  const savedBooking = await Booking.findById(booking).lean(), rental = await Handover.findById(handover).lean();
  assert.equal(savedBooking.toDate.toISOString(), "2026-12-03T00:00:00.000Z"); assert.equal(savedBooking.dropTime, "08:00 AM"); assert.equal(savedBooking.totalDays, 2);
  assert.equal(savedBooking.payment.vehicleRent, 1200); assert.equal(savedBooking.company.toString(), String(owner._id));
  assert.equal(rental.trip.dropDateTime.toISOString(), "2026-12-03T02:30:00.000Z"); assert.equal(rental.trip.numberOfDays, 2);
  assert.equal(rental.payment.billSummary.totalAmount, 1200); assert.equal(rental.payment.billSummary.balanceAmount, 900);
  assert.equal(rental.payment.amountReceivedNow, 200); assert.equal(rental.payment.bookingAmountPaid, 100);
  assert.equal(rental.extensionBills.length, 1); assert.equal(rental.extensionBills[0].extensionAmount, 600); assert.equal(rental.extensionBills[0].billType, "extension"); assert.equal(rental.notes, "Preserve original notes");
  assert.equal(await PaymentHistory.countDocuments({}), 0); assert.equal(response.json.data.approval.additionalAmount, 600);
  const writes = commands.filter(event => ["insert", "update", "findAndModify"].includes(event.commandName));
  assert.ok(writes.length >= 4); assert.ok(writes.every(event => event.command.autocommit === false));
  assert.equal(new Set(writes.map(event => JSON.stringify(event.command.lsid))).size, 1);
  assert.equal(new Set(writes.map(event => String(event.command.txnNumber))).size, 1);
  assert.equal(ctx.watiCalls.length, 1); assert.equal(ctx.watiCalls[0].payload.payload.type, "extension_update");
  assert.equal((await editor("PATCH", `${route}/${rows[0]._id}/status`, { status: "approved" })).status, 409);
  assert.equal(ctx.watiCalls.length, 1);
});
test("rejection requires a bounded reason and stores it without changing customer reason", async () => {
  for (const body of [{ status: "rejected" }, { status: "rejected", rejectReason: "  " }, { status: "rejected", rejectReason: "x".repeat(1001) }, { status: "accepted" }, { status: { $ne: "pending" } }]) assert.equal((await editor("PATCH", `${route}/${rows[0]._id}/status`, body)).status, 400);
  const result = await editor("PATCH", `${route}/${rows[0]._id}/status`, { status: "rejected", rejectReason: "  Vehicle reserved for another trip.  " });
  assert.equal(result.status, 200); assert.equal(result.json.data.rejectReason, "Vehicle reserved for another trip."); assert.equal(result.json.data.reason, rows[0].reason);
  assert.equal((await editor("PATCH", `${route}/${rows[1]._id}/status`, { status: "rejected", rejectReason: "Changed mind" })).status, 409);
});
test("competing approve and reject produce one committed decision and one notification", async () => {
  const responses = await Promise.all([editor("PATCH", `${route}/${rows[0]._id}/status`, { status: "approved" }), editor("PATCH", `${route}/${rows[0]._id}/status`, { status: "rejected", rejectReason: "Already reserved" })]);
  assert.deepEqual(responses.map(v => v.status).sort(), [200, 409]);
  assert.equal(ctx.watiCalls.length, 1);
  assert.equal(await Requests.countDocuments({ _id: rows[0]._id, status: { $in: ["approved", "rejected"] } }), 1);
});

const approve = () => editor("PATCH", `${route}/${rows[0]._id}/status`, { status: "approved" });
const related = () => Promise.all([Booking.find({}).sort({ _id: 1 }).lean(), Handover.find({}).sort({ _id: 1 }).lean(), Vehicle.find({}).sort({ _id: 1 }).lean(), PaymentHistory.find({}).lean()]);

test("booking-only approval reuses booking duration and fare preservation without collecting money", async () => {
  await Handover.deleteOne({ _id: handover });
  await Booking.collection.updateOne({ _id: booking }, { $unset: { handover: "" }, $set: { status: "confirmed", flexibleTime: false, "payment.discountAmount": 50, quotationAmount: 600, bookingAmount: 100 } });
  await Requests.collection.updateOne({ _id: rows[0]._id }, { $unset: { handoverId: "" }, $set: { requestedDropTime: "11:00 PM", additionalAmount: 700 } });
  const response = await approve(); assert.equal(response.status, 200, response.json.message);
  const saved = await Booking.findById(booking).lean();
  assert.equal(saved.dropTime, "11:00 PM"); assert.equal(saved.toDate.toISOString(), "2026-12-03T00:00:00.000Z");
  assert.equal(saved.totalDays, 3, "booking cut-off rules remain distinct from elapsed rental duration");
  assert.equal(saved.payment.vehicleRent, 1300); assert.equal(saved.payment.totalAmount, 1300); assert.equal(saved.quotationAmount, 1300);
  assert.equal(saved.payment.discountAmount, 50); assert.equal(saved.payment.securityDeposit, 50); assert.equal(saved.payment.bookingAmountPaid, 100); assert.equal(saved.payment.totalCollected, 150);
  assert.equal(saved.payment.balanceAmount, 1150); assert.equal(await Handover.countDocuments({ _id: handover }), 0); assert.equal(await PaymentHistory.countDocuments({}), 0);
  assert.equal(response.json.data.approval.newDays, 3); assert.equal(ctx.watiCalls.length, 1);
});

test("legacy newToDate and legitimate zero charge extend once without repricing or fake payments", async () => {
  await Requests.collection.updateOne({ _id: rows[0]._id }, { $unset: { requestedDropDate: "", requestedDropTime: "" }, $set: { newToDate: new Date("2026-12-03T02:30:00Z"), additionalAmount: 0 } });
  const response = await approve(); assert.equal(response.status, 200, response.json.message);
  const rental = await Handover.findById(handover).lean();
  assert.equal(rental.trip.dropDateTime.toISOString(), "2026-12-03T02:30:00.000Z"); assert.equal(rental.payment.totalAmount, 600); assert.equal(rental.extensionBills[0].extensionAmount, 0);
  assert.equal(await PaymentHistory.countDocuments({}), 0);
  assert.equal((await approve()).status, 409); assert.equal((await Handover.findById(handover).lean()).extensionBills.length, 1);
});
test("customer date-picker midnight and requested wall time use the same IST day shown in the dialog", async () => {
  await Requests.collection.updateOne({ _id: rows[0]._id }, { $set: { requestedDropDate: new Date("2026-12-02T18:30:00Z"), requestedDropTime: "12:30 AM" } });
  const response = await approve(); assert.equal(response.status, 200, response.json.message);
  assert.equal((await Handover.findById(handover).lean()).trip.dropDateTime.toISOString(), "2026-12-02T19:00:00.000Z");
  const saved = await Booking.findById(booking).lean(); assert.equal(saved.toDate.toISOString(), "2026-12-03T00:00:00.000Z"); assert.equal(saved.dropTime, "12:30 AM");
});

test("missing, earlier, unchanged and malformed requested dates or charges never approve", async () => {
  const before = await related();
  for (const patch of [
    { $unset: { requestedDropDate: "" } },
    { $set: { requestedDropDate: new Date("2026-12-02T02:30:00Z") } },
    { $set: { requestedDropDate: new Date("2026-12-01T02:30:00Z") } },
    { $set: { requestedDropTime: "not-a-time" } },
    { $unset: { additionalAmount: "" } },
    { $set: { additionalAmount: -1 } },
    { $set: { additionalAmount: 1.005 } },
  ]) {
    await Requests.collection.replaceOne({ _id: rows[0]._id }, rows[0]);
    await Requests.collection.updateOne({ _id: rows[0]._id }, patch);
    const response = await approve(); assert.ok([400, 409].includes(response.status), JSON.stringify(patch));
    assert.equal((await Requests.findById(rows[0]._id).lean()).status, "pending"); assert.deepEqual(await related(), before);
  }
  assert.equal(ctx.watiCalls.length, 0);
});

test("draft, cancelled, returned and deleted related records cannot be extended", async () => {
  const original = await Handover.findById(handover).lean();
  for (const patch of [{ bookingStatus: "draft" }, { bookingStatus: "cancelled" }, { handoverStatus: "returned" }, { handoverStatus: "cancelled" }, { isDeleted: true }, { "returnDetails.returnedAt": new Date() }]) {
    await Handover.collection.replaceOne({ _id: handover }, original); await Handover.collection.updateOne({ _id: handover }, { $set: patch });
    assert.equal((await approve()).status, 409, JSON.stringify(patch));
    assert.equal((await Requests.findById(rows[0]._id).lean()).status, "pending");
  }
  await Handover.collection.replaceOne({ _id: handover }, original);
  await Return.collection.insertOne({ handover, company: foreignOwner._id });
  assert.equal((await approve()).status, 409, "a verified return blocks approval even when another employee owns the return");
  await Return.deleteMany({});
  const originalBooking = await Booking.findById(booking).lean();
  for (const status of ["draft", "cancelled", "completed", "returned"]) {
    await Booking.collection.updateOne({ _id: booking }, { $set: { status } }); assert.equal((await approve()).status, 409);
  }
  await Booking.collection.replaceOne({ _id: booking }, originalBooking);
  await Booking.collection.updateOne({ _id: booking }, { $set: { isDeleted: true } }); assert.equal((await approve()).status, 404);
  assert.equal(ctx.watiCalls.length, 0);
});

test("same-vehicle booking conflicts block approval regardless of staff/company owner", async () => {
  const conflict = new ctx.mongoose.Types.ObjectId();
  for (const company of [owner._id, staffOwner._id, foreignOwner._id]) {
    await Booking.collection.replaceOne({ _id: conflict }, { _id: conflict, company, vehicleId: vehicle, isDeleted: false, status: "confirmed", fromDate: new Date("2026-12-02T00:00:00Z"), toDate: new Date("2026-12-04T00:00:00Z"), pickupTime: "12:00 PM", dropTime: "08:00 AM" }, { upsert: true });
    const before = await related(); const response = await approve(); assert.equal(response.status, 409, response.json.message);
    assert.match(response.json.message, /another booking/); assert.deepEqual(await related(), before);
  }
  assert.equal((await Requests.findById(rows[0]._id).lean()).status, "pending"); assert.equal(ctx.watiCalls.length, 0);
});

test("maintenance and deactivation restrictions use the existing availability rules", async () => {
  await Vehicle.collection.updateOne({ _id: vehicle }, { $set: { "maintenance.required": true } });
  assert.equal((await approve()).status, 409);
  await Vehicle.collection.updateOne({ _id: vehicle }, { $unset: { maintenance: "" } });
  await Maintenance.collection.insertOne({ vehicle, isDeleted: false, status: "In Progress", startDate: new Date("2026-12-02T03:00:00Z"), endDate: new Date("2026-12-04T03:00:00Z") });
  assert.equal((await approve()).status, 409);
  await Maintenance.deleteMany({});
  await Vehicle.collection.updateOne({ _id: vehicle }, { $set: { deactivation: { date: new Date("2026-12-02T00:00:00Z"), isDeactivated: true } } });
  const deactivated = await approve(); assert.equal(deactivated.status, 409, deactivated.json.message);
  assert.equal((await Requests.findById(rows[0]._id).lean()).status, "pending"); assert.equal(ctx.watiCalls.length, 0);
});

test("cross-business handover and vehicle references cannot be approved by staff or a global administrator", async () => {
  await Handover.collection.updateOne({ _id: handover }, { $set: { company: foreignOwner._id } });
  assert.equal((await approve()).status, 409);
  assert.equal((await admin("PATCH", `${route}/${rows[0]._id}/status`, { status: "approved" })).status, 409);
  await Handover.collection.updateOne({ _id: handover }, { $set: { company: staffOwner._id } });
  await Vehicle.collection.updateOne({ _id: vehicle }, { $set: { company: foreignOwner._id } });
  assert.equal((await approve()).status, 409);
  assert.equal((await admin("PATCH", `${route}/${rows[0]._id}/status`, { status: "approved" })).status, 409);
  assert.equal(ctx.watiCalls.length, 0);
});

test("verified historical Booking back-reference synchronizes a Handover without bookingId", async () => {
  await Handover.collection.updateOne({ _id: handover }, { $unset: { bookingId: "" } });
  const response = await approve(); assert.equal(response.status, 200, response.json.message);
  assert.equal((await Booking.findById(booking).lean()).totalDays, 2); assert.equal((await Handover.findById(handover).lean()).trip.numberOfDays, 2);
});

test("a failed decision write rolls back Booking, rental bill, history and vehicle lock", async () => {
  const before = await related(), original = Requests.findOneAndUpdate;
  Requests.findOneAndUpdate = () => ({ lean: async () => null });
  try { assert.equal((await approve()).status, 409); } finally { Requests.findOneAndUpdate = original; }
  assert.deepEqual(await related(), before); assert.equal((await Requests.findById(rows[0]._id).lean()).status, "pending"); assert.equal(ctx.watiCalls.length, 0);
});

test("two approvals and later retries add one extension charge and one notification", async () => {
  const responses = await Promise.all([approve(), approve()]); assert.deepEqual(responses.map(v => v.status).sort(), [200, 409]);
  const rental = await Handover.findById(handover).lean(); assert.equal(rental.extensionBills.length, 1); assert.equal(rental.payment.totalFare, 1200);
  assert.equal(ctx.watiCalls.length, 1); assert.equal((await approve()).status, 409); assert.equal(ctx.watiCalls.length, 1);
});

test("automatic approval fails closed when transactions are unavailable", async () => {
  const original = ctx.mongoose.connection.db.admin, before = await related();
  ctx.mongoose.connection.db.admin = () => ({ command: async () => ({ maxWireVersion: 21, logicalSessionTimeoutMinutes: 30 }) });
  try { const response = await approve(); assert.equal(response.status, 503); assert.match(response.json.message, /transactions/); }
  finally { ctx.mongoose.connection.db.admin = original; }
  assert.deepEqual(await related(), before); assert.equal((await Requests.findById(rows[0]._id).lean()).status, "pending"); assert.equal(ctx.watiCalls.length, 0);
});

test("successful approval refreshes both Color Sheet feeds and publishes only post-commit topics", async () => {
  const realtime = await import("../src/realtime/changeFeed.js"), { io } = await import("socket.io-client");
  realtime.startRealtime(ctx.server);
  const readyDeadline = Date.now() + 10000;
  while (!realtime.isChangeStreamActive() && Date.now() < readyDeadline) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(realtime.isChangeStreamActive(), true);
  await new Promise(resolve => setTimeout(resolve, 500));
  const socket = io(ctx.base.replace("/api/v1", ""), { transports: ["websocket"], auth: { token: adminToken }, reconnection: false });
  let eventTimer;
  try {
    await new Promise((resolve, reject) => { socket.once("realtime:ready", resolve); socket.once("connect_error", reject); });
    const event = new Promise((resolve, reject) => { eventTimer = setTimeout(() => reject(new Error("Extension event timeout")), 10000); socket.on("dashboard:changed", payload => { if (payload.topics.includes("extensions") && payload.topics.includes("bookings")) { clearTimeout(eventTimer); resolve(payload); } }); });
    const response = await approve(); assert.equal(response.status, 200, response.json.message);
    const payload = await event; assert.ok(payload.topics.includes("handovers")); assert.ok(!JSON.stringify(payload).includes("Historical customer"));
    for (const url of ["/dashboard/bookings/import", "/dashboard/bookings/timeline?scope=range&from=2026-12-01T00:00:00Z&to=2026-12-05T00:00:00Z"]) {
      const sheet = await admin("GET", url); assert.equal(sheet.status, 200);
      const row = sheet.json.bookings.find(row => String(row._id) === String(booking)); assert.ok(row, url);
      assert.equal(row.returnDateTime, "2026-12-03T02:30:00.000Z"); assert.equal(row.toDate, "2026-12-03T00:00:00.000Z"); assert.equal(row.dropTime, "08:00 AM");
    }
  } finally { clearTimeout(eventTimer); socket.close(); await realtime.stopRealtime(); }
});
