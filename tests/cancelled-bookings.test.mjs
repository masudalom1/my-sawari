import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";

test("canceled booking reads enforce scope, preserve history, paginate and join only related financial records", async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  const { default: Booking } = await import("../src/models/booking.model.js");
  const { default: Refund } = await import("../src/models/refundRequest.model.js");
  const { default: Payment } = await import("../src/models/paymentHistory.model.js");
  const { default: RolePermission } = await import("../src/models/rolePermission.model.js");
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");
  const id = () => new ctx.mongoose.Types.ObjectId();
  const owner = await createUserAndLogin(ctx.base, { businessName: "Canceled Test Rentals" });
  const reader = await createUserAndLogin(ctx.base, { role: "FLEET_MANAGER", businessName: "Canceled Test Rentals" });
  const outsider = await createUserAndLogin(ctx.base, { businessName: "Foreign Rentals" });
  const denied = await createUserAndLogin(ctx.base, { role: "BOOKING_EXECUTIVE", businessName: "Canceled Test Rentals" });
  await RolePermission.create({ businessName: "Canceled Test Rentals", role: "FLEET_MANAGER", permissions: { "page.bookings.view": true }, updatedBy: owner.user.id });
  const company = new ctx.mongoose.Types.ObjectId(owner.user.id), foreignCompany = new ctx.mongoose.Types.ObjectId(outsider.user.id);
  const make = (code, extra = {}) => ({ _id: id(), company, status: "cancelled", isDeleted: false, bookingCode: code,
    customerName: "Canceled Customer", mobileNumber: "9000000001", vehicleName: "Test Hatchback", vehicleNumber: "AS01TEST1", bookingSource: "dashboard",
    cancellationReason: "Changed travel plans", cancelledAt: new Date("2026-12-09T18:30:00Z"), cancelledBy: new ctx.mongoose.Types.ObjectId(reader.user.id),
    createdAt: new Date("2026-12-08T04:00:00Z"), payment: { totalAmount: 900, bookingAmountPaid: 300, paymentMethod: "gpay" }, ...extra });
  const canceled = [make("DASHBOARD"), make("CUSTOMER", { bookingSource: "customer_app", cancelledAt: new Date("2026-12-09T18:29:59Z") }),
    make("OPERATION", { bookingSource: "operation_app" }), make("OTHER", { bookingSource: "other" }), make("WEBSITE", { bookingSource: "website" }),
    make("HISTORICAL", { bookingSource: undefined, payment: undefined, cancelledAt: undefined, cancelledBy: undefined, cancellationReason: undefined })];
  for (let index = 0; index < 22; index++) canceled.push(make(`OLD-${index}`, { bookingSource: "other", cancelledAt: new Date(`2010-01-${String(index + 1).padStart(2, "0")}T00:00:00Z`) }));
  const linkedVehicle = id();
  await Vehicle.collection.insertOne({ _id: linkedVehicle, vehicleName: "Linked Test Vehicle", vehicleNumber: "LINKED1234" });
  Object.assign(canceled[2], { vehicleId: linkedVehicle, vehicleName: undefined, vehicleNumber: undefined });
  canceled[6].cancelledBy = id();
  const active = make("ACTIVE", { status: "active" });
  const excluded = [active, ...["completed", "returned", "expired", "rejected", "no_show", "canceled"].map(status => make(status, { status })),
    make("DELETED", { isDeleted: true }), make("DELETED-AT", { deletedAt: new Date() }), make("FOREIGN", { company: foreignCompany, createdBy: new ctx.mongoose.Types.ObjectId(reader.user.id) }), make("NO-COMPANY", { company: null })];
  await Booking.collection.insertMany([...canceled, ...excluded]);
  await Refund.collection.insertMany([
    { _id: id(), company, bookingId: canceled[0]._id, status: "pending", amount: 100 },
    { _id: id(), company, bookingId: canceled[0]._id, status: "Approved", amount: 50 },
    { _id: id(), company, bookingId: canceled[1]._id, status: "refunded", amount: 1 },
    { _id: id(), company: foreignCompany, bookingId: canceled[0]._id, status: "refunded", amount: 999 },
    { _id: id(), company, bookingId: active._id, status: "pending", amount: 200 },
  ]);
  await Payment.collection.insertMany([
    ...[200, 100].map(amount => ({ _id: id(), bookingId: canceled[0]._id, company, type: "booking", amount, paymentMethod: "gpay" })),
    { _id: id(), bookingId: canceled[0]._id, company: null, type: "booking", amount: 20, paymentMethod: "razorpay" },
    { _id: id(), bookingId: canceled[0]._id, company: foreignCompany, type: "booking", amount: 999 },
    { _id: id(), bookingId: canceled[0]._id, company, type: "handover", amount: 777 },
    { _id: id(), bookingId: canceled[0]._id, company, type: "refund", amount: 50 },
  ]);
  const snapshots = async () => Promise.all([Booking.collection.find({}).sort({ _id: 1 }).toArray(), Refund.collection.find({}).sort({ _id: 1 }).toArray(), Payment.collection.find({}).sort({ _id: 1 }).toArray()]);
  const before = await snapshots();
  const api = client(ctx.base, reader.token);
  assert.equal(Booking.collection.collectionName, "bookings");
  assert.equal((await client(ctx.base)("GET", "/bookings/cancelled")).status, 401);
  assert.equal((await client(ctx.base, denied.token)("GET", "/bookings/cancelled")).status, 403);
  const all = await api("GET", "/bookings/cancelled?limit=100&company=" + foreignCompany + "&status=active");
  assert.equal(all.status, 200, all.json.message);
  assert.equal(all.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(all.json.summary, { total: 28, withRefund: 2, withoutRefund: 26 });
  assert.equal(all.json.data.length, 28);
  assert.ok(all.json.data.every(row => row.status === "cancelled" && !excluded.some(booking => String(booking._id) === row.id)));
  assert.ok(all.json.data.some(row => row.source === "website"), "all sources include supported historical source values");
  assert.equal(all.json.data.find(row => row.bookingCode === "OPERATION").vehicleName, "Linked Test Vehicle");
  assert.equal(all.json.data.find(row => row.bookingCode === "OLD-0").cancelledBy.name, null, "deleted staff names are never fabricated");
  const row = all.json.data.find(row => row.bookingCode === "DASHBOARD");
  assert.equal(row.paidAmount, 320); assert.equal(row.bookingTotal, 900); assert.equal(row.paidAmountSource, "payment_history");
  assert.equal(row.cancelledBy.name, reader.user.fullName);
  assert.deepEqual(row.refunds.map(refund => refund.status).sort(), ["approved", "pending"]);
  const legacy = all.json.data.find(row => row.bookingCode === "HISTORICAL");
  for (const key of ["cancelledAt", "cancelledBy", "reason", "source", "paidAmount", "bookingTotal"]) assert.equal(legacy[key], null, key);
  const first = await api("GET", "/bookings/cancelled?limit=10"), second = await api("GET", "/bookings/cancelled?limit=10&page=2");
  assert.equal(first.json.pagination.total, 28); assert.equal(first.json.pagination.totalPages, 3);
  assert.equal(first.json.data.length, 10); assert.equal(second.json.data.length, 10);
  assert.ok(first.json.data.every(row => !second.json.data.some(other => row.id === other.id)));
  const dated = await api("GET", "/bookings/cancelled?period=custom&from=2026-12-10&to=2026-12-10&limit=100");
  assert.equal(dated.status, 200, dated.json.message);
  assert.deepEqual(dated.json.data.map(row => row.bookingCode).sort(), ["DASHBOARD", "OPERATION", "OTHER", "WEBSITE"]);
  const source = await api("GET", "/bookings/cancelled?source=customer_app"); assert.equal(source.json.data[0].bookingCode, "CUSTOMER");
  const refund = await api("GET", "/bookings/cancelled?refund=pending"); assert.deepEqual(refund.json.data.map(row => row.id), [String(canceled[0]._id)]);
  assert.equal((await api("GET", "/bookings/cancelled?refund=none&limit=100")).json.pagination.total, 26);
  assert.equal((await api("GET", "/bookings/cancelled?q=HISTORICAL")).json.data[0].cancelledAt, null);
  assert.deepEqual((await api("GET", "/bookings/cancelled?q=Linked%20Test%20Vehicle")).json.data.map(row => row.bookingCode), ["OPERATION"]);
  assert.equal((await api("GET", "/bookings/cancelled?q=%5B")).json.pagination.total, 0, "search is literal rather than executable regex");
  for (const query of ["period=custom&from=2026-02-30&to=2026-03-01", "period=custom&from=2026-12-11&to=2026-12-10", "limit=1000", "source=invalid", "page=-1", "refund=%7B%22%24ne%22%3A%22pending%22%7D"]) {
    assert.equal((await api("GET", `/bookings/cancelled?${query}`)).status, 400, query);
  }
  assert.deepEqual(await snapshots(), before, "reads never change bookings, payments or refunds");
});
