import mongoose from "mongoose";
import VehicleOwner from "../models/vehicleOwner.model.js";
import Vehicle from "../models/vehicle.model.js";
import Maintenance from "../models/maintenance.model.js";
import Expense from "../models/Expense.js";
import User from "../models/user.model.js";
import ApiError from "../utils/ApiError.js";
import { vehicleOwnerExpenseDto } from "../utils/vehicleOwnerExpense.js";
import { ownerMaintenanceRange, clipOwnerMaintenanceRange } from "../utils/vehicleOwnerMaintenance.js";
import { currentOwnerRentPeriod, ownerRentMonth, ownerRentPeriod, vehicleOwnerOnboardingDate } from "./vehicleOwnerRent.service.js";
import { ownerPaymentIdentity } from "./vehicleOwnerPayment.service.js";
import { calculateOwnerRentSettlement } from "./vehicleOwnerRentCalculation.service.js";
import { vehicleOwnerMonthDays } from "../utils/vehicleOwnerCalculations.js";
import { ownerExpenseAmount } from "../utils/teamMaintenanceAllocation.js";

const maxTimeMS = 15000, allocationLimit = 20;
const periodOf = key => ownerRentPeriod(Number(key.slice(5, 7)), Number(key.slice(0, 4)));
const expenseScope = scope => scope.records.company ? { "ownerExpense.company": scope.records.company } : {};

export async function ownerHistoryOnboardingDate(owner, scope, vehicle) {
  const earliest = (await VehicleOwner.findOne({ ...scope.records, vehicleId: owner.vehicleId, "ownerRentTerms.onboardingDate": { $exists: true } })
    .select("ownerRentTerms.onboardingDate").sort({ "ownerRentTerms.onboardingDate": 1, _id: 1 }).lean().maxTimeMS(maxTimeMS))?.ownerRentTerms?.onboardingDate;
  const dates = [owner.ownerRentTerms?.onboardingDate, earliest].filter(Boolean).sort();
  return dates[0] || vehicleOwnerOnboardingDate(vehicle) || null;
}

export function ownerMaintenanceDto(row, vehicleId, from, to, anchorId) {
  const { item, source } = row, range = ownerMaintenanceRange(item), full = range && clipOwnerMaintenanceRange(range, range[0], range[1]);
  const clipped = clipOwnerMaintenanceRange(range, from, to), active = item.status !== "Cancelled";
  const common = { source, maintenanceId: String(item._id), periodStartDate: full?.startDate || null, periodEndDate: full?.endDate || null,
    durationDays: full?.days || 0, historyStartDate: clipped?.startDate || null, historyEndDate: clipped?.endDate || null,
    historyDays: active ? clipped?.days || 0 : 0 };
  if (source === "expense") return { ...vehicleOwnerExpenseDto(item), ...common, totalCost: ownerExpenseAmount(item),
    actualPayer: item.ownerExpense.paidBy, createdByName: item.requestedByName || "", attachments: [] };
  const path = kind => `/vehicle-owners/${anchorId}/maintenance/${item._id}/attachments/${kind}`;
  return { ...common, _id: String(item._id), vehicleId: String(vehicleId), title: item.title || "Maintenance job", status: item.status, maintenanceType: item.maintenanceType,
    startDate: item.startDate, endDate: item.endDate, rentDeductible: active && item.ownerRentDeductible === true,
    jobCost: item.costs?.totalCost ?? null, totalCost: item.costs?.totalCost ?? null, costs: item.costs || null,
    companyShare: null, ownerShare: null, actualPayer: null, garage: item.garage, garageName: item.garage?.name || "",
    odometer: item.odometer, expectedCompletionDate: item.expectedCompletionDate, completedDate: item.completedDate,
    remarks: item.description || item.additionalNotes || "", description: item.description || "", additionalNotes: item.additionalNotes || "",
    completionNote: item.completionProof?.note || "", createdFrom: item.createdFrom,
    createdBy: item.createdBy && String(item.createdBy._id || item.createdBy), createdByName: item.createdByName || "", recordedByName: item.createdByName || "",
    updatedBy: null, createdAt: item.createdAt, updatedAt: item.updatedAt,
    statusHistory: (item.statusHistory || []).map(event => ({ status: event.status, note: event.note, changedAt: event.changedAt,
      changedBy: event.changedBy && String(event.changedBy._id || event.changedBy), changedByName: event.changedBy?.fullName || event.changedBy?.name || "" })),
    attachments: [...(item.completionProof?.billImage ? [{ kind: "bill", label: "Maintenance bill", url: path("bill") }] : []),
      ...(item.completionProof?.cardImage ? [{ kind: "card", label: "Completion card photo", url: path("card") }] : []),
      ...(item.images || []).map((_url, index) => ({ kind: `image-${index}`, label: `Maintenance image ${index + 1}`, url: path(`image-${index}`) }))] };
}

// Read stored owner terms only. A saved date can cover overlapping jobs; the
// existing ledger has no job attribution. Never assign its money twice or
// invent a per-job financial split. Month totals are explicitly identified.
export async function enrichOwnerMaintenanceHistory(rows, { owner, scope, onboardingDate, allocationPage = 1, allocationSize = 3, allocationLimit, now = new Date() }) {
  if (!rows.length) return [];
  const ranges = rows.map(row => ({ row, start: row.periodStartDate || row.expenseDate, end: row.periodEndDate || row.expenseDate }));
  const valid = ranges.filter(value => value.start && value.end), min = Math.min(...valid.map(value => periodOf(value.start))), max = Math.max(...valid.map(value => periodOf(value.end)));
  const current = currentOwnerRentPeriod(now), currentIndex = ownerRentPeriod(current.month, current.year);
  const actorIds = [...new Set(rows.flatMap(row => [row.createdBy, row.updatedBy, ...(row.statusHistory || []).map(event => event.changedBy)]).filter(Boolean))];
  const [ledgers, actors] = await Promise.all([
    valid.length ? VehicleOwner.find({ ...scope.records, vehicleId: owner.vehicleId, $expr: { $and: [
      { $gte: [{ $add: [{ $multiply: ["$year", 12] }, { $subtract: ["$month", 1] }] }, min] },
      { $lte: [{ $add: [{ $multiply: ["$year", 12] }, { $subtract: ["$month", 1] }] }, Math.min(max, currentIndex)] },
    ] } }).select("month year ownerName rate carRent extraPaidLastMonth newExpenseMade appliedExpenseDeductions expenseReimbursement actualAmountPaid ownerRentTerms ownerProfileId generatedFrom finalizedAt").lean().maxTimeMS(maxTimeMS) : [],
    User.find({ _id: { $in: actorIds.filter(value => mongoose.isValidObjectId(value)) } }).select("fullName name").lean().maxTimeMS(maxTimeMS),
  ]);
  const names = new Map(actors.map(actor => [String(actor._id), actor.fullName || actor.name || ""]));
  const monthly = new Map(ledgers.map(record => [ownerRentPeriod(record.month, record.year), record]));
  return ranges.map(({ row, start, end }) => {
    const first = start ? periodOf(start) : 0, last = end ? periodOf(end) : -1, total = Math.max(0, last - first + 1);
    if (allocationLimit && total > allocationLimit) throw new ApiError(413, "A maintenance record has too many allocation periods for one export. Review its dates before exporting.");
    const matchesOwner = record => row.source !== "expense" || (row.ownerProfileId ? row.ownerProfileId === ownerPaymentIdentity(record) : row.ownerId === String(record._id));
    const allocation = index => {
      const { month, year } = ownerRentMonth(index), monthKey = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
      const record = monthly.get(index), applicable = record && matchesOwner(record) ? record : null;
      const terms = applicable?.ownerRentTerms, saved = terms?.version === 1;
      const bounds = clipOwnerMaintenanceRange(row.durationDays ? [start, end, row.rentDeductible] : null, `${monthKey}-01`, `${monthKey}-${vehicleOwnerMonthDays(month, year)}`);
      const eligibleFrom = terms?.onboardingDate || onboardingDate;
      const eligible = bounds && (!eligibleFrom || eligibleFrom <= bounds.endDate)
        ? clipOwnerMaintenanceRange([bounds.startDate, bounds.endDate, false], eligibleFrom || bounds.startDate, bounds.endDate) : null;
      const dates = saved ? [...new Set(terms.deductibleMaintenanceDates || [])].filter(date => eligible && date >= eligible.startDate && date <= eligible.endDate) : null;
      const breakdown = applicable && calculateOwnerRentSettlement(applicable).breakdown;
      return { month, year, settlementId: applicable && String(applicable._id), ownerName: applicable?.ownerName,
        startDate: bounds?.startDate || null, endDate: bounds?.endDate || null, maintenanceDays: bounds?.days || 0, eligibleDays: eligibleFrom ? eligible?.days || 0 : null,
        savedDeductibleDays: dates?.length ?? null, savedDeductibleDates: dates, basis: index > currentIndex ? "FUTURE_PERIOD" : !applicable ? "NO_SAVED_SETTLEMENT" : saved ? "SAVED_DAY_SNAPSHOT" : "LEGACY_MONTHLY",
        monthlyContractualRent: applicable?.rate ?? null, settlementMaintenanceDeduction: breakdown?.maintenanceDayDeduction ?? null,
        settlementDeductibleDays: breakdown?.deductibleMaintenanceDays ?? null, finalizedAt: applicable?.finalizedAt || null,
        deductionAttribution: "MONTH_TOTAL_SHARED_DATES" };
    };
    let savedDeductibleDays = 0, savedMonths = 0;
    for (const [index, record] of monthly) if (index >= first && index <= last && matchesOwner(record) && record.ownerRentTerms?.version === 1) {
      savedMonths++; savedDeductibleDays += allocation(index).savedDeductibleDays || 0;
    }
    const allocations = Array.from({ length: Math.min(allocationSize, Math.max(0, total - (allocationPage - 1) * allocationSize)) }, (_, index) => allocation(first + (allocationPage - 1) * allocationSize + index));
    return { ...row, createdByName: row.createdByName || names.get(row.createdBy) || "", recordedByName: row.recordedByName || names.get(row.createdBy) || "",
      updatedByName: names.get(row.updatedBy) || "", statusHistory: row.statusHistory?.map(event => ({ ...event, changedByName: event.changedByName || names.get(event.changedBy) || "" })),
      savedDeductibleDays, deductibleDaysComplete: savedMonths === total && total > 0, allocations,
      allocationPeriod: total ? { startMonth: start.slice(0, 7), endMonth: end.slice(0, 7) } : null,
      allocationPagination: { page: allocationPage, limit: allocationSize, total, hasMore: allocationPage * allocationSize < total } };
  });
}

export async function readOwnerMaintenanceDetails({ owner, scope, source, maintenanceId, allocationPage, now = new Date() }) {
  const vehicle = await Vehicle.findOne({ _id: owner.vehicleId, ...scope.records }).select("createdAt").lean().maxTimeMS(maxTimeMS);
  const from = await ownerHistoryOnboardingDate(owner, scope, vehicle), to = currentOwnerRentPeriod(now).businessDate;
  const item = source === "maintenance" ? await Maintenance.findOne({ _id: maintenanceId, vehicle: owner.vehicleId, isDeleted: { $ne: true } }).lean().maxTimeMS(maxTimeMS)
    : await Expense.findOne({ _id: maintenanceId, recordType: "vehicle_owner", "vehicle.id": owner.vehicleId, ...expenseScope(scope),
      $or: [{ "ownerExpense.expenseType": "maintenance" }, { "ownerExpense.hasDowntime": true }] }).lean().maxTimeMS(maxTimeMS);
  const range = item && ownerMaintenanceRange(item), overlaps = range && clipOwnerMaintenanceRange(range, from, to);
  const costInRange = source === "expense" && item && item.ownerExpense.expenseDate <= to && (!from || item.ownerExpense.expenseDate >= from);
  if (!item || from && from > to || !overlaps && !costInRange) throw new ApiError(404, "Maintenance history record not found.");
  const row = ownerMaintenanceDto({ item, source }, owner.vehicleId, from, to, owner._id);
  const [record] = await enrichOwnerMaintenanceHistory([row], { owner, scope, onboardingDate: from, allocationPage, allocationSize: allocationLimit, now });
  return { vehicleId: String(owner.vehicleId), maintenanceId: String(maintenanceId), source, record, range: { from, to, timeZone: "Asia/Kolkata" } };
}
