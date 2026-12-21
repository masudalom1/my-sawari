import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestApp, client, createUserAndLogin, jpegBlob } from "./helpers/harness.mjs";
import { applyVehicleOwnerIndexes } from "../scripts/migrate-vehicle-owner-indexes.mjs";
import { normalizeOwnerExpense, OWNER_EXPENSE_TYPES } from "../src/utils/vehicleOwnerExpense.js";
import { currentIndiaDate } from "../src/utils/indiaDateRange.js";

const input = overrides => ({ vehicleId: "0123456789abcdef01234567", ownerVersion: 0, clientRequestId: randomUUID(),
  expenseType: "repair", expenseDate: "2026-01-02", amount: "10000", borneBy: "mix", companyShare: "6000", ownerShare: "4000",
  paidBy: "company", hasDowntime: false, remarks: "Repair bill allocation", ...overrides });

test("owner expense allocation separates responsibility from actual payments using paise", () => {
  const paidByCompany = normalizeOwnerExpense(input());
  assert.equal(paidByCompany.recoverableFromOwnerPaise, 400000);
  const ownSharePaid = normalizeOwnerExpense(input({ paidBy: "both", companyPaid: 6000, ownerPaid: 4000 }));
  assert.equal(ownSharePaid.recoverableFromOwnerPaise, 0); assert.equal(ownSharePaid.reimbursableToOwnerPaise, 0);
  const ownerPaid = normalizeOwnerExpense(input({ paidBy: "owner" }));
  assert.equal(ownerPaid.reimbursableToOwnerPaise, 600000); assert.equal(ownerPaid.recoverableFromOwnerPaise, 0);
  const pennies = normalizeOwnerExpense(input({ amount: "10.29", companyShare: "6.13", ownerShare: "4.16" }));
  assert.equal(pennies.recoverableFromOwnerPaise, 416);
  for (const [borneBy, company, owner] of [["company", 1000000, 0], ["owner", 0, 1000000]]) {
    const result = normalizeOwnerExpense(input({ borneBy, companyShare: undefined, ownerShare: undefined }));
    assert.equal(result.companySharePaise, company); assert.equal(result.ownerSharePaise, owner);
  }
});

test("expense validation rejects invalid splits, amounts and dates and calculates only explicit downtime", () => {
  for (const patch of [{ amount: -1 }, { amount: "10.001" }, { amount: "1e3" }, { amount: 0 }, { amount: 500001 },
    { ownerShare: 3999 }, { paidBy: "both", companyPaid: 6000, ownerPaid: 3000 }, { paidBy: "both", companyPaid: 10000, ownerPaid: 0 },
    { expenseDate: "2026-02-30" }, { expenseDate: "9999-01-01" }, { remarks: "" }, { expenseType: "unknown" },
    { hasDowntime: true }, { maintenanceStartDate: "2026-01-01" }, { payable: 1 }, { ownerShare: null }]) {
    assert.throws(() => normalizeOwnerExpense(input(patch)), undefined, JSON.stringify(patch));
  }
  const noDowntime = normalizeOwnerExpense(input({ expenseType: "insurance" })); assert.equal(noDowntime.maintenanceDays, 0);
  const downtime = normalizeOwnerExpense(input({ hasDowntime: true, maintenanceStartDate: "2024-02-28", maintenanceEndDate: "2024-03-01" }));
  assert.equal(downtime.maintenanceDays, 3);
  assert.equal(normalizeOwnerExpense(input({ hasDowntime: true, maintenanceStartDate: "2026-01-01", maintenanceEndDate: "2026-01-01" })).maintenanceDays, 1);
});

test("vehicle owner expenses reuse the Expense collection with atomic, scoped and idempotent recording", async t => {
  const ctx = await startTestApp({ EXPENSE_ENC_KEY: "owner-expense-test-only-key" }); t.after(() => ctx.stop());
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");
  const { default: VehicleOwner } = await import("../src/models/vehicleOwner.model.js");
  const { default: Expense } = await import("../src/models/Expense.js");
  const { default: RolePermission } = await import("../src/models/rolePermission.model.js");
  const { default: User } = await import("../src/models/user.model.js");
  await applyVehicleOwnerIndexes(ctx.mongoose.connection.db); await Expense.createIndexes();
  const actor = await createUserAndLogin(ctx.base), api = client(ctx.base, actor.token);
  const reviewer = await createUserAndLogin(ctx.base), reviewerApi = client(ctx.base, reviewer.token);
  const historyReader = await createUserAndLogin(ctx.base, { role: "FLEET_MANAGER" });
  await RolePermission.create({ businessName: "Test Rentals", role: "FLEET_MANAGER", permissions: { "page.vehicleOwners.view": true }, updatedBy: actor.user.id });
  const other = await createUserAndLogin(ctx.base, { role: "OPERATIONS", businessName: "Other Business" });
  const denied = await createUserAndLogin(ctx.base, { role: "FLEET_MANAGER", businessName: "Expense Owner Business" });
  const ownerViewer = await User.findById(denied.user.id);
  await RolePermission.create({ businessName: ownerViewer.businessName, role: ownerViewer.role,
    permissions: { "page.vehicleOwners.view": true }, updatedBy: actor.user.id });
  const vehicle = await Vehicle.create({ company: actor.user.id, createdBy: actor.user.id, vehicleName: "Expense Car", displayName: "Current Display Name",
    vehicleNumber: "AS01EX1234", manufacturer: "Maruti", category: "car", vehicleType: "Hatchback", fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5, pricePerDay: 500 });
  const today = currentIndiaDate(), period = today.split("-").map(Number);
  const owner = await VehicleOwner.create({ vehicleId: vehicle._id, ownerName: "Selected Owner", ownerContactNumber: "9876543210",
    year: period[0], month: period[1], rate: 11000, carRent: 11000, newExpenseMade: 500, actualAmountPaid: 2000, createdBy: actor.user.id, updatedBy: actor.user.id });
  const path = `/vehicle-owners/${owner._id}/expenses`;
  const payload = async patch => input({ vehicleId: String(vehicle._id), ownerVersion: (await VehicleOwner.findById(owner._id)).__v, expenseDate: today, ...patch });
  const form = (body, withReceipt = false) => {
    const result = new FormData();
    for (const [key, value] of Object.entries(body)) if (value !== undefined) result.append(key, String(value));
    if (withReceipt) result.append("receipt", jpegBlob(), "bill.jpg");
    return result;
  };
  const totals = async () => {
    const row = await VehicleOwner.findById(owner._id).lean();
    return Object.fromEntries(["rate", "carRent", "newExpenseMade", "actualAmountPaid", "payable", "balance", "availableDays", "applicableDays", "maxRevenue", "availableCarRevenue", "paymentStatus"].map(key => [key, row[key]]));
  };
  const originalTotals = await totals(); let savedId;
  await t.test("authentication, existing grants and fleet scope are checked before uploads", async () => {
    assert.equal((await client(ctx.base)("POST", path, form(await payload()))).status, 401);
    assert.equal((await client(ctx.base, denied.token)("POST", path, form(await payload(), true))).status, 403);
    assert.equal((await client(ctx.base, other.token)("POST", path, form(await payload(), true))).status, 403);
    const outsider = await User.findById(other.user.id);
    await RolePermission.create({ businessName: outsider.businessName, role: outsider.role,
      permissions: { "page.vehicleOwners.view": true, "page.expense.create": true }, updatedBy: actor.user.id });
    assert.equal((await client(ctx.base, other.token)("POST", path, form(await payload(), true))).status, 404);
    assert.equal(ctx.cloudinary.uploads, 0);
  });
  await t.test("records actual identity and net obligations without changing rent, payments, availability or maintenance", async () => {
    const beforeVehicle = await Vehicle.findById(vehicle._id).lean();
    const response = await api("POST", path, form(await payload({ hasDowntime: true, maintenanceStartDate: "2024-02-28", maintenanceEndDate: "2024-03-01" }), true));
    assert.equal(response.status, 201, JSON.stringify(response.json)); savedId = response.json.data._id;
    assert.equal(response.json.data.ownerName, owner.ownerName); assert.equal(response.json.data.vehicleName, vehicle.displayName);
    assert.equal(response.json.data.recoverableFromOwner, 4000); assert.equal(response.json.data.settlementHandling, "MANUAL_REVIEW");
    assert.match(response.json.data.receipt.url, /^\/vehicle-owners\//);
    assert.doesNotMatch(JSON.stringify(response.json), /res\.cloudinary|accountNumber|publicId/);
    assert.deepEqual(await totals(), originalTotals); assert.deepEqual(await Vehicle.findById(vehicle._id).lean(), beforeVehicle);
    for (const name of ["paymenthistories", "maintenances", "wallets", "wallettransactions"]) assert.equal(await ctx.mongoose.connection.db.collection(name).countDocuments(), 0);
    assert.equal((await Expense.collection.findOne({ _id: new ctx.mongoose.Types.ObjectId(savedId) })).status, "recorded");
    const stored = await Expense.collection.findOne({ _id: new ctx.mongoose.Types.ObjectId(savedId) });
    assert.equal(String(stored.requestedBy), actor.user.id); assert.equal(String(stored.updatedBy), actor.user.id);
    assert.equal(stored.ownerExpense.ownerMonth, period[1]); assert.equal(stored.ownerExpense.ownerYear, period[0]);
    assert.equal(stored.ownerExpense.maintenanceStartDate, "2024-02-28"); assert.equal(stored.ownerExpense.maintenanceEndDate, "2024-03-01");
    assert.equal(stored.ownerExpense.maintenanceDays, 3); assert.equal(response.json.data.maintenanceDays, 3);
    for (const key of ["companySharePaise", "ownerSharePaise", "companyPaidPaise", "ownerPaidPaise", "recoverableFromOwnerPaise", "reimbursableToOwnerPaise"]) assert.ok(Number.isSafeInteger(stored.ownerExpense[key]));
    assert.equal(stored.expenseAt.toISOString(), new Date(`${today}T00:00:00+05:30`).toISOString());
    assert.ok(stored.createdAt instanceof Date); assert.ok(stored.updatedAt instanceof Date);
    assert.equal(response.json.data.createdBy, actor.user.id); assert.equal(response.json.data.updatedBy, actor.user.id);
    assert.deepEqual(response.json.data.ownerPeriod, { year: period[0], month: period[1] });
  });
  await t.test("retries and simultaneous duplicate requests produce one expense and leave the owner record unchanged", async () => {
    const body = await payload({ amount: "10.29", companyShare: "6.13", ownerShare: "4.16" });
    const beforeOwner = await VehicleOwner.findById(owner._id).lean();
    const results = await Promise.all([api("POST", path, form(body)), api("POST", path, form(body))]);
    assert.deepEqual(results.map(row => row.status).sort(), [200, 201], JSON.stringify(results));
    assert.equal(results[0].json.data._id, results[1].json.data._id);
    assert.deepEqual(await VehicleOwner.findById(owner._id).lean(), beforeOwner);
    assert.equal(await Expense.countDocuments({ recordType: "vehicle_owner", clientRequestId: body.clientRequestId }), 1);
    const conflict = await api("POST", path, form({ ...body, remarks: "A different expense" })); assert.equal(conflict.status, 409);
    assert.deepEqual(await totals(), originalTotals);
  });
  await t.test("paid owner shares do not become recoveries and company obligations are recorded separately", async () => {
    const ownShare = await api("POST", path, form(await payload({ paidBy: "both", companyPaid: 6000, ownerPaid: 4000 })));
    assert.equal(ownShare.status, 201, JSON.stringify(ownShare.json)); assert.equal(ownShare.json.data.recoverableFromOwner, 0);
    const companyDebt = await api("POST", path, form(await payload({ paidBy: "owner" })));
    assert.equal(companyDebt.status, 201); assert.equal(companyDebt.json.data.reimbursableToOwner, 6000);
    assert.equal(companyDebt.json.data.recoverableFromOwner, 0); assert.deepEqual(await totals(), originalTotals);
  });
  await t.test("every requested expense type, including Other, saves without inventing payment-request fields", async () => {
    for (const expenseType of Object.keys(OWNER_EXPENSE_TYPES)) {
      const response = await api("POST", path, form(await payload({ expenseType, amount: 1, borneBy: "company", companyShare: undefined, ownerShare: undefined })));
      assert.equal(response.status, 201, `${expenseType}: ${JSON.stringify(response.json)}`);
      assert.equal(response.json.data.adjustment.status, "NOT_REQUIRED");
    }
    const badReceipt = form(await payload()); badReceipt.append("receipt", new Blob(["text"], { type: "text/plain" }), "bill.txt");
    assert.equal((await api("POST", path, badReceipt)).status, 400);
  });
  await t.test("invalid, stale or mismatched inputs are refused and rejected uploaded bills are cleaned", async () => {
    const beforeCount = await Expense.countDocuments({ recordType: "vehicle_owner" });
    for (const patch of [{ amount: -1 }, { companyShare: 6001 }, { vehicleId: String(new ctx.mongoose.Types.ObjectId()) }, { ownerVersion: 999 },
      { ownerName: "Forged identity" }, { createdBy: reviewer.user.id }, { updatedBy: reviewer.user.id }, { ownerMonth: 1 }, { attachments: "https://example.com/forged.jpg" }]) {
      const response = await api("POST", path, form(await payload(patch), true));
      assert.ok([400, 409].includes(response.status), JSON.stringify(response));
    }
    assert.equal(await Expense.countDocuments({ recordType: "vehicle_owner" }), beforeCount);
    assert.ok(ctx.cloudinary.destroyed.length >= 5); assert.deepEqual(await totals(), originalTotals);
  });
  await t.test("employee expense queries, totals and finance actions exclude owner costs", async () => {
    assert.equal(await Expense.countDocuments(), 0); assert.equal(await Expense.findById(savedId), null);
    assert.deepEqual(await Expense.aggregate([{ $group: { _id: null, amount: { $sum: "$amount" } } }]), []);
    const legacy = await api("GET", "/expenses?limit=20"); assert.equal(legacy.status, 200, JSON.stringify(legacy.json)); assert.equal(legacy.json.data.length, 0);
    for (const action of ["approve", "reject", "transfer"]) assert.equal((await api("PATCH", `/expenses/${savedId}/${action}`, { approvedAmount: 10000, reason: "Should never transfer", method: "cash", confirmed: true })).status, 404);
    const immutable = await Expense.findOne({ _id: savedId, recordType: "vehicle_owner" }); immutable.note = "Edited";
    await assert.rejects(immutable.save());
    await assert.rejects(immutable.save({ validateBeforeSave: false }), /require backend validation/);
    await assert.rejects(immutable.deleteOne(), /cannot be deleted/);
    await assert.rejects(Expense.updateOne({ recordType: "vehicle_owner", _id: savedId }, { $set: { amount: 1 } }), /cannot be overwritten/);
  });
  await t.test("owner expense reads are scoped, paginated and omit bank/storage fields", async () => {
    const response = await api("GET", `${path}?limit=2`);
    assert.equal(response.status, 200); assert.equal(response.json.data.length, 2); assert.equal(response.json.hasMore, true);
    assert.doesNotMatch(JSON.stringify(response.json), /"(?:accountNumber|company|publicId|requestedBy)":/);
    assert.equal((await client(ctx.base, other.token)("GET", path)).status, 404);
    assert.equal((await client(ctx.base, other.token)("GET", `${path}/${savedId}/receipt`)).status, 404);
  });
  await t.test("payable rent and history show net pending obligations from the authoritative expense records", async () => {
    const result = await api("GET", `/vehicle-owners/${owner._id}/financial-history`);
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.data.pendingRecovery, 4004.16); assert.equal(result.json.data.pendingReimbursement, 6000);
    assert.equal(result.json.data.pendingNetReimbursement, 1995.84); assert.equal(result.json.data.pendingNetRecovery, 0);
    assert.equal(result.json.data.currentSettlement.balance, 8500);
    assert.equal((await api("GET", `/vehicle-owners/summary?year=${period[0]}&month=${period[1]}`)).json.data.totalPayable, 10500);
    assert.equal(result.json.data.expenses[0].adjustment.status === "PENDING" || result.json.data.expenses[0].adjustment.status === "NOT_REQUIRED", true);
  });
  await t.test("authorized manual deductions and reimbursements recalculate once and keep an immutable application audit", async () => {
    const applyPath = `${path}/${savedId}/apply`, original = await VehicleOwner.findById(owner._id);
    const applyBody = { settlementId: String(owner._id), version: original.__v };
    assert.equal((await client(ctx.base, denied.token)("POST", applyPath, applyBody)).status, 403);
    const results = await Promise.all([api("POST", applyPath, applyBody), api("POST", applyPath, applyBody)]);
    assert.ok(results.every(result => result.status === 200), JSON.stringify(results));
    assert.equal(results.filter(result => result.json.duplicate).length, 1);
    const deducted = await VehicleOwner.findById(owner._id);
    assert.equal(deducted.newExpenseMade, 4500); assert.equal(deducted.carRent, 11000);
    assert.equal(deducted.payable, 6500); assert.equal(deducted.balance, 4500);
    const applied = (await Expense.findOne({ _id: savedId, recordType: "vehicle_owner" })).ownerExpense.adjustment;
    assert.equal(applied.status, "APPLIED"); assert.equal(String(applied.appliedBy), actor.user.id);
    assert.ok(applied.appliedAt); assert.equal(applied.before.payable, 10500); assert.equal(applied.after.payable, 6500);
    const reimbursement = await Expense.findOne({ recordType: "vehicle_owner", "ownerExpense.paidBy": "owner" });
    const response = await reviewerApi("POST", `${path}/${reimbursement._id}/apply`, { settlementId: String(owner._id), version: deducted.__v });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    const reimbursed = await VehicleOwner.findById(owner._id);
    assert.equal(reimbursed.expenseReimbursement, 6000); assert.equal(reimbursed.carRent, 11000);
    assert.equal(reimbursed.payable, 12500); assert.equal(reimbursed.balance, 10500);
    const summary = await api("GET", `/vehicle-owners/summary?year=${period[0]}&month=${period[1]}`);
    assert.equal(summary.json.data.totalPayable, 12500); assert.equal(summary.json.data.totalBalance, 10500);
    assert.equal(reimbursed.availableDays, original.availableDays); assert.equal(reimbursed.actualAmountPaid, original.actualAmountPaid);
    const costAfter = await Expense.collection.findOne({ _id: reimbursement._id });
    assert.equal(String(costAfter.requestedBy), actor.user.id); assert.equal(String(costAfter.updatedBy), reviewer.user.id);
    assert.equal(String(costAfter.ownerExpense.adjustment.appliedBy), reviewer.user.id);
    assert.equal(response.json.data.expense.createdBy, actor.user.id); assert.equal(response.json.data.expense.updatedBy, reviewer.user.id);
    assert.ok(new Date(response.json.data.expense.updatedAt) >= new Date(response.json.data.expense.createdAt));
    const retry = await reviewerApi("POST", `${path}/${reimbursement._id}/apply`, { settlementId: String(owner._id), version: deducted.__v });
    assert.equal(retry.status, 200); assert.equal(retry.json.duplicate, true);
    assert.deepEqual(await Expense.collection.findOne({ _id: reimbursement._id }), costAfter);
    const audited = await Expense.findOne({ recordType: "vehicle_owner", _id: reimbursement._id });
    audited.$locals.applyOwnerAdjustment = true; audited.ownerExpense.adjustment = { ...audited.ownerExpense.adjustment.toObject(), appliedByName: "Rewritten audit" };
    await assert.rejects(audited.save(), /cannot be overwritten/);
    for (const name of ["paymenthistories", "wallettransactions", "maintenances"]) assert.equal(await ctx.mongoose.connection.db.collection(name).countDocuments(), 0);
  });
  await t.test("ordinary edits cannot erase tracked deductions, forge reimbursements or move an adjusted settlement", async () => {
    const before = await VehicleOwner.findById(owner._id).lean();
    for (const patch of [{ newExpenseMade: 0 }, { expenseReimbursement: 0 }, { appliedExpenseDeductions: 0 },
      { month: period[1] === 1 ? 12 : period[1] - 1, year: period[1] === 1 ? period[0] - 1 : period[0] }]) {
      const response = await api("PATCH", `/vehicle-owners/${owner._id}`, { version: before.__v, ...patch });
      assert.equal(response.status, patch.month ? 409 : 400, JSON.stringify(response.json));
      assert.deepEqual(await VehicleOwner.findById(owner._id).lean(), before);
    }
    const pending = await Expense.findOne({ recordType: "vehicle_owner", "ownerExpense.adjustment.status": "PENDING" });
    assert.equal((await api("POST", `${path}/${pending._id}/apply`, { settlementId: String(owner._id), version: 999 })).status, 409);
    assert.equal((await Expense.findOne({ _id: pending._id, recordType: "vehicle_owner" })).ownerExpense.adjustment.status, "PENDING");
  });
  await t.test("authorized receipts use the existing authenticated image reader", async () => {
    const { default: axios } = await import("axios"); const previous = axios.get;
    axios.get = async (url, options) => url.startsWith("https://res.cloudinary.com/")
      ? { data: Buffer.from([255, 216, 255, 224]), headers: { "content-type": "image/jpeg" } } : previous(url, options);
    try {
      const result = await api("GET", `${path}/${savedId}/receipt`);
      assert.equal(result.status, 200); assert.equal(result.headers.get("content-type"), "image/jpeg");
      assert.match(result.headers.get("cache-control"), /no-store/);
    } finally { axios.get = previous; }
  });
  await t.test("older expense documents remain readable and applicable without backfilling history", async () => {
    const legacy = await Expense.collection.findOne({ _id: new ctx.mongoose.Types.ObjectId(savedId) });
    legacy._id = new ctx.mongoose.Types.ObjectId(); legacy.refNo = "EXP-LEGACY-OWNER"; legacy.clientRequestId = randomUUID();
    delete legacy.updatedBy; delete legacy.ownerExpense.ownerMonth; delete legacy.ownerExpense.ownerYear;
    legacy.ownerExpense.adjustment = { status: "PENDING", kind: "DEDUCTION", amountPaise: legacy.ownerExpense.recoverableFromOwnerPaise };
    await Expense.collection.insertOne(legacy);
    const history = await api("GET", `${path}?limit=100`), cost = history.json.data.find(row => row._id === String(legacy._id));
    assert.equal(history.status, 200); assert.equal(cost.ownerPeriod, null); assert.equal(cost.updatedBy, actor.user.id);
    assert.deepEqual(await Expense.collection.findOne({ _id: legacy._id }), legacy);
    const target = await VehicleOwner.findById(owner._id);
    const applied = await reviewerApi("POST", `${path}/${legacy._id}/apply`, { settlementId: String(owner._id), version: target.__v });
    assert.equal(applied.status, 200, JSON.stringify(applied.json));
    assert.equal(applied.json.data.expense.createdBy, actor.user.id); assert.equal(applied.json.data.expense.updatedBy, reviewer.user.id);
    assert.equal(applied.json.data.expense.ownerPeriod, null);
  });
  await t.test("expense snapshots and receipts survive ownership edits and vehicle relinking without charging another relationship", async () => {
    const makeVehicle = (vehicleNumber, company = actor.user.id) => Vehicle.create({ company, createdBy: actor.user.id, vehicleName: "History Vehicle", vehicleNumber,
      manufacturer: "Maruti", category: "car", vehicleType: "Hatchback", fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5 });
    const firstVehicle = await makeVehicle("AS01HX1234"), secondVehicle = await makeVehicle("AS01HX1235", other.user.id);
    const original = await VehicleOwner.create({ vehicleId: firstVehicle._id, ownerName: "Original History Owner", ownerContactNumber: "9876543211",
      year: period[0], month: period[1], carRent: 10000, createdBy: actor.user.id, updatedBy: actor.user.id });
    const originalPath = `/vehicle-owners/${original._id}/expenses`;
    const body = await payload({ vehicleId: String(firstVehicle._id), ownerVersion: original.__v });
    const saved = await api("POST", originalPath, form(body, true)); assert.equal(saved.status, 201, JSON.stringify(saved.json));
    const expenseId = new ctx.mongoose.Types.ObjectId(saved.json.data._id), before = await Expense.collection.findOne({ _id: expenseId });
    const moved = await api("PATCH", `/vehicle-owners/${original._id}`, { version: original.__v, vehicleId: String(secondVehicle._id), ownerName: "Edited Owner", ownerContactNumber: "9876543212" });
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    const newOwner = await VehicleOwner.create({ vehicleId: firstVehicle._id, ownerName: "New Vehicle Owner", ownerContactNumber: "9876543213",
      year: period[0], month: period[1], carRent: 12000, actualAmountPaid: 12000, createdBy: actor.user.id, updatedBy: actor.user.id });
    const newOwnerBefore = await VehicleOwner.findById(newOwner._id).lean();
    const list = await api("GET", originalPath); assert.equal(list.status, 200); assert.equal(list.json.data.length, 1);
    assert.equal(list.json.data[0].vehicleId, String(firstVehicle._id)); assert.equal(list.json.data[0].ownerName, original.ownerName);
    assert.equal(list.json.data[0].ownerContactNumber, original.ownerContactNumber);
    const history = await api("GET", `/vehicle-owners/${original._id}/financial-history`);
    assert.equal(history.status, 200); assert.equal(history.json.data.expenses[0]._id, saved.json.data._id);
    assert.equal(history.json.data.expenses[0].matchesCurrentOwnership, false); assert.equal(history.json.data.pendingRecovery, 0);
    // Moving the row into another business does not expose the original
    // business's costs or receipts through the row's new scope.
    const otherApi = client(ctx.base, other.token), scopedList = await otherApi("GET", originalPath);
    assert.equal(scopedList.status, 200); assert.deepEqual(scopedList.json.data, []);
    const scopedHistory = await otherApi("GET", `/vehicle-owners/${original._id}/financial-history`);
    assert.equal(scopedHistory.status, 200); assert.deepEqual(scopedHistory.json.data.expenses, []);
    assert.equal((await otherApi("GET", saved.json.data.receipt.url)).status, 404);
    const nextHistory = await api("GET", `/vehicle-owners/${newOwner._id}/financial-history`);
    assert.equal(nextHistory.status, 200); assert.deepEqual(nextHistory.json.data.expenses, []); assert.equal(nextHistory.json.data.pendingRecovery, 0);
    for (const target of [moved.json.data, { _id: String(newOwner._id), version: newOwner.__v }]) {
      assert.equal((await api("POST", `/vehicle-owners/${target._id}/expenses/${expenseId}/apply`, { settlementId: target._id, version: target.version })).status, 404);
    }
    const retried = await api("POST", originalPath, form(body, true));
    assert.equal(retried.status, 200); assert.equal(retried.json.data._id, saved.json.data._id);
    const { default: axios } = await import("axios"), previous = axios.get;
    axios.get = async () => ({ data: Buffer.from([255, 216, 255, 224]), headers: { "content-type": "image/jpeg" } });
    try {
      assert.equal((await api("GET", saved.json.data.receipt.url)).status, 200);
      assert.equal((await client(ctx.base, historyReader.token)("GET", saved.json.data.receipt.url)).status, 200);
    } finally { axios.get = previous; }
    // History does not depend on a live vehicle; creation still does.
    await Vehicle.collection.updateOne({ _id: secondVehicle._id }, { $set: { isDeleted: true } });
    assert.equal((await api("GET", originalPath)).status, 200);
    assert.equal((await api("GET", `/vehicle-owners/${original._id}/financial-history`)).status, 200);
    assert.equal((await api("POST", originalPath, form({ ...body, clientRequestId: randomUUID() }))).status, 404);
    assert.deepEqual(await Expense.collection.findOne({ _id: expenseId }), before);
    assert.deepEqual(await VehicleOwner.findById(newOwner._id).lean(), newOwnerBefore);
  });
  await t.test("finalized and historical settlements stay unchanged, including when recording new expenses", async () => {
    const previousMonth = period[1] === 1 ? 12 : period[1] - 1, previousYear = period[1] === 1 ? period[0] - 1 : period[0];
    const historical = await VehicleOwner.create({ vehicleId: vehicle._id, ownerProfileId: owner._id, ownerName: owner.ownerName,
      ownerContactNumber: owner.ownerContactNumber, year: previousYear, month: previousMonth, carRent: 9000, actualAmountPaid: 9000,
      createdBy: actor.user.id, updatedBy: actor.user.id });
    const before = await VehicleOwner.findById(historical._id).lean();
    const response = await api("POST", `/vehicle-owners/${historical._id}/expenses`, form(await payload({ ownerVersion: historical.__v })));
    assert.equal(response.status, 201, JSON.stringify(response.json));
    assert.deepEqual(await VehicleOwner.findById(historical._id).lean(), before);
    assert.equal((await api("POST", `${path}/${response.json.data._id}/apply`, { settlementId: String(historical._id), version: historical.__v })).status, 409);
    const current = await VehicleOwner.findById(owner._id); current.finalizedAt = new Date(); await current.save();
    const currentBefore = await VehicleOwner.findById(owner._id).lean();
    const recorded = await api("POST", path, form(await payload())); assert.equal(recorded.status, 201, JSON.stringify(recorded.json));
    assert.equal((await api("POST", `${path}/${response.json.data._id}/apply`, { settlementId: String(owner._id), version: current.__v })).status, 409);
    assert.deepEqual(await VehicleOwner.findById(owner._id).lean(), currentBefore); assert.deepEqual(await VehicleOwner.findById(historical._id).lean(), before);
  });
  await t.test("saving fails closed when the existing expense idempotency index is unavailable", async () => {
    const indexes = await Expense.collection.indexes();
    const unique = indexes.find(index => index.unique && index.key.clientRequestId === 1);
    await Expense.collection.dropIndex(unique.name);
    try {
      const before = await Expense.countDocuments({ recordType: "vehicle_owner" });
      const result = await api("POST", path, form(await payload(), true));
      assert.equal(result.status, 503, JSON.stringify(result.json));
      assert.equal(await Expense.countDocuments({ recordType: "vehicle_owner" }), before);
    } finally { await Expense.createIndexes(); }
  });
});
