import mongoose from "mongoose";
import { hrFilter, requireActiveHrUser } from "./hrAccess.service.js";
import { employeeFinancialState } from "./employeeBalances.service.js";
import { exactSum } from "../models/employeeSchema.js";
import ApiError from "../utils/ApiError.js";
import { assertEmployeeAssetKey } from "./employeeAssets.service.js";
import { companyAttendanceDate } from "../../shared/attendanceCalculations.mjs";
import { applicableAdvanceRecovery } from "../../shared/advanceRecovery.mjs";
import { advanceFacts } from "./advanceBalances.service.js";
import { validateAdjustmentEligibility, eligiblePayrollAdjustments } from "./adjustmentEligibility.service.js";
import { PAYROLL_ENGINE_VERSION } from "../../shared/payrollCalculation.mjs";
import { validateEnginePayrollWrite, frozenPayrollCalculation } from "./payrollCalculation.service.js";
import { employeeValidationError } from "../utils/employeeValidation.js";

const id = value => value ? String(value) : "";
const fail = message => { throw new ApiError(409, message); };
const canonical = value => JSON.stringify(value, (_, entry) => entry && entry.constructor === Object ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b))) : entry);
async function owned(model, resourceId, context, employeeId = null) {
  const key = `${model}:${resourceId}:${employeeId || ""}`;
  if (context.referenceCache?.has(key)) return context.referenceCache.get(key);
  const resource = await mongoose.model(model).findOne(hrFilter(context.scope, { _id: resourceId, ...(employeeId && { employeeId }) })).session(context.session);
  if (!resource) throw new ApiError(404, "Employee reference is missing or belongs to another employee");
  context.referenceCache?.set(key, resource);
  return resource;
}
function unchangedAfterApproval(document, previous, statusField = "status", extraAllowed = []) {
  if (!previous || !["approved", "posted", "voided"].includes(previous[statusField])) return;
  const allowed = ["version", "updatedAt", "updatedBy", ...extraAllowed];
  if (document.modifiedPaths().some(path => !allowed.includes(path))) fail("Approved employee financial history is immutable");
}
function transition(document, previous, field, transitions) {
  if (!previous) {
    if (document[field] !== "draft") fail("Employee workflow records must start as drafts");
  } else if (document[field] !== previous[field] && !transitions[previous[field]]?.includes(document[field])) fail("Invalid employee workflow transition");
}
async function validateRevision(document, context, model, employeeId = null) {
  const filter = { status: "approved", ...(employeeId && { employeeId }), _id: { $ne: document._id } };
  const previous = await mongoose.model(model).findOne(hrFilter(context.scope, filter)).sort({ effectiveFrom: -1 }).session(context.session);
  if (previous ? id(document.supersedes) !== id(previous._id) || document.revision <= previous.revision || document.effectiveFrom <= previous.effectiveFrom : document.supersedes) fail("Salary/settings revisions must extend the latest approved history");
  if (await mongoose.model("EmployeePayroll").exists(hrFilter(context.scope, { ...(employeeId && { employeeId }), status: { $in: ["approved", "posted"] }, payrollPeriod: { $gte: document.effectiveFrom.slice(0, 7) } })).session(context.session)) fail("A revision cannot change an approved payroll period");
}

async function invalidateDrafts(context, filter, reason) {
  const Payroll = mongoose.model("EmployeePayroll");
  const scoped = hrFilter(context.scope, { ...filter, status: "draft" });
  const drafts = await Payroll.find(scoped).select("version calculationVersion").session(context.session).maxTimeMS(5000).lean();
  if (!drafts.length) return;
  if (drafts.some(draft => !Number.isSafeInteger(draft.version) || draft.version < 0 || draft.version >= Number.MAX_SAFE_INTEGER - 1)) fail("Draft payroll version requires review");
  const at = new Date();
  // Trusted metadata-only bulk invalidation. The transaction has already locked
  // the current policy; snapshot write conflicts still retry concurrent payroll edits.
  // One update avoids N network round trips for a shared policy revision.
  const result = await Payroll.collection.updateMany(scoped,
    { $set: { calculationInvalidation: { reason, at, operationId: context.operationId }, updatedBy: new mongoose.Types.ObjectId(context.scope.userId), updatedAt: at }, $inc: { version: 1 } }, { session: context.session });
  if (result.matchedCount !== drafts.length) fail("Draft payroll changed during policy revision");
  for (const draft of drafts) if (draft.calculationVersion === PAYROLL_ENGINE_VERSION && context.payrollDraftRefresh.size < 20) context.payrollDraftRefresh.add(id(draft._id));
}
async function invalidateRelatedDrafts(context, employeeId, reason, excluded = null, payrollPeriod = null) {
  const base = { employeeId, ...(excluded && { _id: { $ne: excluded } }), ...(payrollPeriod && { payrollPeriod }) };
  const other = reason === "advance_changed" ? "adjustment_changed" : "advance_changed";
  await invalidateDrafts(context, { ...base, $or: [{ calculationInvalidation: { $exists: false } }, { calculationInvalidation: null }, { "calculationInvalidation.reason": reason }] }, reason);
  await invalidateDrafts(context, { ...base, "calculationInvalidation.reason": { $in: [other, "adjustment_advance_changed"] } }, "adjustment_advance_changed");
}
function invalidateAdvanceDrafts(context, employeeId, excluded = null) {
  return invalidateRelatedDrafts(context, employeeId, "advance_changed", excluded);
}

export async function validateEmployeeWrite(document, writeContext) {
  const context = { ...writeContext, referenceCache: new Map(), payrollDraftRefresh: writeContext.payrollDraftRefresh ||= new Set() };
  const models = await import("../models/employeeModels.js");
  const { scope, session } = context, name = document.constructor.modelName;
  const previous = document.isNew ? null : await document.constructor.findOne(hrFilter(scope, { _id: document._id })).select(name === "Employee" ? "+documents" : "").session(session).lean();
  if (name === "EmployeePayroll" && previous?.calculationVersion === PAYROLL_ENGINE_VERSION && document.calculationVersion !== PAYROLL_ENGINE_VERSION) fail("An engine-managed payroll cannot downgrade its calculation contract");
  if (name === "EmployeePayroll" && previous?.workflowVersion === 1 && document.workflowVersion !== 1) fail("A payroll cannot downgrade its approval workflow");
  if (!document.isNew && !previous) fail("Employee record no longer exists");
  // Serialize related liabilities, recoveries and payments before checking
  // aggregate balances. A retry re-runs all checks against a new snapshot.
  let employee;
  if (document.employeeId) {
    const locked = await models.Employee.collection.updateOne({ _id: document.employeeId }, { $inc: { version: 1 } }, { session });
    if (locked.matchedCount !== 1) fail("Employee reference is missing");
    employee = await owned("Employee", document.employeeId, context);
  }
  if (document.approvedBy && (!previous || id(previous.approvedBy) !== id(document.approvedBy))) await requireActiveHrUser(scope, document.approvedBy, { session, lock: true });
  if (document.supersedes) await owned(name, document.supersedes, context, document.employeeId);
  // Draft references are scoped too; an unfinished snapshot must never become
  // a bridge to another employee through a later populate or detail endpoint.
  if (name === "EmployeePayroll") {
    if (document.workflowVersion === 1 && document.reviewState === "pending_approval" && document.isModified("submittedBy") && id(document.submittedBy) !== scope.userId) fail("Submission actor must match the acting user");
    if (document.workflowVersion === 1 && document.status === "approved" && previous?.status === "draft" && (previous.reviewState !== "pending_approval" || previous.submittedSourceHash !== document.sourceHash || id(previous.submittedBy) === scope.userId)) fail("An independent reviewer must approve the submitted, unchanged payroll calculation");
    await owned("EmployeePayrollSettings", document.settingsId, context);
    for (const line of document.salaryComponents) await owned("EmployeeSalaryStructure", line.structureId, context, document.employeeId);
    for (const line of document.adjustments) await owned("EmployeeAdjustment", line.adjustmentId, context, document.employeeId);
    for (const line of document.recoveries) await owned("EmployeeAdvance", line.advanceId, context, document.employeeId);
    for (const day of document.attendanceSnapshot.days) if (day.attendanceId) await owned("EmployeeAttendance", day.attendanceId, context, document.employeeId);
    for (const line of document.statutoryLines || []) if (line.assessmentId) await owned("EmployeeStatutoryAssessment", line.assessmentId, context, document.employeeId);
  }
  if (name === "EmployeePayment") {
    if (previous) fail("Confirmed employee payments are immutable; use a reversal");
    if (id(document.operationId) !== id(context.operationId) || id(document.confirmedBy) !== scope.userId) fail("Payment confirmation must match its audited operation");
    // Legacy expense/wallet ownership is not company-scoped. Enable an adapter
    // only after its ownership and unique movement contract have been reviewed.
    if (document.cashMovement.source !== "manual_voucher") fail("A reviewed finance adapter is required");
    const target = await owned(document.kind === "salary" ? "EmployeePayroll" : "EmployeeAdvance", document.payrollId || document.advanceId, context, document.employeeId);
    const balance = await employeeFinancialState(target, scope, { session });
    const amount = document.amountPaise;
    if (document.contractVersion === 2) {
      if (!/^[A-Z0-9][A-Z0-9_./-]{2,99}$/.test(document.cashMovement.reference)) fail("Use a normalized unique transaction or voucher reference");
      const paidOn = companyAttendanceDate(document.paidAt, context.timezone);
      if (paidOn > companyAttendanceDate(new Date(), context.timezone) || document.paidAt > new Date()) fail("Payments cannot be dated in the future");
      if (target.requestedOn && paidOn < target.requestedOn) fail("Payment cannot predate the advance request");
      if (document.proof) {
        assertEmployeeAssetKey(document.proof.storageKey, id(document.employeeId));
        if (id(document.proof.uploadedBy) !== scope.userId) fail("Payment proof uploader must match the acting user");
      }
      if (document.method === "other") {
        const policy = await models.EmployeePayrollSettings.findOne(hrFilter(scope, { status: "approved", effectiveFrom: { $lte: paidOn } })).sort({ effectiveFrom: -1 }).session(session);
        const mode = policy?.configuration.advancePaymentModes?.find(item => item.code === document.otherMethod?.code);
        if (!mode || id(policy._id) !== id(document.otherMethod.settingsId) || mode.label !== document.otherMethod.label || mode.reviewReference !== document.otherMethod.reviewReference) fail("This payment mode requires effective company approval");
      }
      if (!document.reversesPaymentId && document.kind === "advance_disbursement") {
        if (target.contractVersion !== 2 || amount !== target.approvedAmountPaise || await models.EmployeePayment.exists(hrFilter(scope, { advanceId: target._id, kind: "advance_disbursement", reversesPaymentId: null })).session(session)) fail("An advance may be disbursed once for its approved amount");
      }
      if (!document.reversesPaymentId && document.kind === "advance_repayment") {
        const disbursed = await models.EmployeePayment.findOne(hrFilter(scope, { advanceId: target._id, kind: "advance_disbursement", reversesPaymentId: null })).sort({ paidAt: 1 }).session(session);
        if (!disbursed || document.paidAt < disbursed.paidAt) fail("Repayment cannot predate disbursement");
      }
    }
    if (document.reversesPaymentId) {
      const original = await owned("EmployeePayment", document.reversesPaymentId, context, document.employeeId);
      if (original.reversesPaymentId || original.kind !== document.kind || original.amountPaise !== amount || id(original.payrollId) !== id(document.payrollId) || id(original.advanceId) !== id(document.advanceId) || document.paidAt < original.paidAt) fail("A reversal must exactly offset one original payment");
      if (document.kind === "advance_disbursement" && balance.remainingAmountPaise - balance.reservedAmountPaise < amount) fail("A recovered or reserved advance disbursement cannot be reversed");
      if (document.kind === "salary" && balance.paidAmountPaise < amount || document.kind === "advance_repayment" && balance.recoveredAmountPaise < amount) fail("Reversal exceeds the confirmed balance");
    } else if (document.kind === "salary") {
      if (target.calculationVersion === PAYROLL_ENGINE_VERSION) {
        const stored = await models.EmployeePayroll.findById(target._id).select("+calculationInputs").session(session);
        const calculation = frozenPayrollCalculation(stored);
        if (!calculation.ready || calculation.disbursementAmountPaise < 0) fail("Salary payment requires an authoritative ready payroll calculation");
      }
      if (target.status !== "posted" || amount > balance.outstandingBalancePaise) fail("Salary payment exceeds the posted outstanding balance");
    } else if (target.approvalStatus !== "approved") fail("Advance payments require approval");
    else if (document.kind === "advance_disbursement" ? exactSum([balance.disbursedAmountPaise, amount]) > target.approvedAmountPaise : amount > balance.remainingAmountPaise) fail("Advance payment exceeds the approved or recoverable balance");
    if (!document.reversesPaymentId && document.kind === "advance_repayment" && amount > balance.remainingAmountPaise - balance.reservedAmountPaise) fail("Repayment exceeds the balance available after approved payroll reservations");
    if (document.advanceId) await invalidateAdvanceDrafts(context, document.employeeId);
    return;
  }
  if (name === "Employee") {
    for (const field of ["joiningDate", "leavingDate"]) if (previous && document.isModified(field)) {
      const dates = [previous[field], document[field]].filter(Boolean).sort();
      if (!dates.length) continue;
      const affected = { employeeId: document._id, status: { $in: ["approved", "posted"] }, payrollPeriod: { $gte: dates[0].slice(0, 7), ...(dates.length === 2 && { $lte: dates[1].slice(0, 7) }) } };
      if (await models.EmployeePayroll.exists(hrFilter(scope, affected)).session(session)) fail("Employment date changes cannot alter approved payroll periods");
    }
    if (document.isModified("userId") && document.userId) await requireActiveHrUser(scope, document.userId, { session, lock: true });
    if (document.reportingManager) {
      let managerId = document.reportingManager;
      const visited = new Set([id(document._id)]);
      for (let depth = 0; managerId; depth++) {
        if (depth >= 50 || visited.has(id(managerId))) throw employeeValidationError({ reportingManager: "Choose a reporting manager without a circular or excessively deep reporting hierarchy." }, 409);
        visited.add(id(managerId));
        try { managerId = (await owned("Employee", managerId, context)).reportingManager; }
        catch (error) { if (error.statusCode === 404) throw employeeValidationError({ reportingManager: "Select an existing employee as reporting manager." }); throw error; }
      }
    }
    if (document.salaryStructure) {
      const salary = await owned("EmployeeSalaryStructure", document.salaryStructure, context, document._id);
      if (salary.status !== "approved") fail("Employee salary reference must be approved");
    }
    if (document.isModified("documents")) for (const item of document.documents || []) {
      const prior = previous?.documents?.find(value => id(value.documentId) === id(item.documentId));
      if (!prior && id(item.uploadedBy) !== scope.userId) fail("Document uploader must match the acting user");
      if (item.verifiedBy && (!prior || id(prior.verifiedBy) !== id(item.verifiedBy)) && id(item.verifiedBy) !== scope.userId) fail("Document verifier must match the acting user");
    }
    return;
  }
  const statusField = ["EmployeeAdvance", "EmployeeAdjustment", "EmployeeAttendance"].includes(name) ? "approvalStatus" : "status";
  if (name !== "EmployeeAttendance") transition(document, previous, statusField, name === "EmployeePayroll" ? { draft: ["approved", "voided"], approved: ["posted", "voided"], posted: ["voided"] } : { draft: ["pending", "approved", "rejected", "cancelled"], pending: ["approved", "rejected", "cancelled"], ...(["EmployeeAdvance", "EmployeeAdjustment"].includes(name) && document.contractVersion === 2 && { approved: ["cancelled"] }) });
  const approvedNow = document[statusField] === "approved" && previous?.[statusField] !== "approved";
  if (approvedNow && id(document.approvedBy) !== scope.userId) fail("Approver must match the acting user");
  if (name === "EmployeeAttendance") {
    if (document.localDate < employee.joiningDate || employee.leavingDate && document.localDate > employee.leavingDate) fail("Attendance must fall within employment dates");
    const day = date => new Intl.DateTimeFormat("en-CA", { timeZone: context.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
    for (const interval of document.intervals) if (day(interval.checkIn) !== document.localDate || interval.checkOut && day(new Date(interval.checkOut.getTime() - 1)) !== document.localDate) fail("Clock intervals must belong to the attendance local date");
    const period = document.localDate.slice(0, 7);
    if (await models.EmployeePayroll.exists(hrFilter(scope, { employeeId: document.employeeId, payrollPeriod: period, status: { $in: ["approved", "posted"] } })).session(session)) fail("Attendance in an approved or posted payroll period is immutable");
    const drafts = await models.EmployeePayroll.find(hrFilter(scope, { employeeId: document.employeeId, payrollPeriod: period, status: "draft" })).select("version calculationVersion").session(session);
    const invalidated = writeContext.attendanceInvalidatedPayrolls ||= new Set();
    for (const draft of drafts) {
      if (invalidated.has(id(draft._id))) continue;
      if (!Number.isSafeInteger(draft.version) || draft.version < 0 || draft.version >= Number.MAX_SAFE_INTEGER - 1) fail("Draft payroll version requires review");
      const at = new Date();
      // Internal metadata-only invalidation, like the employee serialization
      // lock above. Snapshot fields never enter this update. Avoid revalidating
      // every salary/attendance reference merely to mark an existing draft stale.
      const result = await models.EmployeePayroll.collection.updateOne(hrFilter(scope, { _id: draft._id, status: "draft", version: draft.version }),
        { $set: { calculationInvalidation: { reason: "attendance_changed", at, operationId: context.operationId }, updatedBy: new mongoose.Types.ObjectId(scope.userId), updatedAt: at }, $inc: { version: 1 } }, { session });
      if (result.matchedCount !== 1) fail("Draft payroll changed during attendance correction");
      invalidated.add(id(draft._id));
      if (draft.calculationVersion === PAYROLL_ENGINE_VERSION && context.payrollDraftRefresh.size < 20) context.payrollDraftRefresh.add(id(draft._id));
    }
    return;
  }
  if (name !== "EmployeePayroll") {
    if (name === "EmployeeAdjustment" && document.correctsPayrollId) {
      const originalPayroll = await owned("EmployeePayroll", document.correctsPayrollId, context, document.employeeId);
      if (!["approved", "posted"].includes(originalPayroll.status) || document.payrollPeriod <= originalPayroll.payrollPeriod) fail("A payroll correction must reference finalized payroll and affect a later period");
      if (previous && id(previous.correctsPayrollId) !== id(document.correctsPayrollId)) fail("The original corrected payroll cannot change");
    }
    if (name === "EmployeeStatutoryAssessment") {
      unchangedAfterApproval(document, previous);
      if (previous?.status === "rejected") fail("Rejected statutory assessment history is immutable");
      if (await models.EmployeePayroll.exists(hrFilter(scope, { employeeId: document.employeeId, payrollPeriod: document.payrollPeriod, status: { $in: ["approved", "posted"] } })).session(session)) fail("Statutory assessment cannot alter a finalized payroll month");
      const settings = await owned("EmployeePayrollSettings", document.settingsId, context);
      const effective = await models.EmployeePayrollSettings.findOne(hrFilter(scope, { status: "approved", effectiveFrom: { $lte: `${document.payrollPeriod}-01` } })).sort({ effectiveFrom: -1 }).session(session);
      const rule = settings.configuration.statutoryDeductions?.rules?.find(row => row.code === document.code);
      if (settings.status !== "approved" || id(settings._id) !== id(effective?._id) || rule?.method !== "external_reviewed" || rule.versionReference !== document.ruleVersionReference) fail("Use the effective company-confirmed external statutory rule");
      if (approvedNow) {
        const latest = await models.EmployeeStatutoryAssessment.findOne(hrFilter(scope, { employeeId: document.employeeId, payrollPeriod: document.payrollPeriod, code: document.code, status: "approved", _id: { $ne: document._id } })).sort({ revision: -1 }).session(session);
        if (latest ? id(document.supersedes) !== id(latest._id) || document.revision <= latest.revision : document.supersedes) fail("Statutory revision must extend the latest approved assessment");
      }
      await invalidateDrafts(context, { employeeId: document.employeeId, payrollPeriod: document.payrollPeriod }, "statutory_changed");
      return;
    }
    if (name === "EmployeeAdjustment" && document.contractVersion === 2) {
      if (["rejected", "cancelled"].includes(previous?.approvalStatus)) fail("Closed adjustment history is immutable");
      if (previous && document.isModified("payrollPeriod") && await models.EmployeePayroll.exists(hrFilter(scope, { employeeId: document.employeeId, payrollPeriod: previous.payrollPeriod, status: { $in: ["approved", "posted"] } })).session(session)) fail("The original adjustment period is finalized");
      if (await models.EmployeePayroll.exists(hrFilter(scope, { employeeId: document.employeeId, payrollPeriod: document.payrollPeriod, status: { $in: ["approved", "posted"] } })).session(session)) fail("Adjustments cannot change a finalized payroll period");
      if (document.adjustmentDate > companyAttendanceDate(new Date(), context.timezone) || document.adjustmentDate < employee.joiningDate) fail("Choose an adjustment date within employment and not in the future");
      if (document.payrollPeriod < employee.joiningDate.slice(0, 7)) fail("An adjustment cannot apply before the employee's joining month");
      if (document.evidence && document.isModified("evidence")) { assertEmployeeAssetKey(document.evidence.storageKey, id(document.employeeId)); if (id(document.evidence.uploadedBy) !== scope.userId) fail("Evidence uploader must match the acting user"); }
      if (document.approvalStatus === "cancelled") {
        unchangedAfterApproval(document, previous, statusField, ["approvalStatus", "withdrawnBy", "withdrawnByName", "withdrawnAt", "withdrawalReference", "decisionReason"]);
        if (id(document.withdrawnBy) !== scope.userId || previous?.approvalStatus === "approved" && id(document.createdBy) === scope.userId || await models.EmployeePayroll.exists(hrFilter(scope, { status: { $in: ["approved", "posted"] }, "adjustments.adjustmentId": document._id })).session(session)) fail("Withdrawal requires an independent authorized reviewer and an unused approval");
      } else {
        unchangedAfterApproval(document, previous, statusField);
        if (approvedNow) await validateAdjustmentEligibility(document, scope, session, null, context.timezone);
      }
      await invalidateRelatedDrafts(context, document.employeeId, "adjustment_changed", null, document.payrollPeriod);
      if (previous?.payrollPeriod && previous.payrollPeriod !== document.payrollPeriod) await invalidateRelatedDrafts(context, document.employeeId, "adjustment_changed", null, previous.payrollPeriod);
      return;
    }
    if (name === "EmployeeAdvance") {
      if (["rejected", "cancelled"].includes(previous?.approvalStatus)) fail("Closed advance requests are immutable");
      if (previous?.approvalStatus === "approved" && document.approvalStatus === "cancelled") {
        unchangedAfterApproval(document, previous, "approvalStatus", ["approvalStatus", "cancelledBy", "cancelledAt", "cancelledByName", "decisionReason"]);
        if (id(document.cancelledBy) !== scope.userId || await models.EmployeePayment.exists(hrFilter(scope, { advanceId: document._id })).session(session)) fail("An advance with transaction history cannot be cancelled");
        return;
      }
    }
    if (["EmployeeSalaryStructure", "EmployeePayrollSettings"].includes(name) && previous?.status === "rejected") fail("Rejected revision history is immutable; create a new revision");
    unchangedAfterApproval(document, previous, statusField);
    if (["EmployeeSalaryStructure", "EmployeePayrollSettings"].includes(name) && approvedNow) {
      if (name === "EmployeePayrollSettings" && !document.effectiveFrom.endsWith("-01")) fail("Payroll settings take effect on the first day of a month");
      if (name === "EmployeePayrollSettings" && document.configuration.timezone !== context.timezone) fail("Payroll settings timezone must match the payroll attendance timezone");
      await validateRevision(document, context, name, document.employeeId);
      if (name === "EmployeeSalaryStructure" && document.contractVersion === 2 && (document.effectiveFrom < employee.joiningDate || employee.leavingDate && document.effectiveFrom > employee.leavingDate)) fail("Salary must take effect within the employee's employment dates");
      if (name === "EmployeeSalaryStructure" && document.contractVersion === 2) {
        const settings = await models.EmployeePayrollSettings.findOne(hrFilter(scope, { status: "approved", effectiveFrom: { $lte: document.effectiveFrom } })).sort({ effectiveFrom: -1 }).session(session);
        if (settings?.configurationVersion !== 2 || document.applicableStatutoryCodes.some(code => !settings.configuration.statutoryDeductions?.obligations?.some(item => item.code === code && item.applicable))) fail("Salary approval requires effective company-confirmed payroll settings and applicable statutory obligations");
      }
      await invalidateDrafts(context, { ...(document.employeeId && { employeeId: document.employeeId }), payrollPeriod: { $gte: document.effectiveFrom.slice(0, 7) } }, name === "EmployeeSalaryStructure" ? "salary_changed" : "settings_changed");
    }
    return;
  }
  unchangedAfterApproval(document, previous, "status", ["status", "postedBy", "postedAt", "voidedBy", "voidedAt", "voidReason"]);
  if (previous?.status === "voided" || previous && ["approved", "posted"].includes(previous.status) && previous.status === document.status && document.modifiedPaths().some(path => !["version", "updatedAt", "updatedBy"].includes(path))) fail("Finalized payroll metadata is immutable without a workflow transition");
  if (document.status === "voided") {
    if (await models.EmployeeAdjustment.exists(hrFilter(scope, { correctsPayrollId: document._id, approvalStatus: { $in: ["pending", "approved"] } })).session(session)) fail("Resolve linked correction requests before cancelling their original payroll");
    if (document.adjustments.length && await models.EmployeeAdjustment.exists(hrFilter(scope, { reversesAdjustmentId: { $in: document.adjustments.map(line => line.adjustmentId) }, approvalStatus: "approved" })).session(session)) fail("Withdraw or resolve approved adjustment reversals before voiding their original payroll");
    if (id(document.voidedBy) !== scope.userId || (await employeeFinancialState(document, scope, { session })).paidAmountPaise !== 0) fail("Voiding requires the acting user and fully reversed salary payments");
    if (document.recoveries.length) await invalidateAdvanceDrafts(context, document.employeeId, document._id);
    return;
  }
  if (document.calculationVersion === PAYROLL_ENGINE_VERSION) {
    await validateEnginePayrollWrite(document, previous, writeContext);
    if (["approved", "posted"].includes(document.status)) {
      const facts = document.recoveries.length ? await advanceFacts(scope, document.recoveries.map(line => line.advanceId), { session, period: document.payrollPeriod, excludePayrollId: document._id, timezone: context.timezone }) : new Map();
      for (const line of document.recoveries) {
        const advance = await owned("EmployeeAdvance", line.advanceId, context, document.employeeId), balance = facts.get(id(advance._id));
        if (line.amountPaise > applicableAdvanceRecovery(advance, balance, document.payrollPeriod)) fail("Reserved advance recovery is no longer available or eligible");
      }
      if (document.status === "posted" && id(document.postedBy) !== scope.userId) fail("Posting actor must match the acting user");
      if (document.recoveries.length) await invalidateAdvanceDrafts(context, document.employeeId, document._id);
    }
    return;
  }
  if (!approvedNow && document.status !== "posted") return;
  if (document.calculationInvalidation) fail("Draft payroll attendance changed; recalculate before approval or posting");
  if (document.status === "posted" && id(document.postedBy) !== scope.userId) fail("Posting actor must match the acting user");
  const settings = await owned("EmployeePayrollSettings", document.settingsId, context);
  const effectiveSettings = await models.EmployeePayrollSettings.findOne(hrFilter(scope, { status: "approved", effectiveFrom: { $lte: `${document.payrollPeriod}-01` } })).sort({ effectiveFrom: -1 }).session(session);
  if (settings.status !== "approved" || id(effectiveSettings?._id) !== id(settings._id) || settings.revision !== document.settingsRevision || canonical(settings.configuration.toObject()) !== canonical(document.configurationSnapshot.toObject()) || document.timezone !== settings.configuration.timezone) fail("Payroll must preserve the effective approved settings snapshot");
  if (approvedNow && ["employeeCode", "fullName", "role", "department", "joiningDate", "leavingDate", "employmentType"].some(field => (document.employeeSnapshot[field] || null) !== (employee[field] || null))) fail("Payroll employee snapshot is stale");
  const first = `${document.payrollPeriod}-01`, monthEnd = new Date(`${first}T00:00:00Z`); monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1, 0);
  const last = monthEnd.toISOString().slice(0, 10), from = employee.joiningDate > first ? employee.joiningDate : first, through = employee.leavingDate && employee.leavingDate < last ? employee.leavingDate : last;
  const eligible = from > through ? 0 : Math.round((new Date(`${through}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000) + 1;
  if (document.attendanceSnapshot.days.length !== eligible || document.attendanceSnapshot.eligibleDays !== eligible || document.attendanceSnapshot.days.some(day => day.localDate < from || day.localDate > through)) fail("Payroll attendance evidence must cover every eligible employment day");
  const counts = { present: "presentDays", absent: "absentDays", half_day: "halfDays", paid_leave: "paidLeaveDays", unpaid_leave: "unpaidLeaveDays", weekly_off: "weeklyOffDays", holiday: "holidayDays" }, actual = {};
  let worked = 0, overtime = 0;
  for (const evidence of document.attendanceSnapshot.days) {
    const record = await owned("EmployeeAttendance", evidence.attendanceId, context, document.employeeId);
    if (record.status === "not_marked" || record.intervals.some(interval => !interval.checkOut) || record.approvalStatus !== "approved" || record.version !== evidence.version || record.localDate !== evidence.localDate) fail("Payroll attendance evidence is stale, open or unapproved");
    actual[counts[record.status]] = (actual[counts[record.status]] || 0) + 1; worked += record.workedMinutes; overtime += record.overtimeMinutes;
  }
  if (Object.values(counts).some(key => (actual[key] || 0) !== document.attendanceSnapshot[key]) || worked !== document.attendanceSnapshot.workedMinutes || overtime !== document.attendanceSnapshot.overtimeMinutes) fail("Payroll attendance snapshot does not match its evidence");
  const segmentChecks = new Map();
  for (const line of document.salaryComponents) {
    const structure = await owned("EmployeeSalaryStructure", line.structureId, context, document.employeeId);
    const component = structure.components.find(value => value.code === line.code);
    const key = `${line.segmentFrom}:${line.segmentThrough}`;
    if (!segmentChecks.has(key)) {
      const effective = await models.EmployeeSalaryStructure.findOne(hrFilter(scope, { employeeId: document.employeeId, status: "approved", effectiveFrom: { $lte: line.segmentFrom } })).sort({ effectiveFrom: -1 }).session(session);
      const intervening = await models.EmployeeSalaryStructure.exists(hrFilter(scope, { employeeId: document.employeeId, status: "approved", effectiveFrom: { $gt: line.segmentFrom, $lte: line.segmentThrough } })).session(session);
      segmentChecks.set(key, { effective, intervening });
    }
    const { effective, intervening } = segmentChecks.get(key);
    if (structure.status !== "approved" || id(effective?._id) !== id(structure._id) || intervening || !component || component.monthlyAmountPaise !== line.monthlyAmountPaise || component.type !== line.type || component.proratable !== line.proratable || component.label !== line.label) fail("Payroll salary component does not match effective approved history");
  }
  const eligibleAdjustments = await eligiblePayrollAdjustments(document, scope, session, context.timezone);
  if (eligibleAdjustments.length !== document.adjustments.length || eligibleAdjustments.some(row => !document.adjustments.some(line => id(line.adjustmentId) === id(row._id)))) fail("Payroll must include every approved eligible adjustment for this employee and month");
  for (const line of document.adjustments) {
    const adjustment = await owned("EmployeeAdjustment", line.adjustmentId, context, document.employeeId);
    if (adjustment.approvalStatus !== "approved" || adjustment.payrollPeriod !== document.payrollPeriod || adjustment.kind !== line.kind || adjustment.code !== line.code || adjustment.amountPaise !== line.amountPaise || Boolean(line.reversal) !== (adjustment.entryType === "reversal")) fail("Payroll adjustment does not match its approval");
  }
  const facts = document.recoveries.length ? await advanceFacts(scope, document.recoveries.map(line => line.advanceId), { session, period: document.payrollPeriod, excludePayrollId: document._id, timezone: context.timezone }) : new Map();
  let recoveryTotal = 0n;
  for (const line of document.recoveries) {
    const advance = await owned("EmployeeAdvance", line.advanceId, context, document.employeeId);
    if (advance.contractVersion === 2 && document.configurationSnapshot.policyVersion !== 2) fail("Reviewed advances require the approved company recovery cap and consent policy");
    const balance = facts.get(id(advance._id));
    if (advance.approvalStatus !== "approved" || advance.recoveryStartsOn && advance.recoveryStartsOn > `${document.payrollPeriod}-31` || line.amountPaise > balance.remainingAmountPaise - balance.reservedAmountPaise || advance.contractVersion === 2 && line.amountPaise > applicableAdvanceRecovery(advance, balance, document.payrollPeriod)) fail("Payroll recovery exceeds the applicable installment or unreserved outstanding advance");
    recoveryTotal += BigInt(line.amountPaise);
  }
  if (document.configurationSnapshot.policyVersion === 2 && recoveryTotal) {
    const policy = document.configurationSnapshot.advanceRecovery, available = BigInt(document.netPayablePaise) + recoveryTotal;
    if (!policy?.consentRequired || recoveryTotal > available * BigInt(policy.maxNetPayBps) / 10000n) fail("Payroll recovery exceeds the company-approved recovery cap");
  }
  if (document.recoveries.length) await invalidateAdvanceDrafts(context, document.employeeId, document._id);
}
