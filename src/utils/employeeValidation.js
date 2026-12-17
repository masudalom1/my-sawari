import ApiError from "./ApiError.js";

// Public field names and fixed messages only; never serialize Mongoose values,
// validator messages, encryption internals or duplicate-key values.
const labels = Object.freeze({ employeeCode: "Employee ID", fullName: "Full name", mobileNumber: "Mobile number", alternateMobileNumber: "Alternate mobile", email: "Email", role: "Job role", department: "Department", employmentType: "Employment type", joiningDate: "Joining date", leavingDate: "Leaving date", reportingManager: "Reporting manager", userId: "Linked dashboard user", linkedUserId: "Linked dashboard user", dateOfBirth: "Date of birth", currentAddress: "Current address", permanentAddress: "Permanent address", emergencyContact: "Emergency contact", bankDetails: "Bank details", salaryDraft: "Monthly salary", employmentStatus: "Employment status", documents: "Documents", profileImage: "Profile photo", form: "Employee details" });
const children = Object.freeze({ currentAddress: ["line1", "line2", "city", "state", "postalCode", "country"], permanentAddress: ["line1", "line2", "city", "state", "postalCode", "country"], emergencyContact: ["fullName", "relationship", "mobileNumber"], bankDetails: ["accountHolderName", "bankName", "ifsc", "accountNumber"], salaryDraft: ["monthlyAmountPaise", "effectiveFrom", "revisionReason"] });
export function employeePublicField(path) {
  if (typeof path !== "string") return "form";
  const [root, child] = path.split(".");
  if (!Object.hasOwn(labels, root)) return "form";
  return children[root]?.includes(child) ? `${root}.${child}` : root;
}
export function employeeValidationError(fieldErrors, status = 400, code = "EMPLOYEE_VALIDATION_FAILED") {
  const error = new ApiError(status, "Review the highlighted employee fields.");
  error.responseBody = { success: false, code, message: error.message, fieldErrors };
  return error;
}
export function employeeSchemaErrorBody(error) {
  const fieldErrors = {};
  const errors = error?.name === "ValidationError" ? Object.values(error.errors || {}) : [error];
  for (const item of errors) {
    const field = employeePublicField(item?.path), root = field.split(".")[0];
    fieldErrors[field] = item?.kind === "required" ? `${labels[root]} is required. Complete this section or leave it blank.` : `${labels[root]} is invalid. Review this field.`;
  }
  return employeeValidationError(fieldErrors).responseBody;
}
