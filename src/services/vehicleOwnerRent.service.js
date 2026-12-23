import Vehicle from "../models/vehicle.model.js";
import VehicleOwner from "../models/vehicleOwner.model.js";
import Expense from "../models/Expense.js";
import Maintenance from "../models/maintenance.model.js";
import ApiError from "../utils/ApiError.js";
import { currentIndiaDate, parseIndiaDate } from "../utils/indiaDateRange.js";
import { vehicleOwnerMonthDays, vehicleOwnerRentBreakdown } from "../utils/vehicleOwnerCalculations.js";
import { assertVehicleOwnerUniqueIndex } from "../config/vehicleOwnerIndexes.js";
import { markChanged } from "../realtime/changeFeed.js";
import { calculateOwnerRentSettlement } from "./vehicleOwnerRentCalculation.service.js";
import { ownerMaintenanceRange } from "../utils/vehicleOwnerMaintenance.js";
import { applyPendingTeamExpensesForSettlement } from "./vehicleOwnerExpenseAdjustment.service.js";

// Monotonic month keys, including a sentinel immediately after December 9999.
export const ownerRentPeriod = (month, year) => year * 12 + month - 1;
export const ownerRentMonth = period => ({ year: Math.floor(period / 12), month: period % 12 + 1 });
const profileFields = ["ownerName", "ownerContactNumber", "alternateContactNumber", "ownerAddress", "ownerEmail", "ownerPinCode",
  "accountHolderName", "bankName", "branchName", "accountNumberEnc", "accountLast4", "ifscCode", "upiId", "ratePerDay"];

export function currentOwnerRentPeriod(now = new Date()) {
  const businessDate = currentIndiaDate(now), [year, month] = businessDate.split("-").map(Number);
  return { ...ownerRentMonthBounds(month, year), timeZone: "Asia/Kolkata", businessDate, asOf: now.toISOString() };
}

// Unsaved Add Vehicle preview. The saved vehicle's createdAt remains the
// authoritative onboarding date; this read never creates a ledger or schedule.
export function previewOwnerOnboardingRent({ rate, month, year, now = new Date() }) {
  const period = currentOwnerRentPeriod(now), onboardingDate = period.businessDate;
  const calculate = target => calculateOwnerRentSettlement({ ...target, rate, carRent: rate,
    ownerRentTerms: { version: 1, onboardingDate, maintenanceDates: [], deductibleMaintenanceDates: [], refreshedAt: period.asOf } }).breakdown;
  const next = ownerRentMonth(ownerRentPeriod(month, year) + 1);
  return { rate, month, year, onboardingDate, period, firstMonth: calculate({ month, year }),
    nextMonth: next.year <= 9999 ? { ...next, ...calculate(next) } : null };
}
function ownerRentMonthBounds(month, year) {
  const monthKey = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`, days = vehicleOwnerMonthDays(month, year);
  const endDate = `${monthKey}-${days}`;
  return { year, month, startDate: `${monthKey}-01`, endDate,
    nextPeriodAt: new Date(+new Date(`${endDate}T00:00:00+05:30`) + 86400000).toISOString() };
}

export function vehicleOwnerOnboardingDate(vehicle) {
  if (typeof vehicle?.onboardingDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(vehicle.onboardingDate)) {
    try { parseIndiaDate(vehicle.onboardingDate, "Onboarding date"); return vehicle.onboardingDate; } catch { /* Fall back to the saved timestamp. */ }
  }
  else if (vehicle?.onboardingDate && Number.isFinite(+new Date(vehicle.onboardingDate))) return currentIndiaDate(new Date(vehicle.onboardingDate));
  return vehicle?.createdAt && Number.isFinite(+new Date(vehicle.createdAt)) ? currentIndiaDate(new Date(vehicle.createdAt)) : null;
}

// Read existing downtime sources without creating maintenance or changing rent.
// Operational maintenance is [start, end); expense dates are inclusive India
// business dates. A set counts overlapping reports once within this month.
async function ownerRentDowntime({ record, vehicle, period, expenseFilter, session = null, onboardingDate: selectedOnboardingDate }) {
  const start = new Date(`${period.startDate}T00:00:00+05:30`), end = new Date(period.nextPeriodAt);
  const root = record.ownerProfileId || record.generatedFrom || record._id;
  const costsFilter = expenseFilter || { recordType: "vehicle_owner", "vehicle.id": record.vehicleId, "ownerExpense.ownerProfileId": root };
  const maintenanceRead = () => Maintenance.find({ vehicle: record.vehicleId, isDeleted: { $ne: true }, status: { $ne: "Cancelled" },
      startDate: { $lt: end }, endDate: { $gt: start } }).select("startDate endDate ownerRentDeductible").session(session).maxTimeMS(15000).lean(),
    costRead = () => Expense.find({ ...costsFilter, "ownerExpense.hasDowntime": true,
      "ownerExpense.maintenanceStartDate": { $lte: period.endDate }, "ownerExpense.maintenanceEndDate": { $gte: period.startDate } })
      .select("ownerExpense.hasDowntime ownerExpense.maintenanceStartDate ownerExpense.maintenanceEndDate ownerExpense.rentDeductible").session(session).maxTimeMS(15000).lean();
  const [maintenances, costs] = session ? [await maintenanceRead(), await costRead()] : await Promise.all([maintenanceRead(), costRead()]);
  const ranges = [...maintenances, ...costs].map(ownerMaintenanceRange).filter(Boolean);
  const onboardingDate = selectedOnboardingDate || record.ownerRentTerms?.onboardingDate || vehicleOwnerOnboardingDate(vehicle), covered = new Set(), deductible = new Set();
  for (let day = 1; day <= vehicleOwnerMonthDays(period.month, period.year); day++) {
    const key = `${period.startDate.slice(0, 7)}-${String(day).padStart(2, "0")}`;
    if (onboardingDate && key < onboardingDate) continue;
    for (const [from, to, deduct] of ranges) if (key >= from && key <= to) { covered.add(key); if (deduct) deductible.add(key); }
  }
  return { onboardingDate, maintenanceDates: [...covered], deductibleMaintenanceDates: [...deductible] };
}

export async function refreshOwnerRentTerms(record, vehicle, actor, { session = null, explicit = false, automatic = false, now = new Date(), onboardingDate } = {}) {
  if (record.recordKind === "PROFILE") return false;
  const { year, month } = currentOwnerRentPeriod(now), wasPaid = record.$locals?.originalOwnerPaid ?? record.actualAmountPaid ?? 0;
  const movingUnpaid = explicit && wasPaid === 0 && ["vehicleId", "month", "year"].some(field => record.isModified(field));
  if (!record.isNew && (record.finalizedAt || !movingUnpaid && (record.year !== year || record.month !== month)
    || wasPaid > 0 && (!explicit || record.ownerRentTerms?.version !== 1))) return false;
  if (!onboardingDate && !record.ownerRentTerms?.onboardingDate && !vehicleOwnerOnboardingDate(vehicle)) return false;
  const dates = await ownerRentDowntime({ record, vehicle, period: ownerRentMonthBounds(record.month, record.year), session, onboardingDate });
  record.ownerRentTerms = { version: 1, ...dates, refreshedAt: now, refreshedBy: actor, refreshSource: automatic ? "SCHEDULER" : "AUTHORIZED_ACTION" };
  if (explicit) record.$locals.allowPaidOwnerRentRefresh = true;
  if (movingUnpaid) record.$locals.allowOwnerRentRelink = true;
  return true;
}

export async function readMonthlyOwnerRentBreakdown({ record, vehicle, period, expenseFilter }) {
  if (record.year !== period.year || record.month !== period.month) throw new Error("A current-month settlement is required");
  if (record.ownerRentTerms?.version === 1) return calculateOwnerRentSettlement(record).breakdown;
  const dates = await ownerRentDowntime({ record, vehicle, period, expenseFilter });
  return { ...vehicleOwnerRentBreakdown(record, { onboardingDate: dates.onboardingDate, maintenanceDays: dates.maintenanceDates.length }),
    policy: "LEGACY_FIXED_MONTHLY", preservedCalculation: true };
}

export function ownerRentScheduleDto(vehicle, record) {
  const schedule = vehicle?.ownerRentSchedule;
  return {
    automaticMonthlyRent: Boolean(schedule?.enabled && String(schedule.sourceRecordId) === String(record._id)),
    rentSchedule: schedule ? { enabled: schedule.enabled, sourceRecordId: String(schedule.sourceRecordId),
      nextPeriod: schedule.nextPeriod < 120000 ? ownerRentMonth(schedule.nextPeriod) : null } : null,
  };
}

// Caller holds a transaction. A write to the same vehicle serializes template
// edits, pause/resume and workers, including workers in other server processes.
export async function saveOwnerRentSchedule(record, enabled, actor, session, { previousVehicleId } = {}) {
  if (record.recordKind === "PROFILE") {
    if (!(record.rate > 0) || !record.ownerRentTerms?.onboardingDate) {
      if (enabled === true) throw new ApiError(400, "Configure a positive contractual rent before enabling monthly generation.");
      return;
    }
    const vehicle = await Vehicle.findById(record.vehicleId).select("+ownerRentSchedule").session(session);
    if (!vehicle || vehicle.isDeleted) throw new ApiError(404, "Vehicle not found.");
    const schedule = vehicle.ownerRentSchedule, isSource = String(schedule?.sourceRecordId) === String(record._id);
    if (enabled === undefined && !isSource) return;
    const current = currentOwnerRentPeriod(), changing = !isSource || ["rate", "ownerRentTerms.onboardingDate", ...profileFields].some(field => record.isModified(field));
    if (schedule && schedule.nextPeriod <= ownerRentPeriod(current.month, current.year) && changing) throw new ApiError(409, "Generate due rent before changing this agreement so pending months retain their saved rate.");
    const [year, month] = record.ownerRentTerms.onboardingDate.split("-").map(Number), first = ownerRentPeriod(month, year);
    const nextPeriod = !schedule ? first : !isSource || record.isModified("ownerRentTerms.onboardingDate") ? Math.min(schedule.nextPeriod, first) : schedule.nextPeriod;
    await Vehicle.updateOne({ _id: vehicle._id }, { $set: { ownerRentSchedule: { sourceRecordId: record._id,
      enabled: enabled ?? schedule.enabled, nextPeriod: Math.max(nextPeriod, first), updatedBy: actor } } }, { session, runValidators: true });
    return;
  }
  const vehicleId = previousVehicleId || record.vehicleId;
  const vehicle = await Vehicle.findById(vehicleId).select("+ownerRentSchedule").session(session);
  const schedule = vehicle?.ownerRentSchedule;
  const isSource = String(schedule?.sourceRecordId) === String(record._id);
  const movedVehicle = String(record.vehicleId) !== String(vehicleId);
  const [currentYear, currentMonth] = currentIndiaDate().split("-").map(Number);
  const templateChanged = isSource && ["rate", ...profileFields].some(field => record.isModified(field));
  if (schedule && schedule.nextPeriod <= ownerRentPeriod(currentMonth, currentYear) &&
      (templateChanged || enabled === true && !isSource)) {
    throw new ApiError(409, "Generate due rent before changing the automatic rent source or its owner, bank details or monthly rate. Resume a paused source first to recover pending months.");
  }
  if (isSource && schedule.enabled && (movedVehicle || record.isModified("month") || record.isModified("year"))) {
    if (enabled !== false) throw new ApiError(409, "Pause automatic monthly rent before moving its source record to another vehicle or period.");
  }
  if (movedVehicle) {
    if (isSource) await Vehicle.updateOne({ _id: vehicleId }, { $set: { "ownerRentSchedule.enabled": false,
      "ownerRentSchedule.updatedBy": actor } }, { session });
    if (enabled === true) await saveOwnerRentSchedule(record, true, actor, session);
    return;
  }
  if (enabled === undefined && !isSource) return;
  if (!vehicle || vehicle.isDeleted && enabled === true) throw new ApiError(404, "Vehicle not found.");
  if (enabled === false && !isSource) return;
  const firstNext = ownerRentPeriod(record.month, record.year) + 1;
  const nextPeriod = schedule ? Math.max(schedule.nextPeriod, firstNext) : firstNext;
  await Vehicle.updateOne({ _id: vehicleId }, { $set: { ownerRentSchedule: {
    sourceRecordId: record._id, enabled: enabled ?? schedule.enabled,
    nextPeriod, updatedBy: actor,
  } } }, { session, runValidators: true });
}

async function generateNext(vehicleId, throughPeriod) {
  let outcome;
  await Vehicle.db.transaction(async session => {
    outcome = null;
    const vehicle = await Vehicle.findOne({ _id: vehicleId, isDeleted: { $ne: true },
      "ownerRentSchedule.enabled": true, "ownerRentSchedule.nextPeriod": { $lte: throughPeriod } })
      .select("company createdAt onboardingDate pricePerDay +ownerRentSchedule").session(session);
    if (!vehicle) return;
    const schedule = vehicle.ownerRentSchedule;
    // Acquire a write conflict before reading the template or ledger. A retry
    // sees a concurrent pause/edit/generation in the same transaction snapshot.
    await Vehicle.updateOne({ _id: vehicle._id }, { $inc: { "ownerRentSchedule.nextPeriod": 1 } }, { session });
    const source = await VehicleOwner.findOne({ _id: schedule.sourceRecordId, vehicleId: vehicle._id })
      .select("+accountNumberEnc").session(session);
    if (!source) throw new Error("Automatic owner rent source is unavailable");
    const period = ownerRentMonth(schedule.nextPeriod);
    const startDate = source.ownerRentTerms?.onboardingDate || vehicleOwnerOnboardingDate(vehicle);
    if (source.recordKind === "PROFILE" && startDate) {
      const [startYear, startMonth] = startDate.split("-").map(Number), first = ownerRentPeriod(startMonth, startYear);
      if (schedule.nextPeriod < first) {
        await Vehicle.updateOne({ _id: vehicle._id }, { $set: { "ownerRentSchedule.nextPeriod": first } }, { session });
        return;
      }
    }
    const exists = await VehicleOwner.exists({ vehicleId: vehicle._id, ...period }).session(session);
    let appliedTeamExpenses = 0;
    if (!exists) {
      const record = new VehicleOwner({ vehicleId: vehicle._id, ...period,
        ...Object.fromEntries(profileFields.map(field => [field, source[field]])),
        ...(source.recordKind === "PROFILE" && { ratePerDay: source.ratePerDay ?? vehicle.pricePerDay ?? 0 }),
        rate: source.rate, carRent: source.rate, createdBy: schedule.updatedBy, updatedBy: schedule.updatedBy,
        generationSource: "AUTOMATIC_MONTHLY_RENT", generatedFrom: source._id,
        ownerProfileId: source.ownerProfileId || source._id,
        // Payments, expenses, credits and remarks never carry into a new month.
      });
      await refreshOwnerRentTerms(record, vehicle, schedule.updatedBy, { session, automatic: true, onboardingDate: startDate });
      await record.save({ session });
      appliedTeamExpenses = await applyPendingTeamExpensesForSettlement(record, session);
    }
    outcome = { created: !exists, company: vehicle.company, nextPeriod: schedule.nextPeriod + 1, appliedTeamExpenses };
  });
  // A manual creator may win the unique vehicle-period race. Retry the whole
  // transaction so the existing row is preserved and only the cursor advances.
  return outcome;
}

// Bounded batches and persisted cursors recover missed months after downtime.
// There is no dependency on vehicle operational status or rental calculations.
export async function generateMonthlyOwnerRent({ now = new Date(), scope = {}, vehicleId,
  maxPeriods = 120, shouldStop = () => false } = {}) {
  const [year, month] = currentIndiaDate(now).split("-").map(Number);
  const throughPeriod = ownerRentPeriod(month, year);
  const filter = { ...scope, ...(vehicleId && { _id: vehicleId }), isDeleted: { $ne: true },
    "ownerRentSchedule.enabled": true, "ownerRentSchedule.nextPeriod": { $lte: throughPeriod } };
  const result = { created: 0, preserved: 0, processed: 0, failed: 0, remaining: false };
  if (!Number.isInteger(maxPeriods) || maxPeriods < 1 || maxPeriods > 120) throw new RangeError("Use a batch size from 1 to 120");
  // Scan for due work once per bounded batch. Per-month transactions then use
  // indexed vehicle IDs rather than rescanning the fleet for every month.
  const queue = (await Vehicle.find(filter).select("_id +ownerRentSchedule")
    .sort({ "ownerRentSchedule.nextPeriod": 1, _id: 1 }).limit(maxPeriods).maxTimeMS(15000).lean())
    .map(vehicle => ({ _id: vehicle._id, nextPeriod: vehicle.ownerRentSchedule.nextPeriod }));
  if (!queue.length) return result;
  await assertVehicleOwnerUniqueIndex(VehicleOwner.db.db);
  for (let count = 0; count < maxPeriods && queue.length && !shouldStop(); count += 1) {
    queue.sort((a, b) => a.nextPeriod - b.nextPeriod || String(a._id).localeCompare(String(b._id)));
    const candidate = queue.shift();
    try {
      let outcome;
      for (let retry = 0; retry < 3; retry += 1) {
        try { outcome = await generateNext(candidate._id, throughPeriod); break; }
        catch (error) { if (error.code !== 11000 || retry === 2) throw error; }
      }
      if (outcome) {
        result.processed += 1;
        result[outcome.created ? "created" : "preserved"] += 1;
        if (outcome.created) markChanged(["vehicleOwners", ...(outcome.appliedTeamExpenses ? ["expenses"] : [])], outcome.company);
        if (outcome.nextPeriod <= throughPeriod) queue.push({ _id: candidate._id, nextPeriod: outcome.nextPeriod });
      }
    } catch {
      // No contact, account, database credentials or driver errors in logs.
      result.failed += 1;
      console.error("[owner-rent] Monthly generation failed for vehicle", String(candidate._id));
    }
  }
  result.remaining = Boolean(await Vehicle.exists(filter).maxTimeMS(15000));
  return result;
}

// Upgrade/reconcile only open current-month rows with no recorded payment.
// An hourly cutoff bounds batches across processes and avoids repeatedly
// selecting the first page while a large fleet is being reconciled.
export async function reconcileCurrentOwnerRent({ now = new Date(), scope = {}, maxRecords = 120 } = {}) {
  if (!Number.isInteger(maxRecords) || maxRecords < 1 || maxRecords > 120) throw new RangeError("Use a batch size from 1 to 120");
  const { year, month } = currentOwnerRentPeriod(now), cutoff = new Date(Math.floor(+now / 3600000) * 3600000);
  const filter = { ...scope, year, month, actualAmountPaid: 0, finalizedAt: null,
    $or: [{ "ownerRentTerms.version": { $ne: 1 } }, { "ownerRentTerms.refreshedAt": { $lt: cutoff } }] };
  const queue = await VehicleOwner.aggregate([{ $match: filter }, { $lookup: { from: "vehicles", localField: "vehicleId", foreignField: "_id",
    pipeline: [{ $match: { isDeleted: { $ne: true }, createdAt: { $type: "date" } } }, { $project: { _id: 1 } }], as: "eligibleVehicle" } },
    { $match: { "eligibleVehicle.0": { $exists: true } } }, { $sort: { _id: 1 } }, { $limit: maxRecords + 1 }, { $project: { _id: 1 } }]).option({ maxTimeMS: 15000 });
  const result = { recalculated: 0, failed: 0, remaining: queue.length > maxRecords };
  if (!queue.length) return result;
  await assertVehicleOwnerUniqueIndex(VehicleOwner.db.db);
  for (const row of queue.slice(0, maxRecords)) {
    try {
      let company, appliedTeamExpenses = 0;
      await VehicleOwner.db.transaction(async session => {
        const record = await VehicleOwner.findOne({ ...filter, _id: row._id }).session(session);
        if (!record) return;
        const vehicle = await Vehicle.findOne({ _id: record.vehicleId, isDeleted: { $ne: true } }).select("createdAt company").session(session);
        if (!vehicle || !await refreshOwnerRentTerms(record, vehicle, record.updatedBy || record.createdBy, { session, now, automatic: true })) return;
        await record.save({ session });
        appliedTeamExpenses = await applyPendingTeamExpensesForSettlement(record, session, now);
        company = record.company;
      });
      if (company) { result.recalculated++; markChanged(["vehicleOwners", ...(appliedTeamExpenses ? ["expenses"] : [])], company); }
    } catch { result.failed++; console.error("[owner-rent] Current settlement refresh failed", String(row._id)); }
  }
  return result;
}

export function startMonthlyOwnerRent({ intervalMs = 60 * 60 * 1000, logger = console } = {}) {
  let stopped = false, timer, flight;
  const run = () => {
    if (stopped) return;
    flight = generateMonthlyOwnerRent({ shouldStop: () => stopped })
      .then(async result => {
        if (stopped) return result;
        const refreshed = await reconcileCurrentOwnerRent();
        return { ...result, failed: result.failed + refreshed.failed, remaining: result.remaining || refreshed.remaining, refreshRemaining: refreshed.remaining };
      })
      .then(result => {
        if (result.failed) logger.error("[owner-rent] Some schedules failed; they will be retried.");
        return result.refreshRemaining || result.remaining && !result.failed ? 1000 : intervalMs;
      })
      .catch(() => { logger.error("[owner-rent] Generation unavailable; it will be retried."); return intervalMs; })
      .then(delay => { if (!stopped) { timer = setTimeout(run, delay); timer.unref(); } });
  };
  timer = setTimeout(run, 5000);
  timer.unref();
  return async () => { stopped = true; clearTimeout(timer); await flight; };
}
