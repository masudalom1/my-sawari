import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, createUserAndLogin, client, jpegBlob } from "./helpers/harness.mjs";
import { applyVehicleOwnerIndexes } from "../scripts/migrate-vehicle-owner-indexes.mjs";
import { currentIndiaDate } from "../src/utils/indiaDateRange.js";
import { normalizeTeamMaintenanceAllocation, validateTeamApprovalAmount } from "../src/utils/teamMaintenanceAllocation.js";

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
test("owner cost is independent of the capped Team approval in integer paise", () => {
  const input = { borneBy: "owner", expenseAmount: 1, serviceAmount: 67 };
  assert.equal(normalizeTeamMaintenanceAllocation(input, 1, 1).totalPaise, 6800);
  assert.throws(() => normalizeTeamMaintenanceAllocation(input, 1, 68), /Team Approve Amount/);
  for (const serviceAmount of [-1, "", null, true, "1e2", .001]) assert.throws(() => normalizeTeamMaintenanceAllocation({ ...input, serviceAmount }, 1, 1));
});
const approve = (f, borneBy = "owner", serviceAmount = 67) => api("PATCH", f.path + "/approve", { approvedAmount: f.expense.amount,
  maintenanceAllocation: { borneBy, expenseAmount: f.expense.amount, serviceAmount, ...(borneBy === "mix" && { ownerShare: 30 }) } });
const transfer = f => api("PATCH", f.path + "/transfer", { method: "cash", confirmed: true, note: "Original Team cost paid" });

for (const source of ["request", "wallet", "cash"]) for (const borneBy of ["owner", "mix"]) test(source + " / " + borneBy + " separates Team 1 from owner 68 and recovers only confirmed funding", async () => {
  const f = await fixture({ source, amount: 1 }), walletBefore = await Wallet.findOne({ user: f.employee.user.id }).lean(), userBefore = await User.findById(f.employee.user.id).lean();
  const result = await approve(f, borneBy); assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.equal(result.json.data.amount, 1); assert.equal(result.json.data.approvedAmount, 1);
  assert.equal(result.json.data.maintenanceAllocation.accountingVersion, 2);
  assert.equal(result.json.data.maintenanceAllocation.ownerShare, borneBy === "owner" ? 68 : 30);
  assert.equal(result.json.data.maintenanceAllocation.companyShare, borneBy === "owner" ? 0 : 38);
  if (source === "request") {
    assert.equal((await Owner.findById(f.owner._id)).payable, 1000);
    assert.equal((await transfer(f)).status, 200);
  }
  const cost = await Expense.findById(f.expense._id), owner = await Owner.findById(f.owner._id);
  assert.equal(cost.status, "transferred"); assert.equal(cost.transferredAmount, 1);
  assert.equal(cost.ownerExpense.totalPaise, 6800); assert.equal(cost.ownerExpense.servicePaise, 6700);
  assert.equal(cost.ownerExpense.companyPaidPaise, 100); assert.equal(cost.ownerExpense.ownerPaidPaise, 0);
  assert.equal(cost.ownerExpense.paymentState, "AWAITING_PAYMENT"); assert.equal(cost.ownerExpense.prepaidAmountPaise, undefined);
  assert.equal(cost.ownerExpense.recoverableFromOwnerPaise, borneBy === "owner" ? 100 : 0);
  assert.equal(owner.payable, borneBy === "owner" ? 999 : 1000);
  if (borneBy === "owner") { assert.equal(cost.ownerExpense.adjustment.amountPaise, 100); assert.equal(cost.ownerExpense.adjustment.status, "APPLIED"); assert.ok(cost.ownerExpense.adjustment.appliedAt); }
  assert.equal((await transfer(f)).status, 409);
  const { reconcileCurrentOwnerRent } = await import("../src/services/vehicleOwnerRent.service.js"); await reconcileCurrentOwnerRent(); await reconcileCurrentOwnerRent();
  assert.equal((await Owner.findById(f.owner._id)).payable, owner.payable);
  const history = await api("GET", "/vehicle-owners/" + f.owner._id + "/financial-history?view=vehicle&vehicleId=" + f.vehicle._id + "&tab=expenses");
  assert.equal(history.status, 200); assert.equal(history.json.data.records.length, 1);
  assert.equal(history.json.data.records[0].amount, 68); assert.equal(history.json.data.records[0].pendingPaymentAmount, 67);
  assert.equal(history.json.data.records[0].partsAmount, 1); assert.equal(history.json.data.records[0].serviceAmount, 67);
  assert.equal(history.json.data.records[0].ownerTotalAmount, 68); assert.equal(history.json.data.records[0].approvedAmount, 1);
  const list = await api("GET", "/expenses/team?period=all&memberId=" + f.employee.user.id);
  assert.equal(list.json.summary.approved.amount, 1); assert.equal(list.json.summary.transferred.amount, 1); assert.equal(list.json.summary.cut, 0); assert.equal(list.json.summary.toTransfer.amount, 0);
  const tracking = await api("GET", "/expenses/summary?search=" + f.vehicle.vehicleNumber);
  assert.equal(tracking.status, 200, JSON.stringify(tracking.json));
  assert.equal(tracking.json.data.totalAmount, 1); assert.equal(tracking.json.data.transferred.amount, 1);
  assert.deepEqual(await Wallet.findOne({ user: f.employee.user.id }).lean(), walletBefore);
  assert.equal((await User.findById(f.employee.user.id).lean()).collectionStats?.cash?.amount, userBefore.collectionStats?.cash?.amount);
  assert.equal(await Expense.countDocuments({ "vehicle.id": f.vehicle._id }), 1);
});

for (const mainCategory of ["maintenance", "others"]) test(mainCategory + " retains Team approval reductions without owner costs", async () => {
  const f = await fixture({ amount: 100 });
  if (mainCategory === "others") await Expense.collection.updateOne({ _id: f.expense._id }, { $set: { category: "miscellaneous", mainCategory }, $unset: { vehicle: "" } });
  const body = { approvedAmount: 80, note: "Reduced verified bill", ...(mainCategory === "maintenance" && { maintenanceAllocation: { borneBy: "company" } }) };
  const result = await api("PATCH", f.path + "/approve", body);
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.equal(result.json.data.amount, 100); assert.equal(result.json.data.approvedAmount, 80);
  assert.equal((await transfer(f)).status, 200);
  const saved = await Expense.findById(f.expense._id);
  assert.equal(saved.amount, 100); assert.equal(saved.transferredAmount, 80); assert.equal(saved.ownerExpense, undefined);
  assert.equal((await Owner.findById(f.owner._id)).payable, 1000);
  const team = await api("GET", "/expenses/team?period=all&memberId=" + f.employee.user.id);
  assert.equal(team.json.summary.approved.amount, 80); assert.equal(team.json.summary.cut, 20);
});

test("Mix 150 plus Company 50 is based on owner total 200 while Team approval and payment remain 100", async () => {
  const f = await fixture({ amount: 100 }), original = await Expense.findById(f.expense._id).lean();
  const body = { approvedAmount: 100, maintenanceAllocation: { borneBy: "mix", expenseAmount: 100, serviceAmount: 100, ownerShare: 150 } };
  for (const ownerShare of [-1, 200.01, 150.001, "", null]) {
    const result = await api("PATCH", f.path + "/approve", { ...body, maintenanceAllocation: { ...body.maintenanceAllocation, ownerShare } });
    assert.equal(result.status, 400, JSON.stringify(result.json)); assert.deepEqual(await Expense.findById(f.expense._id).lean(), original);
  }
  const forged = await api("PATCH", f.path + "/approve", { ...body, maintenanceAllocation: { ...body.maintenanceAllocation, companyShare: 0 } });
  assert.equal(forged.status, 400); assert.deepEqual(await Expense.findById(f.expense._id).lean(), original);
  const result = await api("PATCH", f.path + "/approve", body);
  assert.equal(result.status, 200, JSON.stringify(result.json)); assert.equal(result.json.data.approvedAmount, 100);
  assert.equal(result.json.data.maintenanceAllocation.ownerShare, 150); assert.equal(result.json.data.maintenanceAllocation.companyShare, 50);
  assert.equal((await Owner.findById(f.owner._id)).payable, 1000);
  const approved = await Expense.findById(f.expense._id);
  assert.equal(approved.ownerExpense.totalPaise, 20000);
  assert.equal(approved.ownerExpense.ownerSharePaise + approved.ownerExpense.companySharePaise, 20000);
  approved.$locals.teamOwnerAllocationWrite = true; approved.ownerExpense.companySharePaise++;
  await assert.rejects(approved.validate(), /Expense shares must equal the positive expense total/);
  assert.equal((await transfer(f)).status, 200); assert.equal((await transfer(f)).status, 409);
  const paid = await Expense.findById(f.expense._id);
  assert.equal(paid.amount, 100); assert.equal(paid.approvedAmount, 100); assert.equal(paid.transferredAmount, 100);
  assert.equal(paid.ownerExpense.companyPaidPaise, 10000); assert.equal(paid.ownerExpense.recoverableFromOwnerPaise, 5000);
  assert.equal((await Owner.findById(f.owner._id)).payable, 950);
  const history = await api("GET", "/vehicle-owners/" + f.owner._id + "/financial-history?view=vehicle&vehicleId=" + f.vehicle._id + "&tab=expenses");
  assert.equal(history.status, 200); assert.equal(history.json.data.records.length, 1);
  const record = history.json.data.records[0];
  assert.equal(record.amount, 200); assert.equal(record.ownerShare, 150); assert.equal(record.companyShare, 50); assert.equal(record.pendingPaymentAmount, 100);
  assert.equal(await Expense.countDocuments({ "vehicle.id": f.vehicle._id }), 1);
});

for (const borneBy of ["owner", "mix"]) test(borneBy + " stores the PNG only on the owner expense and preserves the original Team bill", async () => {
  const f = await fixture({ amount: 1 }), uploads = ctx.cloudinary.uploads, body = new FormData();
  body.append("approvedAmount", "1"); body.append("maintenanceAllocation", JSON.stringify({ borneBy, expenseAmount: 1, serviceAmount: 67, ...(borneBy === "mix" && { ownerShare: 30 }) }));
  body.append("receipt", new Blob([Buffer.from([137,80,78,71,13,10,26,10])], { type: "image/png" }), "owner-service.png");
  const result = await api("PATCH", f.path + "/approve", body); assert.equal(result.status, 200, JSON.stringify(result.json));
  const saved = await Expense.findById(f.expense._id);
  assert.equal(saved.receipt.publicId, f.expense.receipt.publicId); assert.equal(saved.ownerExpense.receipt.fileName, "owner-service.png");
  assert.equal(ctx.cloudinary.uploads, uploads + 1); assert.equal(result.json.data.maintenanceAllocation.receipt, undefined);
  assert.equal((await api("GET", f.path + "/attachments/owner-receipt")).status, 404);
  const history = await api("GET", "/vehicle-owners/" + f.owner._id + "/financial-history?view=vehicle&vehicleId=" + f.vehicle._id + "&tab=expenses");
  assert.equal(history.json.data.records[0].receipt.fileName, "owner-service.png");
  assert.equal(JSON.stringify(history.json).includes("res.cloudinary.com"), false);
  assert.equal((await api("PATCH", f.path + "/approve", body)).status, 409); assert.equal(ctx.cloudinary.uploads, uploads + 1);
});

test("legacy owner receipts remain private to both owner history tabs and never appear in Team or Track details", async () => {
  const f = await fixture({ amount: 1 }), body = new FormData();
  body.append("approvedAmount", "1"); body.append("maintenanceAllocation", JSON.stringify({ borneBy: "owner", expenseAmount: 1, serviceAmount: 67 }));
  body.append("receipt", jpegBlob(), "owner-private-service.jpg");
  assert.equal((await api("PATCH", f.path + "/approve", body)).status, 200);
  // Simulate a saved pre-separation record only in this disposable test database.
  await Expense.collection.updateOne({ _id: f.expense._id }, { $set: { approvedAmount: 68 }, $unset: { "ownerExpense.accountingVersion": "" } });
  const before = await Expense.collection.findOne({ _id: f.expense._id }), uploads = ctx.cloudinary.uploads;
  for (const path of ["/expenses/team/" + f.expense._id, f.path]) {
    const detail = await api("GET", path); assert.equal(detail.status, 200, JSON.stringify(detail.json));
    assert.equal(detail.json.data.receipt.url, f.path + "/attachments/receipt");
    assert.equal(detail.json.data.maintenanceAllocation.receipt, undefined);
    assert.equal(JSON.stringify(detail.json).includes("owner-private-service.jpg"), false);
    assert.equal(JSON.stringify(detail.json).includes("res.cloudinary.com"), false);
  }
  const receipts = [];
  for (const tab of ["expenses", "maintenance"]) {
    const result = await api("GET", "/vehicle-owners/" + f.owner._id + "/financial-history?view=vehicle&vehicleId=" + f.vehicle._id + "&tab=" + tab);
    assert.equal(result.status, 200, JSON.stringify(result.json)); assert.equal(result.json.data.records.length, 1);
    const record = result.json.data.records[0]; assert.equal(record.receipt.fileName, "owner-private-service.jpg");
    assert.equal(record.requestReceipt.url.endsWith("?source=request"), true); receipts.push(record.receipt.url);
  }
  assert.equal(receipts[0], receipts[1]);
  const { default: axios } = await import("axios"), get = axios.get, bytes = Buffer.from([255,216,255,224,0,16]); let reads = 0;
  axios.get = async () => { reads++; return { data: bytes, headers: { "content-type": "image/jpeg" } }; };
  try {
    assert.equal((await api("GET", f.path + "/attachments/owner-receipt")).status, 404);
    assert.equal((await client(ctx.base)("GET", receipts[0])).status, 401);
    assert.ok([403,404].includes((await client(ctx.base, f.employee.token)("GET", receipts[0])).status));
    assert.equal(reads, 0);
    for (const path of [receipts[0], f.path + "/attachments/receipt"]) {
      const response = await fetch(ctx.base + path, { headers: { Authorization: "Bearer " + actor.token } });
      assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.equal(response.headers.get("x-content-type-options"), "nosniff"); assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    }
  } finally { axios.get = get; }
  assert.deepEqual(await Expense.collection.findOne({ _id: f.expense._id }), before);
  assert.equal(ctx.cloudinary.uploads, uploads);
});

test("combined Team approvals, invalid service money and changed originals are rejected without writes", async () => {
  const f = await fixture({ amount: 1 }), original = await Expense.findById(f.expense._id).lean();
  for (const patch of [{ approvedAmount: 68 }, { maintenanceAllocation: { borneBy: "owner", expenseAmount: 2, serviceAmount: 66 } },
    ...[-1, null, "", .001, "1e2"].map(serviceAmount => ({ maintenanceAllocation: { borneBy: "owner", expenseAmount: 1, serviceAmount } }))]) {
    const result = await api("PATCH", f.path + "/approve", { approvedAmount: 1, maintenanceAllocation: { borneBy: "owner", expenseAmount: 1, serviceAmount: 67 }, ...patch });
    assert.equal(result.status, 400, JSON.stringify(result.json)); assert.deepEqual(await Expense.findById(f.expense._id).lean(), original);
  }
  assert.equal((await approve(f)).status, 200);
  const saved = await Expense.findById(f.expense._id); saved.$locals.teamOwnerAllocationWrite = true;
  saved.approvedAmount = 2; saved.ownerExpense.partsPaise = 200; saved.ownerExpense.totalPaise = 6900; saved.ownerExpense.ownerSharePaise = 6900;
  await assert.rejects(saved.validate(), /Invalid approved maintenance allocation/);
});

test("legacy combined pending approvals require correction and their saved financial evidence is retained", async () => {
  const f = await fixture({ amount: 1 }); assert.equal((await approve(f)).status, 200);
  await Expense.collection.updateOne({ _id: f.expense._id }, { $unset: { "ownerExpense.accountingVersion": "" }, $set: { approvedAmount: 68 } });
  const before = await Expense.findById(f.expense._id).lean();
  assert.equal((await transfer(f)).status, 409); assert.deepEqual(await Expense.findById(f.expense._id).lean(), before);
  const detail = await api("GET", "/expenses/team/" + f.expense._id); assert.equal(detail.json.data.approvedAmount, 68);
});

test("a failed rent adjustment rolls back Team payment and partial owner recovery together", async () => {
  const f = await fixture({ amount: 1 }); assert.equal((await approve(f)).status, 200);
  const before = await Expense.findById(f.expense._id).lean(), save = Owner.prototype.save;
  Owner.prototype.save = function (...args) { if (String(this._id) === String(f.owner._id)) throw new Error("Injected partial recovery failure"); return save.apply(this, args); };
  try { assert.equal((await transfer(f)).status, 500); } finally { Owner.prototype.save = save; }
  assert.deepEqual(await Expense.findById(f.expense._id).lean(), before);
  assert.equal((await transfer(f)).status, 200); assert.equal((await Owner.findById(f.owner._id)).appliedExpenseDeductions, 1);
});

test("receipt and approval permissions remain enforced", async () => {
  const f = await fixture({ amount: 1, receipt: false });
  assert.equal((await approve(f)).status, 400);
  const payload = { approvedAmount: 1, maintenanceAllocation: { borneBy: "owner", expenseAmount: 1, serviceAmount: 67 } };
  assert.equal((await client(ctx.base)("PATCH", f.path + "/approve", payload)).status, 401);
  assert.equal((await client(ctx.base, f.employee.token)("PATCH", f.path + "/approve", payload)).status, 403);
});
