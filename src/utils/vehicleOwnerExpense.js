import { currentIndiaDate, parseIndiaDate } from "./indiaDateRange.js";
import { vehicleOwnerPaise } from "./vehicleOwnerCalculations.js";
import { ownerExpenseAmount, hasTeamOwnerAllocation, teamOwnerSourceDto } from "./teamMaintenanceAllocation.js";
import { expenseReceiptDto } from "./expenseAttachments.js";
import { calculateOwnerExpenseObligations } from "./vehicleOwnerExpenseObligations.js";

export const OWNER_EXPENSE_TYPES = Object.freeze({ maintenance: "Maintenance", repair: "Repair", servicing: "Servicing", insurance: "Insurance",
  road_tax: "Road Tax", fitness: "Fitness", puc: "PUC", tyre_replacement: "Tyre Replacement", battery_replacement: "Battery Replacement", spare_parts: "Spare Parts", other: "Other" });
export function vehicleOwnerExpenseDto(row) {
  const metadata = row.ownerExpense.toObject ? row.ownerExpense.toObject() : row.ownerExpense;
  const requestReceipt = metadata.requestReceipt || row.receipt, receipt = metadata.receipt || requestReceipt;
  const receiptPath = `/vehicle-owners/${metadata.ownerRecordId}/expenses/${row._id}/receipt`;
  return { _id: String(row._id), refNo: row.refNo, vehicleId: String(row.vehicle.id), registrationNumber: metadata.registrationNumber || row.vehicle.number,
    ownerId: String(metadata.ownerRecordId), ownerProfileId: metadata.ownerProfileId && String(metadata.ownerProfileId),
    ownerPeriod: metadata.ownerMonth && metadata.ownerYear ? { month: metadata.ownerMonth, year: metadata.ownerYear } : null,
    expenseType: metadata.expenseType, expenseDate: metadata.expenseDate,
    vehicleName: metadata.vehicleName, ownerName: metadata.ownerName, ownerContactNumber: metadata.ownerContactNumber,
    amount: ownerExpenseAmount(row), remarks: row.note, borneBy: metadata.borneBy, paidBy: metadata.paidBy,
    ...(hasTeamOwnerAllocation(row) && { ...teamOwnerSourceDto(row), origin: metadata.origin, accountingVersion: metadata.accountingVersion, requestedAmount: row.amount, approvedAmount: row.approvedAmount,
      ownerTotalAmount: metadata.totalPaise / 100, pendingPaymentAmount: (metadata.totalPaise - metadata.companyPaidPaise - metadata.ownerPaidPaise) / 100,
      expenseCategory: row.mainCategory, expenseSubcategory: row.category, approvalStatus: "approved",
      expenseCategoryLabel: metadata.sourceCategoryLabel || row.mainCategoryLabel || OWNER_EXPENSE_TYPES[metadata.expenseType],
      expenseSubcategoryLabel: metadata.sourceSubcategoryLabel || row.categoryLabel || row.subCategory || row.category,
      approvalNote: row.approveNote || "", requestedBy: String(row.requestedBy), requestedByName: row.requestedByName,
      approvedBy: row.approvedBy?.user && String(row.approvedBy.user), approvedByName: row.approvedBy?.name, approvedAt: row.approvedAt,
      partsAmount: metadata.partsPaise / 100, serviceAmount: metadata.servicePaise / 100, paymentState: metadata.paymentState,
      ...(metadata.prepaidAmountPaise > 0 && { prepaidAmount: metadata.prepaidAmountPaise / 100,
        pendingServiceAmount: metadata.paymentState === "CONFIRMED" ? 0 : metadata.servicePaise / 100, servicePaymentAmount: (metadata.servicePaymentPaise || 0) / 100 }),
      allocatedBy: String(metadata.allocatedBy), allocatedByName: metadata.allocatedByName, allocatedAt: metadata.allocatedAt,
      paymentConfirmedAt: metadata.paymentConfirmedAt, paymentConfirmedByName: metadata.paymentConfirmedByName }),
    ...Object.fromEntries(["companySharePaise", "ownerSharePaise", "companyPaidPaise", "ownerPaidPaise", "recoverableFromOwnerPaise", "reimbursableToOwnerPaise"].map(field => [field.replace(/Paise$/, ""), metadata[field] / 100])),
    hasDowntime: metadata.hasDowntime, rentDeductible: metadata.rentDeductible === true, maintenanceStartDate: metadata.maintenanceStartDate, maintenanceEndDate: metadata.maintenanceEndDate,
    maintenanceDays: metadata.maintenanceDays, settlementHandling: metadata.settlementHandling, createdAt: row.createdAt, updatedAt: row.updatedAt,
    createdBy: String(row.requestedBy), updatedBy: String(row.updatedBy || metadata.adjustment.appliedBy || row.requestedBy),
    recordedByName: row.requestedByName, adjustment: metadata.adjustment,
    ...(receipt?.url && { receipt: expenseReceiptDto(receipt, receiptPath) }),
    ...(metadata.receipt?.url && requestReceipt?.url && { requestReceipt: expenseReceiptDto(requestReceipt, `${receiptPath}?source=request`) }) };
}
const allowedFields = new Set(["vehicleId", "ownerVersion", "clientRequestId", "expenseType", "expenseDate", "amount", "borneBy", "paidBy",
  "companyShare", "ownerShare", "companyPaid", "ownerPaid", "hasDowntime", "rentDeductible", "maintenanceStartDate", "maintenanceEndDate", "remarks"]);
const invalid = (field, message) => { throw Object.assign(new Error(message), { field, statusCode: 400 }); };
const money = (value, field) => {
  let result;
  try { result = vehicleOwnerPaise(value, field); } catch { invalid(field, "Enter a nonnegative INR amount with at most two decimal places."); }
  if (result > 50_000_000) invalid(field, "The maximum expense amount is INR 500,000.");
  return result;
};
const date = (value, field) => { try { return parseIndiaDate(value, field); } catch { invalid(field, "Enter a valid calendar date."); } };

export function normalizeOwnerExpense(body, now = new Date()) {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !allowedFields.has(key))) invalid("form", "Request contains unsupported fields.");
  if (typeof body.vehicleId !== "string" || !/^[a-f\d]{24}$/i.test(body.vehicleId)) invalid("vehicleId", "Select an existing vehicle.");
  if (!["number", "string"].includes(typeof body.ownerVersion) || !/^(0|[1-9]\d*)$/.test(String(body.ownerVersion)) || !Number.isSafeInteger(Number(body.ownerVersion))) invalid("ownerVersion", "Reload the selected owner record.");
  if (typeof body.clientRequestId !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(body.clientRequestId)) invalid("clientRequestId", "Invalid expense request identifier.");
  if (typeof body.expenseType !== "string" || !Object.hasOwn(OWNER_EXPENSE_TYPES, body.expenseType)) invalid("expenseType", "Select an expense type.");
  date(body.expenseDate, "expenseDate");
  if (body.expenseDate > currentIndiaDate(now)) invalid("expenseDate", "Expense date cannot be in the future.");
  const totalPaise = money(body.amount, "amount");
  if (totalPaise < 100) invalid("amount", "The minimum expense amount is INR 1.");
  if (!["company", "owner", "mix"].includes(body.borneBy)) invalid("borneBy", "Select who bears the expense.");
  if (!["company", "owner", "both"].includes(body.paidBy)) invalid("paidBy", "Select who actually paid.");
  const split = (option, mixed, companyField, ownerField) => {
    if (option === mixed) {
      const company = money(body[companyField], companyField), owner = money(body[ownerField], ownerField);
      if (company + owner !== totalPaise) invalid(ownerField, "Both amounts must equal the total expense.");
      if (mixed === "both" && (!company || !owner)) invalid(companyField, "Both parties must have paid a positive amount.");
      return [company, owner];
    }
    if (body[companyField] !== undefined || body[ownerField] !== undefined) invalid(companyField, "Split amounts apply only to Mix or Both.");
    return option === "company" ? [totalPaise, 0] : [0, totalPaise];
  };
  const [companySharePaise, ownerSharePaise] = split(body.borneBy, "mix", "companyShare", "ownerShare");
  const [companyPaidPaise, ownerPaidPaise] = split(body.paidBy, "both", "companyPaid", "ownerPaid");
  if (![true, false, "true", "false"].includes(body.hasDowntime)) invalid("hasDowntime", "Confirm whether the vehicle was unavailable.");
  const hasDowntime = body.hasDowntime === true || body.hasDowntime === "true";
  if (body.rentDeductible !== undefined && ![true, false, "true", "false"].includes(body.rentDeductible)) invalid("rentDeductible", "Confirm whether downtime is rent-deductible.");
  const rentDeductible = body.rentDeductible === true || body.rentDeductible === "true";
  if (rentDeductible && !hasDowntime) invalid("rentDeductible", "Only confirmed downtime can reduce owner rent days.");
  let maintenanceDays = 0;
  if (hasDowntime) {
    const start = date(body.maintenanceStartDate, "maintenanceStartDate"), end = date(body.maintenanceEndDate, "maintenanceEndDate");
    if (end < start) invalid("maintenanceEndDate", "End date must be on or after the start date.");
    maintenanceDays = (end - start) / 86_400_000 + 1;
  } else if (body.maintenanceStartDate !== undefined || body.maintenanceEndDate !== undefined) invalid("maintenanceStartDate", "Downtime dates require confirmed vehicle downtime.");
  if (typeof body.remarks !== "string" || body.remarks.trim().length < 3 || body.remarks.trim().length > 200) invalid("remarks", "Enter a reason from 3 to 200 characters.");
  return { vehicleId: body.vehicleId.toLowerCase(), ownerVersion: Number(body.ownerVersion), clientRequestId: body.clientRequestId,
    expenseType: body.expenseType, expenseDate: body.expenseDate, totalPaise, borneBy: body.borneBy, paidBy: body.paidBy,
    companySharePaise, ownerSharePaise, companyPaidPaise, ownerPaidPaise,
    ...calculateOwnerExpenseObligations({ totalPaise, companySharePaise, ownerSharePaise, companyPaidPaise, ownerPaidPaise }),
    hasDowntime, rentDeductible, maintenanceDays, ...(hasDowntime && { maintenanceStartDate: body.maintenanceStartDate, maintenanceEndDate: body.maintenanceEndDate }),
    remarks: body.remarks.trim() };
}
