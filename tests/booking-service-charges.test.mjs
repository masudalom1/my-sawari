import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";

test("booking service charge edits persist, adjust the recorded fare once and preserve receipts and tasks", async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  const { default: Booking } = await import("../src/models/booking.model.js");
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");
  const { default: PaymentHistory } = await import("../src/models/paymentHistory.model.js");
  const { default: ServiceTask } = await import("../src/models/ServiceTask.js");
  const owner = await createUserAndLogin(ctx.base), api = client(ctx.base, owner.token);
  const company = new mongoose.Types.ObjectId(owner.user.id), vehicle = new mongoose.Types.ObjectId();
  await Vehicle.collection.insertOne({ _id: vehicle, company, vehicleName: "Service car", vehicleNumber: "AS01AB1234", pricePerDay: 9000, isDeleted: false });
  const booking = await Booking.create({ company, createdBy: company, customerName: "Service fixture", mobileNumber: "9876500111",
    vehicleId: vehicle, vehicleName: "Service car", vehicleNumber: "AS01AB1234", fromDate: "2026-11-01", toDate: "2026-11-02",
    pickupTime: "08:00 AM", dropTime: "08:00 AM", pickupDropRequired: true, serviceType: "pickup_drop",
    pickup: { location: "Airport", charge: 100 }, drop: { location: "Hotel", charge: 200 },
    payment: { vehicleRent: 1200, pickupCharge: 100, dropCharge: 200, fastagAmount: 50, totalAmount: 5000,
      bookingAmountPaid: 500, discountAmount: 100, securityDeposit: 300, paymentMethod: "gpay" } });
  await Booking.collection.updateOne({ _id: booking._id }, { $set: { "payment.totalCollected": 1200, quotationAmount: 5000 } });
  const receipt = await PaymentHistory.create({ company, bookingId: booking._id, createdBy: company, type: "booking", amount: 500,
    paymentMethod: "gpay", isCollected: true, collectedAmount: 500, transactionId: "5931",
    collectionHistory: [{ channel: "gpay", amount: 500, collectedBy: company }] });
  const receiptBefore = await PaymentHistory.collection.findOne({ _id: receipt._id });
  const raw = () => Booking.collection.findOne({ _id: booking._id });
  const original = await raw(), count = await PaymentHistory.countDocuments();
  const tasks = await ServiceTask.collection.find({ booking: booking._id }).sort({ _id: 1 }).toArray();
  assert.equal(tasks.length, 2);
  const path = `/leads/booking-update/${booking._id}`;
  assert.equal((await client(ctx.base)("PUT", path, { pickup: { charge: 150 } })).status, 401);
  for (const leg of ["pickup", "drop"]) for (const charge of [-1, "Infinity", null, {}, []]) {
    const before = await raw();
    assert.equal((await api("PUT", path, { [leg]: { charge } })).status, 400);
    assert.deepEqual(await raw(), before);
  }
  const cases = [
    [{ pickup: { charge: 150.25 }, drop: { charge: 225.75 } }, 150.25, 225.75, 5076],
    [{ pickup: { charge: 0 }, drop: { charge: 0 } }, 0, 0, 4700],
    [{ serviceType: "pickup", pickup: { charge: 75 } }, 75, 0, 4775],
    [{ serviceType: "drop", drop: { charge: 60 } }, 0, 60, 4760],
    [{ pickupDropRequired: false }, 0, 0, 4700],
  ];
  for (const [body, pickup, drop, total] of cases) {
    const response = await api("PUT", path, body);
    assert.equal(response.status, 200, response.json.message);
    const saved = await raw();
    assert.equal(saved.pickup.charge, pickup); assert.equal(saved.drop.charge, drop);
    assert.equal(saved.payment.pickupCharge, pickup); assert.equal(saved.payment.dropCharge, drop);
    assert.equal(saved.payment.totalAmount, total); assert.equal(saved.quotationAmount, total);
    assert.equal(saved.payment.balanceAmount, total - 600);
    for (const key of ["vehicleRent", "fastagAmount", "bookingAmountPaid", "discountAmount", "securityDeposit", "totalCollected", "paymentMethod", "paymentBreakdown"])
      assert.deepEqual(saved.payment[key], original.payment[key], key);
    const reloaded = await api("GET", `/bookings/${booking._id}`);
    assert.equal(reloaded.status, 200); assert.equal(reloaded.json.booking.pickup.charge, pickup);
    assert.equal(reloaded.json.booking.drop.charge, drop); assert.equal(reloaded.json.booking.payment.totalAmount, total);
    assert.equal(response.json.booking.payment.balanceAmount, reloaded.json.booking.payment.balanceAmount);
    assert.equal((await api("PUT", path, body)).status, 200);
    assert.deepEqual((await raw()).payment, saved.payment, "Repeating an edit does not add charges twice");
    assert.deepEqual(await PaymentHistory.collection.findOne({ _id: receipt._id }), receiptBefore);
    assert.equal(await PaymentHistory.countDocuments(), count);
    assert.deepEqual(await ServiceTask.collection.find({ booking: booking._id }).sort({ _id: 1 }).toArray(), tasks,
      "Existing task snapshots and driver lifecycle are retained; edits do not duplicate tasks");
  }
});
