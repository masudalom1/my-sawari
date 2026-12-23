import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import Vehicle from "../src/models/vehicle.model.js";
import VehicleOwner from "../src/models/vehicleOwner.model.js";
import { applyVehicleOwnerIndexes, inspectVehicleOwnerIndexes, runVehicleOwnerIndexMigration } from "../scripts/migrate-vehicle-owner-indexes.mjs";

let server, vehicle;
const actor = new mongoose.Types.ObjectId();
const previousKey = process.env.EXPENSE_ENC_KEY;
const fields = values => ({ vehicleId: vehicle._id, ownerName: "Test Owner", ownerContactNumber: "9876543210",
  month: 11, year: 2026, createdBy: actor, updatedBy: actor, ...values });

before(async () => {
  process.env.EXPENSE_ENC_KEY = "vehicle-owner-test-only-encryption-secret-12345";
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri("vehicle_owner_model_test"), { autoIndex: false, autoCreate: false });
  vehicle = await Vehicle.create({ company: actor, createdBy: actor, vehicleName: "Swift", displayName: "White Swift",
    vehicleNumber: "AS01AB1234", manufacturer: "Maruti", category: "car", vehicleType: "Hatchback",
    fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5, pricePerDay: 1000 });
});
after(async () => {
  await mongoose.disconnect(); await server?.stop();
  if (previousKey === undefined) delete process.env.EXPENSE_ENC_KEY; else process.env.EXPENSE_ENC_KEY = previousKey;
});

test("writes stay closed until the specific uniqueness migration is installed and verified", async () => {
  assert.equal(VehicleOwner.collection.name, "vehicleowners");
  assert.equal(VehicleOwner.schema.options.autoIndex, false); assert.equal(VehicleOwner.schema.options.autoCreate, false);
  await assert.rejects(VehicleOwner.create(fields()), /VehicleOwner unique index is missing/);
  assert.equal(await VehicleOwner.countDocuments(), 0);
  const installed = await applyVehicleOwnerIndexes(mongoose.connection.db);
  assert.equal(installed.ready, true); assert.equal(installed.created.length, 3);
  assert.deepEqual((await applyVehicleOwnerIndexes(mongoose.connection.db)).created, []);
});

test("authoritative vehicle snapshots, trusted calculations and encrypted masked bank data persist", async () => {
  const originalVehicle = await Vehicle.findById(vehicle._id).lean();
  const document = await VehicleOwner.create(fields({ company: new mongoose.Types.ObjectId(), vehicleName: "spoofed", registrationNumber: "spoofed",
    rate: 15000, carRent: 11000, newExpenseMade: 3050, actualAmountPaid: 7950,
    payable: -50, balance: 999999, maxRevenue: "forged", paymentStatus: "OVERPAID", accountNumber: "001234567890",
    accountHolderName: "Test Owner", ifscCode: "sbin0001234", alternateContactNumber: "" }));
  assert.equal(document.vehicleName, "White Swift"); assert.equal(document.registrationNumber, vehicle.vehicleNumber);
  assert.equal(String(document.company), String(actor)); assert.equal(document.rate, 15000); assert.equal(document.carRent, 11000);
  assert.equal(document.payable, 7950); assert.equal(document.balance, 0); assert.equal(document.paymentStatus, "PAID");
  assert.equal(document.maxRevenue, undefined); assert.equal(document.availableDays, 30);
  assert.equal(VehicleOwner.schema.path("maxRevenue"), undefined); assert.equal(VehicleOwner.schema.path("availableCarRevenue"), undefined);
  const stored = await VehicleOwner.collection.findOne({ _id: document._id });
  assert.equal(Object.hasOwn(stored, "maxRevenue"), false); assert.equal(Object.hasOwn(stored, "availableCarRevenue"), false);
  assert.equal(stored.accountNumber, undefined); assert.equal(stored.accountLast4, "7890");
  assert.ok(stored.accountNumberEnc); assert.equal(JSON.stringify(stored).includes("001234567890"), false);
  const selected = await VehicleOwner.findById(document._id);
  assert.equal(selected.accountNumberEnc, undefined); assert.equal(selected.toClient().accountNumber, "••••7890");
  const sensitive = await VehicleOwner.findById(document._id).select("+accountNumberEnc");
  assert.equal(sensitive.toClient({ revealAccount: true }).accountNumber, "001234567890");
  assert.equal(sensitive.toObject().accountNumber, "••••7890");
  assert.doesNotMatch(JSON.stringify(sensitive), /001234567890|accountNumberEnc|accountLast4/);
  assert.deepEqual(await Vehicle.findById(vehicle._id).lean(), originalVehicle, "owner writes never modify the vehicle");
});

test("existing legacy revenue data survives metadata saves without repricing finalized settlements", async () => {
  const record = await VehicleOwner.create(fields({ month: 9, rate: 15000, carRent: 12000, actualAmountPaid: 500, ratePerDay: 1000, finalizedAt: new Date() }));
  const original = await VehicleOwner.collection.findOne({ _id: record._id });
  await VehicleOwner.collection.updateOne({ _id: record._id }, { $set: { maxRevenue: 0, availableCarRevenue: null,
    legacySettlement: { maxRevenue: 99, savedPayable: 12000 } } });
  const loaded = await VehicleOwner.findById(record._id);
  assert.doesNotMatch(JSON.stringify(loaded.toClient()), /maxRevenue|availableCarRevenue/);
  loaded.remarks = "Metadata only"; await loaded.save();
  const saved = await VehicleOwner.collection.findOne({ _id: record._id });
  assert.equal(saved.maxRevenue, 0); assert.equal(saved.availableCarRevenue, null);
  assert.deepEqual(saved.legacySettlement, { maxRevenue: 99, savedPayable: 12000 });
  for (const field of ["rate", "carRent", "payable", "actualAmountPaid", "balance", "ratePerDay", "finalizedAt"]) assert.deepEqual(saved[field], original[field], field);
});

test("existing rows recalculate on edit while snapshots and historical links survive vehicle changes", async () => {
  const document = await VehicleOwner.findOne({ vehicleId: vehicle._id, month: 11 });
  document.actualAmountPaid = 8000;
  await document.save();
  assert.equal(document.extraPaymentMade, 50); assert.equal(document.paymentStatus, "OVERPAID");
  await Vehicle.updateOne({ _id: vehicle._id }, { $set: { displayName: "Renamed", isDeleted: true } });
  document.remarks = "Historical record";
  await document.save();
  assert.equal(document.vehicleName, "White Swift");
  await assert.rejects(VehicleOwner.create(fields({ month: 12 })), /Select an existing vehicle/);
  await Vehicle.updateOne({ _id: vehicle._id }, { $set: { isDeleted: false } });
  document.vehicleName = "forged";
  await assert.rejects(document.save(), /snapshots and company/);
});

test("required fields, strict phone strings, references, optional values and cross-field days validate", async () => {
  for (const invalid of [{ vehicleId: "bad" }, { vehicleId: new mongoose.Types.ObjectId() }, { ownerName: " " },
    { ownerContactNumber: 9876543210 }, { ownerContactNumber: "" }, { alternateContactNumber: 9876543211 },
    { carRent: -1 }, { carRent: true }, { carRent: null }, { carRent: "1.001" }, { month: 13 }, { year: 0 },
    { applicableDays: 31 }, { applicableDays: 10, availableDays: 11 }, { ifscCode: "wrong" }, { upiId: "wrong" }]) {
    await assert.rejects(new VehicleOwner(fields(invalid)).validate(), undefined, Object.keys(invalid).join(","));
  }
  const optional = new VehicleOwner(fields({ ownerAddress: null, alternateContactNumber: null, accountNumber: "", ifscCode: null, upiId: null,
    month: 2, year: 2024, carRent: "0.30", newExpenseMade: "0.10", actualAmountPaid: "0.20" }));
  await optional.validate();
  assert.equal(optional.ownerAddress, ""); assert.equal(optional.applicableDays, 29); assert.equal(optional.paymentStatus, "PAID");
});

test("a unique database constraint handles concurrent writes and permits distinct periods", async () => {
  const results = await Promise.allSettled([VehicleOwner.create(fields({ month: 1 })), VehicleOwner.create(fields({ month: 1 }))]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(results.find(result => result.status === "rejected").reason.code, 11000);
  await VehicleOwner.create(fields({ month: 1, year: 2027 }));
  const credit = await VehicleOwner.create(fields({ month: 2, carRent: 100, extraPaidLastMonth: 90, newExpenseMade: 40 }));
  assert.equal(credit.excessDeductionCredit, 30); assert.equal(credit.extraPaymentMade, 0); assert.equal(credit.paymentStatus, "PAID");
});

test("accountNumber input and internal storage cannot bypass bank validation", async () => {
  for (const value of [1234567890, "bad", "1234", { number: "001234567890" }]) {
    await assert.rejects(async () => { await new VehicleOwner(fields({ accountNumber: value })).validate(); });
  }
  for (const bank of [{ accountNumberEnc: "001234567890", accountLast4: "7890" }, { accountLast4: "7890" }]) {
    await assert.rejects(new VehicleOwner(fields(bank)).validate(), /Bank account must be set/);
  }
  const configured = process.env.EXPENSE_ENC_KEY;
  try {
    delete process.env.EXPENSE_ENC_KEY;
    await assert.rejects(async () => { await new VehicleOwner(fields({ accountNumber: "001234567890" })).validate(); });
  } finally { process.env.EXPENSE_ENC_KEY = configured; }
});

test("bulk/query writes and validation bypass cannot persist forged totals", async () => {
  for (const write of [
    () => VehicleOwner.updateOne({}, { $set: { payable: 1 } }),
    () => VehicleOwner.findOneAndUpdate({}, { $set: { balance: 1 } }),
    () => VehicleOwner.replaceOne({}, fields()),
    () => VehicleOwner.insertMany([fields({ month: 3 })]),
    () => VehicleOwner.bulkWrite([{ insertOne: { document: fields({ month: 3 }) } }]),
  ]) await assert.rejects(write(), /document save/);
  await assert.rejects(new VehicleOwner(fields({ month: 3 })).save({ validateBeforeSave: false }), /require backend validation/);
});

test("bank writes refuse missing keys and malformed numbers; clear and unrelated edits work without a key", async () => {
  const document = await VehicleOwner.findOne({ month: 11 }).select("+accountNumberEnc");
  assert.throws(() => document.setAccountNumber(1234567890), /must be a string/);
  const configured = process.env.EXPENSE_ENC_KEY;
  delete process.env.EXPENSE_ENC_KEY;
  assert.throws(() => document.setAccountNumber("001234567890"), /Bank encryption is not configured/);
  document.remarks = "Only updating remarks"; await document.save();
  document.setAccountNumber(""); await document.save();
  const raw = await VehicleOwner.collection.findOne({ _id: document._id });
  assert.equal(raw.accountNumberEnc, undefined); assert.equal(raw.accountLast4, "");
  process.env.EXPENSE_ENC_KEY = configured;
});

test("removing the uniqueness index closes subsequent writes without an HR dependency", async () => {
  await VehicleOwner.collection.dropIndex("vehicle_owner_vehicle_period_unique");
  await assert.rejects(VehicleOwner.create(fields({ month: 4 })), /VehicleOwner unique index is missing/);
  assert.equal((await inspectVehicleOwnerIndexes(mongoose.connection.db)).ready, false);
  assert.equal((await applyVehicleOwnerIndexes(mongoose.connection.db)).ready, true);
});

test("migration refuses duplicates without repairing or deleting any data", async () => {
  const db = mongoose.connection.getClient().db("vehicle_owner_duplicate_fixture");
  const collection = db.collection("vehicleowners");
  const key = { vehicleId: vehicle._id, year: 2026, month: 1 };
  await collection.insertMany([{ ...key }, { ...key }]);
  assert.equal((await inspectVehicleOwnerIndexes(db)).duplicateConflictDetected, true);
  await assert.rejects(applyVehicleOwnerIndexes(db), /Duplicate vehicle-period records/);
  assert.equal(await collection.countDocuments(), 2);
  assert.deepEqual((await collection.indexes()).map(index => index.name), ["_id_"]);
});

test("migration preserves equivalent and unrelated indexes and refuses conflicting definitions", async () => {
  const db = mongoose.connection.getClient().db("vehicle_owner_index_fixture");
  const collection = db.collection("vehicleowners");
  await collection.createIndex({ vehicleId: 1, year: 1, month: 1 }, { name: "existing_unique", unique: true });
  await collection.createIndex({ remarks: 1 }, { name: "unrelated_read" });
  const legacy = await collection.insertOne({ vehicleId: vehicle._id, year: 2026, month: 1, remarks: "Keep me" });
  const applied = await applyVehicleOwnerIndexes(db);
  assert.equal(applied.ready, true); assert.equal(applied.created.length, 2);
  assert.ok((await collection.indexes()).some(index => index.name === "existing_unique"));
  assert.ok((await collection.indexes()).some(index => index.name === "unrelated_read"));
  assert.equal((await collection.findOne({ _id: legacy.insertedId })).remarks, "Keep me");

  for (const [name, key, options] of [
    ["same_key", { vehicleId: 1, year: 1, month: 1 }, {}],
    ["same_name", { remarks: 1 }, { name: "vehicle_owner_vehicle_period_unique" }],
    ["partial", { vehicleId: 1, year: 1, month: 1 }, { unique: true, partialFilterExpression: { month: 1 } }],
  ]) {
    const target = mongoose.connection.getClient().db(`vehicle_owner_${name}_fixture`);
    await target.collection("vehicleowners").createIndex(key, options);
    await assert.rejects(applyVehicleOwnerIndexes(target), /Existing index definitions conflict/);
    assert.equal((await target.collection("vehicleowners").indexes()).length, 2);
  }
});

test("migration CLI requires a verified target and explicit apply approval", async () => {
  for (const args of [["--apply"], ["--apply", "--database=fixture"], ["--check"],
    ["--check", "--apply", "--database=fixture"], ["--database=fixture"],
    ["--check", "--database=fixture", "--approved-index-build"], ["--unknown"]]) {
    await assert.rejects(runVehicleOwnerIndexMigration(args));
  }
});
