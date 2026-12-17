import mongoose from "mongoose";
import ApiError from "../utils/ApiError.js";
import Employee from "../models/employee.model.js";
import { isLocalDate } from "../models/employeeSchema.js";
import { PERMISSIONS as P } from "../config/rbacPermissions.js";
import validator from "validator";
import { employeeValidationError } from "../utils/employeeValidation.js";

export const PRIVATE_FIELDS = ["dateOfBirth", "currentAddress", "permanentAddress", "emergencyContact"];
export const BASIC_FIELDS = ["fullName", "mobileNumber", "alternateMobileNumber", "email", "joiningDate", "leavingDate", "role", "department", "employmentType", "reportingManager"];
export const BASIC_PROJECTION = "employeeCode userId fullName mobileNumber alternateMobileNumber email joiningDate leavingDate role department employmentType reportingManager employmentStatus profileImage version createdAt updatedAt";
const states = Employee.schema.path("employmentStatus").enumValues;
const invalid = () => new ApiError(400, "Invalid employee request fields");
export function object(value) { return value !== null && typeof value === "object" && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)); }
export function onlyKeys(value, allowed) {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) throw invalid();
}
export function employeeId(value) {
  if (!mongoose.isObjectIdOrHexString(value)) throw new ApiError(404, "Employee resource not found");
  return new mongoose.Types.ObjectId(value);
}
export function expectedVersion(header) {
  if (!header) throw new ApiError(428, "If-Match with the employee version is required");
  if (!/^"(0|[1-9]\d{0,15})"$/.test(header) || !Number.isSafeInteger(Number(header.slice(1, -1)))) throw new ApiError(400, "Invalid employee version");
  return Number(header.slice(1, -1));
}
export function writeFields(body, { create = false, status = false } = {}) {
  const allowed = status ? ["employmentStatus", "leavingDate"] : [...BASIC_FIELDS, ...PRIVATE_FIELDS, "userId", "linkedUserId", "bankDetails", "salaryDraft", "documents", "employmentStatus", ...(create ? ["employeeCode"] : [])];
  if (!object(body)) throw employeeValidationError({ form: "Submit an employee object." });
  if (Object.keys(body).some(key => !allowed.includes(key))) throw employeeValidationError({ form: "The request contains unsupported employee fields." });
  const fields = {}, errors = {}, nested = ["bankDetails", "currentAddress", "permanentAddress", "emergencyContact", "salaryDraft"];
  for (const [key, raw] of Object.entries(body)) {
    if (raw === undefined) continue;
    if (nested.includes(key) || key === "documents") { fields[key] = typeof raw === "string" ? raw.trim() : raw; continue; }
    if (raw !== null && typeof raw !== "string") { errors[key === "linkedUserId" ? "userId" : key] = "Enter a text value."; continue; }
    fields[key] = typeof raw === "string" ? raw.trim() : raw;
    if (fields[key] === "" && ["userId", "linkedUserId", "reportingManager", "dateOfBirth", "leavingDate", "alternateMobileNumber", "email", "employmentStatus"].includes(key)) fields[key] = null;
  }
  if (Object.hasOwn(fields, "linkedUserId")) {
    if (Object.hasOwn(fields, "userId") && fields.userId?.toLowerCase() !== fields.linkedUserId?.toLowerCase()) errors.userId = "Provide one consistent linked dashboard user.";
    else fields.userId = fields.linkedUserId;
    delete fields.linkedUserId;
  }
  for (const key of ["userId", "reportingManager"]) if (fields[key] != null) {
    if (!mongoose.isObjectIdOrHexString(fields[key])) errors[key] = "Enter a valid 24-character record ID.";
    else fields[key] = fields[key].toLowerCase();
  }
  for (const key of ["dateOfBirth", "joiningDate", "leavingDate"]) if (fields[key] != null && !isLocalDate(fields[key])) errors[key] = "Enter a valid date in YYYY-MM-DD format.";
  const required = ["employeeCode", "fullName", "mobileNumber", "joiningDate", "role", "department", "employmentType"];
  for (const key of required) if ((create || Object.hasOwn(fields, key)) && (fields[key] == null || fields[key] === "")) errors[key] = "This field is required.";
  for (const [key, max] of [["employeeCode", 40], ["fullName", 150], ["mobileNumber", 16], ["alternateMobileNumber", 16], ["email", 254], ["role", 100], ["department", 100]]) if (typeof fields[key] === "string" && fields[key].length > max) errors[key] = `Use at most ${max} characters.`;
  if (typeof fields.employeeCode === "string") { fields.employeeCode = fields.employeeCode.toUpperCase(); if (!/^[A-Z0-9][A-Z0-9_-]{0,39}$/.test(fields.employeeCode)) errors.employeeCode = "Use letters, numbers, underscores or hyphens for Employee ID."; }
  for (const key of ["mobileNumber", "alternateMobileNumber"]) if (fields[key] != null && !/^\+?[1-9]\d{7,14}$/.test(fields[key])) errors[key] = "Enter a valid phone number with 8–15 digits.";
  if (fields.email != null) { fields.email = fields.email.toLowerCase(); if (!validator.isEmail(fields.email)) errors.email = "Enter a valid email address."; }
  if (fields.employmentType != null && !Employee.schema.path("employmentType").enumValues.includes(fields.employmentType)) errors.employmentType = "Select a supported employment type.";
  if ((status && !fields.employmentStatus) || (fields.employmentStatus != null && !states.includes(fields.employmentStatus))) errors.employmentStatus = "Select a supported employment status.";
  if (fields.employmentStatus === null) delete fields.employmentStatus;
  for (const [group, limits] of Object.entries({ currentAddress: { line1: 200, line2: 200, city: 100, state: 100, postalCode: 20, country: 2 }, permanentAddress: { line1: 200, line2: 200, city: 100, state: 100, postalCode: 20, country: 2 }, emergencyContact: { fullName: 150, relationship: 50, mobileNumber: 16 }, bankDetails: { accountHolderName: 150, bankName: 150, ifsc: 11, accountNumber: 18 } })) {
    if (!Object.hasOwn(fields, group)) continue;
    const raw = fields[group];
    if (raw === null) continue;
    if (raw === "" || typeof raw === "string" && !raw.trim()) { if (group === "bankDetails") delete fields[group]; else fields[group] = null; continue; }
    if (!object(raw) || Object.keys(raw).some(key => !Object.hasOwn(limits, key))) { errors[group] = "Review the supported fields in this section."; continue; }
    const value = {};
    for (const [key, input] of Object.entries(raw)) {
      if (input == null || typeof input === "string" && !input.trim()) continue;
      if (typeof input !== "string") { errors[`${group}.${key}`] = "Enter a text value."; continue; }
      value[key] = input.trim();
      if (value[key].length > limits[key]) errors[`${group}.${key}`] = `Use at most ${limits[key]} characters.`;
    }
    if (!Object.keys(value).length) { if (group === "bankDetails") delete fields[group]; else fields[group] = null; continue; }
    fields[group] = value;
    if (group.endsWith("Address") && value.country) { value.country = value.country.toUpperCase(); if (!/^[A-Z]{2}$/.test(value.country)) errors[`${group}.country`] = "Enter a two-letter country code."; }
    if (group === "emergencyContact" || group === "bankDetails") for (const key of Object.keys(limits)) if (!value[key]) errors[`${group}.${key}`] = "Complete this field or leave the entire section blank.";
    if (group === "emergencyContact" && value.mobileNumber && !/^\+?[1-9]\d{7,14}$/.test(value.mobileNumber)) errors[`${group}.mobileNumber`] = "Enter a valid contact phone number.";
    if (group === "bankDetails") {
      if (value.ifsc) { value.ifsc = value.ifsc.toUpperCase(); if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(value.ifsc)) errors[`${group}.ifsc`] = "Enter a valid IFSC code."; }
      if (value.accountNumber && !/^\d{9,18}$/.test(value.accountNumber)) errors[`${group}.accountNumber`] = "Enter an account number with 9–18 digits.";
    }
  }
  if (Object.hasOwn(fields, "documents")) {
    if (!(fields.documents == null || fields.documents === "" || Array.isArray(fields.documents) && !fields.documents.length)) errors.documents = "Upload document files using the secure document upload endpoint.";
    delete fields.documents;
  }
  if (Object.hasOwn(fields, "salaryDraft")) {
    const raw = fields.salaryDraft;
    if (raw == null || raw === "" || object(raw) && Object.values(raw).every(value => value == null || typeof value === "string" && !value.trim()) && Object.keys(raw).every(key => ["monthlyAmountPaise", "effectiveFrom", "revisionReason"].includes(key))) delete fields.salaryDraft;
    else if (!object(raw) || Object.keys(raw).some(key => !["monthlyAmountPaise", "effectiveFrom", "revisionReason"].includes(key))) errors.salaryDraft = "Review the salary draft fields.";
    else {
      fields.salaryDraft = { ...raw, effectiveFrom: typeof raw.effectiveFrom === "string" ? raw.effectiveFrom.trim() : raw.effectiveFrom, revisionReason: typeof raw.revisionReason === "string" ? raw.revisionReason.trim() : raw.revisionReason };
      const draft = fields.salaryDraft;
      if (!Number.isSafeInteger(draft.monthlyAmountPaise) || draft.monthlyAmountPaise < 0) errors["salaryDraft.monthlyAmountPaise"] = "Enter a non-negative salary in integer paise.";
      if (!isLocalDate(draft.effectiveFrom)) errors["salaryDraft.effectiveFrom"] = "Enter a valid salary effective date in YYYY-MM-DD format.";
      if (typeof draft.revisionReason !== "string" || !draft.revisionReason || draft.revisionReason.length > 500) errors["salaryDraft.revisionReason"] = "Enter a salary revision reason of at most 500 characters.";
    }
  }
  if (fields.joiningDate && fields.dateOfBirth && fields.dateOfBirth >= fields.joiningDate) errors.dateOfBirth = "Date of birth must be before joining date.";
  if (fields.joiningDate && fields.leavingDate && fields.leavingDate < fields.joiningDate) errors.leavingDate = "Leaving date must be on or after joining date.";
  if (create && ["terminated", "resigned", "retired"].includes(fields.employmentStatus) && !fields.leavingDate) errors.leavingDate = "Enter the employee's leaving date for an exited status.";
  if (fields.salaryDraft?.effectiveFrom && fields.joiningDate && fields.salaryDraft.effectiveFrom < fields.joiningDate) errors["salaryDraft.effectiveFrom"] = "Salary must take effect on or after joining date.";
  if (Object.keys(errors).length) throw employeeValidationError(errors);
  if (create) { for (const key of Object.keys(fields)) if (fields[key] === null) delete fields[key]; fields.employmentStatus ||= "onboarding"; }
  if (!Object.keys(fields).length) throw employeeValidationError({ form: "No employee details were provided." });
  return fields;
}
export function writePermissions(fields, kind) {
  return [...new Set([kind === "create" ? P.employees.create : kind === "status" ? P.employees.deactivate : P.employees.edit,
    ...(PRIVATE_FIELDS.some(key => Object.hasOwn(fields, key)) || Object.hasOwn(fields, "bankDetails") ? [P.employeePayrollProfiles.edit] : []),
    ...(Object.hasOwn(fields, "bankDetails") ? [P.employeePayrollProfiles.viewBank] : []),
    ...(Object.hasOwn(fields, "userId") ? [P.employees.linkUser] : []),
    ...(Object.hasOwn(fields, "employmentStatus") && (kind !== "create" || fields.employmentStatus !== "onboarding") ? [P.employees.deactivate] : []),
    ...(Object.hasOwn(fields, "salaryDraft") ? [P.compensation.view, P.compensation.create] : [])])];
}
export function readIncludes(query) {
  onlyKeys(query, ["include"]);
  if (query.include === undefined) return [];
  if (typeof query.include !== "string" || query.include.length > 80) throw invalid();
  const include = query.include.split(",");
  if (new Set(include).size !== include.length || include.some(key => !["private", "bank", "salary", "documents"].includes(key))) throw invalid();
  return include;
}
export const includePermissions = includes => includes.map(key => ({ private: P.employeePayrollProfiles.view, bank: P.employeePayrollProfiles.viewBank, salary: P.compensation.view, documents: P.employeeDocuments.view })[key]);
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function listingQuery(query, { summary = false } = {}) {
  onlyKeys(query, ["q", "role", "department", "employmentStatus", "joiningFrom", "joiningTo", ...(!summary ? ["page", "limit", "after"] : [])]);
  if (Object.values(query).some(value => typeof value !== "string")) throw invalid();
  const filter = {};
  for (const key of ["role", "department"]) if (query[key] !== undefined) {
    if (!query[key].trim() || query[key].length > 100) throw invalid();
    filter[key] = query[key].trim();
  }
  if (query.employmentStatus !== undefined) {
    if (!states.includes(query.employmentStatus)) throw invalid();
    filter.employmentStatus = query.employmentStatus;
  }
  if (query.joiningFrom || query.joiningTo) {
    if ([query.joiningFrom, query.joiningTo].some(value => value !== undefined && !isLocalDate(value)) || query.joiningFrom && query.joiningTo && query.joiningFrom > query.joiningTo) throw invalid();
    filter.joiningDate = { ...(query.joiningFrom && { $gte: query.joiningFrom }), ...(query.joiningTo && { $lte: query.joiningTo }) };
  }
  if (query.q !== undefined) {
    const value = query.q.trim();
    if (value.length < 2 || value.length > 80) throw invalid();
    const prefix = input => new RegExp(`^${escape(input)}`);
    filter.$or = [{ searchName: prefix(value.normalize("NFKC").toUpperCase()) }, { employeeCode: prefix(value.toUpperCase()) }, { mobileNumber: prefix(value) }, { email: prefix(value.toLowerCase()) },
      { searchName: { $exists: false }, fullName: new RegExp(`^${escape(value)}`, "i") }];
  }
  const positive = (input, fallback, max) => {
    if (input === undefined) return fallback;
    if (!/^[1-9]\d*$/.test(input) || Number(input) > max) throw invalid();
    return Number(input);
  };
  const page = positive(query.page, 1, 1000), limit = positive(query.limit, 25, 100);
  if ((page - 1) * limit > 10000 || query.after !== undefined && (query.page !== undefined || !/^[A-Z0-9][A-Z0-9_-]{0,39}$/.test(query.after))) throw invalid();
  return { filter, page, limit, after: query.after || null };
}
export function basicEmployee(row) {
  return { id: String(row._id), employeeCode: row.employeeCode, fullName: row.fullName, mobileNumber: row.mobileNumber, email: row.email || null,
    role: row.role, department: row.department, employmentType: row.employmentType, employmentStatus: row.employmentStatus,
    joiningDate: row.joiningDate, leavingDate: row.leavingDate || null, reportingManager: row.reportingManager ? String(row.reportingManager) : null,
    userId: row.userId ? String(row.userId) : null, profileImage: row.profileImage ? `/employees/${row._id}/profile-image` : null, version: row.version };
}
