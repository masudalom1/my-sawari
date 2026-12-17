import { onlyKeys, employeeId } from "./employeeContract.service.js";
import { isLocalDate } from "../models/employeeSchema.js";
import { companyAttendanceDate } from "../../shared/attendanceCalculations.mjs";
import { ADVANCE_STATUSES } from "../../shared/advanceRecovery.mjs";
import ApiError from "../utils/ApiError.js";

const fail = message => { throw new ApiError(400, message); };
export const advanceMoney = (value, label = "amount") => { if (!Number.isSafeInteger(value) || value <= 0) fail(`The ${label} must be positive integer paise`); return value; };
const string = (value, limit, required = false) => { if (typeof value !== "string" || value.length > limit || required && !value.trim()) fail("Invalid advance text fields"); return value.trim(); };
export function advanceFields(body, timezone) {
  onlyKeys(body, ["employeeId", "requestedAmountPaise", "requestedOn", "reason", "preferredPaymentMode", "preferredOtherModeCode", "recoveryType", "recoveryStartPeriod", "scheduledRecoveryPaise", "recoveryPriority", "recoveryConsent", "remarks"]);
  const fields = { ...structuredClone(body), employeeId: employeeId(body.employeeId), requestedAmountPaise: advanceMoney(body.requestedAmountPaise), reason: string(body.reason, 500, true), remarks: string(body.remarks || "", 500), recoveryPriority: body.recoveryPriority ?? 100 };
  if (!isLocalDate(body.requestedOn) || body.requestedOn > companyAttendanceDate(new Date(), timezone)) fail("Choose an advance date that is not in the future");
  if (!["cash", "upi", "bank_transfer", "other"].includes(body.preferredPaymentMode) || !["one_time", "installment", "direct_only"].includes(body.recoveryType) || !Number.isInteger(fields.recoveryPriority) || fields.recoveryPriority < 1 || fields.recoveryPriority > 99999) fail("Choose valid payment and recovery terms");
  if (body.preferredPaymentMode === "other") fields.preferredOtherModeCode = string(body.preferredOtherModeCode, 40, true); else delete fields.preferredOtherModeCode;
  if (body.recoveryType !== "direct_only") {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(body.recoveryStartPeriod || "") || body.recoveryStartPeriod < body.requestedOn.slice(0, 7)) fail("Recovery must start in or after the request month");
    onlyKeys(body.recoveryConsent, ["confirmed", "reference"]);
    if (body.recoveryConsent.confirmed !== true) fail("Employee consent is required before salary recovery");
    fields.recoveryConsent = { confirmed: true, reference: string(body.recoveryConsent.reference, 120, true) };
  } else { delete fields.recoveryStartPeriod; delete fields.recoveryConsent; }
  if (body.recoveryType === "installment") { fields.scheduledRecoveryPaise = advanceMoney(body.scheduledRecoveryPaise, "installment"); if (fields.scheduledRecoveryPaise > fields.requestedAmountPaise) fail("The installment cannot exceed the requested amount"); }
  else if (body.scheduledRecoveryPaise !== undefined) fail("Only installment recovery accepts an installment amount");
  return fields;
}
export function advanceQuery(query) {
  onlyKeys(query, ["employeeId", "status", "from", "to", "page", "limit"]);
  if (Object.values(query).some(value => typeof value !== "string")) fail("Invalid advance filters");
  const filter = {}, page = Number(query.page || 1), limit = Number(query.limit || 25);
  if (!Number.isInteger(page) || page < 1 || page > 10000 || !Number.isInteger(limit) || limit < 1 || limit > 50) fail("Invalid advance page");
  if (query.employeeId) filter.employeeId = employeeId(query.employeeId);
  if (query.status && !ADVANCE_STATUSES.includes(query.status)) fail("Invalid advance status");
  if (query.from && !isLocalDate(query.from) || query.to && !isLocalDate(query.to) || query.from && query.to && query.from > query.to) fail("Invalid advance date range");
  if (query.from || query.to) filter.requestedOn = { ...(query.from && { $gte: query.from }), ...(query.to && { $lte: query.to }) };
  return { filter, status: query.status, page, limit };
}
export function advancePaymentFields(body, timezone) {
  onlyKeys(body, ["amountPaise", "paidOn", "method", "otherModeCode", "transactionReference", "reviewReference", "remarks"]);
  if (!isLocalDate(body.paidOn) || body.paidOn > companyAttendanceDate(new Date(), timezone) || !["cash", "upi", "bank_transfer", "other"].includes(body.method)) fail("Choose a valid payment date and mode");
  const transactionReference = string(body.transactionReference, 100, true).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_./-]{2,99}$/.test(transactionReference)) fail("Use a unique voucher/transaction reference (3–100 letters, numbers, slash, dot, dash or underscore)");
  return { amountPaise: advanceMoney(body.amountPaise), paidOn: body.paidOn, method: body.method, ...(body.method === "other" && { otherModeCode: string(body.otherModeCode, 40, true) }), transactionReference, reviewReference: string(body.reviewReference, 120, true), remarks: string(body.remarks || "", 500) };
}
