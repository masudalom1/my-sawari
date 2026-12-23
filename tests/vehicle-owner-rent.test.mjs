import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin, jpegBlob } from "./helpers/harness.mjs";
import { applyVehicleOwnerIndexes } from "../scripts/migrate-vehicle-owner-indexes.mjs";
import { PERMISSIONS } from "../shared/rbacPermissionRegistry.mjs";
import { currentIndiaDate } from "../src/utils/indiaDateRange.js";

const prorated = (monthly, year, month, createdAt) => {
  const onboard = currentIndiaDate(new Date(createdAt)), days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const prefix = `${year}-${String(month).padStart(2, "0")}`;
  const eligible = onboard < `${prefix}-01` ? days : onboard > `${prefix}-${days}` ? 0 : days - Number(onboard.slice(-2)) + 1;
  return Math.round(monthly * 100 * eligible / days) / 100;
};

test("vehicle owner integration and monthly rent are atomic, authorized and recoverable", async t => {
  const ctx = await startTestApp({ EXPENSE_ENC_KEY: "monthly-owner-rent-test-key-only-1234567890" });
  t.after(() => ctx.stop());
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");
  const { default: Owner } = await import("../src/models/vehicleOwner.model.js");
  const { generateMonthlyOwnerRent: generate } = await import("../src/services/vehicleOwnerRent.service.js");
  const admin = await createUserAndLogin(ctx.base, { businessName: "Monthly Rent Test" });
  const staff = await createUserAndLogin(ctx.base, { businessName: admin.user.businessName, role: "OPERATIONS" });
  const outsider = await createUserAndLogin(ctx.base, { businessName: "Other Rent Test", role: "OPERATIONS" });
  const api = client(ctx.base, admin.token), staffApi = client(ctx.base, staff.token), foreignApi = client(ctx.base, outsider.token);
  const grants = async values => {
    const response = await api("PUT", "/auth/roles/OPERATIONS/permissions", { permissions: values });
    assert.equal(response.status, 200, JSON.stringify(response.json));
  };
  let seq = 0;
  const owner = extra => ({ ownerName: "Rent Test Owner", ownerContactNumber: "9876543210", ownerAddress: "Test address",
    month: 11, year: 2026, rate: "12345.67", automaticMonthlyRent: true, ...extra });
  const create = async (info, who = api, extra = {}) => {
    const form = new FormData();
    const number = `RENT${String(++seq).padStart(6, "0")}`;
    for (const [key, value] of Object.entries({ vehicleName: "Rent Test Car", vehicleNumber: number,
      manufacturer: "Maruti", category: "car", vehicleType: "SUV", fuelType: "Petrol", transmission: "Manual",
      seatingCapacity: "5", pricePerDay: "1500", ...extra })) form.append(key, value);
    if (info !== undefined) form.append("ownerInformation", typeof info === "string" ? info : JSON.stringify(info));
    form.append("images", jpegBlob(), "rent.jpg");
    return { ...(await who("POST", "/vehicles/create", form)), number };
  };
  const detail = async id => {
    const result = await api("GET", `/vehicle-owners/${id}`);
    assert.equal(result.status, 200, JSON.stringify(result.json)); return result.json.data;
  };
  const patch = async (record, input, who = api) => who("PATCH", `/vehicle-owners/${record._id}`, { version: record.version, ...input });
  let vehicle, source;
  const financeCollections = ["bookings", "handovers", "vehicleReturns", "paymenthistories", "expenses", "wallets", "wallettransactions"];
  const before = await Promise.all(financeCollections.map(name => ctx.mongoose.connection.db.collection(name).countDocuments()));

  await t.test("vehicles without owner information keep the existing creation and upload path", async () => {
    await grants({ [PERMISSIONS.dashboard.create]: true });
    const result = await create(undefined, staffApi);
    assert.equal(result.status, 201, JSON.stringify(result.json));
    assert.equal(result.json.data.status, "available"); assert.equal(result.json.data.images.length, 1);
    assert.equal(result.json.data.ownerRentSchedule, undefined); assert.equal(await Owner.countDocuments(), 0);
  });

  await t.test("missing ledger uniqueness rolls back the vehicle and cleans uploaded images", async () => {
    const destroyed = ctx.cloudinary.destroyed.length;
    const result = await create(owner());
    assert.equal(result.status, 503, JSON.stringify(result.json));
    assert.equal(await Vehicle.countDocuments({ vehicleNumber: result.number }), 0);
    assert.equal(await Owner.countDocuments(), 0);
    assert.equal(ctx.cloudinary.destroyed.length, destroyed + 1);
    await applyVehicleOwnerIndexes(ctx.mongoose.connection.db);
  });

  await t.test("owner and bank grants are enforced without restricting ordinary vehicle creation", async () => {
    const denied = await create(owner(), staffApi);
    assert.equal(denied.status, 403); assert.equal(await Vehicle.countDocuments({ vehicleNumber: denied.number }), 0);
    await grants({ [PERMISSIONS.vehicleOwners.view]: true, [PERMISSIONS.vehicleOwners.create]: true });
    const bank = await create(owner({ accountNumber: "001234567890" }), staffApi);
    assert.equal(bank.status, 403); assert.equal(await Vehicle.countDocuments({ vehicleNumber: bank.number }), 0);
    assert.equal((await client(ctx.base)("POST", "/vehicle-owners/generate-monthly-rent", {})).status, 401);
    assert.equal((await foreignApi("POST", "/vehicle-owners/generate-monthly-rent", {})).status, 403);
  });

  await t.test("malformed, forged and invalid owner inputs cannot leave a partial vehicle", async () => {
    for (const info of ["{", owner({ company: admin.user.id }), owner({ payable: 0 }), owner({ ownerName: "" }),
      owner({ ownerContactNumber: 9876543210 }), owner({ month: 13 }), owner({ rate: "1.001" }),
      owner({ accountNumber: "invalid" }), owner({ automaticMonthlyRent: "true" })]) {
      const result = await create(info);
      assert.equal(result.status, 400, JSON.stringify(result.json));
      assert.equal(await Vehicle.countDocuments({ vehicleNumber: result.number }), 0);
    }
    assert.equal(await Owner.countDocuments(), 0);
  });

  await t.test("one submission links a protected owner row and a single schedule to the real vehicle", async () => {
    const result = await create(owner({ accountNumber: "001234567890", bankName: "Test Bank", ifscCode: "SBIN0000001" }));
    assert.equal(result.status, 201, JSON.stringify(result.json)); vehicle = result.json.data;
    assert.equal(vehicle.status, "available"); assert.equal(vehicle.pricePerDay, 1500);
    assert.equal(vehicle.images.length, 1); assert.equal(vehicle.ownerRentSchedule, undefined);
    const record = await Owner.findOne({ vehicleId: vehicle._id }); source = await detail(record._id);
    assert.equal(source.automaticMonthlyRent, true); assert.equal(source.rate, 12345.67);
    assert.equal(source.carRent, 12345.67); assert.equal(source.payable, prorated(12345.67, source.year, source.month, vehicle.createdAt)); assert.equal(source.actualAmountPaid, 0);
    assert.equal(source.accountNumber, "••••7890"); assert.equal(source.vehicleId, vehicle._id);
    const raw = await Owner.collection.findOne({ _id: record._id });
    assert.ok(raw.accountNumberEnc); assert.equal(raw.accountNumber, undefined);
    assert.doesNotMatch(JSON.stringify(raw), /001234567890/);
    assert.equal((await Vehicle.findById(vehicle._id).lean()).ownerRentSchedule, undefined);
    assert.equal((await Vehicle.findById(vehicle._id).select("+ownerRentSchedule")).ownerRentSchedule.sourceRecordId.toString(), source._id);
  });

  await t.test("India month boundaries, leap days and multi-worker retries produce one correctly prorated row", async () => {
    const november = await generate({ vehicleId: vehicle._id, now: new Date("2026-11-30T18:29:59.999Z") });
    assert.equal(november.created, 0);
    const outcomes = await Promise.all(Array.from({ length: 3 }, () => generate({ vehicleId: vehicle._id, now: new Date("2026-11-30T18:30:00.000Z") })));
    assert.equal(outcomes.reduce((sum, row) => sum + row.created, 0), 1);
    assert.equal(outcomes.reduce((sum, row) => sum + row.failed, 0), 0);
    const december = await Owner.findOne({ vehicleId: vehicle._id, month: 12, year: 2026 });
    assert.equal(december.carRent, 12345.67); assert.equal(december.balance, prorated(12345.67, 2026, 12, vehicle.createdAt));
    assert.equal(december.paymentStatus, "UNPAID"); assert.equal(december.generationSource, "AUTOMATIC_MONTHLY_RENT");
    assert.equal(december.generatedFrom.toString(), source._id); assert.equal(december.applicableDays, 31);
    assert.equal(december.maxRevenue, undefined); assert.equal(december.ratePerDay, 1500); assert.equal(december.actualAmountPaid, 0);
    assert.equal(await Owner.countDocuments({ vehicleId: vehicle._id }), 2);
    assert.equal((await generate({ vehicleId: vehicle._id, now: new Date("2026-12-15T00:00:00Z") })).created, 0);
  });

  await t.test("existing manual settlements are preserved byte-for-byte while missed months catch up in bounded batches", async () => {
    const result = await create(owner({ month: 1, year: 2024, rate: "100.10", automaticMonthlyRent: false }));
    const id = result.json.data._id;
    let row = await detail((await Owner.findOne({ vehicleId: id }))._id);
    const enabled = await patch(row, { automaticMonthlyRent: true, carRent: 90, newExpenseMade: 10, actualAmountPaid: 100 });
    assert.equal(enabled.status, 200, JSON.stringify(enabled.json));
    const manual = await api("POST", "/vehicle-owners", { vehicleId: id, ownerName: "Manual Owner", ownerContactNumber: "9876543211",
      month: 2, year: 2024, carRent: 50, actualAmountPaid: 75, remarks: "Do not change" });
    assert.equal(manual.status, 201);
    const snapshot = await Owner.collection.findOne({ _id: new ctx.mongoose.Types.ObjectId(manual.json.data._id) });
    const batch = await generate({ vehicleId: id, now: new Date("2024-03-15T00:00:00Z"), maxPeriods: 1 });
    assert.equal(batch.preserved, 1); assert.equal(batch.remaining, true);
    const next = await generate({ vehicleId: id, now: new Date("2024-03-15T00:00:00Z"), maxPeriods: 1 });
    assert.equal(next.created, 1); assert.equal(next.remaining, false);
    const march = await Owner.findOne({ vehicleId: id, month: 3, year: 2024 });
    assert.equal(march.carRent, 100.1); assert.equal(march.extraPaidLastMonth, 0); assert.equal(march.newExpenseMade, 0);
    assert.equal(march.actualAmountPaid, 0); assert.equal(march.remarks, "");
    assert.deepEqual(await Owner.collection.findOne({ _id: snapshot._id }), snapshot);
    row = await detail(row._id); assert.equal((await patch(row, { automaticMonthlyRent: false })).status, 200);
  });

  await t.test("source edits apply to future entries, preserve history and can pause and resume generation", async () => {
    const decemberBefore = await Owner.findOne({ vehicleId: vehicle._id, month: 12, year: 2026 }).lean();
    source = await detail(source._id);
    const moved = await patch(source, { month: 10 });
    assert.equal(moved.status, 409); assert.equal((await detail(source._id)).month, 11);
    const updated = await patch(source, { ownerName: "Updated Rent Owner", rate: "20000.25", actualAmountPaid: 15000 });
    assert.equal(updated.status, 200, JSON.stringify(updated.json)); source = updated.json.data;
    const january = await generate({ vehicleId: vehicle._id, now: new Date("2027-01-01T00:00:00Z") });
    assert.equal(january.created, 1);
    const row = await Owner.findOne({ vehicleId: vehicle._id, month: 1, year: 2027 });
    assert.equal(row.ownerName, "Updated Rent Owner"); assert.equal(row.carRent, 20000.25); assert.equal(row.actualAmountPaid, 0);
    assert.equal((await Owner.findOne({ vehicleId: vehicle._id, month: 12, year: 2026 })).carRent, 12345.67);
    assert.deepEqual(await Owner.findOne({ vehicleId: vehicle._id, month: 12, year: 2026 }).lean(), decemberBefore);
    const paused = await patch(source, { automaticMonthlyRent: false });
    assert.equal(paused.status, 200); source = paused.json.data; assert.equal(source.automaticMonthlyRent, false);
    assert.equal((await generate({ vehicleId: vehicle._id, now: new Date("2027-02-01T00:00:00Z") })).created, 0);
    const resumed = await patch(source, { automaticMonthlyRent: true }); assert.equal(resumed.status, 200);
    const february = await generate({ vehicleId: vehicle._id, now: new Date("2027-02-01T00:00:00Z") });
    assert.equal(february.created, 1);
    assert.equal((await Owner.findOne({ vehicleId: vehicle._id, month: 2, year: 2027 })).applicableDays, 28);
  });

  await t.test("manual generation retains the existing business boundary and ignores operational status", async () => {
    await grants({ [PERMISSIONS.vehicleOwners.view]: true, [PERMISSIONS.vehicleOwners.create]: true, [PERMISSIONS.vehicleOwners.edit]: true });
    const result = await create(owner({ month: 1, year: 2024 })); const id = result.json.data._id;
    await Vehicle.updateOne({ _id: id }, { $set: { status: "service" } });
    const bounded = await generate({ vehicleId: id, now: new Date("2024-02-15T00:00:00Z"), scope: { company: outsider.user.id } });
    assert.equal(bounded.created, 0);
    const generated = await generate({ vehicleId: id, now: new Date("2024-02-15T00:00:00Z") });
    assert.equal(generated.created, 1);
    assert.equal((await Owner.findOne({ vehicleId: id, month: 2, year: 2024 })).applicableDays, 29);
    assert.equal((await Vehicle.findById(id)).status, "service");
    await Vehicle.updateOne({ _id: id }, { $set: { isDeleted: true } });
    assert.equal((await generate({ vehicleId: id, now: new Date("2024-03-15T00:00:00Z") })).created, 0);
  });

  await t.test("schedule-only edits advance the record version and reject stale pause or resume requests", async () => {
    source = await detail(source._id);
    const paused = await patch(source, { automaticMonthlyRent: false });
    assert.equal(paused.status, 200); assert.ok(paused.json.data.version > source.version);
    const stale = await patch(source, { automaticMonthlyRent: true });
    assert.equal(stale.status, 409); assert.equal(stale.json.code, "EDIT_CONFLICT");
    const resumed = await patch(paused.json.data, { automaticMonthlyRent: true }); assert.equal(resumed.status, 200);
  });

  await t.test("pending months prevent source rate changes from silently repricing an older backlog", async () => {
    const created = await create(owner({ month: 1, year: 2024 }));
    const row = await detail((await Owner.findOne({ vehicleId: created.json.data._id }))._id);
    const changed = await patch(row, { rate: 99999 });
    assert.equal(changed.status, 409); assert.match(changed.json.message, /Generate due rent/);
    assert.equal((await detail(row._id)).rate, row.rate);
    assert.equal((await patch(row, { automaticMonthlyRent: false })).status, 200);
  });

  await t.test("failed generation retains its cursor and retries safely when bank configuration recovers", async () => {
    const secret = process.env.EXPENSE_ENC_KEY;
    const before = await Vehicle.findById(vehicle._id).select("+ownerRentSchedule").lean();
    try {
      delete process.env.EXPENSE_ENC_KEY;
      const failed = await generate({ vehicleId: vehicle._id, now: new Date("2027-03-15T00:00:00Z") });
      assert.equal(failed.failed, 1); assert.equal(failed.created, 0); assert.equal(failed.remaining, true);
      assert.equal((await Vehicle.findById(vehicle._id).select("+ownerRentSchedule")).ownerRentSchedule.nextPeriod, before.ownerRentSchedule.nextPeriod);
    } finally { process.env.EXPENSE_ENC_KEY = secret; }
    const recovered = await generate({ vehicleId: vehicle._id, now: new Date("2027-03-15T00:00:00Z") });
    assert.equal(recovered.created, 1); assert.equal(recovered.failed, 0); assert.equal(recovered.remaining, false);
  });

  await t.test("enabling automation needs create permission and cannot reveal protected bank details", async () => {
    await grants({ [PERMISSIONS.vehicleOwners.create]: false, [PERMISSIONS.vehicleOwners.edit]: true });
    source = await detail(source._id);
    const denied = await patch(source, { automaticMonthlyRent: true }, staffApi); assert.equal(denied.status, 403);
    const masked = await staffApi("GET", `/vehicle-owners/${source._id}`);
    assert.equal(masked.status, 200); assert.equal(masked.json.data.accountNumber, undefined);
    const edit = await patch(source, { remarks: "Ordinary authorized edit" }, staffApi);
    assert.equal(edit.status, 200, JSON.stringify(edit.json)); assert.equal(edit.json.data.accountNumber, undefined);
    assert.equal((await staffApi("POST", "/vehicle-owners/generate-monthly-rent", {})).status, 403);
  });

  await t.test("manual generation API cannot process another business or accept a client-selected future month", async () => {
    await grants({ [PERMISSIONS.vehicleOwners.create]: true });
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", month: "numeric", year: "numeric" }).formatToParts(new Date());
    const year = Number(today.find(part => part.type === "year").value), month = Number(today.find(part => part.type === "month").value);
    const prior = month === 1 ? { month: 12, year: year - 1 } : { month: month - 1, year };
    const foreign = await Vehicle.create({ company: outsider.user.id, createdBy: outsider.user.id,
      vehicleName: "Other business", vehicleNumber: "FOREIGNRENT1", manufacturer: "Honda", category: "bike",
      fuelType: "Petrol", transmission: "Automatic", seatingCapacity: 2 });
    const template = await Owner.create({ vehicleId: foreign._id, ownerName: "Foreign Owner", ownerContactNumber: "9876543222",
      ...prior, rate: 999, carRent: 999, createdBy: outsider.user.id, updatedBy: outsider.user.id });
    await Vehicle.updateOne({ _id: foreign._id }, { $set: { ownerRentSchedule: {
      enabled: true, sourceRecordId: template._id, nextPeriod: year * 12 + month - 1, updatedBy: outsider.user.id,
    } } });
    assert.equal((await staffApi("POST", "/vehicle-owners/generate-monthly-rent", { year: 9999 })).status, 400);
    const scoped = await staffApi("POST", "/vehicle-owners/generate-monthly-rent", {});
    assert.equal(scoped.status, 200, JSON.stringify(scoped.json));
    assert.equal(await Owner.countDocuments({ vehicleId: foreign._id }), 1);
    const global = await api("POST", "/vehicle-owners/generate-monthly-rent", {});
    assert.equal(global.status, 200, JSON.stringify(global.json));
    assert.equal(await Owner.countDocuments({ vehicleId: foreign._id, month, year }), 1);
  });

  await t.test("an automatic source can be relinked through the existing editor after explicitly pausing it", async () => {
    const first = await create(owner({ month: 1, year: 9998 })), second = await create();
    let row = await detail((await Owner.findOne({ vehicleId: first.json.data._id }))._id);
    const destination = second.json.data._id;
    assert.equal((await patch(row, { vehicleId: destination })).status, 409);
    const moved = await patch(row, { vehicleId: destination, automaticMonthlyRent: false });
    assert.equal(moved.status, 200, JSON.stringify(moved.json)); row = moved.json.data;
    assert.equal(row.vehicleId, destination);
    assert.equal((await Vehicle.findById(first.json.data._id).select("+ownerRentSchedule")).ownerRentSchedule.enabled, false);
    const enabled = await patch(row, { automaticMonthlyRent: true });
    assert.equal(enabled.status, 200, JSON.stringify(enabled.json)); assert.equal(enabled.json.data.automaticMonthlyRent, true);
    assert.equal((await Vehicle.findById(destination).select("+ownerRentSchedule")).ownerRentSchedule.sourceRecordId.toString(), row._id);
  });

  assert.deepEqual(await Promise.all(financeCollections.map(name => ctx.mongoose.connection.db.collection(name).countDocuments())), before,
    "owner rent does not write booking, payment, expense or wallet collections");
});
