import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestApp, client, createUserAndLogin, jpegBlob } from "./helpers/harness.mjs";
import { applyVehicleOwnerIndexes } from "../scripts/migrate-vehicle-owner-indexes.mjs";
import { READ_PERFORMANCE_INDEXES, planReadIndexes } from "../src/config/readPerformanceIndexes.js";
import { explainSummary } from "../scripts/lib/explainSummary.mjs";
import { currentIndiaDate } from "../src/utils/indiaDateRange.js";

test("owner financial API contracts preserve scope, transaction recovery and indexed pagination", async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");
  const { default: VehicleOwner } = await import("../src/models/vehicleOwner.model.js");
  const { default: Expense } = await import("../src/models/Expense.js");
  const { default: RolePermission } = await import("../src/models/rolePermission.model.js");
  const { default: User } = await import("../src/models/user.model.js");
  const { db } = ctx.mongoose.connection;
  await applyVehicleOwnerIndexes(db); await Expense.createIndexes();
  const actor = await createUserAndLogin(ctx.base), api = client(ctx.base, actor.token);
  const outsider = await createUserAndLogin(ctx.base, { role: "FLEET_MANAGER", businessName: "Other owner API business" });
  await RolePermission.create({ businessName: "Other owner API business", role: "FLEET_MANAGER",
    permissions: { "page.vehicleOwners.view": true }, updatedBy: actor.user.id });
  const vehicle = await Vehicle.create({ company: actor.user.id, createdBy: actor.user.id, vehicleName: "Backend contract vehicle", vehicleNumber: "AS01BE1234",
    manufacturer: "Maruti", category: "car", vehicleType: "Hatchback", fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5 });
  const today = currentIndiaDate(), [year, month] = today.split("-").map(Number);
  const owner = await VehicleOwner.create({ vehicleId: vehicle._id, ownerName: "Backend contract owner", ownerContactNumber: "9876543210",
    month, year, rate: 10000, carRent: 10000, createdBy: actor.user.id, updatedBy: actor.user.id });
  const path = `/vehicle-owners/${owner._id}`, history = `${path}/financial-history`, oid = () => new ctx.mongoose.Types.ObjectId();
  const body = { vehicleId: String(vehicle._id), ownerVersion: owner.__v, clientRequestId: randomUUID(), expenseType: "repair", expenseDate: today,
    amount: "200.25", borneBy: "owner", paidBy: "company", hasDowntime: false, remarks: "Vehicle repair allocation" };
  const form = value => {
    const data = new FormData();
    for (const [key, item] of Object.entries(value)) data.append(key, String(item));
    data.append("receipt", jpegBlob(), "receipt.jpg"); return data;
  };
  const originalTransaction = ctx.mongoose.connection.transaction;
  const loseCommitReply = st => st.mock.method(ctx.mongoose.connection, "transaction", async function (...args) {
    const result = await originalTransaction.apply(this, args);
    throw Object.assign(new Error("Private simulated lost commit acknowledgement"), { errorLabels: ["UnknownTransactionCommitResult"], result });
  });
  let expenseId;

  await t.test("all history and receipt views require authentication and reject a foreign scoped owner", async () => {
    const foreign = client(ctx.base, outsider.token);
    const reads = [`${path}/expenses`, history, ...["monthly-rents", "maintenance", "payments", "expenses"].map(tab =>
      `${history}?view=vehicle&vehicleId=${vehicle._id}&tab=${tab}`),
      `${history}?view=export&vehicleId=${vehicle._id}&tab=expenses`,
      `${history}?view=settlement&vehicleId=${vehicle._id}&settlementId=${owner._id}`,
      `${history}?view=maintenance&vehicleId=${vehicle._id}&maintenanceId=${oid()}&source=maintenance`,
      `${path}/expenses/${oid()}/receipt`, `${path}/payments/${oid()}/receipt`, `${path}/maintenance/${oid()}/attachments/bill`];
    for (const url of reads) {
      assert.equal((await client(ctx.base)("GET", url)).status, 401, url);
      assert.equal((await foreign("GET", url)).status, 404, url);
    }
    for (const url of [`${path}/expenses`, `${path}/payments`]) {
      assert.equal((await foreign("POST", url, form(body))).status, 403);
    }
    assert.equal(ctx.cloudinary.uploads, 0);
  });

  await t.test("invalid scalar fields, empty pages and unexpected parameters fail without financial writes", async () => {
    for (const patch of [{ ownerVersion: [0] }, { ownerVersion: null }, { expenseType: ["repair"] }]) {
      const response = await api("POST", `${path}/expenses`, { ...body, ...patch });
      assert.equal(response.status, 400, JSON.stringify(response.json));
    }
    assert.equal((await api("POST", `${path}/payments`, { vehicleId: body.vehicleId, version: [0], clientRequestId: randomUUID(),
      amount: 10, paymentDate: today, method: "cash" })).status, 400);
    for (const url of [`${path}/expenses?page=`, `${path}/expenses?limit=`, `${history}?page=1e2`, `${history}?paymentPage=`,
      `${history}?view=vehicle&vehicleId=${vehicle._id}&page=&tab=expenses`, `${history}?view=vehicle&vehicleId=${vehicle._id}&tab=`,
      `${history}?view=settlement&vehicleId=${vehicle._id}&settlementId=${owner._id}&expensePage=`, `${path}/expenses?includeBank=true`]) {
      assert.equal((await api("GET", url)).status, 400, url);
    }
    const wrongVehicle = await api("GET", `${history}?view=vehicle&vehicleId=${oid()}&tab=payments`);
    assert.equal(wrongVehicle.status, 409);
    assert.equal(await Expense.countDocuments({ recordType: "vehicle_owner" }), 0);
    assert.equal((await VehicleOwner.findById(owner._id)).actualAmountPaid, 0);
  });

  await t.test("an unconfirmed expense commit retains its receipt and an exact retry returns the single saved record", async st => {
    loseCommitReply(st);
    const before = await VehicleOwner.findById(owner._id).lean();
    const first = await api("POST", `${path}/expenses`, form(body));
    assert.equal(first.status, 503, JSON.stringify(first.json));
    assert.equal(first.json.code, "OWNER_FINANCIAL_COMMIT_UNCONFIRMED");
    assert.equal(first.headers.get("retry-after"), "2");
    assert.doesNotMatch(JSON.stringify(first.json), /Private|acknowledgement|stack/);
    const saved = await Expense.findOne({ recordType: "vehicle_owner", clientRequestId: body.clientRequestId });
    expenseId = saved._id;
    assert.equal(ctx.cloudinary.destroyed.includes(saved.receipt.publicId), false);
    assert.deepEqual(await VehicleOwner.findById(owner._id).lean(), before);
    st.mock.restoreAll();
    const replay = await api("POST", `${path}/expenses`, form(body));
    assert.equal(replay.status, 200, JSON.stringify(replay.json)); assert.equal(replay.json.duplicate, true);
    assert.equal(replay.json.data._id, String(expenseId));
    assert.equal(await Expense.countDocuments({ recordType: "vehicle_owner", clientRequestId: body.clientRequestId }), 1);
    assert.equal(ctx.cloudinary.destroyed.includes(saved.receipt.publicId), false);
    assert.ok(ctx.cloudinary.destroyed.includes(ctx.cloudinary.uploadedPublicIds.at(-1)));
  });

  await t.test("an interrupted multi-record adjustment rolls back both the ledger and its expense audit", async st => {
    const beforeOwner = await VehicleOwner.findById(owner._id).lean(), beforeExpense = await Expense.findById(expenseId).lean();
    st.mock.method(ctx.mongoose.connection, "transaction", function (callback, options) {
      return originalTransaction.call(this, async session => {
        await callback(session); throw new Error("Simulated failure after both financial writes");
      }, options);
    });
    const response = await api("POST", `${path}/expenses/${expenseId}/apply`, { settlementId: String(owner._id), version: beforeOwner.__v });
    assert.equal(response.status, 500);
    assert.doesNotMatch(JSON.stringify(response.json), /Simulated|stack/);
    assert.deepEqual(await VehicleOwner.findById(owner._id).lean(), beforeOwner);
    assert.deepEqual(await Expense.findById(expenseId).lean(), beforeExpense);
  });

  await t.test("an unconfirmed payment commit can be retried without another payment or receipt deletion", async st => {
    const payload = { vehicleId: body.vehicleId, version: (await VehicleOwner.findById(owner._id)).__v, clientRequestId: randomUUID(),
      amount: "125.43", paymentDate: today, method: "upi", transactionReference: "API-RECOVERY-12543", remarks: "Already paid rent" };
    loseCommitReply(st);
    const first = await api("POST", `${path}/payments`, form(payload));
    assert.equal(first.status, 503, JSON.stringify(first.json));
    assert.equal(first.json.code, "OWNER_FINANCIAL_COMMIT_UNCONFIRMED");
    const saved = await VehicleOwner.findById(owner._id).lean(), receipt = saved.ownerPaymentHistory[0].receipt;
    assert.equal(saved.ownerPaymentHistory.length, 1); assert.equal(saved.actualAmountPaid, 125.43);
    assert.equal(ctx.cloudinary.destroyed.includes(receipt.publicId), false);
    st.mock.restoreAll();
    const replay = await api("POST", `${path}/payments`, form(payload));
    assert.equal(replay.status, 200, JSON.stringify(replay.json)); assert.equal(replay.json.duplicate, true);
    assert.equal(replay.json.data.settlement.balance, 9874.57);
    assert.deepEqual(await VehicleOwner.findById(owner._id).lean(), saved);
    assert.equal(ctx.cloudinary.destroyed.includes(receipt.publicId), false);
  });

  await t.test("database timeouts return a safe retryable response without exposing driver messages", async st => {
    st.mock.method(VehicleOwner, "findOne", () => { throw Object.assign(new Error("mongodb://private-host/secret"), { code: 50 }); });
    const response = await api("GET", `${path}/expenses`);
    assert.equal(response.status, 503); assert.equal(response.json.code, "VEHICLE_OWNER_DATABASE_BUSY");
    assert.equal(response.headers.get("retry-after"), "2");
    assert.doesNotMatch(JSON.stringify(response.json), /mongodb|private-host|secret|stack/);
  });

  await t.test("additive expense indexes preserve results and uniqueness while bounding paged queries", async () => {
    const collection = Expense.collection, snapshot = await collection.findOne({ _id: expenseId });
    const vehicles = Array.from({ length: 40 }, (_, i) => i ? oid() : vehicle._id), owners = Array.from({ length: 40 }, (_, i) => i ? oid() : owner._id);
    const rows = Array.from({ length: 4000 }, (_, i) => ({ _id: oid(), recordType: "request", refNo: `REQUEST-INDEX-${i}`, requestedBy: new ctx.mongoose.Types.ObjectId(actor.user.id),
      createdAt: new Date(), amount: 1, status: "requested" }));
    for (let i = 0; i < 1000; i++) rows.push({ ...snapshot, _id: oid(), refNo: `OWNER-INDEX-${i}`, clientRequestId: randomUUID(),
      vehicle: { ...snapshot.vehicle, id: vehicles[i % 40] }, ownerExpense: { ...snapshot.ownerExpense, ownerRecordId: owners[i % 40] } });
    await collection.insertMany(rows);
    const current = await collection.indexes(), candidates = READ_PERFORMANCE_INDEXES.filter(row => row.collection === collection.name);
    assert.equal(candidates.length, 2);
    const predicates = [{ recordType: "vehicle_owner", "ownerExpense.ownerRecordId": owner._id },
      { recordType: "vehicle_owner", "vehicle.id": vehicle._id, "ownerExpense.expenseDate": { $lte: today } }];
    const read = filter => collection.find(filter).sort({ expenseAt: -1, _id: -1 }).limit(21);
    const before = await Promise.all(predicates.map(async filter => (await read(filter).toArray()).map(row => String(row._id))));
    const plan = planReadIndexes({ [collection.name]: current }).filter(row => row.collection === collection.name);
    for (const row of plan.filter(row => row.action === "create")) await collection.createIndex(row.key, { name: row.name });
    for (const [i, filter] of predicates.entries()) {
      const stats = explainSummary(await read(filter).explain("executionStats"));
      assert.equal(stats.collectionScan, false); assert.equal(stats.blockingSort, false);
      assert.ok(stats.documentsExamined <= 21, JSON.stringify(stats));
      assert.deepEqual((await read(filter).toArray()).map(row => String(row._id)), before[i]);
      t.diagnostic(JSON.stringify({ query: candidates[i].name, ...stats }));
    }
    const after = await collection.indexes();
    for (const index of current) assert.ok(after.some(value => value.name === index.name && JSON.stringify(value.key) === JSON.stringify(index.key) && value.unique === index.unique));
    const covered = planReadIndexes({ [collection.name]: after }).filter(row => row.collection === collection.name);
    assert.ok(covered.every(row => row.action === "covered"));
    const first = await api("GET", `${path}/expenses`), second = await api("GET", `${path}/expenses?page=2`);
    assert.equal(first.status, 200); assert.equal(first.json.data.length, 20); assert.equal(first.json.hasMore, true);
    assert.equal(second.status, 200); assert.equal(second.json.data.length, 6); assert.equal(second.json.hasMore, false);
    assert.ok(first.json.data.every(row => row.vehicleId === String(vehicle._id) && row.ownerId === String(owner._id)));
    assert.equal(new Set([...first.json.data, ...second.json.data].map(row => row._id)).size, 26);
  });

  await t.test("an idempotent replay cannot disclose an expense outside the actor's current financial scope", async () => {
    const employee = await createUserAndLogin(ctx.base, { role: "OPERATIONS" }), employeeApi = client(ctx.base, employee.token);
    for (const businessName of ["Test Rentals", "Other owner API business"]) await RolePermission.create({ businessName, role: "OPERATIONS",
      permissions: { "page.vehicleOwners.view": true, "page.expense.create": true }, updatedBy: actor.user.id });
    const secondVehicle = await Vehicle.create({ company: actor.user.id, createdBy: actor.user.id, vehicleName: "Transferred vehicle", vehicleNumber: "AS01BE5678",
      manufacturer: "Maruti", category: "car", vehicleType: "Hatchback", fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5 });
    const secondOwner = await VehicleOwner.create({ vehicleId: secondVehicle._id, ownerName: "Original business owner", ownerContactNumber: "9876543211",
      month, year, rate: 8000, carRent: 8000, createdBy: actor.user.id, updatedBy: actor.user.id });
    const url = `/vehicle-owners/${secondOwner._id}/expenses`, payload = { ...body, vehicleId: String(secondVehicle._id), ownerVersion: secondOwner.__v, clientRequestId: randomUUID() };
    assert.equal((await employeeApi("POST", url, payload)).status, 201);
    // Simulate a later user/business and vehicle/ledger transfer. The recorded
    // expense keeps its original immutable company snapshot in this fixture.
    await User.collection.updateOne({ _id: new ctx.mongoose.Types.ObjectId(employee.user.id) }, { $set: { businessName: "Other owner API business" } });
    const newCompany = new ctx.mongoose.Types.ObjectId(outsider.user.id);
    await Vehicle.collection.updateOne({ _id: secondVehicle._id }, { $set: { company: newCompany } });
    await VehicleOwner.collection.updateOne({ _id: secondOwner._id }, { $set: { company: newCompany } });
    const login = await client(ctx.base)("POST", "/auth/login", { emailOrMobile: employee.email, password: employee.password });
    assert.equal(login.status, 200);
    const transferredApi = client(ctx.base, login.json.data.accessToken);
    const history = await transferredApi("GET", url);
    assert.equal(history.status, 200); assert.deepEqual(history.json.data, []);
    const replay = await transferredApi("POST", url, payload);
    assert.equal(replay.status, 409, JSON.stringify(replay.json));
    assert.equal(replay.json.data, undefined);
    assert.doesNotMatch(JSON.stringify(replay.json), /Original business owner|9876543211/);
    assert.equal(await Expense.countDocuments({ recordType: "vehicle_owner", requestedBy: employee.user.id, clientRequestId: payload.clientRequestId }), 1);
  });
});
