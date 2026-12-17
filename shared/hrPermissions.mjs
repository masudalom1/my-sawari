// Foundation permissions are configurable now; business pages ship in later phases.
export const HR_MODULE_DEFINITIONS = Object.freeze([
  ["employees", "All Employees", "/employees", ["view", "create", "edit", "deactivate", "linkUser"]],
  ["employeeDocuments", "Employee Documents", null, ["view", "create", "verify", "archive"]],
  ["employeePayrollProfiles", "Payroll Profiles", null, ["view", "edit", "viewBank", "verifyBank"]],
  ["attendance", "Attendance", "/attendance", ["view", "edit", "import", "approve", "lock"]],
  ["compensation", "Compensation", null, ["view", "create", "approve"]],
  ["advances", "Advance Payments", "/payroll/advances", ["view", "create", "approve", "waive"]],
  ["payrollAdjustments", "Incentives & Penalties", "/payroll/adjustments", ["view", "create", "approve"]],
  ["payroll", "Salary & Payroll", "/payroll", ["view", "calculate", "approve", "post", "reopen", "close"]],
  ["employeePayments", "Payment History", "/employee-payments", ["view", "create", "prepare", "confirm", "reverse"]],
  ["payrollReports", "Payroll Reports", "/payroll/reports", ["view", "export"]],
  ["payrollSettings", "Payroll Settings", "/payroll/settings", ["view", "edit"]],
  ["employeeAudit", "Employee Audit", null, ["view"]],
  ["myEmployment", "My Employment", "/my-employment", ["view"]],
].map(([key, label, proposedHref, actions]) => Object.freeze({
  key, label, proposedHref, actions: Object.freeze(actions),
  href: null, navigation: false, group: "Employee Management", status: "foundation",
})));

export const HR_PERMISSION_KEYS = Object.freeze(HR_MODULE_DEFINITIONS.flatMap(module =>
  module.actions.map(action => `page.${module.key}.${action}`)));

export const HR_ACTION_DEFINITIONS = Object.freeze(Object.fromEntries([
  ["linkUser", "Link account"], ["archive", "Archive"], ["viewBank", "View bank details"],
  ["verifyBank", "Verify bank details"], ["import", "Import"], ["lock", "Lock period"],
  ["waive", "Approve waiver"], ["calculate", "Calculate payroll"], ["post", "Post payroll"],
  ["reopen", "Reopen payroll"], ["close", "Close payroll"], ["prepare", "Prepare payment"],
  ["confirm", "Confirm payment"], ["reverse", "Reverse payment"],
].map(([key, label]) => [key, Object.freeze({ key, label, description: label })])));
