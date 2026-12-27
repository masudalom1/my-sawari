import { PERMISSIONS as P } from "../../shared/rbacPermissionRegistry.mjs";
import { READ_POLICIES as R } from "./readPolicies.js";

// Topics describe dependencies, not permission grants. A Revenue reader needs
// payment changes; a fleet-only reader does not. HTTP always authorizes again.
const reads = [
  [P.leads.view, ["leads"]],
  [P.dashboard.view, [...R.statistics.topics, "extensions"]],
  [P.bookings.view, [...R.bookings.topics, "extensions", "refunds", "memberships"]],
  [P.revenue.view, [...R.historicalRevenue.topics, "handovers", "returns", "refunds", "staff"]],
  [P.vehicleRevenue.view, R.vehicleRevenue.topics],
  [P.paymentsHistory.view, ["payments", "refunds", "bookings", "handovers", "returns", "vehicles", "staff"]],
  [P.pendingToCollect.view, ["payments", "staff"]],
  [P.verifyUpiCollections.view, ["payments", "staff"]],
  [P.memberships.view, R.membershipSummary.topics],
  [P.expense.view, R.expenses.topics], [P.teamExpense.view, R.expenses.topics], [P.trackExpenses.view, R.expenses.topics],
  [P.customers.view, R.customers.topics],
  [P.appUsers.view, ["memberships", "bookings", "handovers", "returns", "vehicles", "staff"]],
  [P.vehicleManager.view, R.fleet.topics], [P.maintenance.view, R.maintenance.topics],
  [P.vehicleOwners.view, ["vehicleOwners", "vehicles", "staff"]],
  [P.vehicleHandovers.view, R.handovers.topics], [P.vehicleReturns.view, [...R.handovers.topics, "maintenances"]],
  [P.activeRentals.view, [...R.activeRentals.topics, "serviceTasks", "maintenances"]],
  [P.extensionRequests.view, ["extensions", "bookings", "handovers", "vehicles", "staff"]],
  [P.pickupDrop.view, ["serviceTasks", "bookings", "staff"]],
  [P.qrCodes.view, ["qrCodes", "qrTemplates"]], [P.settings.view, ["staff"]],
];

export function authorizedTopics(effectivePermissions) {
  return new Set(reads.flatMap(([permission, topics]) => effectivePermissions[permission] === true ? topics : [])
    .filter(topic => topic !== "permissions"));
}
