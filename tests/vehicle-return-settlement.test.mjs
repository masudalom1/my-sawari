import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin, jpegBlob } from "./helpers/harness.mjs";

let ctx, api, Handover, Vehicle, PaymentHistory, owner;
before(async () => {
  ctx = await startTestApp();
  const session = await createUserAndLogin(ctx.base);
  owner = session.user.id;
  api = client(ctx.base, session.token);
  Handover = (await import("../src/models/handover.model.js")).default;
  Vehicle = (await import("../src/models/vehicle.model.js")).default;
  PaymentHistory = (await import("../src/models/paymentHistory.model.js")).default;
}, { timeout: 120000 });
after(async () => ctx?.stop());

for (const [index, scenario] of [
  { name: "partial collection with all return charges", charges: [100, 50, 25, 125], collected: 600, refund: 0, total: 1300, held: 1100, balance: 200 },
  { name: "full collection without return charges", charges: [0, 0, 0, 0], collected: 500, refund: 0, total: 1000, held: 1000, balance: 0 },
  { name: "no collection", charges: [0, 0, 0, 0], collected: 0, refund: 0, total: 1000, held: 500, balance: 500 },
  { name: "collection after an existing refund", charges: [0, 0, 0, 0], collected: 600, refund: 100, total: 1000, held: 1000, balance: 0 },
].entries()) {
  test(`return settlement survives the save hook: ${scenario.name}`, async () => {
    const vehicle = await api("POST", "/vehicles/create", { vehicleName: "Return fixture", vehicleNumber: `KA01TEST${index}`,
      manufacturer: "Maruti", fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5 });
    assert.equal(vehicle.status, 201, vehicle.json.message);
    const vehicleId = vehicle.json.data._id;
    await Vehicle.updateOne({ _id: vehicleId }, { $set: { status: "rent" } });
    const handover = await Handover.create({ company: owner, createdBy: owner, bookingId: new ctx.mongoose.Types.ObjectId(),
      customer: { fullName: "Return fixture", mobileNumber: "9876543210", destination: "Test destination" },
      identity: { aadhaarNumber: "123456789012", drivingLicenseNumber: "TEST12345678" },
      vehicle: { vehicleId, vehicleName: "Return fixture", vehicleNumber: `KA01TEST${index}`, handoverKm: 100 },
      trip: { pickupDateTime: new Date(Date.now() - 86400000), dropDateTime: new Date(), numberOfDays: 1 },
      payment: { totalFare: 1000, totalAmount: 1000, bookingAmountPaid: 200, amountReceivedNow: 300, refundedAmount: scenario.refund,
        billSummary: { totalFare: 1000, totalAmount: 1000, bookingAmountPaid: 200, amountReceivedNow: 300, extraCharges: 0 } } });
    const form = new FormData();
    for (const [key, value] of Object.entries({ fuelLevel: 6, kilometersAtReturn: 150, amountCollected: scenario.collected,
      paymentMode: "Cash", balanceReason: "Fixture remaining balance", lateReturnFine: scenario.charges[0],
      extraKmFine: scenario.charges[1], fuelUsageAmount: scenario.charges[2], repairEstimate: scenario.charges[3] })) form.append(key, String(value));
    for (const side of ["vehicleFront", "vehicleRear", "vehicleLeft", "vehicleRight"]) form.append(side, jpegBlob(), `${side}.jpg`);
    const response = await api("POST", `/vehicle-return/receive/${handover._id}`, form);
    assert.equal(response.status, 201, response.json.message);
    assert.equal(response.json.data.settlementDetails.finalBalance, scenario.balance);
    const check = row => {
      assert.equal(row.payment.totalAmount, scenario.total);
      assert.equal(row.payment.amountReceivedNow, 300 + scenario.collected);
      assert.equal(row.payment.refundedAmount, scenario.refund);
      assert.equal(row.payment.balanceAmount, scenario.balance);
      assert.equal(row.payment.billSummary.totalFare, 1000, "original bill fields are retained");
      assert.equal(row.payment.billSummary.totalAmount, scenario.total);
      assert.equal(row.payment.billSummary.totalCollected, scenario.held);
      assert.equal(row.payment.billSummary.balanceAmount, scenario.balance);
      assert.equal(row.payment.paymentStatus, scenario.balance ? "partial" : "paid");
    };
    const saved = await Handover.findById(handover._id);
    check(saved);
    saved.notes = "Later ordinary edit";
    await saved.save();
    check(await Handover.findById(handover._id).lean());
    const receipts = await PaymentHistory.find({ handoverId: handover._id, type: "receive" }).lean();
    assert.equal(receipts.length, scenario.collected ? 1 : 0);
    if (receipts.length) assert.equal(receipts[0].amount, scenario.collected);
    assert.equal((await api("POST", `/vehicle-return/receive/${handover._id}`, form)).status, 400);
    assert.equal(await PaymentHistory.countDocuments({ handoverId: handover._id, type: "receive" }), receipts.length);
  });
}
