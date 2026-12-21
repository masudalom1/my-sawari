import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyVehicleOwnerIndexes } from "../scripts/migrate-vehicle-owner-indexes.mjs";
import { currentIndiaDate } from "../src/utils/indiaDateRange.js";

test("vehicle payment history retains original settlements, audits and receipts across pagination and repeat reads", async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  const { default: Owner } = await import("../src/models/vehicleOwner.model.js");
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");
  const { default: RolePermission } = await import("../src/models/rolePermission.model.js");
  const { appendOwnerPayment } = await import("../src/services/vehicleOwnerPayment.service.js");
  const { default: axios } = await import("axios");
  await applyVehicleOwnerIndexes(ctx.mongoose.connection.db);
  const actor = await createUserAndLogin(ctx.base), reader = await createUserAndLogin(ctx.base, { role: "FLEET_MANAGER" });
  await RolePermission.create({ businessName: "Test Rentals", role: "FLEET_MANAGER", permissions: { "page.vehicleOwners.view": true }, updatedBy: actor.user.id });
  const outsider = await createUserAndLogin(ctx.base, { businessName: "Other Payment History Business", role: "OPERATIONS" });
  await RolePermission.create({ businessName: "Other Payment History Business", role: "OPERATIONS", permissions: { "page.vehicleOwners.view": true }, updatedBy: actor.user.id });
  const read = client(ctx.base, reader.token), today = currentIndiaDate(), [year, month] = today.split("-").map(Number);
  const vehicle = async number => Vehicle.create({ company: actor.user.id, createdBy: actor.user.id, vehicleName: "Original Payment Car", vehicleNumber: number,
    manufacturer: "Maruti", category: "car", vehicleType: "Hatchback", fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5,
    createdAt: new Date(`${year - 1}-01-01T00:00:00+05:30`) });
  const car = await vehicle("AS01PH1001"), other = await vehicle("AS01PH1002");
  const fields = patch => ({ vehicleId: car._id, ownerName: "Original Payment Owner", ownerContactNumber: "9876543210", rate: 10000, carRent: 10000,
    actualAmountPaid: 0, createdBy: actor.user.id, updatedBy: actor.user.id, ...patch });
  const old = await Owner.create(fields({ year: year - 1, month: 12, actualAmountPaid: 50 }));
  const opening = await Owner.create(fields({ year: year - 1, month: 11, ownerProfileId: old._id, actualAmountPaid: 7.77 }));
  const current = await Owner.create(fields({ year, month, ownerName: "Current Vehicle Owner" }));
  const unrelated = await Owner.create(fields({ vehicleId: other._id, year, month, ownerProfileId: old._id }));
  const recorder = { _id: actor.user.id, fullName: "Original Payment Recorder" };
  const receipt = { url: "https://res.cloudinary.com/test-cloud/image/upload/v1/owner-payment/original.jpg", publicId: "owner-payment/original" };
  const append = (row, patch = {}) => appendOwnerPayment(row, recorder, { beforePaid: row.actualAmountPaid, amountPaise: 1001, kind: "PAYMENT",
    clientRequestId: randomUUID(), requestVersion: row.__v, confirmOverpayment: false, method: "bank_transfer", paymentDate: `${year - 1}-12-15`,
    transactionReference: `ORIGINAL-${randomUUID()}`, remarks: "Original historical payment", ...patch });
  const originalIds = [];
  for (let index = 0; index < 21; index++) originalIds.push(String(append(old, index === 0 ? { receipt } : {})._id));
  appendOwnerPayment(old, recorder, { beforePaid: old.actualAmountPaid, amountPaise: -1, kind: "TOTAL_CORRECTION", remarks: "Audited one-paise correction" });
  await old.save(); old.finalizedAt = new Date(); await old.save();
  append(current, { amountPaise: 2002, paymentDate: today, method: "upi", remarks: "New owner payment" }); await current.save();
  append(unrelated, { paymentDate: today, remarks: "Other vehicle must not appear" }); await unrelated.save();
  await Vehicle.updateOne({ _id: car._id }, { $set: { vehicleName: "Renamed Current Vehicle" } });
  const url = (page = 1, anchor = current._id) => `/vehicle-owners/${anchor}/financial-history?view=vehicle&vehicleId=${car._id}&tab=payments&page=${page}`;
  const beforeOwners = await Owner.collection.find({}).sort({ _id: 1 }).toArray(), beforeVehicles = await Vehicle.collection.find({}).sort({ _id: 1 }).toArray();
  let records;

  await t.test("all pages show only this vehicle's saved transactions and distinguish unitemized opening balances", async () => {
    const first = await read("GET", url()), second = await read("GET", url(2));
    assert.equal(first.status, 200, JSON.stringify(first.json)); assert.equal(second.status, 200, JSON.stringify(second.json));
    const a = first.json.data, b = second.json.data; records = [...a.records, ...b.records];
    assert.equal(a.pagination.total, 23); assert.equal(a.records.length, 20); assert.equal(a.pagination.hasMore, true);
    assert.equal(b.records.length, 3); assert.equal(b.pagination.hasMore, false); assert.equal(new Set(records.map(entry => entry._id)).size, 23);
    assert.equal(a.summary.openingPaidAmount, 57.77); assert.equal(a.summary.totalRentPaid, 287.99);
    assert.deepEqual(a.summary, b.summary); assert.equal(a.summary.vehicleName, "Renamed Current Vehicle");
    assert.equal(records.filter(entry => entry.settlementId === String(old._id)).length, 22);
    assert.equal(records.filter(entry => entry.settlementId === String(current._id)).length, 1);
    assert.ok(records.every(entry => entry.vehicleId === String(car._id)));
    assert.ok(!records.some(entry => entry.settlementId === String(opening._id)));
    const original = records.find(entry => entry._id === originalIds[0]);
    assert.equal(original.ownerName, "Original Payment Owner"); assert.equal(original.ownerProfileId, String(old._id));
    assert.equal(original.vehicleName, "Original Payment Car"); assert.equal(original.registrationNumber, "AS01PH1001");
    assert.equal(original.month, 12); assert.equal(original.year, year - 1); assert.equal(original.method, "bank_transfer"); assert.equal(original.amount, 10.01);
    assert.equal(original.recordedBy, actor.user.id); assert.equal(original.recordedByName, recorder.fullName);
    assert.equal(original.totalPaidBefore, 50); assert.equal(original.totalPaidAfter, 60.01);
    const correction = records.find(entry => entry.kind === "TOTAL_CORRECTION");
    assert.equal(correction.amount, -0.01); assert.equal(correction.paymentDate, null); assert.equal(correction.method, null);
    assert.doesNotMatch(JSON.stringify(records), /Other vehicle must not appear|res\.cloudinary|publicId|clientRequestId|requestVersion/);
    for (let index = 1; index < records.length; index++) assert.ok(new Date(records[index - 1].recordedAt) >= new Date(records[index].recordedAt));
  });

  await t.test("receipts use the original parent settlement and existing view authorization", async () => {
    const original = records.find(entry => entry._id === originalIds[0]);
    assert.equal(original.receipt.url, `/vehicle-owners/${old._id}/payments/${original._id}/receipt`);
    const previous = axios.get; t.after(() => { axios.get = previous; });
    axios.get = async url => { assert.equal(url, receipt.url); return { headers: { "content-type": "image/jpeg" }, data: Buffer.from([255, 216, 255, 224]) }; };
    const response = await read("GET", original.receipt.url); assert.equal(response.status, 200); assert.match(response.headers.get("content-type"), /image\/jpeg/);
    assert.equal((await read("GET", original.receipt.url.replace(String(old._id), String(current._id)))).status, 404);
    assert.equal((await client(ctx.base)("GET", original.receipt.url)).status, 401);
    assert.equal((await client(ctx.base, outsider.token)("GET", original.receipt.url)).status, 404);
  });

  await t.test("reopening, refreshing and changing the authorized anchor never append or relocate payments", async () => {
    for (let index = 0; index < 3; index++) {
      const response = await read("GET", url(1, index % 2 ? old._id : current._id)); assert.equal(response.status, 200);
      assert.deepEqual(response.json.data.records, records.slice(0, 20));
    }
    assert.equal((await client(ctx.base)("GET", url())).status, 401);
    assert.equal((await client(ctx.base, outsider.token)("GET", url())).status, 404);
    assert.equal((await read("GET", url().replace(`vehicleId=${car._id}`, `vehicleId=${other._id}`))).status, 409);
    assert.deepEqual(await Owner.collection.find({}).sort({ _id: 1 }).toArray(), beforeOwners);
    assert.deepEqual(await Vehicle.collection.find({}).sort({ _id: 1 }).toArray(), beforeVehicles);
  });
});
