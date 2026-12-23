import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, createUserAndLogin, client, jpegBlob } from "./helpers/harness.mjs";
import { applyVehicleOwnerIndexes } from "../scripts/migrate-vehicle-owner-indexes.mjs";
import { currentIndiaDate } from "../src/utils/indiaDateRange.js";
import { normalizeTeamMaintenanceAllocation, validateTeamApprovalAmount } from "../src/utils/teamMaintenanceAllocation.js";

test("additional service is added to the authoritative requested amount in integer paise", () => {
  assert.deepEqual(normalizeTeamMaintenanceAllocation({ borneBy: "owner", expenseAmount: 100, serviceAmount: 100 }, 100, 200),
    { borneBy: "owner", partsPaise: 10000, servicePaise: 10000, totalPaise: 20000, ownerSharePaise: 20000, companySharePaise: 0 });
  assert.equal(normalizeTeamMaintenanceAllocation({ borneBy: "owner" }, 100).totalPaise, 10000);
  for (const serviceAmount of [-1, "", null, true, "1e2", .001, "100.00000000001", Infinity]) {
    assert.throws(() => normalizeTeamMaintenanceAllocation({ borneBy: "owner", serviceAmount }, 100), { statusCode: 400 });
  }
  assert.throws(() => normalizeTeamMaintenanceAllocation({ borneBy: "owner", expenseAmount: 99, serviceAmount: 100 }, 100, 199), /saved original requested/);
  assert.throws(() => normalizeTeamMaintenanceAllocation({ borneBy: "owner", expenseAmount: 100, serviceAmount: 100 }, 100, 100), /Final Approve Amount/);
  assert.throws(() => normalizeTeamMaintenanceAllocation({ borneBy: "owner", serviceAmount: .01 }, 500000), /cannot exceed/);
});

let ctx, api, actor, Expense, Owner, Vehicle, Wallet, Tx, User, serial = 0;
before(async () => {
  ctx = await startTestApp({ EXPENSE_ALLOW_SELF_APPROVE: "false" });
  ({ default: Expense, Wallet, WalletTransaction: Tx } = await import("../src/models/Expense.js"));
  ({ default: Owner } = await import("../src/models/vehicleOwner.model.js"));
  ({ default: Vehicle } = await import("../src/models/vehicle.model.js"));
  ({ default: User } = await import("../src/models/user.model.js"));
  await applyVehicleOwnerIndexes(ctx.mongoose.connection.db); await Expense.createIndexes();
  actor = await createUserAndLogin(ctx.base); api = client(ctx.base, actor.token);
}, { timeout: 120000 });
after(async () => ctx?.stop());

async function fixture({ source = "request", amount = 100, receipt = true } = {}) {
  const employee = await createUserAndLogin(ctx.base, { role: "FIELD_EXECUTIVE" }), number = ++serial;
  const vehicle = await Vehicle.create({ company: actor.user.id, createdBy: actor.user.id, vehicleName: `Service ${number}`, vehicleNumber: `AS01SC${String(number).padStart(4,"0")}`,
    manufacturer: "Maruti", category: "car", vehicleType: "Hatchback", fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5 });
  const today = currentIndiaDate(), [year, month] = today.split("-").map(Number);
  const owner = await Owner.create({ vehicleId: vehicle._id, ownerName: "Service Owner", ownerContactNumber: "9876543210", year, month,
    rate: 1000, carRent: 1000, createdBy: actor.user.id, updatedBy: actor.user.id,
    ownerRentTerms: { version: 1, onboardingDate: `${today.slice(0,7)}-01`, maintenanceDates: [], deductibleMaintenanceDates: [], refreshedAt: new Date(), refreshedBy: actor.user.id, refreshSource: "AUTHORIZED_ACTION" } });
  if (source === "wallet") await Wallet.create({ user: employee.user.id, userName: "Service Staff", balance: 500, spent: amount });
  if (source === "cash") await User.collection.updateOne({ _id: new ctx.mongoose.Types.ObjectId(employee.user.id) }, { $set: { "collectionStats.cash.amount": 500 } });
  const expense = await Expense.create({ requestedBy: employee.user.id, requestedByName: "Service Staff", category: "bumper_repair", mainCategory: "maintenance",
    vehicle: { id: vehicle._id, name: vehicle.vehicleName, number: vehicle.vehicleNumber }, expenseAt: new Date(), amount, note: "Original maintenance request", permissionFrom: { name: "Finance" },
    source, payTo: "other", payee: { type: "garage", name: "Actual Garage" }, ...(source === "request" && { payout: { method: "cash", holderName: "Actual Garage" } }),
    ...(receipt && { receipt: { url: `https://res.cloudinary.com/test-cloud/image/authenticated/my-sawari/expenses/${employee.user.id}/service-${number}.jpg`, publicId: `my-sawari/expenses/${employee.user.id}/service-${number}` } }) });
  return { expense, owner, vehicle, employee, path: `/expenses/${expense._id}` };
}
const approve = (f, overrides = {}) => api("PATCH", `${f.path}/approve`, { approvedAmount: 200,
  maintenanceAllocation: { borneBy: "owner", expenseAmount: 100, serviceAmount: 100 }, ...overrides });
const transfer = f => api("PATCH", `${f.path}/transfer`, { method: "cash", confirmed: true, note: "Service payment confirmed" });

test("request approval records INR 100 plus INR 100 as INR 200 and preserves the original INR 100 through payment and histories", async () => {
  const f = await fixture(), result = await approve(f);
  assert.equal(result.status, 200, JSON.stringify(result.json)); assert.equal(result.json.data.amount, 100); assert.equal(result.json.data.approvedAmount, 200);
  let cost = await Expense.findById(f.expense._id);
  assert.equal(cost.status, "approved"); assert.equal(cost.ownerExpense.companyPaidPaise, 0); assert.equal(cost.ownerExpense.recoverableFromOwnerPaise, 0);
  assert.equal((await Owner.findById(f.owner._id)).payable, 1000);
  assert.equal((await transfer(f)).status, 200); cost = await Expense.findById(cost._id);
  assert.equal(cost.amount, 100); assert.equal(cost.approvedAmount, 200); assert.equal(cost.transferredAmount, 200);
  assert.equal(cost.ownerExpense.partsPaise, 10000); assert.equal(cost.ownerExpense.servicePaise, 10000);
  assert.equal(cost.ownerExpense.companyPaidPaise, 20000); assert.equal(cost.ownerExpense.adjustment.amountPaise, 20000);
  assert.equal((await Owner.findById(f.owner._id)).payable, 800); assert.equal(await Expense.countDocuments({ "vehicle.id": f.vehicle._id }), 1);
  for (const tab of ["expenses", "maintenance"]) {
    const history = await api("GET", `/vehicle-owners/${f.owner._id}/financial-history?view=vehicle&vehicleId=${f.vehicle._id}&tab=${tab}`);
    assert.equal(history.status, 200); assert.equal(history.json.data.summary.totalMaintenanceExpenses, 200);
    assert.equal(history.json.data.records.length, 1); assert.equal(history.json.data.records[0].requestedAmount, 100);
  }
});

for (const source of ["wallet", "cash"]) test(`${source} retains original funding, waits for only the extra service payment and never changes wallet/cash balances`, async () => {
  const f = await fixture({ source }), beforeWallet = await Wallet.findOne({ user: f.employee.user.id }).lean(), beforeUser = await User.findById(f.employee.user.id).lean();
  const result = await approve(f); assert.equal(result.status, 200, JSON.stringify(result.json));
  const value = result.json.data.maintenanceAllocation;
  assert.equal(result.json.data.status, "approved"); assert.equal(value.prepaidAmount, 100); assert.equal(value.pendingServiceAmount, 100); assert.equal(value.companyPaid, 100);
  assert.equal((await Expense.findById(f.expense._id)).ownerExpense.recoverableFromOwnerPaise, 10000);
  assert.equal((await Owner.findById(f.owner._id)).payable, 1000);
  const premature = await api("POST", `/vehicle-owners/${f.owner._id}/expenses/${f.expense._id}/apply`, { settlementId: String(f.owner._id), version: f.owner.__v });
  assert.equal(premature.status, 409);
  const list = await api("GET", `/expenses/team?period=all&memberId=${f.employee.user.id}`);
  assert.equal(list.status, 200, JSON.stringify(list.json)); assert.equal(list.json.summary.approved.amount, 200);
  assert.equal(list.json.summary.transferred.amount, 100); assert.equal(list.json.summary.toTransfer.amount, 100); assert.equal(list.json.summary.cut, 0);
  assert.equal(list.json.members[0].items[0].maintenanceAllocation.pendingServiceAmount, 100);
  const payments = await Promise.all([transfer(f), transfer(f)]); assert.deepEqual(payments.map(r=>r.status).sort(), [200,409]);
  const saved = await Expense.findById(f.expense._id);
  assert.equal(saved.amount, 100); assert.equal(saved.transferredAmount, 200); assert.equal(saved.ownerExpense.prepaidAmountPaise, 10000);
  assert.equal(saved.ownerExpense.servicePaymentPaise, 10000); assert.equal(saved.ownerExpense.companyPaidPaise, 20000);
  assert.equal(saved.ownerExpense.adjustment.status, "APPLIED"); assert.equal((await Owner.findById(f.owner._id)).payable, 800);
  assert.deepEqual(await Wallet.findOne({ user: f.employee.user.id }).lean(), beforeWallet);
  assert.deepEqual(await User.findById(f.employee.user.id).lean(), beforeUser); assert.equal(await Tx.countDocuments({ "expense.id": f.expense._id }), 0);
  assert.equal(await Expense.countDocuments({ "vehicle.id": f.vehicle._id }), 1);
});

test("Mix uses the exact combined total and only recovers the configurable owner share after confirmation", async () => {
  const f = await fixture({ source: "wallet", amount: 100.29 });
  const result = await approve(f, { approvedAmount: 150.30, maintenanceAllocation: { borneBy: "mix", expenseAmount: 100.29, serviceAmount: 50.01, ownerShare: 60.20 } });
  assert.equal(result.status, 200, JSON.stringify(result.json));
  let cost = await Expense.findById(f.expense._id); assert.equal(cost.ownerExpense.companySharePaise, 9010); assert.equal(cost.ownerExpense.recoverableFromOwnerPaise, 1019);
  assert.equal((await Owner.findById(f.owner._id)).payable, 1000);
  assert.equal((await transfer(f)).status, 200); cost = await Expense.findById(cost._id);
  assert.equal(cost.amount, 100.29); assert.equal(cost.ownerExpense.totalPaise, 15030); assert.equal(cost.ownerExpense.adjustment.amountPaise, 6020);
  assert.equal((await Owner.findById(f.owner._id)).payable, 939.8);
});

test("the server derives omitted totals and rejects changed original amounts, inconsistent totals and invalid service money without writes", async () => {
  const f = await fixture(), original = await Expense.findById(f.expense._id).lean(), rent = await Owner.findById(f.owner._id).lean();
  for (const override of [{ approvedAmount: 100 }, { approvedAmount: 201 },
    ...[-1, "", null, true, "1e2", .001].map(serviceAmount=>({ maintenanceAllocation: { borneBy: "owner", expenseAmount: 100, serviceAmount } })),
    { maintenanceAllocation: { borneBy: "owner", expenseAmount: 99, serviceAmount: 101 } }]) {
    const response = await approve(f, override); assert.equal(response.status, 400, JSON.stringify(response.json));
    assert.deepEqual(await Expense.findById(f.expense._id).lean(), original); assert.deepEqual(await Owner.findById(f.owner._id).lean(), rent);
  }
  const body = { maintenanceAllocation: { borneBy: "owner", serviceAmount: 100 }, amount: 1, requestedAmount: 2 };
  const derived = await api("PATCH", `${f.path}/approve`, body); assert.equal(derived.status, 200, JSON.stringify(derived.json));
  assert.equal(derived.json.data.approvedAmount, 200); assert.equal(derived.json.data.amount, 100);
  for (const update of [{ $set: { amount: 1 } }, { amount: 1 }, { $inc: { amount: 1 } }, { $unset: { amount: 1 } }]) await assert.rejects(Expense.updateOne({ _id: f.expense._id }, update), /original requested amount/);
  const doc = await Expense.findById(f.expense._id); doc.amount = 1; await assert.rejects(doc.save(), /original requested amount/);
  await assert.rejects(doc.save({ validateBeforeSave:false }), /backend validation/);
});

test("additional service uses the existing multipart bill upload and never duplicates the source cost or receipt", async () => {
  const f = await fixture({ receipt:false }), uploads = ctx.cloudinary.uploads, body = new FormData();
  body.append("approvedAmount","200"); body.append("maintenanceAllocation",JSON.stringify({ borneBy:"owner",expenseAmount:100,serviceAmount:100 }));
  body.append("receipt",jpegBlob(),"service-bill.jpg");
  const result = await api("PATCH",`${f.path}/approve`,body); assert.equal(result.status,200,JSON.stringify(result.json));
  const cost = await Expense.findById(f.expense._id);
  assert.equal(cost.amount,100); assert.equal(cost.approvedAmount,200); assert.ok(cost.ownerExpense.receipt.publicId);
  assert.equal(cost.ownerExpense.requestReceipt,undefined); assert.equal(ctx.cloudinary.uploads,uploads+1);
  assert.equal((await approve(f)).status,409); assert.equal(ctx.cloudinary.uploads,uploads+1);
  assert.equal(await Expense.countDocuments({ "vehicle.id":f.vehicle._id }),1);
});

for (const borneBy of ["owner", "mix"]) test(`${borneBy} recognizes a PNG upload with no original receipt and rejects filename-only JSON`, async () => {
  const f = await fixture({ amount: 1, receipt: false }), uploads = ctx.cloudinary.uploads;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Q0cAAAAASUVORK5CYII=", "base64");
  const filename = "www.growavro.com_admin_blog_new (3).png";
  const allocation = { borneBy, expenseAmount: 1, serviceAmount: 45, ...(borneBy === "mix" && { ownerShare: 30 }) };
  const missing = await api("PATCH", `${f.path}/approve`, { approvedAmount: 46, maintenanceAllocation: allocation, receipt: { name: filename, type: "image/png" } });
  assert.equal(missing.status, 400); assert.match(missing.json.message, /valid bill \/ receipt is required/);
  assert.equal((await Expense.findById(f.expense._id)).status, "requested"); assert.equal(ctx.cloudinary.uploads, uploads);
  const body = new FormData(); body.append("approvedAmount", "46"); body.append("note", "Verified PNG bill");
  body.append("maintenanceAllocation", JSON.stringify(allocation)); body.append("receipt", new Blob([png], { type: "image/png" }), filename);
  const result = await api("PATCH", `${f.path}/approve`, body); assert.equal(result.status, 200, JSON.stringify(result.json));
  const saved = await Expense.findById(f.expense._id);
  assert.equal(saved.amount, 1); assert.equal(saved.approvedAmount, 46); assert.equal(saved.ownerExpense.requestReceipt, undefined);
  assert.equal(saved.ownerExpense.receipt.fileName, filename); assert.equal(saved.ownerExpense.receipt.mimeType, "image/png"); assert.equal(saved.ownerExpense.receipt.size, png.length);
  assert.equal(ctx.cloudinary.uploads, uploads + 1); assert.equal(ctx.cloudinary.uploadOptions.at(-1).type, "authenticated");
  assert.equal(saved.ownerExpense.companyPaidPaise, 0); assert.equal(saved.ownerExpense.recoverableFromOwnerPaise, 0);
  const detail = await api("GET", `/expenses/team/${f.expense._id}`);
  assert.equal(detail.json.data.maintenanceAllocation.receipt.fileName, filename);
  assert.equal(detail.json.data.maintenanceAllocation.receipt.url, `${f.path}/attachments/owner-receipt`);
  const history = await api("GET", `/vehicle-owners/${f.owner._id}/financial-history?view=vehicle&vehicleId=${f.vehicle._id}&tab=expenses`);
  assert.equal(history.status, 200, JSON.stringify(history.json)); assert.equal(history.json.data.records.length, 1);
  assert.equal(history.json.data.records[0].receipt.fileName, filename);
  assert.equal(JSON.stringify({ detail: detail.json, history: history.json }).includes("res.cloudinary.com"), false);
  assert.equal((await api("PATCH", `${f.path}/approve`, body)).status, 409); assert.equal(ctx.cloudinary.uploads, uploads + 1);
  assert.equal(await Expense.countDocuments({ "vehicle.id": f.vehicle._id }), 1);
});

test("a failed additional-service settlement rolls back transfer confirmation without changing previous funding", async () => {
  const f = await fixture({ source: "cash" }); assert.equal((await approve(f)).status, 200);
  const before = await Expense.findById(f.expense._id).lean(), beforeRent = await Owner.findById(f.owner._id).lean(), save = Owner.prototype.save;
  Owner.prototype.save = function (...args) { if (String(this._id) === String(f.owner._id)) throw new Error("Injected service adjustment failure"); return save.apply(this,args); };
  try { assert.equal((await transfer(f)).status, 500); } finally { Owner.prototype.save = save; }
  assert.deepEqual(await Expense.findById(f.expense._id).lean(), before); assert.deepEqual(await Owner.findById(f.owner._id).lean(), beforeRent);
  assert.equal((await transfer(f)).status, 200); assert.equal((await Owner.findById(f.owner._id)).appliedExpenseDeductions, 200);
});

for (const borneBy of ["owner", "mix"]) test(`${borneBy} permits only the saved request plus an exactly accounted service increase`, async () => {
  const f = await fixture(), original = await Expense.findById(f.expense._id).lean(), rent = await Owner.findById(f.owner._id).lean();
  const allocation = { borneBy, expenseAmount: 100, serviceAmount: 20.29, ...(borneBy === "mix" && { ownerShare: 60.25 }) };
  for (const body of [
    { approvedAmount: 200, maintenanceAllocation: { ...allocation, serviceAmount: undefined } },
    { approvedAmount: 200, serviceAmount: 100, maintenanceAllocation: { ...allocation, serviceAmount: 0 } },
    { approvedAmount: 121.29, maintenanceAllocation: allocation },
    { approvedAmount: 120.29001, maintenanceAllocation: allocation },
    { approvedAmount: 120.29, maintenanceAllocation: { ...allocation, serviceAmount: "20.290" } },
    { approvedAmount: 120.29, amount: 110, requestedAmount: 110, maintenanceAllocation: { ...allocation, expenseAmount: 110, serviceAmount: 10.29 } },
  ]) {
    const result = await api("PATCH", `${f.path}/approve`, body);
    assert.equal(result.status, 400, JSON.stringify(result.json));
    assert.deepEqual(await Expense.findById(f.expense._id).lean(), original);
    assert.deepEqual(await Owner.findById(f.owner._id).lean(), rent);
  }
  const result = await api("PATCH", `${f.path}/approve`, { approvedAmount: 120.29, maintenanceAllocation: allocation });
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.equal(result.json.data.amount, 100); assert.equal(result.json.data.approvedAmount, 120.29);
  const saved = await Expense.findById(f.expense._id);
  assert.equal(saved.ownerExpense.partsPaise, 10000); assert.equal(saved.ownerExpense.servicePaise, 2029);
  assert.equal(saved.ownerExpense.companyPaidPaise, 0); assert.equal(await Expense.countDocuments({ "vehicle.id": f.vehicle._id }), 1);
});

test("Company Maintenance and unrelated categories retain their original approval cap and reduction workflow", async () => {
  for (const maintenance of [true, false]) {
    const f = await fixture();
    if (!maintenance) await Expense.updateOne({ _id: f.expense._id }, { $set: { category: "miscellaneous", mainCategory: "others", mainCategoryLabel: "Maintenance" } });
    const original = await Expense.findById(f.expense._id).lean(), choice = maintenance ? { maintenanceAllocation: { borneBy: "company" } } : {};
    for (const body of [
      { approvedAmount: 100.01, ...choice }, { approvedAmount: 200, serviceAmount: 100, ...choice },
      { approvedAmount: 200, maintenanceAllocation: { borneBy: maintenance ? "company" : "owner", expenseAmount: 100, serviceAmount: 100 } },
    ]) {
      const result = await api("PATCH", `${f.path}/approve`, body); assert.equal(result.status, 400, JSON.stringify(result.json));
      assert.deepEqual(await Expense.findById(f.expense._id).lean(), original);
    }
    const result = await api("PATCH", `${f.path}/approve`, { approvedAmount: 80, note: "Verified reduced bill", ...choice });
    assert.equal(result.status, 200, JSON.stringify(result.json)); assert.equal(result.json.data.amount, 100); assert.equal(result.json.data.approvedAmount, 80);
    assert.equal((await Expense.findById(f.expense._id)).ownerExpense, undefined);
  }
});

test("service and model boundaries reject forged additional-service snapshots before storing an approval", async () => {
  const source = await fixture(); assert.equal((await approve(source)).status, 200);
  const metadata = (await Expense.findById(source.expense._id)).ownerExpense.toObject();
  const original = source.expense.toObject(); delete original._id; delete original.refNo;
  const target = await Expense.create(original), before = await Expense.findById(target._id).lean();
  const allocation = { ...metadata, sourceExpenseId: target._id, sourceExpenseReference: target.refNo };
  const { approveExpenseRecord } = await import("../src/services/vehicleOwnerExpense.service.js");
  for (const change of [
    { approvedAmount: 201, allocation },
    { approvedAmount: 200, allocation: { ...allocation, partsPaise: 9000, servicePaise: 11000 } },
    { approvedAmount: 200, allocation: { ...allocation, totalPaise: 20100 } },
    { approvedAmount: 200, allocation: { ...allocation, companySharePaise: 1 } },
    { approvedAmount: 200, allocation: { ...allocation, servicePaise: 10000.1 } },
    { approvedAmount: 200, allocation: null },
  ]) {
    await assert.rejects(approveExpenseRecord({ expense: target, approval: { status: "approved", approvedAmount: change.approvedAmount },
      allocation: change.allocation, actor: { _id: actor.user.id } }), { statusCode: 400 });
    assert.deepEqual(await Expense.findById(target._id).lean(), before);
  }
  const forged = { ...allocation, partsPaise: 9000, servicePaise: 11000 };
  const doc = await Expense.findById(target._id); doc.status = "approved"; doc.approvedAmount = 200; doc.ownerExpense = forged; doc.$locals.teamOwnerAllocationWrite = true;
  await assert.rejects(doc.validate(), /saved original requested amount/);
  for (const runValidators of [true, false]) await assert.rejects(Expense.findOneAndUpdate({ _id: target._id, status: "requested" },
    { $set: { status: "approved", approvedAmount: 200, ownerExpense: forged } }, { runValidators, teamOwnerAllocationWrite: true }), /saved original requested amount/);
  assert.deepEqual(await Expense.findById(target._id).lean(), before);
  assert.throws(() => validateTeamApprovalAmount({ amount: 100, mainCategory: "others" }, 200, allocation), /only to Owner or Mix Maintenance/);
  const result = await api("PATCH", `/expenses/${target._id}/approve`, { approvedAmount: 200, maintenanceAllocation: { borneBy: "owner", expenseAmount: 100, serviceAmount: 100 } });
  assert.equal(result.status, 200, JSON.stringify(result.json));
});

test("an additional service amount does not bypass authentication or approval permissions", async () => {
  const f = await fixture(), original = await Expense.findById(f.expense._id).lean();
  for (const borneBy of ["owner", "mix"]) {
    const body = { approvedAmount: 200, maintenanceAllocation: { borneBy, expenseAmount: 100, serviceAmount: 100, ...(borneBy === "mix" && { ownerShare: 60 }) } };
    assert.equal((await client(ctx.base)("PATCH", `${f.path}/approve`, body)).status, 401);
    assert.equal((await client(ctx.base, f.employee.token)("PATCH", `${f.path}/approve`, body)).status, 403);
  }
  assert.deepEqual(await Expense.findById(f.expense._id).lean(), original);
});
