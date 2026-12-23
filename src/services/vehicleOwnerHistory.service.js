import VehicleOwner from "../models/vehicleOwner.model.js";
import Vehicle from "../models/vehicle.model.js";
import Expense from "../models/Expense.js";
import Maintenance from "../models/maintenance.model.js";
import mongoose from "mongoose";
import { currentOwnerRentPeriod } from "./vehicleOwnerRent.service.js";
import { ownerPaymentDto, ownerPaymentIdentity, readOwnerPaymentHistory } from "./vehicleOwnerPayment.service.js";
import { vehicleOwnerExpenseDto } from "../utils/vehicleOwnerExpense.js";
import { vehicleOwnerPaise, vehicleOwnerRupees, vehicleOwnerMonthDays } from "../utils/vehicleOwnerCalculations.js";
import ApiError from "../utils/ApiError.js";
import { countOwnerMaintenanceDays, ownerMaintenanceRange } from "../utils/vehicleOwnerMaintenance.js";
import { enrichOwnerMaintenanceHistory, ownerMaintenanceDto, ownerHistoryOnboardingDate } from "./vehicleOwnerMaintenanceHistory.service.js";
import { parseOwnerHistoryFilters, ownerPaymentHistoryMatch } from "../utils/vehicleOwnerHistoryFilters.js";
import { ownerAgreementDto } from "./vehicleOwnerAgreement.service.js";
import { ownerExpenseReadMatch, ownerExpenseAmountExpression } from "../utils/teamMaintenanceAllocation.js";

export const OWNER_HISTORY_TABS = ["monthly-rents", "maintenance", "payments", "expenses"];
const limit = 20, maxTimeMS = 15000;
const paise = field => ({ $toDecimal: { $round: [{ $multiply: [{ $ifNull: [`$${field}`, 0] }, 100] }, 0] } });
const sumMoney = field => ({ $sum: paise(field) });
const expensePaise = prefix => ({ $toDecimal: { $round: [{ $multiply: [ownerExpenseAmountExpression(prefix), 100] }, 0] } });
const money = value => vehicleOwnerRupees(Number(value?.toString() || 0));
const expenseScope = scope => scope.records.company ? { "ownerExpense.company": scope.records.company } : {};
const inDates = (from, to) => ({ ...(from && { $gte: from }), $lte: to });
const pageStages = (page, size = limit) => [{ $skip: (page - 1) * size }, { $limit: size + 1 }];

// Shared by the full vehicle history and a saved settlement's related records.
// These records provide context; saved rent terms remain the calculation basis.
async function readMaintenanceHistory({ maintenanceFilter, expenseFilter, vehicleId, from, to, page, owner, scope, onboardingDate = from, pageSize = limit, exporting = false, now = new Date() }) {
  const result = await Maintenance.aggregate([{ $match: maintenanceFilter }, { $project: { item: "$$ROOT", source: { $literal: "maintenance" }, sortAt: "$startDate" } },
    { $unionWith: { coll: Expense.collection.name, pipeline: [{ $match: ownerExpenseReadMatch(expenseFilter) }, { $project: { item: "$$ROOT", source: { $literal: "expense" },
      sortAt: { $cond: ["$ownerExpense.hasDowntime", { $dateFromString: { dateString: "$ownerExpense.maintenanceStartDate", timezone: "Asia/Kolkata", onError: null, onNull: null } }, "$expenseAt"] } } }] } },
    { $facet: { rows: [{ $sort: { sortAt: -1, _id: -1, source: 1 } }, ...pageStages(page, pageSize)], count: [{ $group: { _id: null, total: { $sum: 1 },
      operationalJobCost: { $sum: { $cond: [{ $eq: ["$source", "maintenance"] }, paise("item.costs.totalCost"), 0] } },
      expenseAmount: { $sum: { $cond: [{ $eq: ["$source", "expense"] }, expensePaise("item."), 0] } } } }] } }]).option({ maxTimeMS });
  let rows = (result[0]?.rows || []).map(row => ownerMaintenanceDto(row, vehicleId, from, to, owner._id));
  if (exporting && result[0]?.count[0]?.total > pageSize) throw new ApiError(413, "Too many history records. Narrow the reporting period and export again.");
  rows = await enrichOwnerMaintenanceHistory(rows, { owner, scope, onboardingDate, now, ...(exporting && { allocationSize: 1200, allocationLimit: 1200 }) });
  const totals = result[0]?.count[0];
  return { rows, total: totals?.total || 0, reportTotals: { records: totals?.total || 0, operationalJobCost: money(totals?.operationalJobCost), expenseAmount: money(totals?.expenseAmount) } };
}

// Read-only: never refresh terms, generate missing months, or use a current rate
// to reconstruct history. Explicit adjustment links may originate in any month.
export async function readVehicleOwnerSettlementHistory({ owner, scope, settlementId, expensePage, maintenancePage, paymentPage, now = new Date() }) {
  const record = await VehicleOwner.findOne({ _id: settlementId, vehicleId: owner.vehicleId, recordKind: { $ne: "PROFILE" }, ...scope.records }).maxTimeMS(maxTimeMS);
  const period = currentOwnerRentPeriod(now);
  if (!record || record.year * 12 + record.month > period.year * 12 + period.month) throw new ApiError(404, "Saved settlement not found.");
  const vehicle = await Vehicle.findOne({ _id: owner.vehicleId, ...scope.records }).select("createdAt").lean().maxTimeMS(maxTimeMS);
  const monthKey = `${String(record.year).padStart(4, "0")}-${String(record.month).padStart(2, "0")}`;
  const monthStart = `${monthKey}-01`, monthEnd = `${monthKey}-${vehicleOwnerMonthDays(record.month, record.year)}`;
  const onboarding = record.ownerRentTerms?.onboardingDate || await ownerHistoryOnboardingDate(record, scope, vehicle);
  if (onboarding && onboarding > monthEnd) throw new ApiError(404, "Saved settlement not found in the vehicle history period.");
  const from = onboarding && onboarding > monthStart ? onboarding : monthStart, to = monthEnd;
  const root = new mongoose.Types.ObjectId(ownerPaymentIdentity(record));
  const costBase = { recordType: "vehicle_owner", "vehicle.id": owner.vehicleId, ...expenseScope(scope) };
  const inMonth = { "ownerExpense.expenseDate": inDates(from, to) };
  const downtime = { "ownerExpense.hasDowntime": true, "ownerExpense.maintenanceStartDate": { $lte: to }, "ownerExpense.maintenanceEndDate": { $gte: from } };
  const ownership = { $or: [{ "ownerExpense.ownerProfileId": root }, { "ownerExpense.ownerProfileId": { $exists: false }, "ownerExpense.ownerRecordId": record._id }] };
  const applied = { "ownerExpense.adjustment.status": "APPLIED", "ownerExpense.adjustment.settlementId": record._id };
  const expenseFilter = { ...costBase, $or: [applied, { $and: [ownership, { $or: [inMonth, downtime] }] }] };
  const maintenanceExpenses = { ...costBase, $and: [ownership, { $or: [{ ...inMonth, "ownerExpense.expenseType": "maintenance" }, downtime] }] };
  const maintenanceFilter = { vehicle: owner.vehicleId, isDeleted: { $ne: true },
    startDate: { $lt: new Date(+new Date(`${to}T00:00:00+05:30`) + 86400000) }, endDate: { $gt: new Date(`${from}T00:00:00+05:30`) } };
  const [expenses, expenseCount, maintenance] = await Promise.all([
    Expense.find(expenseFilter).sort({ expenseAt: -1, _id: -1 }).skip((expensePage - 1) * limit).limit(limit + 1).maxTimeMS(maxTimeMS),
    Expense.countDocuments(expenseFilter).maxTimeMS(maxTimeMS),
    readMaintenanceHistory({ maintenanceFilter, expenseFilter: maintenanceExpenses, vehicleId: owner.vehicleId, from, to, page: maintenancePage, owner, scope, onboardingDate: onboarding, now }),
  ]);
  // Read the embedded payments from the same document snapshot as its totals.
  const paymentEntries = [...(record.ownerPaymentHistory || [])].sort((a, b) => +b.recordedAt - +a.recordedAt || String(b._id).localeCompare(String(a._id)));
  const payments = paymentEntries.slice((paymentPage - 1) * limit, paymentPage * limit).map(entry => ownerPaymentDto(entry, record._id));
  const pageInfo = (page, total, hasMore) => ({ page, limit, total, hasMore });
  return { record, vehicleId: String(owner.vehicleId), settlementId: String(record._id),
    period: { month: record.month, year: record.year, from: monthStart, to: monthEnd, timeZone: "Asia/Kolkata" },
    savedDaySnapshot: record.ownerRentTerms ? { maintenanceDates: [...record.ownerRentTerms.maintenanceDates],
      deductibleMaintenanceDates: [...record.ownerRentTerms.deductibleMaintenanceDates], savedAt: record.ownerRentTerms.refreshedAt } : null,
    openingPaidAmount: vehicleOwnerRupees(record.ownerPaymentHistory?.length ? record.ownerPaymentHistory[0].totalPaidBeforePaise : vehicleOwnerPaise(record.actualAmountPaid || 0)),
    expenses: expenses.slice(0, limit).map(row => ({ ...vehicleOwnerExpenseDto(row),
      settlementLink: String(row.ownerExpense.adjustment?.settlementId) === String(record._id) ? "APPLIED_TO_SETTLEMENT" : "RECORDED_IN_PERIOD" })),
    maintenance: maintenance.rows.slice(0, limit), payments,
    pagination: { expenses: pageInfo(expensePage, expenseCount, expenses.length > limit),
      maintenance: pageInfo(maintenancePage, maintenance.total, maintenance.rows.length > limit),
      payments: pageInfo(paymentPage, paymentEntries.length, paymentPage * limit < paymentEntries.length) } };
}

// A vehicle's full saved history includes previous owners of this vehicle. It
// never follows an owner identity into another vehicle, including relinked rows.
export async function readVehicleOwnerHistory({ owner, scope, tab, page = 1, now = new Date(), filters = parseOwnerHistoryFilters({}, tab, now), exporting = false }) {
  const limit = exporting ? 5000 : 20;
  const vehicle = await Vehicle.findOne({ _id: owner.vehicleId, ...scope.records }).select("vehicleName displayName vehicleNumber createdAt isDeleted status category pricePerDay").lean().maxTimeMS(maxTimeMS);
  const onboarding = await ownerHistoryOnboardingDate(owner, scope, vehicle);
  const agreement = await ownerAgreementDto(owner, vehicle, scope);
  const period = currentOwnerRentPeriod(now), to = filters.to < period.businessDate ? filters.to : period.businessDate;
  const from = onboarding && (!filters.from || onboarding > filters.from) ? onboarding : filters.from, empty = from && from > to;
  const until = new Date(+new Date(`${to}T00:00:00+05:30`) + 86400000);
  const fromAt = from ? new Date(`${from}T00:00:00+05:30`) : null;
  const periodValue = { $add: [{ $multiply: ["$year", 12] }, "$month"] }, fromParts = from?.split("-").map(Number);
  const periodConditions = [{ $lte: [periodValue, period.year * 12 + period.month] }, ...(fromParts ? [{ $gte: [periodValue, fromParts[0] * 12 + fromParts[1]] }] : [])];
  // Payment transactions may be recorded this month against an older settlement.
  const paymentLedgerFilter = { ...scope.records, vehicleId: owner.vehicleId, recordKind: { $ne: "PROFILE" },
    $expr: { $lte: [periodValue, period.year * 12 + period.month] }, ...(empty && { _id: { $in: [] } }) };
  const ledgerFilter = { ...scope.records, vehicleId: owner.vehicleId, recordKind: { $ne: "PROFILE" }, $expr: { $and: [...periodConditions,
    { $lte: [periodValue, Number(to.slice(0, 4)) * 12 + Number(to.slice(5, 7))] }] },
    ...(tab === "monthly-rents" && filters.paymentStatus && { paymentStatus: filters.paymentStatus }), ...(empty && { _id: { $in: [] } }) };
  const costBase = { recordType: "vehicle_owner", "vehicle.id": owner.vehicleId, ...expenseScope(scope), ...(empty && { _id: { $in: [] } }) };
  if (filters.expenseType) costBase["ownerExpense.expenseType"] = filters.expenseType;
  if (filters.borneBy) costBase["ownerExpense.borneBy"] = filters.borneBy;
  const costFilter = { ...costBase, "ownerExpense.expenseDate": inDates(from, to) };
  const downtimeFilter = { ...costBase, "ownerExpense.hasDowntime": true, "ownerExpense.maintenanceStartDate": { $lte: to },
    ...(from && { "ownerExpense.maintenanceEndDate": { $gte: from } }) };
  const maintenanceFilter = { vehicle: owner.vehicleId, isDeleted: { $ne: true }, startDate: { $lt: until },
    ...(fromAt && { endDate: { $gt: fromAt } }), ...((empty || filters.expenseType || filters.borneBy) && { _id: { $in: [] } }) };
  const [current, rentTotals, expenseTotals, jobs, downtime] = await Promise.all([
    VehicleOwner.findOne({ ...scope.records, vehicleId: owner.vehicleId, year: period.year, month: period.month }).maxTimeMS(maxTimeMS),
    VehicleOwner.aggregate([{ $match: ledgerFilter }, { $group: { _id: null, count: { $sum: 1 }, payable: sumMoney("payable"), paid: sumMoney("actualAmountPaid"), balance: sumMoney("balance"),
      overpaid: sumMoney("extraPaymentMade"),
      openingPaid: { $sum: { $cond: [{ $gt: [{ $size: { $ifNull: ["$ownerPaymentHistory", []] } }, 0] },
        { $toDecimal: { $arrayElemAt: ["$ownerPaymentHistory.totalPaidBeforePaise", 0] } }, paise("actualAmountPaid")] } } } }]).option({ maxTimeMS }),
    Expense.aggregate([{ $match: costFilter }, { $group: { _id: null, count: { $sum: 1 },
      total: { $sum: expensePaise("") }, recovery: { $sum: "$ownerExpense.recoverableFromOwnerPaise" }, reimbursement: { $sum: "$ownerExpense.reimbursableToOwnerPaise" },
      maintenance: { $sum: { $cond: [{ $eq: ["$ownerExpense.expenseType", "maintenance"] }, expensePaise(""), 0] } },
      companyShare: { $sum: { $toDecimal: "$ownerExpense.companySharePaise" } }, ownerShare: { $sum: { $toDecimal: "$ownerExpense.ownerSharePaise" } } } }]).option({ maxTimeMS }),
    Maintenance.find(maintenanceFilter).select("startDate endDate status ownerRentDeductible").lean().maxTimeMS(maxTimeMS),
    Expense.find(downtimeFilter).select("ownerExpense.hasDowntime ownerExpense.maintenanceStartDate ownerExpense.maintenanceEndDate ownerExpense.rentDeductible").lean().maxTimeMS(maxTimeMS),
  ]);
  const rent = rentTotals[0], costs = expenseTotals[0];
  const totalMonths = fromParts ? empty ? 0 : Math.max(0, (Number(to.slice(0, 4)) - fromParts[0]) * 12 + Number(to.slice(5, 7)) - fromParts[1] + 1) : null;
  const summary = { ownerName: current?.ownerName || owner.ownerName, ownerContactNumber: current?.ownerContactNumber || owner.ownerContactNumber,
    vehicleName: vehicle?.displayName || vehicle?.vehicleName || owner.vehicleName, registrationNumber: vehicle?.vehicleNumber || owner.registrationNumber,
    onboardingDate: onboarding, currentMonthlyRent: agreement.recurring ? agreement.rate : current?.rate ?? null, totalHistoricalPayableRent: money(rent?.payable), totalRentPaid: money(rent?.paid),
    totalOutstandingRent: money(rent?.balance), totalMaintenanceExpenses: money(costs?.maintenance),
    totalMaintenanceDays: countOwnerMaintenanceDays([...jobs.filter(row => row.status !== "Cancelled"), ...downtime].map(ownerMaintenanceRange).filter(Boolean), from, to),
    totalCompanyExpenseShare: money(costs?.companyShare), totalOwnerExpenseShare: money(costs?.ownerShare), openingPaidAmount: money(rent?.openingPaid),
    settlementCount: rent?.count || 0, expenseCount: costs?.count || 0, missingSettlementMonths: totalMonths === null || tab === "monthly-rents" && filters.paymentStatus ? null : Math.max(0, totalMonths - (rent?.count || 0)) };
  let rows = [], total = 0, reportTotals;
  if (tab === "monthly-rents") {
    rows = await VehicleOwner.find(ledgerFilter).sort({ year: -1, month: -1, _id: -1 }).skip((page - 1) * limit).limit(limit + 1).maxTimeMS(maxTimeMS);
    total = summary.settlementCount;
    reportTotals = { records: total, payable: money(rent?.payable), paid: money(rent?.paid), outstanding: money(rent?.balance), overpaid: money(rent?.overpaid) };
  } else if (tab === "expenses") {
    rows = (await Expense.find(costFilter).sort({ expenseAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit + 1).maxTimeMS(maxTimeMS)).map(row => ({ ...vehicleOwnerExpenseDto(row),
      matchesCurrentOwnership: Boolean(current && String(row.ownerExpense.ownerProfileId) === ownerPaymentIdentity(current)) }));
    total = summary.expenseCount;
    reportTotals = { records: total, expenseAmount: money(costs?.total), companyShare: money(costs?.companyShare), ownerShare: money(costs?.ownerShare), recovery: money(costs?.recovery), reimbursement: money(costs?.reimbursement) };
  } else if (tab === "payments") {
    const payments = await readOwnerPaymentHistory(paymentLedgerFilter, page, { includeTotal: true, includeTotals: true, limit, entryMatch: ownerPaymentHistoryMatch(filters, from, to, now) });
    if (exporting && (payments.paymentCount > limit || payments.hasMorePayments)) throw new ApiError(413, "Too many history records. Narrow the reporting period and export again.");
    return { summary, current, vehicle, filters, reportTotals: payments.reportTotals, range: { from, to, timeZone: "Asia/Kolkata", asOf: now.toISOString() }, tab, records: payments.payments,
      pagination: { page, limit, total: payments.paymentCount, hasMore: payments.hasMorePayments } };
  } else {
    const expenseMaintenance = { ...costBase, $or: [{ $and: [{ "ownerExpense.expenseType": "maintenance" }, { "ownerExpense.expenseDate": inDates(from, to) }] },
      { $and: [{ "ownerExpense.hasDowntime": true }, { "ownerExpense.maintenanceStartDate": { $lte: to } }, ...(from ? [{ "ownerExpense.maintenanceEndDate": { $gte: from } }] : [])] }] };
    const result = await readMaintenanceHistory({ maintenanceFilter, expenseFilter: expenseMaintenance, vehicleId: owner.vehicleId, from, to, page, owner, scope, onboardingDate: onboarding, pageSize: limit, exporting, now });
    rows = result.rows; total = result.total; reportTotals = result.reportTotals;
  }
  if (exporting && (total > limit || rows.length > limit)) throw new ApiError(413, "Too many history records. Narrow the reporting period and export again.");
  return { summary, current, vehicle, filters, reportTotals, range: { from, to, timeZone: "Asia/Kolkata", asOf: now.toISOString() }, tab,
    records: rows.slice(0, limit), pagination: { page, limit, total, hasMore: rows.length > limit } };
}
