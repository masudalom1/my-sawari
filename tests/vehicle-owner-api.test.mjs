import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyVehicleOwnerIndexes } from "../scripts/migrate-vehicle-owner-indexes.mjs";
import { PERMISSIONS } from "../shared/rbacPermissionRegistry.mjs";

const permissions = PERMISSIONS.vehicleOwners;
const allPermissions = Object.fromEntries(Object.values(permissions).map(key => [key, true]));

test("Vehicles Owner APIs use existing authentication, permissions and financial scope", async t => {
  const ctx = await startTestApp({ EXPENSE_ENC_KEY: "vehicle-owner-api-test-only-encryption-key-12345", REDIS_ENABLED: "false" }, { monitorCommands: true });
  t.after(() => ctx.stop());
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");
  const { default: VehicleOwner } = await import("../src/models/vehicleOwner.model.js");
  await applyVehicleOwnerIndexes(ctx.mongoose.connection.db);
  const admin = await createUserAndLogin(ctx.base, { businessName: "Owner API Rentals" });
  const finance = await createUserAndLogin(ctx.base, { role: "FINANCE_EXECUTIVE", businessName: admin.user.businessName });
  const viewer = await createUserAndLogin(ctx.base, { role: "FLEET_MANAGER", businessName: admin.user.businessName });
  const editor = await createUserAndLogin(ctx.base, { role: "OPERATIONS", businessName: admin.user.businessName });
  const bankOnly = await createUserAndLogin(ctx.base, { role: "BOOKING_EXECUTIVE", businessName: admin.user.businessName });
  const foreignAdmin = await createUserAndLogin(ctx.base, { businessName: "Foreign Owner Rentals" });
  const foreignStaff = await createUserAndLogin(ctx.base, { role: "FINANCE_EXECUTIVE", businessName: foreignAdmin.user.businessName });
  const adminApi = client(ctx.base, admin.token), api = client(ctx.base, finance.token), viewApi = client(ctx.base, viewer.token);
  const editApi = client(ctx.base, editor.token), bankApi = client(ctx.base, bankOnly.token), foreignApi = client(ctx.base, foreignStaff.token);
  const anonymous = client(ctx.base);
  const grant = async (actorApi, role, values) => {
    const result = await actorApi("PUT", `/auth/roles/${role}/permissions`, { permissions: values });
    assert.equal(result.status, 200, JSON.stringify(result.json));
  };
  const vehicle = async (number, overrides = {}) => Vehicle.create({ company: admin.user.id, createdBy: admin.user.id,
    vehicleName: `Owner Car ${number}`, vehicleNumber: `AS01VO${number}`, manufacturer: "Maruti", category: "car", vehicleType: "Hatchback",
    fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5, pricePerDay: 1000, createdAt: new Date("2026-01-01T00:00:00+05:30"), ...overrides });
  const vehicles = await Promise.all([
    vehicle("1001", { displayName: "White Alto 800" }),
    vehicle("1002", { vehicleName: "Activa Bike", category: "bike", vehicleType: undefined, seatingCapacity: 2, pricePerDay: 300 }),
    vehicle("1003", { status: "service" }), vehicle("1004", { status: "rent" }), vehicle("1005"), vehicle("1006"),
    vehicle("1008", { vehicleName: "Activa Legacy", category: undefined, vehicleType: undefined, seatingCapacity: 2 }),
  ]);
  const deleted = await vehicle("1007", { isDeleted: true });
  const foreignVehicle = await vehicle("9001", { company: foreignAdmin.user.id, createdBy: foreignAdmin.user.id });
  const body = (selected = vehicles[0], overrides = {}) => ({ vehicleId: String(selected._id), ownerName: "Prabal Kalita",
    ownerContactNumber: "6000354766", month: 11, year: 2026, carRent: 11000, ...overrides });
  const get = async (path, who = api) => {
    const result = await who("GET", path); assert.equal(result.status, 200, JSON.stringify(result.json)); return result.json;
  };
  const create = async (selected, overrides = {}, who = api) => {
    const result = await who("POST", "/vehicle-owners", body(selected, overrides));
    assert.equal(result.status, 201, JSON.stringify(result.json)); return result.json.data;
  };
  const unchangedFinanceCollections = ["paymenthistories", "expenses", "wallets", "wallettransactions", "employeePayrolls", "employeePayments"];
  const beforeFinance = await Promise.all(unchangedFinanceCollections.map(name => ctx.mongoose.connection.db.collection(name).countDocuments()));
  let paid, partial, unpaid, overpaid, pennies, foreign;

  await t.test("authentication and grants are enforced before reading or writing records", async () => {
    for (const [method, path, payload] of [["GET", "/vehicle-owners"], ["GET", "/vehicle-owners/summary?month=11&year=2026"],
      ["GET", "/vehicle-owners/vehicle-options"], ["POST", "/vehicle-owners", body()], ["PATCH", "/vehicle-owners/bad", {}]]) {
      assert.equal((await anonymous(method, path, payload)).status, 401);
      assert.equal((await api(method, path, payload)).status, 403);
    }
    await grant(adminApi, "FINANCE_EXECUTIVE", allPermissions);
    await grant(adminApi, "FLEET_MANAGER", { [permissions.view]: true });
    await grant(adminApi, "OPERATIONS", { [permissions.view]: true, [permissions.create]: true, [permissions.edit]: true });
    await grant(adminApi, "BOOKING_EXECUTIVE", { [permissions.viewBank]: true, [permissions.editBank]: true });
    await grant(client(ctx.base, foreignAdmin.token), "FINANCE_EXECUTIVE", allPermissions);
  const roleList = await get("/auth/roles/permissions", adminApi);
    const policy = roleList.data.roles.find(role => role.role === "FINANCE_EXECUTIVE");
    for (const key of Object.values(permissions)) assert.equal(policy.permissions[key], true);
    assert.equal((await api("GET", "/vehicles/all")).status, 403, "no unrelated dashboard permission is granted");
    assert.equal((await bankApi("GET", "/vehicle-owners")).status, 403, "bank grants alone never grant record access");
  });

  await t.test("lightweight vehicle options include authorized cars/bikes in all operational states", async () => {
    const response = await get("/vehicle-owners/vehicle-options?limit=2");
    assert.equal(response.data.length, 2); assert.equal(response.hasMore, true);
    const all = await get("/vehicle-owners/vehicle-options?limit=50");
    assert.equal(all.data.length, vehicles.length);
    assert.equal(all.data.some(row => row._id === String(deleted._id)), false);
    assert.equal(all.data.some(row => row._id === String(foreignVehicle._id)), false);
    for (const option of all.data) for (const field of ["company", "createdBy", "images", "payments", "maintenance"]) assert.equal(option[field], undefined);
    const bikes = await get("/vehicle-owners/vehicle-options?vehicleType=bike");
    assert.deepEqual(new Set(bikes.data.map(row => row._id)), new Set([String(vehicles[1]._id), String(vehicles[6]._id)]));
    const byPlate = await get(`/vehicle-owners/vehicle-options?search=${vehicles[0].vehicleNumber}`);
    assert.equal(byPlate.data[0].vehicleNumber, vehicles[0].vehicleNumber);
    assert.equal((await get("/vehicle-owners/vehicle-options?search=White%20Alto")).data[0]._id, String(vehicles[0]._id));
    // Empty legacy strings use the same fallback as the existing JS classifier.
    await Vehicle.collection.updateOne({ _id: vehicles[6]._id }, { $set: { category: "", type: "car" } });
    try {
      const legacyCars = await get("/vehicle-owners/vehicle-options?vehicleType=car&search=Activa");
      assert.equal(legacyCars.data[0]._id, String(vehicles[6]._id));
      assert.equal(legacyCars.data[0].category, "car");
    } finally { await Vehicle.collection.updateOne({ _id: vehicles[6]._id }, { $unset: { category: "", type: "" } }); }
  });

  await t.test("creation calculates amounts, stores authorship, encrypts banking data and leaves vehicles untouched", async () => {
    const original = await Vehicle.findById(vehicles[0]._id).lean();
    paid = await create(vehicles[0], { rate: 12000, newExpenseMade: 3050, actualAmountPaid: 7950,
      accountHolderName: "Test Owner", bankName: "Test Bank", accountNumber: "001234567890", ifscCode: "SBIN0001234", upiId: "owner@testbank" });
    assert.equal(paid.vehicleName, "White Alto 800"); assert.equal(paid.registrationNumber, vehicles[0].vehicleNumber);
    assert.equal(paid.vehicle.vehicleName, original.vehicleName); assert.equal(paid.vehicleId, String(vehicles[0]._id));
    assert.equal(paid.rate, 12000); assert.equal(paid.carRent, 11000); assert.equal(paid.payable, 7950); assert.equal(paid.balance, 0);
    assert.equal(paid.expensePlusPaid, 11000); assert.equal(Object.hasOwn(paid, "maxRevenue"), false); assert.equal(paid.paymentStatus, "PAID");
    assert.equal(paid.accountNumber, "••••7890"); assert.equal(paid.createdBy, finance.user.id); assert.equal(paid.updatedBy, finance.user.id); assert.equal(paid.version, 0);
    const stored = await VehicleOwner.collection.findOne({ _id: new mongoose.Types.ObjectId(paid._id) });
    assert.ok(stored.accountNumberEnc); assert.equal(stored.accountNumber, undefined); assert.equal(stored.company.toString(), admin.user.id);
    assert.equal(JSON.stringify(stored).includes("001234567890"), false);
    assert.deepEqual(await Vehicle.findById(vehicles[0]._id).lean(), original);
    partial = await create(vehicles[1], { ownerName: "Sanjay Dey", ownerContactNumber: "7662974627", carRent: 6000, actualAmountPaid: 1000 });
    unpaid = await create(vehicles[2], { ownerName: "Lohit Borgohain", carRent: 13000, extraPaidLastMonth: 50 });
    overpaid = await create(vehicles[3], { carRent: 100, actualAmountPaid: 125 });
    pennies = await create(vehicles[4], { carRent: "0.30", newExpenseMade: "0.10", actualAmountPaid: "0.20" });
    await create(vehicles[0], { month: 12, carRent: 2000 });
    await create(vehicles[0], { year: 2027, carRent: 3000 });
    foreign = await create(foreignVehicle, { carRent: 999999 }, foreignApi);
  });

  await t.test("reads stay bounded to a page, a vehicle batch or one summary aggregation", async () => {
    const mongo = ctx.mongoose.connection.getClient(), commands = [];
    const observe = event => {
      if (["find", "aggregate"].includes(event.commandName)) commands.push(event.command);
    };
    mongo.on("commandStarted", observe);
    try {
      await get("/vehicle-owners?month=11&year=2026&limit=2");
      const owners = commands.find(command => command.aggregate === "vehicleowners").pipeline.find(stage => stage.$facet).$facet.records;
      assert.equal(owners.find(stage => stage.$limit).$limit, 2); assert.equal(owners.find(stage => stage.$project).$project.accountNumberEnc, undefined);
      const batches = commands.filter(command => command.find === "vehicles");
      assert.equal(batches.length, 1); assert.equal(batches[0].filter._id.$in.length, 2);
      assert.equal(batches[0].projection.images, undefined);
      commands.length = 0;
      await get("/vehicle-owners?month=11&year=2026&limit=2&search=White");
      const search = commands.find(command => command.aggregate === "vehicleowners").pipeline;
      assert.equal(search[0].$match.$or[0].year, 2026); assert.ok(search.some(stage => stage.$lookup));
      assert.equal(search.find(stage => stage.$facet).$facet.records.find(stage => stage.$limit).$limit, 2);
      assert.ok(commands.filter(command => command.find === "vehicles").every(command => command.filter._id.$in.length <= 2));
      commands.length = 0;
      await get("/vehicle-owners/vehicle-options?vehicleType=bike&limit=1");
      const options = commands.filter(command => command.find === "vehicles");
      assert.equal(options.length, 1); assert.equal(options[0].limit, 2, "One extra row determines hasMore");
      commands.length = 0;
      await get("/vehicle-owners/summary?month=11&year=2026");
      assert.equal(commands.filter(command => command.aggregate === "vehicleowners").length, 1);
      assert.equal(commands.filter(command => command.find === "vehicles").length, 0);
      const accessed = commands.map(command => command.find || command.aggregate);
      assert.ok(accessed.every(name => ["users", "rolepermissions", "vehicleowners"].includes(name)), accessed.join(","));
    } finally { mongo.off("commandStarted", observe); }
  });

  await t.test("list filtering, pagination, sorting and all four search fields work without exposing banking data", async () => {
    const list = await get("/vehicle-owners?month=11&year=2026&limit=2&sortBy=carRent&sortOrder=asc");
    assert.equal(list.total, 5); assert.equal(list.data.length, 2); assert.equal(list.pages, 3); assert.equal(list.hasMore, true);
    assert.deepEqual(list.data.map(row => row.carRent), [0.3, 100]);
    assert.equal((await get("/vehicle-owners?month=11&year=2026&page=3&limit=2")).data.length, 1);
    for (const term of ["White Alto", vehicles[0].vehicleNumber, "Prabal", "6000354766"]) {
      const matches = await get(`/vehicle-owners?month=11&year=2026&search=${encodeURIComponent(term)}`);
      assert.ok(matches.data.some(row => row._id === paid._id), term);
    }
    assert.deepEqual((await get("/vehicle-owners?month=11&year=2026&paymentStatus=PARTIALLY_PAID")).data.map(row => row._id), [partial._id]);
    assert.deepEqual((await get("/vehicle-owners?month=11&year=2026&vehicleType=bike")).data.map(row => row._id), [partial._id]);
    assert.equal((await get("/vehicle-owners?search=%5B.*")).total, 0, "search metacharacters are literal");
    const sensitiveList = await get("/vehicle-owners?month=11&year=2026&limit=100");
    const bankRow = sensitiveList.data.find(row => row._id === paid._id);
    assert.equal(bankRow.accountNumber, undefined);
    for (const field of ["accountNumberEnc", "accountLast4", "accountHolderName", "bankName", "ifscCode", "upiId", "company"]) assert.equal(bankRow[field], undefined);
    const hidden = await get(`/vehicle-owners?vehicleId=${paid.vehicleId}`, viewApi);
    for (const row of hidden.data) assert.equal(row.accountNumber, undefined);
    assert.doesNotMatch(JSON.stringify(sensitiveList), /001234567890|accountNumberEnc|accountLast4/);
  });

  await t.test("summary covers every matching record, uses exact INR totals and labels owner records", async () => {
    const summary = (await get("/vehicle-owners/summary?month=11&year=2026&limit=1&page=4")).data;
    assert.equal(summary.totalLinkedVehicles, 5); assert.equal(summary.totalOwnerRecords, 5);
    assert.equal(summary.totalCarRent, 30100.3); assert.equal(summary.totalPayable, 27000.2);
    assert.equal(summary.totalActualAmountPaid, 9075.2); assert.equal(summary.totalExpenses, 3050.1);
    assert.equal(summary.totalBalance, 17950); assert.equal(summary.totalExtraPayment, 25);
    assert.equal(summary.paidRecords, 2); assert.equal(summary.unpaidRecords, 1); assert.equal(summary.partiallyPaidRecords, 1); assert.equal(summary.overpaidRecords, 1);
    const bikeSummary = (await get("/vehicle-owners/summary?month=11&year=2026&vehicleType=bike")).data;
    assert.equal(bikeSummary.totalOwnerRecords, 1); assert.equal(bikeSummary.totalCarRent, 6000);
    const empty = (await get("/vehicle-owners/summary?month=1&year=2000")).data;
    for (const [key, value] of Object.entries(empty)) if (!["month", "year"].includes(key)) assert.equal(value, 0);
    const global = (await get("/vehicle-owners/summary?month=11&year=2026", adminApi)).data;
    assert.equal(global.totalOwnerRecords, 6); assert.equal(global.totalCarRent, 1030099.3);
  });

  await t.test("financial scope prevents foreign reads, selections, updates and summary leakage", async () => {
    assert.equal((await api("GET", `/vehicle-owners/${foreign._id}`)).status, 404);
    assert.equal((await api("PATCH", `/vehicle-owners/${foreign._id}`, { version: foreign.version, remarks: "forbidden" })).status, 404);
    assert.equal((await api("POST", "/vehicle-owners", body(foreignVehicle, { month: 10 }))).status, 404);
    assert.equal((await get(`/vehicle-owners?vehicleId=${foreignVehicle._id}`)).total, 0);
    const other = await get("/vehicle-owners?month=11&year=2026", foreignApi);
    assert.deepEqual(other.data.map(row => row._id), [foreign._id]);
  });

  await t.test("bank access and editing are independent of ordinary record access", async () => {
    const normal = (await get(`/vehicle-owners/${paid._id}`)).data;
    assert.equal(normal.accountNumber, "••••7890");
    const full = (await get(`/vehicle-owners/${paid._id}?includeBank=true`)).data;
    assert.equal(full.accountNumber, "001234567890"); assert.equal(full.bankName, "Test Bank");
    const noBank = (await get(`/vehicle-owners/${paid._id}`, viewApi)).data;
    for (const field of ["accountNumber", "accountHolderName", "bankName", "ifscCode", "upiId", "accountNumberEnc"]) assert.equal(noBank[field], undefined);
    assert.equal((await viewApi("GET", `/vehicle-owners/${paid._id}?includeBank=true`)).status, 403);
    assert.equal((await editApi("PATCH", `/vehicle-owners/${paid._id}`, { version: paid.version, bankName: "Not allowed" })).status, 403);
    assert.equal((await editApi("POST", "/vehicle-owners", body(vehicles[5], { accountNumber: "001234567890" }))).status, 403);
    await grant(adminApi, "OPERATIONS", { [permissions.editBank]: true });
    const updated = await editApi("PATCH", `/vehicle-owners/${paid._id}`, { version: normal.version, bankName: "Updated Bank" });
    assert.equal(updated.status, 200, JSON.stringify(updated.json)); assert.equal(updated.json.data.bankName, undefined);
    assert.equal(updated.json.data.updatedBy, editor.user.id); assert.equal(updated.json.data.createdBy, paid.createdBy);
    assert.equal(updated.json.data.createdAt, paid.createdAt);
    assert.equal((await get(`/vehicle-owners/${paid._id}?includeBank=true`)).data.bankName, "Updated Bank");
  });

  await t.test("ordinary bad input returns useful 400/404 responses and never echoes account inputs", async () => {
    for (const path of ["/vehicle-owners/bad", "/vehicle-owners?month=13", "/vehicle-owners?year=0", "/vehicle-owners?limit=101",
      "/vehicle-owners?page=-1", "/vehicle-owners?paymentStatus=FAKE", "/vehicle-owners?vehicleType=truck", "/vehicle-owners?sortBy=password",
      "/vehicle-owners?search=a&search=b", "/vehicle-owners?month[$gt]=1", "/vehicle-owners/summary?month=11",
      "/vehicle-owners/vehicle-options?limit=51", `/vehicle-owners/${paid._id}?includeBank=maybe`]) {
      const result = await api("GET", path); assert.equal(result.status, 400, `${path}: ${JSON.stringify(result.json)}`); assert.equal(result.json.stack, undefined);
    }
    for (const invalid of [{ ownerName: " " }, { ownerContactNumber: 9876543210 }, { carRent: -1 }, { actualAmountPaid: "not money" },
      { actualAmountPaid: "1.001" }, { month: true }, { month: 13 }, { year: null }, { applicableDays: 31 },
      { applicableDays: 5, availableDays: 6 }, { payable: 1 }, { createdBy: foreignAdmin.user.id },
      { vehicleId: "bad" }, { accountNumber: "12345678BAD" }, { ifscCode: "bad" }, { accountNumberEnc: "plaintext" }]) {
      const result = await api("POST", "/vehicle-owners", body(vehicles[5], invalid));
      assert.equal(result.status, 400, JSON.stringify({ invalid, response: result.json }));
      assert.doesNotMatch(JSON.stringify(result.json), /12345678BAD|accountNumberEnc|CastError|stack|ciphertext/);
    }
    assert.equal((await api("POST", "/vehicle-owners", body(deleted))).status, 404);
    const badDays = await api("POST", "/vehicle-owners", body(vehicles[5], { applicableDays: 5, availableDays: 6 }));
    assert.ok(badDays.json.fieldErrors.availableDays, "cross-field errors identify the input that needs correction");
    assert.equal((await api("GET", `/vehicle-owners/${new mongoose.Types.ObjectId()}`)).status, 404);
    assert.equal((await api("PATCH", `/vehicle-owners/${paid._id}`, { remarks: "Missing version" })).status, 400);
    assert.equal((await viewApi("POST", "/vehicle-owners", body(vehicles[5]))).status, 403);
    assert.equal((await viewApi("PATCH", `/vehicle-owners/${paid._id}`, { version: paid.version, remarks: "No edit" })).status, 403);
  });

  await t.test("duplicate requests, relink collisions and concurrent creates return 409", async () => {
    const duplicate = await api("POST", "/vehicle-owners", body());
    assert.equal(duplicate.status, 409); assert.equal(duplicate.json.code, "DUPLICATE_VEHICLE_PERIOD");
    const collision = await api("PATCH", `/vehicle-owners/${partial._id}`, { version: partial.version, vehicleId: paid.vehicleId });
    assert.equal(collision.status, 409);
    assert.equal((await get(`/vehicle-owners/${partial._id}`)).data.vehicleId, partial.vehicleId);
    const results = await Promise.all([api("POST", "/vehicle-owners", body(vehicles[5], { month: 9 })), api("POST", "/vehicle-owners", body(vehicles[5], { month: 9 }))]);
    assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
  });

  await t.test("updates recalculate totals, change period/vehicle and preserve history with optimistic concurrency", async () => {
    const latest = (await get(`/vehicle-owners/${paid._id}`)).data;
    const stale = await api("PATCH", `/vehicle-owners/${paid._id}`, { version: paid.version, remarks: "stale" });
    assert.equal(stale.status, 409); assert.equal(stale.json.code, "EDIT_CONFLICT");
    const changes = await Promise.all([100, 200].map(amount => api("PATCH", `/vehicle-owners/${paid._id}`, { version: latest.version, actualAmountPaid: amount })));
    assert.deepEqual(changes.map(result => result.status).sort(), [200, 409]);
    const saved = changes.find(result => result.status === 200).json.data;
    assert.equal(saved.createdBy, paid.createdBy); assert.equal(saved.createdAt, paid.createdAt);
    assert.equal(saved.balance, 7950 - saved.actualAmountPaid); assert.equal(saved.paymentStatus, "PARTIALLY_PAID");
    const period = await api("PATCH", `/vehicle-owners/${paid._id}`, { version: saved.version, month: 2, year: 2027 });
    assert.equal(period.status, 200, JSON.stringify(period.json)); assert.equal(period.json.data.applicableDays, 28); assert.equal(period.json.data.availableDays, 28);
    assert.equal(period.json.data.carRent, paid.carRent, "calendar changes do not prorate rent");
    const linked = await api("PATCH", `/vehicle-owners/${paid._id}`, { version: period.json.data.version, vehicleId: partial.vehicleId,
      ownerName: "Updated Owner", ownerContactNumber: "+919876543210", alternateContactNumber: "9876543211", ownerAddress: "Guwahati",
      carRent: 100, extraPaidLastMonth: 90, newExpenseMade: 40, actualAmountPaid: 0, remarks: "Manual adjustment", applicableDays: 15, availableDays: 10 });
    assert.equal(linked.status, 200, JSON.stringify(linked.json)); assert.equal(linked.json.data.category, "bike");
    assert.equal(linked.json.data.ratePerDay, 300); assert.equal(Object.hasOwn(linked.json.data, "maxRevenue"), false); assert.equal(Object.hasOwn(linked.json.data, "availableCarRevenue"), false);
    assert.equal(linked.json.data.excessDeductionCredit, 30); assert.equal(linked.json.data.extraPaymentMade, 30, "signed net rent preserves the authorized overpayment formula");
    const nextMonth = await create(vehicles[1], { month: 3 });
    assert.equal(nextMonth.extraPaidLastMonth, 0, "no automatic previous-month carry");
    await Vehicle.updateOne({ _id: vehicles[1]._id }, { $set: { displayName: "Renamed historical bike", isDeleted: true } });
    const renamed = await get("/vehicle-owners?month=2&year=2027&search=Renamed%20historical");
    assert.equal(renamed.total, 1); assert.equal(renamed.data[0].vehicleName, "Activa Bike");
    assert.equal(renamed.data[0].vehicle.displayName, "Renamed historical bike");
    const history = await api("PATCH", `/vehicle-owners/${paid._id}`, { version: linked.json.data.version, remarks: "Keep historical record" });
    assert.equal(history.status, 200, JSON.stringify(history.json));
    assert.equal((await api("POST", "/vehicle-owners", body(vehicles[1], { month: 4 }))).status, 404);
    assert.equal((await api("DELETE", `/vehicle-owners/${paid._id}`)).status, 404);
  });

  await t.test("bank configuration and unexpected failures are safe; manual records have no payment side effects", async () => {
    const configured = process.env.EXPENSE_ENC_KEY;
    try {
      delete process.env.EXPENSE_ENC_KEY;
      const unavailable = await api("POST", "/vehicle-owners", body(vehicles[5], { month: 10, accountNumber: "001234567890" }));
      assert.equal(unavailable.status, 503); assert.doesNotMatch(JSON.stringify(unavailable.json), /001234567890|ciphertext|stack/);
      await create(vehicles[5], { month: 10 });
    } finally { process.env.EXPENSE_ENC_KEY = configured; }
    const original = VehicleOwner.findOne;
    try {
      VehicleOwner.findOne = () => { throw new Error("private-connection-and-account-number"); };
      const failed = await api("GET", `/vehicle-owners/${paid._id}`);
      assert.equal(failed.status, 500); assert.doesNotMatch(JSON.stringify(failed.json), /private-connection|stack/);
    } finally { VehicleOwner.findOne = original; }
    const after = await Promise.all(unchangedFinanceCollections.map(name => ctx.mongoose.connection.db.collection(name).countDocuments()));
    assert.deepEqual(after, beforeFinance);
    const response = await api("GET", "/vehicle-owners"); assert.equal(response.headers.get("cache-control"), "private, no-store");
  });
  await t.test("legacy revenue inputs are discarded and never returned or persisted on create/edit", async () => {
    const obsolete = { maxRevenue: "invalid old value", availableCarRevenue: 999, maximumRevenue: 888, availableRevenue: 777, max_revenue: 666, available_car_revenue: 555 };
    const result = await adminApi("POST", "/vehicle-owners", body(vehicles[0], { month: 1, year: 2030, rate: 1000, carRent: 1000, ...obsolete }));
    assert.equal(result.status, 201, JSON.stringify(result.json));
    assert.equal(result.json.data.ratePerDay, 1000);
    const edited = await adminApi("PATCH", `/vehicle-owners/${result.json.data._id}`, { version: result.json.data.version, remarks: "Legacy client", ...obsolete });
    assert.equal(edited.status, 200, JSON.stringify(edited.json));
    const raw = await VehicleOwner.collection.findOne({ _id: new mongoose.Types.ObjectId(result.json.data._id) });
    for (const key of Object.keys(obsolete)) {
      assert.equal(Object.hasOwn(result.json.data, key), false, key); assert.equal(Object.hasOwn(edited.json.data, key), false, key); assert.equal(Object.hasOwn(raw, key), false, key);
    }
    assert.equal(raw.ratePerDay, 1000); assert.equal(raw.carRent, 1000); assert.equal(raw.actualAmountPaid, 0);
  });
});
