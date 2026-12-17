import mongoose from "mongoose";
import { hrModelOptions, userField } from "./hrSchema.js";
import { registerHrIndexes } from "../config/hrIndexes.js";
import { employeeWriteContext } from "../services/employeeWriteContext.js";

// Embedded values share the parent's version; disabling a phantom __v also
// lets Mongoose restore strict subdocuments correctly after transaction aborts.
export const subOptions = { _id: false, versionKey: false, strict: "throw" };
export const text = (maxlength, required = false) => ({ type: String, trim: true, maxlength, required });
export const ref = (model, required = false) => ({ type: mongoose.Schema.Types.ObjectId, ref: model, required });
export const integer = (min = 0, max = Number.MAX_SAFE_INTEGER, required = true) => ({ type: Number, min, max, required, validate: value => !required && value == null || Number.isSafeInteger(value) });
export const paise = (required = true, min = 0) => integer(min, Number.MAX_SAFE_INTEGER, required);
export const localDate = (required = true) => ({ type: String, required, validate: value => !required && value == null || isLocalDate(value) });
export const period = (required = true) => ({ type: String, required, match: /^\d{4}-(0[1-9]|1[0-2])$/ });
export const bounded = (type, max = 100) => ({ type: [type], default: () => [], validate: value => value.length <= max });
export const code = () => ({ ...text(64, true), match: /^[A-Z][A-Z0-9_]{0,63}$/ });
export const timezone = () => ({ type: String, required: true, validate: value => { try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; } } });
export const currency = () => ({ type: String, required: true, enum: ["INR"], default: "INR" });
export const approvalFields = () => ({ approvedBy: userField(false), approvedAt: Date, approvalReference: text(120) });
export const approvalStatus = () => ({ type: String, enum: ["draft", "pending", "approved", "rejected", "cancelled"], default: "draft", required: true });
export const actorFields = () => ({ createdBy: { ...userField(), immutable: true }, updatedBy: userField() });
export const employeeFields = () => ({ employeeId: { ...ref("Employee", true), immutable: true }, ...actorFields() });

export function isLocalDate(value) {
  if (!/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(value || "")) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
// All intermediate arithmetic stays exact; conversion happens only after bounds checks.
export function exactSum(values) {
  let result = 0n;
  for (const value of values) {
    if (!Number.isSafeInteger(value)) throw new RangeError("Money must be integer paise");
    result += BigInt(value);
  }
  if (result > BigInt(Number.MAX_SAFE_INTEGER) || result < -BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("Paise total exceeds the safe integer range");
  return Number(result);
}
export function uniqueItems(doc, path, values) {
  if (new Set(values.map(String)).size !== values.length) doc.invalidate(path, "Duplicate entries are not allowed");
}
export function validateApproval(doc, status) {
  if (["approved", "posted"].includes(status) && (!doc.approvedBy || !doc.approvedAt || !doc.approvalReference || String(doc.approvedBy) === String(doc.createdBy))) {
    doc.invalidate("approvedBy", "A separate approver, timestamp and review reference are required");
  }
}

export function employeeOptions(collection) {
  return { ...hrModelOptions(collection), versionKey: "version", optimisticConcurrency: true, toJSON: { virtuals: true }, toObject: { virtuals: true } };
}

// Mongoose mutations are limited to full-document validation in the existing
// authentication/RBAC/idempotency transaction. Native collection access is privileged.
export function guardEmployeeModel(schema, collection) {
  schema.add({ version: { ...integer(), default: 0 } });
  schema.pre("save", async function (options) {
    const context = employeeWriteContext(this.$session());
    if (options?.validateBeforeSave === false || options?.validateModifiedOnly || options?.pathsToSave) throw new Error("Employee writes require full schema validation");
    if (!context.constraintsChecked) {
      const { assertEmployeeModelConstraints } = await import("../services/hrConstraints.service.js");
      await assertEmployeeModelConstraints();
      context.constraintsChecked = true;
    }
    if (this.constructor.modelName === "EmployeeAttendance" && !context.attendanceConstraintsChecked) {
      const { assertAttendanceRevisionConstraints } = await import("../services/hrConstraints.service.js");
      await assertAttendanceRevisionConstraints(); context.attendanceConstraintsChecked = true;
    }
    if ((this.constructor.modelName === "EmployeeAdvance" || this.constructor.modelName === "EmployeePayment") && this.contractVersion === 2 && !context.advanceConstraintsChecked) {
      const { assertAdvanceConstraints } = await import("../services/hrConstraints.service.js");
      await assertAdvanceConstraints(); context.advanceConstraintsChecked = true;
    }
    if ((this.constructor.modelName === "EmployeeAdjustment" && this.contractVersion === 2 || this.constructor.modelName === "EmployeePayroll" && this.adjustments.length) && !context.adjustmentConstraintsChecked) {
      const { assertAdjustmentConstraints } = await import("../services/hrConstraints.service.js");
      await assertAdjustmentConstraints(); context.adjustmentConstraintsChecked = true;
    }
    if ((this.constructor.modelName === "EmployeeStatutoryAssessment" || this.constructor.modelName === "EmployeePayroll" && this.calculationVersion === "employee-payroll-v1") && !context.payrollEngineConstraintsChecked) {
      const { assertPayrollEngineConstraints } = await import("../services/hrConstraints.service.js");
      await assertPayrollEngineConstraints(); context.payrollEngineConstraintsChecked = true;
    }
    if (!Number.isSafeInteger(this.version) || this.version < 0 || this.version >= Number.MAX_SAFE_INTEGER - 1) throw new Error("Employee version is missing or exceeds the supported range");
    if (this.isNew && String(this.createdBy) !== context.scope.userId || String(this.updatedBy) !== context.scope.userId) throw new Error("Employee write actor mismatch");
    const { validateEmployeeWrite } = await import("../services/employeeModelIntegrity.service.js");
    await validateEmployeeWrite(this, context);
  });
  schema.post("save", async function (document) {
    const { markPayrollSourcesChanged } = await import("../services/payrollCalculation.service.js");
    await markPayrollSourcesChanged(document, document.$session());
  });
  for (const method of ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace", "deleteOne", "deleteMany", "findOneAndDelete", "bulkWrite", "insertMany"]) {
    schema.pre(method, async function () {
      // The operation service alone may reserve an expected version. Business
      // updates use save() so cross-field and reference validation always runs.
      const context = employeeWriteContext(this.getOptions?.().session);
      const update = this.getUpdate?.(), filter = this.getFilter?.();
      if (collection === "employeePayments" || method !== "findOneAndUpdate" || context.reservingModel !== this.model?.modelName ||
          JSON.stringify(update?.$inc) !== '{"version":1}' || Object.keys(update || {}).some(key => !["$inc", "$set", "$setOnInsert"].includes(key)) ||
          Object.keys(update?.$set || {}).some(key => key !== "updatedAt") || Object.keys(update?.$setOnInsert || {}).some(key => key !== "createdAt") ||
          JSON.stringify(filter) !== JSON.stringify(context.reservingFilter)) throw new Error("Employee mutations require a validated transactional document save");
      if (!context.constraintsChecked) {
        const { assertEmployeeModelConstraints } = await import("../services/hrConstraints.service.js");
        await assertEmployeeModelConstraints();
        context.constraintsChecked = true;
      }
    });
  }
  schema.pre("deleteOne", { document: true, query: false }, function () { throw new Error("Employee records cannot be deleted"); });
  registerHrIndexes(schema, collection);
}
