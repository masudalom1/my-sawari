import ApiError from "./ApiError.js";
import { employeeValidationError } from "./employeeValidation.js";

const employeeCodeIndexes = new Set(["hr_shared_employee_code_unique", "hr_employee_code_unique", "employeeCode_1", "company_1_employeeCode_1"]);
const employeeUserIndexes = new Set(["hr_shared_employee_user_unique", "hr_employee_user_unique", "userId_1", "company_1_userId_1"]);

// Legacy driver errors may supply an index name without keyPattern. Only a
// fixed known name can select a public error; no driver message is returned.
function indexName(error) {
  const supplied = error.indexName || (typeof error.index === "string" ? error.index : null);
  const name = supplied || (typeof error.message === "string" ? /\bindex:\s*(.*?)\s+dup key(?::|\s)/.exec(error.message)?.[1] : null);
  return typeof name === "string" ? name.split("$").at(-1) : null;
}
export function hrDuplicateKeyConflict(error, commandNamespace) {
  if (error?.code !== 11000) return null;
  const employeeCommand = /^employee\./.test(commandNamespace || ""), name = indexName(error);
  if (employeeCommand && (Object.hasOwn(error.keyPattern || {}, "employeeCode") || employeeCodeIndexes.has(name))) {
    const message = "This employee code is already in use. Choose another code.", conflict = new ApiError(409, message);
    conflict.responseBody = { success: false, code: "EMPLOYEE_CODE_EXISTS", message, fieldErrors: { employeeCode: message } };
    return conflict;
  }
  if (employeeCommand && (Object.hasOwn(error.keyPattern || {}, "userId") || employeeUserIndexes.has(name))) return employeeValidationError({ userId: "This dashboard user is already linked to another employee." }, 409, "EMPLOYEE_USER_LINK_EXISTS");
  return new ApiError(409, "HR command conflicts with an existing record");
}
