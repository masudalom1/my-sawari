import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, createUserAndLogin, client, jpegBlob } from "./helpers/harness.mjs";
import { applyVehicleOwnerIndexes } from "../scripts/migrate-vehicle-owner-indexes.mjs";
import { normalizeTeamMaintenanceAllocation } from "../src/utils/teamMaintenanceAllocation.js";
import { currentIndiaDate } from "../src/utils/indiaDateRange.js";

test("maintenance parts, labour and configurable responsibility are validated in integer paise", () => {
  const input = { borneBy: "mix", expenseAmount: "80.13", serviceAmount: "20.16", ownerShare: "60.29" };
  assert.deepEqual(normalizeTeamMaintenanceAllocation(input, 80.13, 100.29), { borneBy: "mix", totalPaise: 10029, partsPaise: 8013, servicePaise: 2016, ownerSharePaise: 6029, companySharePaise: 4000 });
  assert.equal(normalizeTeamMaintenanceAllocation({ borneBy: "company" }, 100), null);
  for (const patch of [{ serviceAmount: 20.15 }, { expenseAmount: -1 }, { ownerShare: 100.30 }, { ownerShare: -1 }, { serviceAmount: "1e1" }, { expenseAmount: null }, { serviceAmount: "20.161" }, { ownerShare: undefined }, { payable: 1 }]) {
    assert.throws(() => normalizeTeamMaintenanceAllocation({ ...input, ...patch }, 80.13, 100.29), undefined, JSON.stringify(patch));
  }
});

test("maintenance allocation locks the original expense and adds zero or positive service to the final total", () => {
  for (const borneBy of ["owner", "mix"]) {
    const input = { borneBy, ...(borneBy === "mix" && { ownerShare: "200.29" }) };
    for (const [expenseAmount, serviceAmount] of [["350", "0"], ["350", "100"], ["350", "1.13"]]) {
      const allocation = normalizeTeamMaintenanceAllocation({ ...input, expenseAmount, serviceAmount }, 350);
      assert.equal(allocation.partsPaise, 35000); assert.equal(allocation.partsPaise + allocation.servicePaise, allocation.totalPaise);
    }
    for (const [expenseAmount, serviceAmount] of [["350", "100"], ["0", "0"], ["349.999", "0.001"], ["", "350"], ["350", ""], [-1, 351], [null, 350], [true, 349], [Infinity, 0], ["1e2", 250]]) {
      assert.throws(() => normalizeTeamMaintenanceAllocation({ ...input, expenseAmount, serviceAmount }, 350, 350), { statusCode: 400 });
    }
    for (const approvedAmount of [0, -1, 500000.01, 350.001, "", null, Infinity]) assert.throws(() => normalizeTeamMaintenanceAllocation({ ...input, expenseAmount: 0, serviceAmount: 0 }, approvedAmount), { statusCode: 400 });
  }
});

test("maintenance allocation cannot infer Company from an absent or empty selection", () => {
  for (const value of [undefined, null, {}, { borneBy: "" }, { borneBy: null }]) assert.throws(() => normalizeTeamMaintenanceAllocation(value, 350), { statusCode: 400 });
});

let ctx, api, employee, Expense, Vehicle, Owner, Wallet, Tx, User, serial = 0, actor, year, month, today;
before(async () => {
  ctx = await startTestApp({ EXPENSE_ALLOW_SELF_APPROVE: "false" });
  ({ default: Expense, Wallet, WalletTransaction: Tx } = await import("../src/models/Expense.js"));
  ({ default: Vehicle } = await import("../src/models/vehicle.model.js"));
  ({ default: Owner } = await import("../src/models/vehicleOwner.model.js"));
  ({ default: User } = await import("../src/models/user.model.js"));
  await applyVehicleOwnerIndexes(ctx.mongoose.connection.db); await Expense.createIndexes();
  actor = await createUserAndLogin(ctx.base); api = client(ctx.base, actor.token);
  employee = await createUserAndLogin(ctx.base, { role: "FIELD_EXECUTIVE" });
  today = currentIndiaDate(); [year, month] = today.split("-").map(Number);
}, { timeout: 120000 });
after(async () => ctx?.stop());

async function fixture({ owner = true, paid = 0, finalized = false, source = "request", amount = 10000, receipt = true, requester = employee } = {}) {
  const number = ++serial;
  const vehicle = await Vehicle.create({ company: actor.user.id, createdBy: actor.user.id, vehicleName: `Maintenance Car ${number}`, vehicleNumber: `AS01TM${String(number).padStart(4, "0")}`,
    manufacturer: "Maruti", category: "car", vehicleType: "Hatchback", fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5, pricePerDay: 500 });
  const record = owner ? await Owner.create({ vehicleId: vehicle._id, ownerName: `Owner ${number}`, ownerContactNumber: "9876543210", year, month,
    rate: 23000, carRent: 23000, actualAmountPaid: paid, ...(finalized && { finalizedAt: new Date() }), createdBy: actor.user.id, updatedBy: actor.user.id,
    ownerRentTerms: { version: 1, onboardingDate: `${today.slice(0, 7)}-01`, maintenanceDates: [], deductibleMaintenanceDates: [], refreshedAt: new Date(), refreshedBy: actor.user.id, refreshSource: "AUTHORIZED_ACTION" } }) : null;
  const expense = await Expense.create({ requestedBy: requester.user.id, requestedByName: "Maintenance Staff", category: "bumper_repair", mainCategory: "maintenance",
    vehicle: { id: vehicle._id, number: vehicle.vehicleNumber, name: vehicle.vehicleName }, amount, note: "Verified parts and labour", permissionFrom: { name: "Approver" },
    source, payTo: "other", payee: { type: "garage", name: "Garage" }, ...(source === "request" && { payout: { method: "cash", holderName: "Garage" } }), expenseAt: new Date(),
    ...(receipt && { receipt: typeof receipt === "object" ? receipt : { url: `https://res.cloudinary.com/test-cloud/image/authenticated/my-sawari/expenses/${requester.user.id}/request-bill-${number}.jpg`,
      publicId: `my-sawari/expenses/${requester.user.id}/request-bill-${number}`, fileName: `request-bill-${number}.jpg`, mimeType: "image/jpeg", size: 6 } }) });
  return { expense, vehicle, record, path: `/expenses/${expense._id}` };
}
const allocate = (borneBy = "owner", extra = {}) => ({ approvedAmount: 10000, maintenanceAllocation: { borneBy, expenseAmount: 10000, serviceAmount: 0, ...extra } });
const transfer = path => api("PATCH", `${path}/transfer`, { confirmed: true, method: "cash", note: "Paid garage" });

for (const borneBy of ["owner", "mix"]) test(`${borneBy} approval automatically exposes one complete Team Expense in the existing owner expense and maintenance services`, async () => {
  const f = await fixture({ amount: 250 }), category = borneBy === "mix" ? "brake_pads" : "bumper_repair";
  const categoryLabel = borneBy === "mix" ? "Brake pads" : "Bumper Repair / Clip";
  if (borneBy === "mix") await Expense.updateOne({ _id: f.expense._id }, { $set: { category, categoryLabel } });
  const uploads = ctx.cloudinary.uploads;
  const approval = await api("PATCH", `${f.path}/approve`, { approvedAmount: 350, note: "Verified invoice and service charges",
    maintenanceAllocation: { borneBy, expenseAmount: 250, serviceAmount: 100, ...(borneBy === "mix" && { ownerShare: 123.45 }) } });
  assert.equal(approval.status, 200, JSON.stringify(approval.json)); assert.equal(ctx.cloudinary.uploads, uploads);
  const saved = await Expense.findById(f.expense._id);
  assert.equal(saved.recordType, undefined); assert.equal(await Expense.countDocuments({ "vehicle.id": f.vehicle._id }), 1);
  assert.equal(String(saved.ownerExpense.sourceExpenseId), String(saved._id)); assert.equal(saved.ownerExpense.sourceExpenseReference, saved.refNo);
  assert.equal(saved.ownerExpense.sourceCategoryLabel, "Maintenance"); assert.equal(saved.ownerExpense.sourceSubcategoryLabel, categoryLabel);
  assert.equal(saved.ownerExpense.requestReceipt.publicId, f.expense.receipt.publicId);
  const list = await api("GET", `/vehicle-owners/${f.record._id}/expenses`);
  assert.equal(list.status, 200, JSON.stringify(list.json)); assert.equal(list.json.data.length, 1);
  const records = [list.json.data[0]];
  for (const tab of ["expenses", "maintenance"]) {
    const history = await api("GET", `/vehicle-owners/${f.record._id}/financial-history?view=vehicle&vehicleId=${f.vehicle._id}&tab=${tab}`);
    assert.equal(history.status, 200, JSON.stringify(history.json)); assert.equal(history.json.data.records.length, 1);
    records.push(history.json.data.records[0]);
    assert.equal(history.json.data.summary.totalMaintenanceExpenses, 350);
  }
  const details = await api("GET", `/vehicle-owners/${f.record._id}/financial-history?view=maintenance&vehicleId=${f.vehicle._id}&source=expense&maintenanceId=${saved._id}`);
  assert.equal(details.status, 200, JSON.stringify(details.json)); records.push(details.json.data.record);
  for (const row of records) {
    assert.equal(row._id, String(saved._id)); assert.equal(row.vehicleId, String(f.vehicle._id)); assert.equal(row.ownerId, String(f.record._id));
    assert.equal(row.sourceModule, "Team Expense"); assert.equal(row.sourceType, "team_expense");
    assert.equal(row.sourceExpenseReference, saved.refNo); assert.equal(row.sourceExpenseId, String(saved._id));
    assert.equal(row.expenseDate, currentIndiaDate(saved.expenseAt)); assert.equal(row.expenseCategoryLabel, "Maintenance");
    assert.equal(row.expenseSubcategory, category); assert.equal(row.expenseSubcategoryLabel, categoryLabel);
    assert.deepEqual([row.partsAmount, row.serviceAmount, row.approvedAmount, row.amount], [250, 100, 350, 350]);
    assert.equal(row.borneBy, borneBy); assert.equal(row.ownerShare, borneBy === "owner" ? 350 : 123.45);
    assert.equal(row.companyShare, borneBy === "owner" ? 0 : 226.55);
    assert.equal(row.remarks, f.expense.note); assert.equal(row.approvalNote, "Verified invoice and service charges");
    assert.equal(row.requestedBy, employee.user.id); assert.equal(row.requestedByName, "Maintenance Staff");
    assert.equal(row.approvedBy, actor.user.id); assert.equal(row.approvedByName, saved.approvedBy.name); assert.equal(row.approvedAt, saved.approvedAt.toISOString());
    assert.equal(row.paymentState, "AWAITING_PAYMENT"); assert.equal(row.recoverableFromOwner, 0);
    assert.equal(row.receipt.fileName, f.expense.receipt.fileName); assert.match(row.receipt.url, new RegExp(`/expenses/${saved._id}/receipt$`));
    assert.doesNotMatch(JSON.stringify(row), /res\.cloudinary|publicId|accountNumber/);
  }
  assert.equal((await Owner.findById(f.record._id)).payable, 23000);
});

for (const borneBy of ["owner", "mix"]) test(`${borneBy} approval preserves the actual original requested amount independently of supplied root amount fields`, async () => {
  const f = await fixture({ amount: 100.29 });
  const result = await api("PATCH", `${f.path}/approve`, { approvedAmount: 100.29, amount: 1, requestedAmount: 2,
    originalRequestedAmount: 3, maintenanceAllocation: { borneBy, expenseAmount: 100.29, serviceAmount: 0, ...(borneBy === "mix" && { ownerShare: 60 }) } });
  assert.equal(result.status, 200, JSON.stringify(result.json));
  const saved = await Expense.findById(f.expense._id);
  assert.equal(saved.amount, 100.29); assert.equal(saved.approvedAmount, 100.29); assert.equal(saved.ownerExpense.partsPaise, 10029);
  assert.equal(result.json.data.amount, 100.29); assert.equal(saved.ownerExpense.servicePaise, 0);
});

test("the original Team Expense reference and linked source cannot be renamed or deleted", async () => {
  const f = await fixture(); assert.equal((await api("PATCH", `${f.path}/approve`, allocate())).status, 200);
  const before = await Expense.collection.findOne({ _id: f.expense._id });
  const renamed = await Expense.findById(f.expense._id); renamed.refNo = "EXP-RENAMED";
  await assert.rejects(renamed.save(), /original Team Expense reference/);
  const detached = await Expense.findById(f.expense._id); detached.$locals.teamOwnerAllocationWrite = true;
  detached.ownerExpense.sourceExpenseReference = undefined;
  await assert.rejects(detached.save(), /original Team Expense reference/);
  await assert.rejects(Expense.updateOne({ _id: f.expense._id }, { $set: { refNo: "EXP-RENAMED" } }), /original Team Expense reference/);
  await assert.rejects(Expense.updateOne({ _id: f.expense._id }, { $unset: { "ownerExpense.sourceExpenseReference": "" } }, { teamOwnerAllocationWrite: true }), /assigned only/);
  await assert.rejects(Expense.deleteOne({ _id: f.expense._id }), /linked record cannot be changed or deleted/);
  await assert.rejects((await Expense.findById(f.expense._id)).deleteOne(), /cannot be deleted/);
  assert.deepEqual(await Expense.collection.findOne({ _id: f.expense._id }), before);
  assert.equal((await transfer(f.path)).status, 200);
  const saved = await Expense.findById(f.expense._id);
  assert.equal(saved.ownerExpense.sourceExpenseReference, before.refNo); assert.equal(saved.refNo, before.refNo);
});

test("older linked allocations without the optional source labels remain readable and payable without backfill", async () => {
  const f = await fixture(); assert.equal((await api("PATCH", `${f.path}/approve`, allocate())).status, 200);
  await Expense.collection.updateOne({ _id: f.expense._id }, { $unset: { "ownerExpense.sourceExpenseReference": "", "ownerExpense.sourceCategoryLabel": "", "ownerExpense.sourceSubcategoryLabel": "" } });
  const before = await Expense.collection.findOne({ _id: f.expense._id });
  const list = await api("GET", `/vehicle-owners/${f.record._id}/expenses`);
  assert.equal(list.status, 200); assert.equal(list.json.data[0].sourceModule, "Team Expense"); assert.equal(list.json.data[0].sourceExpenseReference, before.refNo);
  assert.deepEqual(await Expense.collection.findOne({ _id: f.expense._id }), before);
  assert.equal((await transfer(f.path)).status, 200);
  assert.equal((await Expense.findById(f.expense._id)).ownerExpense.sourceExpenseReference, undefined);
});

test("approval rejects malformed allocation envelopes without falling back to Company", async () => {
  const f = await fixture(), before = await Expense.findById(f.expense._id).lean(), rentBefore = await Owner.findById(f.record._id).lean();
  const uploads = ctx.cloudinary.uploads;
  for (const maintenanceAllocation of [null, "", "null", "{", "[]", [], false, 100, {}, { borneBy: "unknown" }]) {
    const response = await api("PATCH", `${f.path}/approve`, { approvedAmount: 10000, maintenanceAllocation });
    assert.equal(response.status, 400, JSON.stringify({ maintenanceAllocation, response: response.json }));
    assert.deepEqual(await Expense.findById(f.expense._id).lean(), before);
  }
  assert.deepEqual(await Owner.findById(f.record._id).lean(), rentBefore); assert.equal(ctx.cloudinary.uploads, uploads);
  assert.equal(await Tx.countDocuments({ "expense.id": f.expense._id }), 0);
});

for (const borneBy of ["owner", "mix"]) test(`${borneBy} approval validates the unrounded approved amount for JSON and multipart requests`, async () => {
  const f = await fixture({ amount: 350 }), before = await Expense.findById(f.expense._id).lean();
  const maintenanceAllocation = { borneBy, expenseAmount: 350, serviceAmount: 0, ...(borneBy === "mix" && { ownerShare: 123.45 }) };
  // The legacy approval converter tolerates tiny floating errors. Owner/Mix
  // must reject extra precision before that conversion can round it away.
  for (const approvedAmount of [350.00000000001, "350.00000000001", "3.5e2"]) {
    for (const multipart of [false, true]) {
      let body = { approvedAmount, maintenanceAllocation };
      if (multipart) {
        body = new FormData(); body.append("approvedAmount", String(approvedAmount));
        body.append("maintenanceAllocation", JSON.stringify(maintenanceAllocation));
      }
      const response = await api("PATCH", `${f.path}/approve`, body);
      assert.equal(response.status, 400, JSON.stringify(response.json)); assert.match(response.json.message, /Approve Amount/);
      assert.deepEqual(await Expense.findById(f.expense._id).lean(), before);
    }
  }
  const approved = await api("PATCH", `${f.path}/approve`, { approvedAmount: "350.00", maintenanceAllocation });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  const saved = await Expense.findById(f.expense._id);
  assert.equal(saved.approvedAmount, 350); assert.equal(saved.ownerExpense.totalPaise, 35000);
});

test("approval computes company responsibility from validated owner paise and ignores forged authoritative fields", async () => {
  const f = await fixture({ amount: 300.01 }), before = await Expense.findById(f.expense._id).lean();
  const maintenanceAllocation = { borneBy: "mix", expenseAmount: "300.01", serviceAmount: "49.99", ownerShare: "123.45" };
  for (const forged of [{ companyShare: -1 }, { companyShare: 999 }, { totalMaintenanceCost: 999 }, { recoverableOwnerAmount: 350 },
    { ownerId: actor.user.id }, { vehicleId: new ctx.mongoose.Types.ObjectId().toString() }, { sourceExpenseId: new ctx.mongoose.Types.ObjectId().toString() },
    { companyPaidAmount: 350 }, { syncStatus: "synced" }]) {
    const response = await api("PATCH", `${f.path}/approve`, { approvedAmount: 350, maintenanceAllocation: { ...maintenanceAllocation, ...forged } });
    assert.equal(response.status, 400, JSON.stringify(response.json)); assert.deepEqual(await Expense.findById(f.expense._id).lean(), before);
  }
  const approved = await api("PATCH", `${f.path}/approve`, { approvedAmount: 350, maintenanceAllocation,
    source: "wallet", approvedBy: { user: employee.user.id, name: "Forged actor" }, ownerExpense: { ownerSharePaise: 35000 }, transferredAmount: 350 });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  const saved = await Expense.findById(f.expense._id), value = saved.ownerExpense;
  assert.deepEqual([value.ownerSharePaise, value.companySharePaise, value.totalPaise], [12345, 22655, 35000]);
  assert.equal(String(value.ownerRecordId), String(f.record._id)); assert.equal(String(saved.vehicle.id), String(f.vehicle._id));
  assert.equal(String(value.allocatedBy), actor.user.id); assert.equal(String(saved.approvedBy.user), actor.user.id);
  assert.equal(saved.source, "request"); assert.equal(saved.transferredAmount, undefined); assert.equal(value.companyPaidPaise, 0); assert.equal(value.recoverableFromOwnerPaise, 0);
});

test("an already synchronized allocation cannot be overwritten even if its source status was restored to requested", async () => {
  const f = await fixture(); assert.equal((await api("PATCH", `${f.path}/approve`, allocate())).status, 200);
  // Simulate an inconsistent legacy/repaired status in the disposable DB only.
  await Expense.collection.updateOne({ _id: f.expense._id }, { $set: { status: "requested" } });
  const before = await Expense.collection.findOne({ _id: f.expense._id }), rentBefore = await Owner.findById(f.record._id).lean();
  const uploads = ctx.cloudinary.uploads;
  for (const body of [{ approvedAmount: 10000 }, { approvedAmount: 10000, maintenanceAllocation: { borneBy: "company" } }, allocate("mix", { ownerShare: 1000 })]) {
    const response = await api("PATCH", `${f.path}/approve`, body);
    assert.equal(response.status, 409); assert.match(response.json.message, /already synchronized/);
  }
  const form = new FormData(); form.append("maintenanceAllocation", JSON.stringify(allocate().maintenanceAllocation)); form.append("receipt", jpegBlob(), "duplicate.jpg");
  const response = await api("PATCH", `${f.path}/approve`, form);
  assert.equal(response.status, 409); assert.equal(ctx.cloudinary.uploads, uploads, "duplicate approval is refused before uploading");
  assert.deepEqual(await Expense.collection.findOne({ _id: f.expense._id }), before);
  assert.deepEqual(await Owner.findById(f.record._id).lean(), rentBefore); assert.equal(await Expense.countDocuments({ "vehicle.id": f.vehicle._id }), 1);
});

test("a conflicting installed source constraint returns 409 and rolls back approval without replacing either expense", async () => {
  const f = await fixture(), linked = await fixture();
  assert.equal((await api("PATCH", `${linked.path}/approve`, allocate())).status, 200);
  // Model writes cannot create this cross-document link. Simulate inconsistent
  // legacy data natively to exercise the actual unique index at the API boundary.
  await Expense.collection.updateOne({ _id: linked.expense._id }, { $set: { "ownerExpense.sourceExpenseId": f.expense._id } });
  const before = await Expense.collection.findOne({ _id: f.expense._id }), linkedBefore = await Expense.collection.findOne({ _id: linked.expense._id });
  const rentBefore = await Owner.findById(f.record._id).lean(), vehicleBefore = await Vehicle.collection.findOne({ _id: f.vehicle._id });
  const response = await api("PATCH", `${f.path}/approve`, allocate());
  assert.equal(response.status, 409, JSON.stringify(response.json)); assert.match(response.json.message, /synchronized owner allocation/);
  assert.deepEqual(await Expense.collection.findOne({ _id: f.expense._id }), before);
  assert.deepEqual(await Expense.collection.findOne({ _id: linked.expense._id }), linkedBefore);
  assert.deepEqual(await Owner.findById(f.record._id).lean(), rentBefore);
  assert.deepEqual(await Vehicle.collection.findOne({ _id: f.vehicle._id }), vehicleBefore);
});

test("non-maintenance approval retains its existing behavior and refuses every maintenance allocation choice", async () => {
  const f = await fixture({ owner: false, receipt: false });
  await Expense.collection.updateOne({ _id: f.expense._id }, { $set: { category: "miscellaneous", mainCategory: "others" }, $unset: { vehicle: "" } });
  const before = await Expense.findById(f.expense._id).lean();
  for (const maintenanceAllocation of [{ borneBy: "company" }, allocate().maintenanceAllocation, allocate("mix", { ownerShare: 1000 }).maintenanceAllocation]) {
    const response = await api("PATCH", `${f.path}/approve`, { approvedAmount: 10000, maintenanceAllocation });
    assert.equal(response.status, 400); assert.match(response.json.message, /only to Maintenance/);
    assert.deepEqual(await Expense.findById(f.expense._id).lean(), before);
  }
  const approved = await api("PATCH", `${f.path}/approve`, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.json)); assert.equal(approved.json.data.approvedAmount, 10000);
  assert.equal((await Expense.findById(f.expense._id)).ownerExpense, undefined);
});

test("maintenance approval preserves missing-expense, self-approval and rejected-status errors", async () => {
  assert.equal((await api("PATCH", "/expenses/bad/approve", allocate())).status, 400);
  assert.equal((await api("PATCH", `/expenses/${new ctx.mongoose.Types.ObjectId()}/approve`, allocate())).status, 404);
  const own = await fixture({ requester: actor });
  const ownBefore = await Expense.findById(own.expense._id).lean();
  assert.equal((await api("PATCH", `${own.path}/approve`, allocate())).status, 403);
  assert.deepEqual(await Expense.findById(own.expense._id).lean(), ownBefore);
  const rejected = await fixture();
  assert.equal((await api("PATCH", `${rejected.path}/reject`, { reason: "Invalid supplier bill" })).status, 200);
  const rejectedBefore = await Expense.findById(rejected.expense._id).lean();
  assert.equal((await api("PATCH", `${rejected.path}/approve`, allocate())).status, 409);
  assert.deepEqual(await Expense.findById(rejected.expense._id).lean(), rejectedBefore);
});

test("a failed owner ledger write rolls back original-funded approval, allocation and relationship lock together", async () => {
  const requester = await createUserAndLogin(ctx.base, { role: "FIELD_EXECUTIVE" });
  const f = await fixture({ source: "wallet", amount: 1000, requester });
  const wallet = await Wallet.create({ user: requester.user.id, userName: "Maintenance Staff", balance: 500, spent: 1000 });
  const before = await Expense.findById(f.expense._id).lean(), rentBefore = await Owner.findById(f.record._id).lean();
  const walletBefore = await Wallet.findById(wallet._id).lean(), vehicleBefore = await Vehicle.collection.findOne({ _id: f.vehicle._id });
  const originalSave = Owner.prototype.save, uploads = ctx.cloudinary.uploads;
  let injected = false;
  Owner.prototype.save = async function (options) {
    const result = await originalSave.call(this, options);
    if (String(this._id) === String(f.record._id) && this.appliedExpenseDeductions > 0) { injected = true; throw new Error("Injected owner ledger write failure"); }
    return result;
  };
  try {
    const form = new FormData(); form.append("approvedAmount", "1000"); form.append("note", "Verified original invoice");
    form.append("maintenanceAllocation", JSON.stringify({ borneBy: "mix", expenseAmount: 1000, serviceAmount: 0, ownerShare: 350 }));
    form.append("receipt", jpegBlob(), "rollback-bill.jpg");
    const result = await api("PATCH", `${f.path}/approve`, form);
    assert.equal(result.status, 500, JSON.stringify(result.json)); assert.equal(injected, true);
  } finally { Owner.prototype.save = originalSave; }
  assert.deepEqual(await Expense.findById(f.expense._id).lean(), before);
  assert.deepEqual(await Owner.findById(f.record._id).lean(), rentBefore);
  assert.deepEqual(await Wallet.findById(wallet._id).lean(), walletBefore);
  assert.deepEqual(await Vehicle.collection.findOne({ _id: f.vehicle._id }), vehicleBefore);
  assert.equal(await Tx.countDocuments({ "expense.id": f.expense._id }), 0);
  assert.equal(ctx.cloudinary.uploads, uploads + 1); assert.ok(ctx.cloudinary.destroyed.includes(ctx.cloudinary.uploadedPublicIds.at(-1)));
  assert.ok(!ctx.cloudinary.destroyed.includes(f.expense.receipt.publicId));
  const retry = await api("PATCH", `${f.path}/approve`, { approvedAmount: 1000, note: "Verified original invoice",
    maintenanceAllocation: { borneBy: "mix", expenseAmount: 1000, serviceAmount: 0, ownerShare: 350 } });
  assert.equal(retry.status, 200, JSON.stringify(retry.json)); assert.equal((await Owner.findById(f.record._id)).payable, 22650);
  assert.equal((await Wallet.findById(wallet._id)).balance, 500); assert.equal(await Tx.countDocuments({ "expense.id": f.expense._id }), 0);
});

test("linked snapshots preserve approved paise, source identity and approval audit in both histories", async () => {
  const f = await fixture({ amount: 80.13 });
  const approved = await api("PATCH", `${f.path}/approve`, { approvedAmount: 100.29,
    maintenanceAllocation: { borneBy: "mix", expenseAmount: "80.13", serviceAmount: "20.16", ownerShare: "60.29" } });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  const saved = await Expense.findById(f.expense._id), metadata = saved.ownerExpense;
  assert.equal(String(metadata.sourceExpenseId), String(saved._id));
  assert.equal(String(metadata.ownerRecordId), String(f.record._id)); assert.equal(String(metadata.ownerProfileId), String(f.record._id));
  assert.equal(String(metadata.allocatedBy), actor.user.id); assert.ok(metadata.allocatedAt instanceof Date);
  assert.equal(saved.amount, 80.13); assert.equal(saved.approvedAmount, 100.29);
  assert.deepEqual([metadata.totalPaise, metadata.partsPaise, metadata.servicePaise, metadata.ownerSharePaise, metadata.companySharePaise], [10029, 8013, 2016, 6029, 4000]);
  assert.deepEqual([metadata.companyPaidPaise, metadata.ownerPaidPaise, metadata.recoverableFromOwnerPaise, metadata.reimbursableToOwnerPaise], [0, 0, 0, 0]);
  const link = { sourceType: "team_expense", sourceExpenseId: String(saved._id), sourceExpenseReference: saved.refNo, ownerExpenseId: String(saved._id), syncStatus: "synced" };
  for (const tab of ["expenses", "maintenance"]) {
    const result = await api("GET", `/vehicle-owners/${f.record._id}/financial-history?view=vehicle&vehicleId=${f.vehicle._id}&tab=${tab}`);
    assert.equal(result.status, 200, JSON.stringify(result.json)); assert.equal(result.json.data.records.length, 1);
    const row = result.json.data.records[0];
    for (const [key, value] of Object.entries(link)) assert.equal(row[key], value, `${tab}: ${key}`);
    assert.equal(row.approvalStatus, "approved"); assert.equal(row.approvedBy, actor.user.id); assert.ok(row.approvedAt);
    assert.equal(row.expenseCategory, "maintenance"); assert.equal(row.expenseSubcategory, "bumper_repair");
    assert.equal(row.paymentState, "AWAITING_PAYMENT"); assert.equal(row.adjustment.status, "PENDING");
    assert.doesNotMatch(JSON.stringify(row), /res\.cloudinary|publicId|accountNumber/);
  }
  for (const [key, value] of Object.entries(link)) assert.equal(approved.json.data.maintenanceAllocation[key], value);
  assert.equal((await transfer(f.path)).status, 200);
  const confirmed = await Expense.findById(saved._id);
  assert.equal(String(confirmed.ownerExpense.sourceExpenseId), String(saved._id));
  assert.equal(confirmed.ownerExpense.companyPaidPaise, 10029); assert.equal(confirmed.ownerExpense.recoverableFromOwnerPaise, 6029);
  assert.equal(String(confirmed.ownerExpense.paymentConfirmedBy), actor.user.id); assert.ok(confirmed.ownerExpense.paymentConfirmedAt instanceof Date);
  assert.equal((await Owner.findById(f.record._id)).payable, 22939.71);
  assert.equal(await Expense.countDocuments({ "vehicle.id": f.vehicle._id }), 1);
});

test("the partial unique source index rejects copied allocations without excluding legacy or Company records", async () => {
  const definition = Expense.schema.indexes().find(([, options]) => options.name === "owner_expense_team_source_unique");
  assert.deepEqual(definition[0], { "ownerExpense.sourceExpenseId": 1 }); assert.equal(definition[1].unique, true);
  const installed = (await Expense.collection.indexes()).find(index => index.name === "owner_expense_team_source_unique");
  assert.equal(installed.unique, true); assert.deepEqual(installed.partialFilterExpression, { "ownerExpense.sourceExpenseId": { $type: "objectId" } });
  const f = await fixture(); assert.equal((await api("PATCH", `${f.path}/approve`, allocate())).status, 200);
  const original = await Expense.collection.findOne({ _id: f.expense._id });
  const copied = { ...original, _id: new ctx.mongoose.Types.ObjectId(), refNo: `${original.refNo}-copy` };
  // Exercise MongoDB's actual constraint independently of Mongoose validation,
  // in the new disposable replica set only.
  await assert.rejects(Expense.collection.insertOne(copied), error => error.code === 11000 && error.keyPattern?.["ownerExpense.sourceExpenseId"] === 1);
  assert.deepEqual(await Expense.collection.findOne({ _id: f.expense._id }), original);
  for (let i = 0; i < 2; i++) {
    const legacy = { ...copied, _id: new ctx.mongoose.Types.ObjectId(), refNo: `${original.refNo}-legacy-${i}`, ownerExpense: { ...original.ownerExpense } };
    delete legacy.ownerExpense.sourceExpenseId;
    await Expense.collection.insertOne(legacy);
    assert.equal((await Expense.findById(legacy._id)).ownerExpense.sourceExpenseId, undefined);
  }
  const company = await fixture({ owner: false });
  assert.equal((await api("PATCH", `${company.path}/approve`, { approvedAmount: 10000, maintenanceAllocation: { borneBy: "company" } })).status, 200);
  assert.equal((await Expense.findById(company.expense._id)).ownerExpense, undefined);
});

test("new source snapshots reject missing audit, fractional paise and a changed original expense", async () => {
  const f = await fixture(); assert.equal((await api("PATCH", `${f.path}/approve`, allocate())).status, 200);
  const original = await Expense.findById(f.expense._id).lean();
  for (const field of ["sourceExpenseId", "ownerProfileId", "allocatedBy", "allocatedAt", "totalPaise", "partsPaise", "servicePaise", "paymentState"]) {
    const doc = new Expense(original); doc.$locals.teamOwnerAllocationWrite = true;
    doc.ownerExpense[field] = undefined;
    await assert.rejects(doc.validate(), undefined, field);
  }
  for (const value of [-1, 1.5, 50_000_001, NaN]) {
    const doc = new Expense(original); doc.$locals.teamOwnerAllocationWrite = true;
    doc.ownerExpense.companySharePaise = value;
    await assert.rejects(doc.validate(), undefined, String(value));
  }
  const saved = await Expense.findById(f.expense._id); saved.$locals.teamOwnerAllocationWrite = true;
  saved.ownerExpense.sourceExpenseId = new ctx.mongoose.Types.ObjectId();
  await assert.rejects(saved.save(), /original expense ID/);
  await assert.rejects(Expense.findOneAndUpdate({ _id: original._id }, { $set: { ownerExpense: { ...original.ownerExpense, sourceExpenseId: new ctx.mongoose.Types.ObjectId() } } },
    { runValidators: true, teamOwnerAllocationWrite: true }), /original expense ID/);
  await assert.rejects(Expense.updateOne({ _id: original._id }, { $unset: { "ownerExpense.sourceExpenseId": 1 } }, { teamOwnerAllocationWrite: true }), /assigned only/);
  assert.deepEqual(await Expense.findById(f.expense._id).lean(), original);
});

test("legacy Team allocations remain readable and payable without backfilling their source field", async () => {
  const f = await fixture(); assert.equal((await api("PATCH", `${f.path}/approve`, allocate())).status, 200);
  await Expense.collection.updateOne({ _id: f.expense._id }, { $unset: { "ownerExpense.sourceExpenseId": "" }, $set: { "ownerExpense.partsPaise": 800000, "ownerExpense.servicePaise": 200000 } });
  const before = await Expense.collection.findOne({ _id: f.expense._id });
  const history = await api("GET", `/vehicle-owners/${f.record._id}/financial-history?view=vehicle&vehicleId=${f.vehicle._id}&tab=expenses`);
  assert.equal(history.status, 200, JSON.stringify(history.json));
  assert.equal(history.json.data.records[0].sourceExpenseId, String(f.expense._id)); assert.equal(history.json.data.records[0].syncStatus, "synced");
  assert.deepEqual(await Expense.collection.findOne({ _id: f.expense._id }), before);
  assert.equal((await transfer(f.path)).status, 200);
  const saved = await Expense.findById(f.expense._id);
  assert.equal(saved.ownerExpense.sourceExpenseId, undefined); assert.equal(saved.ownerExpense.adjustment.status, "APPLIED");
  assert.equal((await Owner.findById(f.record._id)).payable, 13000);
});

test("concurrent Owner and Mix approval attempts retain one allocation and deduct only its confirmed share", async () => {
  const f = await fixture();
  const attempts = await Promise.all([api("PATCH", `${f.path}/approve`, allocate()), api("PATCH", `${f.path}/approve`, allocate("mix", { ownerShare: 6000 }))]);
  assert.deepEqual(attempts.map(result => result.status).sort(), [200, 409]);
  const before = await Expense.findById(f.expense._id).lean();
  assert.equal(String(before.ownerExpense.sourceExpenseId), String(before._id));
  assert.equal((await api("PATCH", `${f.path}/approve`, allocate())).status, 409);
  assert.deepEqual(await Expense.findById(f.expense._id).lean(), before);
  assert.equal((await transfer(f.path)).status, 200);
  const saved = await Expense.findById(f.expense._id), rent = await Owner.findById(f.record._id);
  assert.equal(rent.appliedExpenseDeductions, saved.ownerExpense.ownerSharePaise / 100);
  assert.equal(await Expense.countDocuments({ "ownerExpense.sourceExpenseId": f.expense._id }), 1);
  assert.equal(await Expense.countDocuments({ "vehicle.id": f.vehicle._id }), 1);
});

test("maintenance approval requires an explicit choice before request, wallet or collected-cash financial writes", async () => {
  for (const source of ["request", "wallet", "cash"]) {
    const f = await fixture({ source }), before = await Expense.findById(f.expense._id).lean(), rent = await Owner.findById(f.record._id).lean();
    const wallet = await Wallet.findOne({ user: employee.user.id }).lean(), employeeBefore = await User.findById(employee.user.id).lean();
    for (const selection of [undefined, null, {}, { borneBy: "" }, { borneBy: null }]) {
      const response = await api("PATCH", `${f.path}/approve`, { approvedAmount: 10000, ...(selection !== undefined && { maintenanceAllocation: selection }) });
      assert.equal(response.status, 400, JSON.stringify(response.json)); assert.match(JSON.stringify(response.json), /Choose Owner, Company or Mix|maintenanceAllocation/);
    }
    const body = new FormData(); body.append("approvedAmount", "10000");
    const response = await api("PATCH", `${f.path}/approve`, body);
    assert.equal(response.status, 400, JSON.stringify(response.json)); assert.match(response.json.message, /Choose Owner, Company or Mix/);
    assert.deepEqual(await Expense.findById(f.expense._id).lean(), before); assert.deepEqual(await Owner.findById(f.record._id).lean(), rent);
    assert.deepEqual(await Wallet.findOne({ user: employee.user.id }).lean(), wallet); assert.deepEqual(await User.findById(employee.user.id).lean(), employeeBefore);
    assert.equal(await Tx.countDocuments({ "expense.id": f.expense._id }), 0);
  }
});

test("explicit Company approvals preserve their existing lifecycle without owner records for JSON and multipart requests", async () => {
  for (const multipart of [false, true]) {
    const f = await fixture({ owner: false, receipt: false });
    let payload = { approvedAmount: 10000, maintenanceAllocation: { borneBy: "company" } };
    if (multipart) { payload = new FormData(); payload.append("approvedAmount", "10000"); payload.append("maintenanceAllocation", JSON.stringify({ borneBy: "company" })); }
    const result = await api("PATCH", `${f.path}/approve`, payload);
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal((await transfer(f.path)).status, 200);
    assert.equal((await Expense.findById(f.expense._id)).ownerExpense, undefined);
    assert.equal(await Owner.countDocuments({ vehicleId: f.vehicle._id }), 0);
  }
});

test("Owner approval links the original expense and waits for confirmed payment; transfer deducts once", async () => {
  const f = await fixture({ amount: 6000 }), body = new FormData();
  body.append("approvedAmount", "8000"); body.append("note", "Verified reduced bill");
  body.append("maintenanceAllocation", JSON.stringify({ borneBy: "owner", expenseAmount: 6000, serviceAmount: 2000 })); body.append("receipt", jpegBlob(), "bill.jpg");
  const approved = await api("PATCH", `${f.path}/approve`, body);
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(approved.json.data.maintenanceAllocation.paymentState, "AWAITING_PAYMENT");
  assert.equal((await Owner.findById(f.record._id)).payable, 23000);
  assert.equal(await Expense.countDocuments({ "vehicle.id": f.vehicle._id }), 1);
  let history = await api("GET", `/vehicle-owners/${f.record._id}/financial-history?view=vehicle&vehicleId=${f.vehicle._id}&tab=expenses`);
  assert.equal(history.status, 200, JSON.stringify(history.json));
  assert.equal(history.json.data.records.length, 1); assert.equal(history.json.data.records[0].amount, 8000);
  assert.equal(history.json.data.records[0].partsAmount, 6000); assert.equal(history.json.data.records[0].serviceAmount, 2000);
  assert.equal(history.json.data.summary.totalMaintenanceExpenses, 8000); assert.equal(history.json.data.summary.totalMaintenanceDays, 0);
  const premature = await api("POST", `/vehicle-owners/${f.record._id}/expenses/${f.expense._id}/apply`, { settlementId: String(f.record._id), version: f.record.__v });
  assert.equal(premature.status, 409);
  const paid = await transfer(f.path); assert.equal(paid.status, 200, JSON.stringify(paid.json));
  const expense = await Expense.findById(f.expense._id), rent = await Owner.findById(f.record._id);
  assert.equal(expense.amount, 6000); assert.equal(expense.approvedAmount, 8000); assert.equal(expense.transferredAmount, 8000);
  assert.equal(expense.ownerExpense.adjustment.status, "APPLIED"); assert.equal(expense.ownerExpense.recoverableFromOwnerPaise, 800000);
  assert.equal(String(expense.ownerExpense.adjustment.appliedBy), actor.user.id); assert.ok(expense.ownerExpense.adjustment.before);
  assert.equal(rent.payable, 15000); assert.equal(rent.balance, 15000); assert.equal(rent.actualAmountPaid, 0); assert.equal(rent.appliedExpenseDeductions, 8000);
  assert.equal((await transfer(f.path)).status, 409); assert.equal((await Owner.findById(f.record._id)).payable, 15000);
  const again = await api("POST", `/vehicle-owners/${f.record._id}/expenses/${f.expense._id}/apply`, { settlementId: String(f.record._id), version: rent.__v });
  assert.equal(again.status, 200, JSON.stringify(again.json)); assert.equal(again.json.duplicate, true);
  history = await api("GET", `/vehicle-owners/${f.record._id}/financial-history?view=vehicle&vehicleId=${f.vehicle._id}&tab=maintenance`);
  assert.equal(history.status, 200, JSON.stringify(history.json)); assert.equal(history.json.data.records.length, 1); assert.equal(history.json.data.records[0].totalCost, 8000);
  const details = await api("GET", `/vehicle-owners/${f.record._id}/financial-history?view=maintenance&vehicleId=${f.vehicle._id}&source=expense&maintenanceId=${f.expense._id}`);
  assert.equal(details.status, 200, JSON.stringify(details.json)); assert.equal(details.json.data.record.partsAmount, 6000);
  assert.doesNotMatch(JSON.stringify(history.json), /res\.cloudinary|publicId|accountNumber|qrUrl/);
  const { default: axios } = await import("axios"), previous = axios.get;
  axios.get = async () => ({ data: Buffer.from([255, 216, 255, 224]), headers: { "content-type": "image/jpeg" } });
  try {
    const receipt = await api("GET", `/vehicle-owners/${f.record._id}/expenses/${f.expense._id}/receipt`);
    assert.equal(receipt.status, 200); assert.match(receipt.headers.get("content-type"), /image/);
    assert.equal((await api("GET", `/expenses/${f.expense._id}/attachments/owner-receipt`)).status, 200);
  } finally { axios.get = previous; }
});

test("Company wallet approval preserves the exact partial refund without creating owner obligations", async () => {
  const f = await fixture({ source: "wallet", amount: 1000 });
  await Wallet.create({ user: employee.user.id, userName: "Maintenance Staff", balance: 500, spent: 1000 });
  const result = await api("PATCH", `${f.path}/approve`, { approvedAmount: 800, note: "Reduced verified bill", maintenanceAllocation: { borneBy: "company" } });
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.equal(result.json.data.status, "transferred");
  const wallet = await Wallet.findOne({ user: employee.user.id });
  assert.equal(wallet.balance, 700); assert.equal(wallet.spent, 1000); assert.equal(wallet.refunded, 200);
  assert.equal(await Tx.countDocuments({ "expense.id": f.expense._id }), 1);
  assert.equal((await Owner.findById(f.record._id)).payable, 23000);
  assert.equal((await Expense.findById(f.expense._id)).ownerExpense, undefined);
});

test("invalid allocations and missing ownership roll back approval; non-maintenance categories reject allocation", async () => {
  const f = await fixture();
  for (const payload of [allocate("mix", { ownerShare: 10001 }), allocate("owner", { serviceAmount: 1999 }), allocate("owner", { serviceAmount: -1 })]) {
    const result = await api("PATCH", `${f.path}/approve`, payload); assert.equal(result.status, 400, JSON.stringify(result.json));
    assert.equal((await Expense.findById(f.expense._id)).status, "requested");
  }
  const missing = await fixture({ owner: false }); assert.equal((await api("PATCH", `${missing.path}/approve`, allocate())).status, 409);
  await Expense.updateOne({ _id: f.expense._id }, { $set: { category: "miscellaneous", mainCategory: "others" } });
  assert.equal((await api("PATCH", `${f.path}/approve`, allocate())).status, 400);
});

for (const borneBy of ["owner", "mix"]) test(`${borneBy} approval rejects the ₹350 plus ₹100 mismatch without writes and pays only the valid ₹350 total`, async () => {
  const f = await fixture({ amount: 350 }), before = await Expense.findById(f.expense._id).lean(), rentBefore = await Owner.findById(f.record._id).lean();
  const allocation = { borneBy, ...(borneBy === "mix" && { ownerShare: 200.29 }) };
  const rejected = await api("PATCH", `${f.path}/approve`, { approvedAmount: 350, maintenanceAllocation: { ...allocation, expenseAmount: 350, serviceAmount: 100 } });
  assert.equal(rejected.status, 400, JSON.stringify(rejected.json)); assert.match(rejected.json.message, /Final Approve Amount/);
  assert.deepEqual(await Expense.findById(f.expense._id).lean(), before); assert.deepEqual(await Owner.findById(f.record._id).lean(), rentBefore);
  assert.equal(await Tx.countDocuments({ "expense.id": f.expense._id }), 0);
  for (const invalid of [{ expenseAmount: 349.999, serviceAmount: .001 }, { expenseAmount: 0, serviceAmount: 0 }, { expenseAmount: -1, serviceAmount: 351 }, { expenseAmount: "", serviceAmount: 350 }, { expenseAmount: 350, serviceAmount: null }]) {
    const response = await api("PATCH", `${f.path}/approve`, { approvedAmount: 350, maintenanceAllocation: { ...allocation, ...invalid } });
    assert.equal(response.status, 400, JSON.stringify(response.json)); assert.deepEqual(await Expense.findById(f.expense._id).lean(), before);
  }
  const components = { expenseAmount: 350, serviceAmount: 0 };
  const approved = await api("PATCH", `${f.path}/approve`, { approvedAmount: 350, maintenanceAllocation: { ...allocation, ...components } });
  assert.equal(approved.status, 200, JSON.stringify(approved.json)); assert.equal(approved.json.data.approvedAmount, 350);
  assert.equal((await transfer(f.path)).status, 200);
  const saved = await Expense.findById(f.expense._id);
  assert.equal(saved.amount, 350); assert.equal(saved.approvedAmount, 350); assert.equal(saved.transferredAmount, 350);
  assert.equal(saved.ownerExpense.totalPaise, 35000); assert.equal(saved.ownerExpense.partsPaise + saved.ownerExpense.servicePaise, 35000);
  assert.equal(saved.ownerExpense.companyPaidPaise, 35000);
  assert.equal(await Expense.countDocuments({ "vehicle.id": f.vehicle._id }), 1);
});

test("confirmed costs remain pending instead of rewriting paid or finalized rent", async () => {
  for (const options of [{ paid: 1000 }, { finalized: true }]) {
    const f = await fixture(options), before = await Owner.findById(f.record._id).lean();
    assert.equal((await api("PATCH", `${f.path}/approve`, allocate())).status, 200);
    assert.equal((await transfer(f.path)).status, 200);
    assert.deepEqual(await Owner.findById(f.record._id).lean(), before);
    assert.equal((await Expense.findById(f.expense._id)).ownerExpense.adjustment.status, "PENDING");
  }
});

test("a confirmed Mix recovery preserves reimbursements, signed manual adjustments and existing owner rent payments", async () => {
  const f = await fixture({ amount: 250, paid: 1000 });
  const rent = await Owner.findById(f.record._id);
  Object.assign(rent, { carRent: 23050, newExpenseMade: 100, expenseReimbursement: 75, extraPaidLastMonth: 25 });
  await rent.save();
  assert.equal(rent.payable, 23000); assert.equal(rent.balance, 22000);
  assert.equal((await api("PATCH", `${f.path}/approve`, { approvedAmount: 350,
    maintenanceAllocation: { borneBy: "mix", expenseAmount: 250, serviceAmount: 100, ownerShare: 200 } })).status, 200);
  assert.equal((await transfer(f.path)).status, 200);
  // The existing protection for paid ledgers defers automatic changes. An
  // authorized reviewer can apply the proven recovery through the same action.
  assert.equal((await Owner.findById(rent._id)).payable, 23000);
  const result = await api("POST", `/vehicle-owners/${rent._id}/expenses/${f.expense._id}/apply`, { settlementId: String(rent._id), version: rent.__v });
  assert.equal(result.status, 200, JSON.stringify(result.json));
  const updated = await Owner.findById(rent._id);
  assert.equal(updated.payable, 22800); assert.equal(updated.balance, 21800); assert.equal(updated.actualAmountPaid, 1000);
  assert.equal(updated.newExpenseMade, 300); assert.equal(updated.appliedExpenseDeductions, 200);
  assert.equal(updated.expenseReimbursement, 75); assert.equal(updated.extraPaidLastMonth, 25); assert.equal(updated.carRent, 23050);
  const { calculateOwnerRentSettlement } = await import("../src/services/vehicleOwnerRentCalculation.service.js");
  const breakdown = calculateOwnerRentSettlement(updated).breakdown;
  assert.equal(breakdown.recoverableOwnerExpenseAmount, 200); assert.equal(breakdown.reimbursementAdjustments, 75);
  assert.equal(breakdown.signedManualAdjustments, -75); assert.equal(breakdown.totalPaid, 1000); assert.equal(breakdown.netPayableRent, 22800);
  const beforeRetry = await Owner.findById(rent._id).lean();
  assert.equal((await api("POST", `/vehicle-owners/${rent._id}/expenses/${f.expense._id}/apply`, { settlementId: String(rent._id), version: rent.__v })).json.duplicate, true);
  assert.deepEqual(await Owner.findById(rent._id).lean(), beforeRetry);
});

test("direct owner payments and each party paying their own share leave no rent adjustment in the existing owner expense workflow", async () => {
  for (const borneBy of ["owner", "mix"]) {
    const f = await fixture({ amount: 350 }), before = await Owner.findById(f.record._id).lean();
    const response = await api("POST", `/vehicle-owners/${f.record._id}/expenses`, { vehicleId: String(f.vehicle._id), ownerVersion: f.record.__v,
      clientRequestId: `phase10-direct-${f.expense._id}`, expenseType: "maintenance", expenseDate: today, amount: 350, borneBy,
      paidBy: borneBy === "owner" ? "owner" : "both", hasDowntime: false, remarks: "Owner paid their own share directly",
      ...(borneBy === "mix" && { ownerShare: 200, companyShare: 150, ownerPaid: 200, companyPaid: 150 }) });
    assert.equal(response.status, 201, JSON.stringify(response.json));
    assert.equal(response.json.data.recoverableFromOwner, 0); assert.equal(response.json.data.reimbursableToOwner, 0);
    assert.equal(response.json.data.adjustment.status, "NOT_REQUIRED");
    assert.deepEqual(await Owner.findById(f.record._id).lean(), before);
  }
});

test("the shared ledger boundary rejects stale adjustment amounts and unsupported payment evidence before changing rent", async () => {
  const f = await fixture({ paid: 1000 });
  assert.equal((await api("PATCH", `${f.path}/approve`, allocate())).status, 200); assert.equal((await transfer(f.path)).status, 200);
  const snapshot = await Expense.collection.findOne({ _id: f.expense._id }), rent = await Owner.findById(f.record._id).lean();
  for (const patch of [{ "ownerExpense.adjustment.amountPaise": 1000001 }, { "ownerExpense.adjustment.kind": "REIMBURSEMENT" },
    { "ownerExpense.companyPaidPaise": 0 }, { "ownerExpense.ownerPaidPaise": 100 }, { "ownerExpense.recoverableFromOwnerPaise": 999999 }]) {
    // Corrupt only this disposable database to verify the ledger boundary also
    // rejects inconsistent old/imported snapshots, independently of UI checks.
    await Expense.collection.updateOne({ _id: f.expense._id }, { $set: patch });
    const result = await api("POST", `/vehicle-owners/${rent._id}/expenses/${f.expense._id}/apply`, { settlementId: String(rent._id), version: rent.__v });
    assert.equal(result.status, 409, JSON.stringify(result.json)); assert.match(result.json.message, /does not match its confirmed payments/);
    assert.deepEqual(await Owner.findById(rent._id).lean(), rent);
    await Expense.collection.updateOne({ _id: f.expense._id }, { $set: { ownerExpense: snapshot.ownerExpense } });
  }
  const result = await api("POST", `/vehicle-owners/${rent._id}/expenses/${f.expense._id}/apply`, { settlementId: String(rent._id), version: rent.__v });
  assert.equal(result.status, 200, JSON.stringify(result.json)); assert.equal((await Owner.findById(rent._id)).payable, 13000);
});

test("confirmed recovery exceeding rent keeps the existing negative-net policy without recording an owner payment or creating carry-forward rows", async () => {
  const f = await fixture({ amount: 24000 });
  assert.equal((await api("PATCH", `${f.path}/approve`, { approvedAmount: 25000,
    maintenanceAllocation: { borneBy: "owner", expenseAmount: 24000, serviceAmount: 1000 } })).status, 200);
  assert.equal((await transfer(f.path)).status, 200);
  const rent = await Owner.findById(f.record._id), cost = await Expense.findById(f.expense._id);
  assert.equal(rent.payable, -2000); assert.equal(rent.balance, 0); assert.equal(rent.excessDeductionCredit, 2000); assert.equal(rent.extraPaymentMade, 2000);
  assert.equal(rent.actualAmountPaid, 0); assert.equal((rent.ownerPaymentHistory || []).length, 0); assert.equal(rent.extraPaidLastMonth, 0);
  assert.equal(await Owner.countDocuments({ vehicleId: f.vehicle._id }), 1); assert.equal(cost.ownerExpense.adjustment.amountPaise, 2500000);
  const before = await Owner.findById(rent._id).lean();
  const { reconcileCurrentOwnerRent } = await import("../src/services/vehicleOwnerRent.service.js"); await reconcileCurrentOwnerRent();
  assert.equal((await Owner.findById(rent._id)).appliedExpenseDeductions, before.appliedExpenseDeductions);
  assert.equal((await Owner.findById(rent._id)).actualAmountPaid, 0);
});

test("collected cash keeps its exact refund and concurrent payment retries cannot duplicate deductions", async () => {
  const f = await fixture({ source: "cash", amount: 1000 });
  await User.updateOne({ _id: employee.user.id }, { $set: { "collectionStats.cash.amount": 1200 } }, { strict: false });
  const result = await api("PATCH", `${f.path}/approve`, { approvedAmount: 800, note: "Verified lower bill", maintenanceAllocation: { borneBy: "company" } });
  assert.equal(result.status, 200, JSON.stringify(result.json));
  const user = await User.collection.findOne({ _id: new ctx.mongoose.Types.ObjectId(employee.user.id) });
  assert.equal(user.collectionStats.cash.amount, 1400); assert.equal((await Owner.findById(f.record._id)).payable, 23000);
  const request = await fixture(); await api("PATCH", `${request.path}/approve`, allocate());
  const results = await Promise.all([transfer(request.path), transfer(request.path)]);
  assert.deepEqual(results.map(item => item.status).sort(), [200, 409]);
  assert.equal((await Owner.findById(request.record._id)).appliedExpenseDeductions, 10000);
  assert.equal(await Expense.countDocuments({ "vehicle.id": request.vehicle._id }), 1);
});

test("deferred confirmed expenses reconcile into their own open settlement through the existing job", async () => {
  const f = await fixture(); await api("PATCH", `${f.path}/approve`, allocate());
  // Move the test ledger to the preceding month, leaving no current settlement.
  const previous = month === 1 ? { year: year - 1, month: 12 } : { year, month: month - 1 };
  await Owner.collection.updateOne({ _id: f.record._id }, { $set: previous });
  assert.equal((await transfer(f.path)).status, 200);
  assert.equal((await Expense.findById(f.expense._id)).ownerExpense.adjustment.status, "PENDING");
  const target = await Owner.create({ vehicleId: f.vehicle._id, year, month, ownerProfileId: f.record._id, ownerName: "Same Owner", ownerContactNumber: "9876543210",
    rate: 23000, carRent: 23000, createdBy: actor.user.id, updatedBy: actor.user.id });
  const { reconcileCurrentOwnerRent } = await import("../src/services/vehicleOwnerRent.service.js");
  await reconcileCurrentOwnerRent();
  assert.equal((await Owner.findById(target._id)).appliedExpenseDeductions, 10000);
  await reconcileCurrentOwnerRent(); assert.equal((await Owner.findById(target._id)).appliedExpenseDeductions, 10000);
});

test("authentication and existing approval permission run before upload, and Company allocation never stores a bill", async () => {
  const f = await fixture(), upload = () => { const body = new FormData(); body.append("receipt", jpegBlob(), "bill.jpg"); return body; };
  const beforeUploads = ctx.cloudinary.uploads;
  assert.equal((await client(ctx.base)("PATCH", `${f.path}/approve`, upload())).status, 401);
  assert.equal((await client(ctx.base, employee.token)("PATCH", `${f.path}/approve`, upload())).status, 403);
  assert.equal(ctx.cloudinary.uploads, beforeUploads);
  const invalid = upload(); invalid.append("approvedAmount", "10000"); invalid.append("maintenanceAllocation", JSON.stringify({ borneBy: "company" }));
  assert.equal((await api("PATCH", `${f.path}/approve`, invalid)).status, 400);
  assert.equal((await Expense.findById(f.expense._id)).status, "requested");
});

test("legacy maintenance categories and ownership changes retain the original owner's expense history", async () => {
  const f = await fixture();
  await Expense.collection.updateOne({ _id: f.expense._id }, { $unset: { mainCategory: "" } });
  const approval = await api("PATCH", `${f.path}/approve`, allocate()); assert.equal(approval.status, 200, JSON.stringify(approval.json));
  const originalProfile = f.record._id;
  await Owner.collection.updateOne({ _id: f.record._id }, { $set: { ownerProfileId: new ctx.mongoose.Types.ObjectId(), ownerName: "Later Owner" } });
  assert.equal((await transfer(f.path)).status, 200);
  assert.equal((await Owner.findById(f.record._id)).payable, 23000);
  const saved = await Expense.findById(f.expense._id);
  assert.equal(String(saved.ownerExpense.ownerProfileId), String(originalProfile)); assert.equal(saved.ownerExpense.ownerName, f.record.ownerName);
  assert.equal(saved.ownerExpense.adjustment.status, "PENDING");
  const history = await api("GET", `/vehicle-owners/${f.record._id}/financial-history?view=vehicle&vehicleId=${f.vehicle._id}&tab=expenses`);
  assert.equal(history.status, 200); assert.equal(history.json.data.records[0].ownerName, f.record.ownerName);
  assert.equal(history.json.data.records[0].matchesCurrentOwnership, false);
});

test("existing Team Expense approval/transfer grants authorize allocation without granting owner editing", async () => {
  const approver = await createUserAndLogin(ctx.base, { role: "FINANCE_EXECUTIVE" });
  const { default: Role } = await import("../src/models/rolePermission.model.js");
  await Role.findOneAndUpdate({ role: "FINANCE_EXECUTIVE", businessName: "Test Rentals" }, { $set: { permissions: Object.fromEntries(["view", "approve", "transfer"].map(action => [`page.teamExpense.${action}`, true])), updatedBy: actor.user.id } }, { upsert: true });
  await ctx.mongoose.model("RbacAuditLog").create({ businessName: "Test Rentals", actor: actor.user.id, action: "user.created", targetType: "user", targetUser: employee.user.id, changes: {} });
  const f = await fixture(), finance = client(ctx.base, approver.token);
  assert.equal((await finance("GET", `/vehicle-owners/${f.record._id}`)).status, 403);
  const result = await finance("PATCH", `${f.path}/approve`, allocate()); assert.equal(result.status, 200, JSON.stringify(result.json));
  const paid = await finance("PATCH", `${f.path}/transfer`, { confirmed: true, method: "cash" }); assert.equal(paid.status, 200, JSON.stringify(paid.json));
  assert.equal((await Owner.findById(f.record._id)).payable, 13000);
  assert.equal(String((await Expense.findById(f.expense._id)).ownerExpense.adjustment.appliedBy), approver.user.id);
});

for (const borneBy of ["owner", "mix"]) test(`${borneBy} reuses the original receipt reference without a storage upload and serves it privately in both histories`, async () => {
  const f = await fixture(), beforeUploads = ctx.cloudinary.uploads;
  const approved = await api("PATCH", `${f.path}/approve`, allocate(borneBy, borneBy === "mix" ? { ownerShare: 6000 } : {}));
  assert.equal(approved.status, 200, JSON.stringify(approved.json)); assert.equal(ctx.cloudinary.uploads, beforeUploads);
  const saved = await Expense.findById(f.expense._id);
  assert.equal(saved.ownerExpense.requestReceipt.url, f.expense.receipt.url); assert.equal(saved.ownerExpense.requestReceipt.publicId, f.expense.receipt.publicId);
  assert.equal(saved.ownerExpense.receipt, undefined); assert.equal(await Expense.countDocuments({ "vehicle.id": f.vehicle._id }), 1);
  const detail = (await api("GET", `/expenses/team/${saved._id}`)).json.data;
  assert.equal(detail.receipt.fileName, f.expense.receipt.fileName); assert.equal(detail.receipt.reusable, true);
  assert.equal(detail.maintenanceAllocation.requestReceipt.url, `${f.path}/attachments/receipt`); assert.equal(JSON.stringify(detail).includes("res.cloudinary.com"), false);
  const history = (await api("GET", `/vehicle-owners/${f.record._id}/financial-history?view=vehicle&vehicleId=${f.vehicle._id}&tab=expenses`)).json.data;
  const receipt = history.records[0].receipt; assert.equal(receipt.fileName, detail.receipt.fileName); assert.equal(JSON.stringify(history).includes("res.cloudinary.com"), false);
  const { default: axios } = await import("axios"), originalGet = axios.get, calls = [], bytes = Buffer.from([255,216,255,224,0,16]);
  axios.get = async (url, config) => { calls.push({ url, config }); return { data: bytes, headers: { "content-type": "image/jpeg" } }; };
  try {
    for (const path of [detail.receipt.url, receipt.url]) {
      assert.equal((await client(ctx.base)("GET", path)).status, 401);
      assert.ok([403,404].includes((await client(ctx.base, employee.token)("GET", path.replace(String(saved._id), "f".repeat(24)))).status));
    }
    assert.equal(calls.length, 0, "unauthorized receipt reads do not reach storage");
    for (const path of [detail.receipt.url, receipt.url]) {
      const response = await fetch(`${ctx.base}${path}`, { headers: { Authorization: `Bearer ${actor.token}` } });
      assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "private, no-store"); assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    }
    assert.equal(calls[0].url, calls[1].url); assert.equal(calls[0].config.maxRedirects, 0);
  } finally { axios.get = originalGet; }
});

test("an additional approval receipt preserves the original reference and both protected receipt choices", async () => {
  const f = await fixture(), beforeUploads = ctx.cloudinary.uploads, body = new FormData();
  body.append("approvedAmount", "10000"); body.append("maintenanceAllocation", JSON.stringify(allocate().maintenanceAllocation)); body.append("receipt", jpegBlob(), "additional-labour-bill.jpg");
  const approved = await api("PATCH", `${f.path}/approve`, body); assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(ctx.cloudinary.uploads, beforeUploads + 1);
  const saved = await Expense.findById(f.expense._id); assert.equal(saved.receipt.url, f.expense.receipt.url);
  assert.equal(saved.ownerExpense.requestReceipt.url, f.expense.receipt.url); assert.equal(saved.ownerExpense.receipt.fileName, "additional-labour-bill.jpg");
  assert.notEqual(saved.ownerExpense.receipt.publicId, saved.ownerExpense.requestReceipt.publicId);
  const detail = (await api("GET", `/expenses/team/${saved._id}`)).json.data;
  const history = (await api("GET", `/vehicle-owners/${f.record._id}/financial-history?view=vehicle&vehicleId=${f.vehicle._id}&tab=expenses`)).json.data;
  assert.equal(history.records[0].receipt.fileName, "additional-labour-bill.jpg"); assert.equal(history.records[0].requestReceipt.fileName, f.expense.receipt.fileName);
  assert.equal(detail.maintenanceAllocation.receipt.fileName, "additional-labour-bill.jpg"); assert.equal(JSON.stringify({ detail, history }).includes("res.cloudinary.com"), false);
  const { default: axios } = await import("axios"), originalGet = axios.get;
  const requestBytes = Buffer.from([255,216,255,224,0,16]), extraBytes = Buffer.from([255,216,255,224,0,17]);
  axios.get = async url => ({ data: url.includes("request-bill-") ? requestBytes : extraBytes, headers: { "content-type": "image/jpeg" } });
  try {
    for (const [path, bytes] of [[detail.maintenanceAllocation.receipt.url, extraBytes], [history.records[0].receipt.url, extraBytes], [detail.maintenanceAllocation.requestReceipt.url, requestBytes], [history.records[0].requestReceipt.url, requestBytes]]) {
      const response = await fetch(`${ctx.base}${path}`, { headers: { Authorization: `Bearer ${actor.token}` } }); assert.equal(response.status, 200);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    }
    assert.equal((await api("GET", `${history.records[0].receipt.url}?source=untrusted`)).status, 400);
  } finally { axios.get = originalGet; }
  assert.equal(await Expense.countDocuments({ "vehicle.id": f.vehicle._id }), 1);
});

test("Owner and Mix require a valid existing receipt or upload while Company preserves receipt-free approval", async () => {
  for (const borneBy of ["owner", "mix"]) {
    for (const receipt of [false, { url: "https://127.0.0.1/private.jpg" }, { url: "https://res.cloudinary.com/test-cloud/image/authenticated/bad.pdf" }]) {
      const f = await fixture({ receipt }), before = await Expense.findById(f.expense._id).lean();
      const result = await api("PATCH", `${f.path}/approve`, allocate(borneBy, borneBy === "mix" ? { ownerShare: 6000 } : {}));
      assert.equal(result.status, 400, JSON.stringify(result.json)); assert.match(result.json.message, /valid bill \/ receipt is required/);
      assert.deepEqual(await Expense.findById(f.expense._id).lean(), before);
    }
  }
  const missing = await fixture({ receipt: false }), body = new FormData();
  body.append("approvedAmount", "10000"); body.append("maintenanceAllocation", JSON.stringify(allocate().maintenanceAllocation)); body.append("receipt", jpegBlob(), "first-maintenance-bill.jpg");
  assert.equal((await api("PATCH", `${missing.path}/approve`, body)).status, 200);
  const saved = await Expense.findById(missing.expense._id); assert.equal(saved.ownerExpense.requestReceipt, undefined); assert.equal(saved.ownerExpense.receipt.fileName, "first-maintenance-bill.jpg");
  const company = await fixture({ receipt: false, owner: false }); assert.equal((await api("PATCH", `${company.path}/approve`, { approvedAmount: 10000, maintenanceAllocation: { borneBy: "company" } })).status, 200);
});

test("a recorded owner identity without a rent agreement can retain a confirmed cost pending configuration", async () => {
  const f = await fixture({ owner: false });
  const profile = await Owner.create({ recordKind: "PROFILE", vehicleId: f.vehicle._id, ownerName: "Owner awaiting contract", ownerContactNumber: "9876543210", createdBy: actor.user.id, updatedBy: actor.user.id });
  const preview = (await api("GET", `/expenses/team/${f.expense._id}`)).json.data.maintenanceOwner;
  assert.equal(preview.eligible, true); assert.equal(preview.owner.id, String(profile._id)); assert.equal(preview.owner.monthlyRent, null);
  const approved = await api("PATCH", `${f.path}/approve`, allocate()); assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal((await transfer(f.path)).status, 200);
  const saved = await Expense.findById(f.expense._id);
  assert.equal(String(saved.ownerExpense.ownerRecordId), String(profile._id)); assert.equal(saved.ownerExpense.adjustment.status, "PENDING");
  assert.equal(await Owner.countDocuments({ vehicleId: f.vehicle._id }), 1);
});

test("maintenance owner preview resolves the stored vehicle ID and actual owner values without matching duplicate names or writing records", async () => {
  const f = await fixture(), other = await fixture();
  await Vehicle.updateOne({ _id: f.vehicle._id }, { $set: { vehicleName: "Identical Vehicle Name", displayName: "Actual Display Name" } });
  await Vehicle.updateOne({ _id: other.vehicle._id }, { $set: { vehicleName: "Identical Vehicle Name" } });
  await Expense.updateOne({ _id: f.expense._id }, { $set: { "vehicle.name": "Stale Snapshot", "vehicle.number": "STALE-NUMBER" } });
  const beforeOwners = await Owner.countDocuments(), before = await Expense.findById(f.expense._id).lean();
  const result = await api("GET", `/expenses/team/${f.expense._id}`); assert.equal(result.status, 200);
  const preview = result.json.data.maintenanceOwner;
  assert.equal(preview.eligible, true); assert.equal(preview.vehicle.id, String(f.vehicle._id)); assert.equal(preview.vehicle.name, "Actual Display Name");
  assert.equal(preview.vehicle.number, f.vehicle.vehicleNumber); assert.equal(preview.owner.id, String(f.record._id));
  assert.equal(preview.owner.name, f.record.ownerName); assert.equal(preview.owner.contactNumber, f.record.ownerContactNumber); assert.equal(preview.owner.monthlyRent, 23000);
  assert.equal(preview.basis, "MONTHLY_SETTLEMENT"); assert.equal(preview.proof.expenseDate, today);
  assert.equal(await Owner.countDocuments(), beforeOwners); assert.deepEqual(await Expense.findById(f.expense._id).lean(), before);
  assert.equal((await Vehicle.findById(f.vehicle._id).select("+ownerAssignmentRevision")).ownerAssignmentRevision, undefined);
  const approved = await api("PATCH", `${f.path}/approve`, { ...allocate(), maintenanceAllocation: { ...allocate().maintenanceAllocation, ownerRelationship: preview.proof } });
  assert.equal(approved.status, 200, JSON.stringify(approved.json)); assert.equal(approved.json.data.maintenanceAllocation.ownerRecordId, preview.owner.id);
  const history = (await api("GET", `/vehicle-owners/${f.record._id}/financial-history?view=vehicle&vehicleId=${f.vehicle._id}&tab=expenses`)).json.data;
  assert.equal(history.records[0].registrationNumber, f.vehicle.vehicleNumber); assert.equal(history.records[0].vehicleName, "Actual Display Name");
});

for (const missing of ["owner", "vehicleId", "deletedVehicle"]) test(`missing ${missing} blocks Owner and Mix without blocking Company or creating relationships`, async () => {
  const f = await fixture({ owner: missing !== "owner" });
  if (missing === "vehicleId") await Expense.collection.updateOne({ _id: f.expense._id }, { $unset: { "vehicle.id": "" } });
  if (missing === "deletedVehicle") await Vehicle.updateOne({ _id: f.vehicle._id }, { $set: { isDeleted: true } });
  const before = await Expense.findById(f.expense._id).lean(), owners = await Owner.countDocuments();
  const detail = await api("GET", `/expenses/team/${f.expense._id}`); assert.equal(detail.status, 200);
  assert.equal(detail.json.data.maintenanceOwner.eligible, false); assert.match(detail.json.data.maintenanceOwner.message, /Company/);
  for (const borneBy of ["owner", "mix"]) {
    const rejected = await api("PATCH", `${f.path}/approve`, allocate(borneBy, borneBy === "mix" ? { ownerShare: 6000 } : {}));
    assert.ok([400,409].includes(rejected.status), JSON.stringify(rejected.json)); assert.deepEqual(await Expense.findById(f.expense._id).lean(), before);
  }
  assert.equal((await api("PATCH", `${f.path}/approve`, { approvedAmount: 10000, maintenanceAllocation: { borneBy: "company" } })).status, 200);
  assert.equal(await Owner.countDocuments(), owners); assert.equal((await Expense.findById(f.expense._id)).ownerExpense, undefined);
});

test("changed or forged owner relationship confirmations reject approval until the current relationship is reviewed", async () => {
  const f = await fixture(), initial = (await api("GET", `/expenses/team/${f.expense._id}`)).json.data.maintenanceOwner;
  const input = { ...allocate(), maintenanceAllocation: { ...allocate().maintenanceAllocation, ownerRelationship: initial.proof } };
  const before = await Expense.findById(f.expense._id).lean();
  await Owner.collection.updateOne({ _id: f.record._id }, { $set: { ownerContactNumber: "9876543211" }, $inc: { __v: 1 } });
  const changed = await api("PATCH", `${f.path}/approve`, input); assert.equal(changed.status, 409); assert.match(changed.json.message, /changed/);
  assert.deepEqual(await Expense.findById(f.expense._id).lean(), before);
  const current = (await api("GET", `/expenses/team/${f.expense._id}`)).json.data.maintenanceOwner;
  const forged = { ...current.proof, recordId: String(new ctx.mongoose.Types.ObjectId()) };
  assert.equal((await api("PATCH", `${f.path}/approve`, { ...allocate(), maintenanceAllocation: { ...allocate().maintenanceAllocation, ownerRelationship: forged } })).status, 409);
  input.maintenanceAllocation.ownerRelationship = current.proof;
  const approved = await api("PATCH", `${f.path}/approve`, input); assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal((await Expense.findById(f.expense._id)).ownerExpense.ownerContactNumber, "9876543211");
});

test("historical expenses use their month and owner rent snapshot and never deduct the old owner's cost from the new owner", async () => {
  const f = await fixture(), prior = month === 1 ? { year: year - 1, month: 12 } : { year, month: month - 1 };
  const oldDate = `${prior.year}-${String(prior.month).padStart(2,"0")}-10`, oldStart = `${oldDate.slice(0,7)}-01`;
  await Owner.collection.updateOne({ _id: f.record._id }, { $set: { ...prior, "ownerRentTerms.onboardingDate": oldStart } });
  await Expense.updateOne({ _id: f.expense._id }, { $set: { expenseAt: new Date(`${oldDate}T12:00:00+05:30`) } });
  const profile = await Owner.create({ recordKind: "PROFILE", vehicleId: f.vehicle._id, ownerName: "New Owner", ownerContactNumber: "9876543211", createdBy: actor.user.id, updatedBy: actor.user.id });
  const current = await Owner.create({ vehicleId: f.vehicle._id, year, month, ownerProfileId: profile._id, ownerName: profile.ownerName, ownerContactNumber: profile.ownerContactNumber, rate: 31000, carRent: 31000, createdBy: actor.user.id, updatedBy: actor.user.id });
  const preview = (await api("GET", `/expenses/team/${f.expense._id}`)).json.data.maintenanceOwner;
  assert.equal(preview.eligible, true); assert.equal(preview.historical, true); assert.equal(preview.owner.id, String(f.record._id)); assert.equal(preview.owner.monthlyRent, 23000);
  const before = await Owner.findById(current._id).lean();
  const approved = await api("PATCH", `${f.path}/approve`, { ...allocate(), maintenanceAllocation: { ...allocate().maintenanceAllocation, ownerRelationship: preview.proof } });
  assert.equal(approved.status, 200, JSON.stringify(approved.json)); assert.equal((await transfer(f.path)).status, 200);
  const saved = await Expense.findById(f.expense._id); assert.equal(String(saved.ownerExpense.ownerProfileId), String(f.record._id)); assert.equal(saved.ownerExpense.adjustment.status, "PENDING");
  assert.deepEqual(await Owner.findById(current._id).lean(), before);
});

test("a newer mutable profile cannot be used to invent historical ownership when the expense-period snapshot is missing", async () => {
  const f = await fixture({ owner: false }), previous = new Date(Date.UTC(year, month - 2, 10)), oldDate = currentIndiaDate(previous);
  await Expense.updateOne({ _id: f.expense._id }, { $set: { expenseAt: previous } });
  await Owner.create({ recordKind: "PROFILE", vehicleId: f.vehicle._id, ownerName: "Current Profile", ownerContactNumber: "9876543210", rate: 23000,
    ownerRentTerms: { version: 1, onboardingDate: `${oldDate.slice(0,7)}-01`, maintenanceDates: [], deductibleMaintenanceDates: [], refreshedAt: new Date(), refreshedBy: actor.user.id, refreshSource: "AUTHORIZED_ACTION" }, createdBy: actor.user.id, updatedBy: actor.user.id });
  const preview = (await api("GET", `/expenses/team/${f.expense._id}`)).json.data.maintenanceOwner;
  assert.equal(preview.eligible, false); assert.match(preview.message, /Historical ownership/);
  assert.equal((await api("PATCH", `${f.path}/approve`, allocate())).status, 409);
});

test("conflicting ownership records and future onboarding block allocation without changing Company approval", async () => {
  const f = await fixture();
  await Owner.create({ recordKind: "PROFILE", vehicleId: f.vehicle._id, ownerName: "Conflicting Owner", ownerContactNumber: "9876543211", createdBy: actor.user.id, updatedBy: actor.user.id });
  const preview = (await api("GET", `/expenses/team/${f.expense._id}`)).json.data.maintenanceOwner;
  assert.equal(preview.eligible, false); assert.match(preview.message, /conflicts/);
  assert.equal((await api("PATCH", `${f.path}/approve`, allocate())).status, 409);
  const future = await fixture(), next = currentIndiaDate(new Date(Date.now() + 86400000));
  await Owner.collection.updateOne({ _id: future.record._id }, { $set: { "ownerRentTerms.onboardingDate": next } });
  assert.equal((await api("GET", `/expenses/team/${future.expense._id}`)).json.data.maintenanceOwner.eligible, false);
  assert.equal((await api("PATCH", `${future.path}/approve`, { approvedAmount: 10000, maintenanceAllocation: { borneBy: "company" } })).status, 200);
});

test("an existing rent source supports current ownership before monthly generation but a future source cannot establish earlier ownership", async () => {
  const f = await fixture(), prior = month === 1 ? { year: year - 1, month: 12 } : { year, month: month - 1 };
  await Owner.collection.updateOne({ _id: f.record._id }, { $set: { ...prior, "ownerRentTerms.onboardingDate": `${prior.year}-${String(prior.month).padStart(2,"0")}-01` } });
  await Vehicle.updateOne({ _id: f.vehicle._id }, { $set: { ownerRentSchedule: { sourceRecordId: f.record._id, enabled: true, nextPeriod: year * 12 + month - 1, updatedBy: actor.user.id } } });
  const preview = (await api("GET", `/expenses/team/${f.expense._id}`)).json.data.maintenanceOwner;
  assert.equal(preview.eligible, true); assert.equal(preview.basis, "RENT_AGREEMENT"); assert.equal(preview.owner.id, String(f.record._id));
  assert.equal((await api("PATCH", `${f.path}/approve`, { ...allocate(), maintenanceAllocation: { ...allocate().maintenanceAllocation, ownerRelationship: preview.proof } })).status, 200);
  const g = await fixture(), next = month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 };
  await Owner.collection.updateOne({ _id: g.record._id }, { $set: next });
  await Vehicle.updateOne({ _id: g.vehicle._id }, { $set: { ownerRentSchedule: { sourceRecordId: g.record._id, enabled: true, nextPeriod: next.year * 12 + next.month - 1, updatedBy: actor.user.id } } });
  assert.equal((await api("GET", `/expenses/team/${g.expense._id}`)).json.data.maintenanceOwner.eligible, false);
  assert.equal((await api("PATCH", `${g.path}/approve`, allocate())).status, 409);
});
