import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyVehicleOwnerIndexes } from "../scripts/migrate-vehicle-owner-indexes.mjs";
import { currentIndiaDate } from "../src/utils/indiaDateRange.js";

test("maintenance history preserves stored financial terms and shows complete vehicle-specific records and allocations", async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  const { default: Owner } = await import("../src/models/vehicleOwner.model.js");
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");
  const { default: Expense } = await import("../src/models/Expense.js");
  const { default: Maintenance } = await import("../src/models/maintenance.model.js");
  const { default: RolePermission } = await import("../src/models/rolePermission.model.js");
  const { default: cloudinary } = await import("../src/config/cloudinary.js");
  const { default: axios } = await import("axios");
  await applyVehicleOwnerIndexes(ctx.mongoose.connection.db); await Expense.createIndexes();
  const actor = await createUserAndLogin(ctx.base), api = client(ctx.base, actor.token), reader = await createUserAndLogin(ctx.base, { role: "FLEET_MANAGER" });
  await RolePermission.create({ businessName: "Test Rentals", role: "FLEET_MANAGER", permissions: { "page.vehicleOwners.view": true }, updatedBy: actor.user.id });
  const read = client(ctx.base, reader.token), outsider = await createUserAndLogin(ctx.base, { role: "FLEET_MANAGER", businessName: "Other Maintenance Business" });
  await RolePermission.create({ businessName: "Other Maintenance Business", role: "FLEET_MANAGER", permissions: { "page.vehicleOwners.view": true }, updatedBy: actor.user.id });
  const today = currentIndiaDate(), [year, month] = today.split("-").map(Number);
  const vehicle = number => Vehicle.create({ company: actor.user.id, createdBy: actor.user.id, vehicleName: "Maintenance History Car", vehicleNumber: number,
    manufacturer: "Maruti", category: "car", vehicleType: "Hatchback", fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5,
    createdAt: new Date("2024-02-28T00:00:00+05:30") });
  const car = await vehicle("AS01MH1001"), otherCar = await vehicle("AS01MH1002");
  const makeOwner = patch => Owner.create({ vehicleId: car._id, ownerName: "Original Maintenance Owner", ownerContactNumber: "9876543210", rate: 29000, carRent: 29000,
    createdBy: actor.user.id, updatedBy: actor.user.id, ...patch });
  const terms = (maintenanceDates, deductibleMaintenanceDates) => ({ version: 1, onboardingDate: "2024-02-28", maintenanceDates, deductibleMaintenanceDates,
    refreshedAt: new Date("2024-03-01T00:00:00Z"), refreshedBy: actor.user.id, refreshSource: "AUTHORIZED_ACTION" });
  const february = await makeOwner({ year: 2024, month: 2, finalizedAt: new Date("2024-03-01T00:00:00Z"), ownerRentTerms: terms(["2024-02-28", "2024-02-29"], ["2024-02-28", "2024-02-29"]) });
  const march = await makeOwner({ year: 2024, month: 3, ownerProfileId: february._id, rate: 62000, carRent: 62000, ownerRentTerms: terms(["2024-03-01", "2024-03-02"], ["2024-03-01"]) });
  await makeOwner({ year: 2024, month: 4, ownerProfileId: february._id });
  const current = await makeOwner({ year, month, ownerProfileId: february._id, rate: 99999, carRent: 99999 });
  const unrelatedOwner = await makeOwner({ year: 2024, month: 6, ownerName: "Other ownership" });
  const other = await makeOwner({ vehicleId: otherCar._id, year, month, ownerProfileId: february._id });
  const storedUrl = name => `https://res.cloudinary.com/${cloudinary.config().cloud_name}/image/upload/v1/maintenance/${name}.jpg`;
  const job = (start, end, patch = {}) => Maintenance.create({ vehicle: car._id, title: "Cross-month job", maintenanceType: "Major", description: "Engine work", additionalNotes: "Original additional notes",
    startDate: new Date(`${start}T00:00:00+05:30`), endDate: new Date(`${end}T00:00:00+05:30`), status: "Completed", ownerRentDeductible: true,
    createdBy: actor.user.id, garage: { name: "Recorded Garage", contact: "9876543210", address: "Recorded Address", gstin: "GST reference" },
    costs: { partsCost: 700, labourCost: 300, totalCost: 1000 }, completionProof: { billImage: storedUrl("bill"), cardImage: storedUrl("proof"), note: "Completion audit" }, images: [storedUrl("image")],
    statusHistory: [{ status: "Scheduled", changedBy: actor.user.id, note: "Original entry", changedAt: new Date("2024-02-27T00:00:00Z") },
      { status: "Completed", changedBy: reader.user.id, note: "Completion audit status", changedAt: new Date("2024-03-03T00:00:00Z") }], ...patch });
  const primary = await job("2024-02-27", "2024-03-03");
  const overlap = await job("2024-02-29", "2024-03-02", { title: "Overlapping job" });
  const legacyAndMissing = await job("2024-04-30", "2024-05-02");
  const long = await job("2024-02-28", today, { title: "Long maintenance allocation", ownerRentDeductible: false });
  const cancelled = await job("2024-02-28", "2024-03-02", { status: "Cancelled" });
  const deleted = await job("2024-02-28", "2024-03-02", { isDeleted: true });
  const otherJob = await job("2024-02-28", "2024-03-02", { vehicle: otherCar._id, title: "Other vehicle job must not leak" });
  const futureDay = currentIndiaDate(new Date(+new Date(`${today}T00:00:00+05:30`) + 86400000));
  const futureEnd = currentIndiaDate(new Date(+new Date(`${today}T00:00:00+05:30`) + 2 * 86400000));
  const futureJob = await job(futureDay, futureEnd);
  const ongoingEnd = currentIndiaDate(new Date(+new Date(`${today}T00:00:00+05:30`) + 45 * 86400000));
  const ongoing = await job(today, ongoingEnd, { title: "Ongoing job with future allocations", ownerRentDeductible: false });
  for (let i = 0; i < 19; i++) await job("2024-02-28", "2024-02-29", { title: `Historical job ${i}` });
  const cost = async (owner, patch = {}) => {
    const selected = await Owner.findById(owner._id);
    const response = await api("POST", `/vehicle-owners/${owner._id}/expenses`, { vehicleId: String(selected.vehicleId), ownerVersion: selected.__v, clientRequestId: randomUUID(),
      expenseType: "maintenance", expenseDate: "2024-02-29", amount: 1000, borneBy: "mix", companyShare: 600, ownerShare: 400, paidBy: "company",
      hasDowntime: true, maintenanceStartDate: "2024-02-29", maintenanceEndDate: "2024-03-01", rentDeductible: false, remarks: "Recorded split and actual payment", ...patch });
    assert.equal(response.status, 201, JSON.stringify(response.json)); return response.json.data;
  };
  const expense = await cost(february), ownPaid = await cost(february, { borneBy: "owner", companyShare: undefined, ownerShare: undefined, paidBy: "owner",
    hasDowntime: false, maintenanceStartDate: undefined, maintenanceEndDate: undefined, expenseDate: "2024-03-15" });
  const otherOwnershipCost = await cost(unrelatedOwner, { remarks: "Original other owner retained" });
  await cost(other, { remarks: "Other vehicle expense must not leak" });
  const insurance = await cost(current, { expenseType: "insurance", hasDowntime: false, maintenanceStartDate: undefined, maintenanceEndDate: undefined });
  await Expense.collection.updateOne({ _id: new ctx.mongoose.Types.ObjectId(expense._id) }, { $set: { receipt: { url: storedUrl("owner-expense"), publicId: "maintenance/owner-expense" } } });
  const applied = await api("POST", `/vehicle-owners/${current._id}/expenses/${expense._id}/apply`, { settlementId: String(current._id), version: (await Owner.findById(current._id)).__v });
  assert.equal(applied.status, 200, JSON.stringify(applied.json));
  const path = (id = primary._id, source = "maintenance", extra = "") => `/vehicle-owners/${february._id}/financial-history?view=maintenance&vehicleId=${car._id}&source=${source}&maintenanceId=${id}${extra}`;
  const list = page => `/vehicle-owners/${february._id}/financial-history?view=vehicle&vehicleId=${car._id}&tab=maintenance&page=${page}`;
  const before = await Promise.all([Owner, Expense, Maintenance].map(model => model.collection.find({}).sort({ _id: 1 }).toArray()));

  await t.test("table pages include real costs, missing payer information, actor names and all matching vehicle records", async () => {
    const first = await read("GET", list(1)); assert.equal(first.status, 200, JSON.stringify(first.json));
    const second = await read("GET", list(2)), rows = [...first.json.data.records, ...second.json.data.records];
    assert.equal(first.json.data.pagination.total, 28); assert.equal(first.json.data.records.length, 20); assert.equal(second.json.data.records.length, 8);
    const row = rows.find(row => row._id === String(primary._id));
    assert.equal(row.durationDays, 5); assert.equal(row.historyDays, 4); assert.equal(row.totalCost, 1000); assert.equal(row.companyShare, null); assert.equal(row.actualPayer, null);
    assert.ok(row.createdByName); assert.equal(row.savedDeductibleDays, 3); assert.equal(row.deductibleDaysComplete, true);
    assert.equal(rows.find(row => row._id === String(cancelled._id)).historyDays, 0);
    assert.ok(rows.some(row => row._id === expense._id)); assert.ok(rows.some(row => row._id === ownPaid._id));
    assert.doesNotMatch(JSON.stringify(rows), /Other vehicle expense must not leak|Other vehicle job must not leak|res\.cloudinary|publicId|clientRequestId/);
    assert.equal(new Set(rows.map(row => `${row.source}:${row._id}`)).size, rows.length);
  });
  await t.test("cross-month allocations use leap-year boundaries, onboarding and each stored historical rate", async () => {
    const response = await read("GET", path()); assert.equal(response.status, 200, JSON.stringify(response.json));
    const row = response.json.data.record; assert.equal(row.durationDays, 5); assert.equal(row.historyDays, 4); assert.equal(row.allocations.length, 2);
    assert.deepEqual(row.allocations.map(row => [row.year, row.month, row.maintenanceDays, row.eligibleDays, row.savedDeductibleDays, row.monthlyContractualRent, row.settlementMaintenanceDeduction]),
      [[2024, 2, 3, 2, 2, 29000, 2000], [2024, 3, 2, 2, 1, 62000, 2000]]);
    assert.ok(row.allocations[0].finalizedAt); assert.equal(row.allocations[0].endDate, "2024-02-29"); assert.equal(row.allocations[1].endDate, "2024-03-02");
    assert.equal(row.garage.name, "Recorded Garage"); assert.equal(row.costs.partsCost, 700); assert.equal(row.costs.labourCost, 300);
    assert.equal(row.statusHistory.length, 2); assert.ok(row.statusHistory.every(event => event.changedByName)); assert.equal(row.statusHistory[1].note, "Completion audit status");
    assert.ok(row.createdAt); assert.ok(row.updatedAt); assert.equal(row.updatedBy, null); assert.equal(row.attachments.length, 3);
    assert.ok(row.attachments.every(asset => asset.url.startsWith(`/vehicle-owners/${february._id}/maintenance/${primary._id}/attachments/`)));
    const overlapping = (await read("GET", path(overlap._id))).json.data.record;
    assert.equal(overlapping.savedDeductibleDays, 2); assert.ok(overlapping.allocations.every(row => row.deductionAttribution === "MONTH_TOTAL_SHARED_DATES"));
    assert.equal((await Owner.findById(february._id)).payable, february.payable); assert.equal((await Owner.findById(march._id)).payable, march.payable);
  });
  await t.test("expense detail preserves original payment splits, explicit adjustment month, receipt and ownership", async () => {
    const row = (await read("GET", path(expense._id, "expense"))).json.data.record;
    assert.equal(row.companyShare, 600); assert.equal(row.ownerShare, 400); assert.equal(row.companyPaid, 1000); assert.equal(row.ownerPaid, 0); assert.equal(row.actualPayer, "company");
    assert.equal(row.recoverableFromOwner, 400); assert.equal(row.adjustment.status, "APPLIED"); assert.equal(String(row.adjustment.settlementId), String(current._id));
    assert.equal(row.adjustment.period, today.slice(0, 7)); assert.ok(row.adjustment.appliedByName); assert.ok(row.adjustment.appliedAt);
    assert.equal(row.durationDays, 2); assert.equal(row.allocations[0].maintenanceDays, 1); assert.equal(row.allocations[1].maintenanceDays, 1);
    assert.match(row.receipt.url, /\/expenses\/.*\/receipt$/); assert.doesNotMatch(JSON.stringify(row), /res\.cloudinary|publicId/);
    const paidDirectly = (await read("GET", path(ownPaid._id, "expense"))).json.data.record;
    assert.equal(paidDirectly.actualPayer, "owner"); assert.equal(paidDirectly.recoverableFromOwner, 0); assert.equal(paidDirectly.durationDays, 0); assert.equal(paidDirectly.allocations[0].maintenanceDays, 0);
    const previous = (await read("GET", path(otherOwnershipCost._id, "expense"))).json.data.record;
    assert.equal(previous.ownerName, "Other ownership"); assert.ok(previous.allocations.every(row => row.basis === "NO_SAVED_SETTLEMENT"));
  });
  await t.test("legacy and missing months stay explicit, and long maintenance pages all settlement periods", async () => {
    const row = (await read("GET", path(legacyAndMissing._id))).json.data.record;
    assert.deepEqual(row.allocations.map(row => row.basis), ["LEGACY_MONTHLY", "NO_SAVED_SETTLEMENT"]);
    assert.equal(row.allocations[0].savedDeductibleDays, null); assert.equal(row.allocations[0].settlementMaintenanceDeduction, 0); assert.equal(row.allocations[1].settlementMaintenanceDeduction, null);
    const first = (await read("GET", path(long._id))).json.data.record, second = (await read("GET", path(long._id, "maintenance", "&allocationPage=2"))).json.data.record;
    assert.equal(first.allocations.length, 20); assert.equal(first.allocationPagination.hasMore, true); assert.equal(second.allocationPagination.page, 2);
    assert.equal(first.savedDeductibleDays, second.savedDeductibleDays); assert.equal(first.durationDays, second.durationDays);
    assert.equal(first.allocations.at(-1).month, 9); assert.equal(second.allocations[0].month, 10); assert.equal(second.allocations[0].year, 2025);
    const future = (await read("GET", path(ongoing._id))).json.data.record;
    assert.equal(future.historyDays, 1); assert.equal(future.durationDays, 45); assert.ok(future.allocations.some(row => row.basis === "FUTURE_PERIOD"));
    assert.ok(future.allocations.filter(row => row.basis === "FUTURE_PERIOD").every(row => row.monthlyContractualRent === null && row.settlementMaintenanceDeduction === null));
  });
  await t.test("receipt access reuses protected storage and rejects unrelated vehicles, unsafe references and invalid paths", async () => {
    let reads = 0; axios.get = async () => { reads++; return { headers: { "content-type": "image/jpeg" }, data: Buffer.from([255, 216, 255, 224]) }; };
    const row = (await read("GET", path())).json.data.record;
    for (const asset of row.attachments) { const image = await read("GET", asset.url); assert.equal(image.status, 200); assert.match(image.headers.get("content-type"), /image\/jpeg/); }
    assert.equal((await client(ctx.base)("GET", row.attachments[0].url)).status, 401); assert.equal((await client(ctx.base, outsider.token)("GET", row.attachments[0].url)).status, 404);
    assert.equal((await read("GET", row.attachments[0].url.replace(String(primary._id), String(otherJob._id)))).status, 404);
    assert.equal((await read("GET", row.attachments[0].url + "?url=https://example.com")).status, 400);
    assert.equal((await read("GET", row.attachments[0].url.replace(/bill$/, "image-99"))).status, 404);
    const unsafe = await job("2024-02-28", "2024-03-01", { completionProof: { billImage: "http://127.0.0.1/private" } });
    assert.equal((await read("GET", `/vehicle-owners/${february._id}/maintenance/${unsafe._id}/attachments/bill`)).status, 422); assert.equal(reads, 3);
    await Maintenance.collection.deleteOne({ _id: unsafe._id });
  });
  await t.test("maintenance reads retain scope and never change saved financial or operational records", async () => {
    assert.equal((await client(ctx.base)("GET", path())).status, 401); assert.equal((await client(ctx.base, outsider.token)("GET", path())).status, 404);
    for (const invalid of [otherJob._id, deleted._id, futureJob._id]) assert.equal((await read("GET", path(invalid))).status, 404);
    assert.equal((await read("GET", path(insurance._id, "expense"))).status, 404);
    assert.equal((await read("GET", path().replace(`vehicleId=${car._id}`, `vehicleId=${otherCar._id}`))).status, 409);
    for (const extra of ["&month=2", "&rate=99999", "&allocationPage=0", "&allocationPage=1.2", "&allocationPage=100001"]) assert.equal((await read("GET", path(primary._id, "maintenance", extra))).status, 400);
    assert.equal((await read("GET", path(primary._id, "wrong"))).status, 400);
    const after = await Promise.all([Owner, Expense, Maintenance].map(model => model.collection.find({}).sort({ _id: 1 }).toArray()));
    assert.deepEqual(after, before);
  });
  await t.test("saved maintenance remains readable after vehicle removal", async () => {
    await Vehicle.collection.deleteOne({ _id: car._id });
    const response = await read("GET", path()); assert.equal(response.status, 200); assert.equal(response.json.data.record.durationDays, 5);
    const legacyAnchor = await Owner.findOne({ vehicleId: car._id, year: 2024, month: 4 });
    const archived = await read("GET", path(legacyAndMissing._id).replace(String(february._id), String(legacyAnchor._id)));
    assert.equal(archived.status, 200); assert.equal(archived.json.data.range.from, "2024-02-28");
    assert.ok(archived.json.data.record.allocations.every(row => row.eligibleDays === 1));
    await Vehicle.collection.deleteOne({ _id: otherCar._id });
    const unknown = await read("GET", `/vehicle-owners/${other._id}/financial-history?view=maintenance&vehicleId=${otherCar._id}&source=maintenance&maintenanceId=${otherJob._id}`);
    assert.equal(unknown.status, 200); assert.equal(unknown.json.data.range.from, null); assert.ok(unknown.json.data.record.allocations.every(row => row.eligibleDays === null));
  });
});
