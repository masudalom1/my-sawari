import { isValidDayKey, toDayKey } from "../utils/revenue.utils.js";

const policy = (maxAgeMs, topics) => Object.freeze({ maxAgeMs, topics: Object.freeze([...topics, "permissions"]), distributed: true });
const operations = ["bookings", "handovers", "vehicles", "returns", "payments", "staff"];
// Display snapshots only. Quotes, approval/verification/balance decisions,
// resource ownership checks and mutation endpoints never use these policies.
export const READ_POLICIES = Object.freeze({
  statistics: policy(20_000, ["vehicles", "bookings", "handovers", "returns", "maintenances"]),
  bookings: policy(20_000, operations),
  historicalBookings: policy(60_000, operations),
  cancelledBookings: policy(60_000, ["bookings", "refunds", "payments", "handovers", "vehicles", "staff"]),
  fleet: policy(20_000, ["vehicles", "maintenances", "bookings", "handovers", "returns", "staff"]),
  vehicleCatalog: policy(15_000, ["vehicles"]),
  customers: policy(45_000, ["handovers", "returns"]),
  membershipSummary: policy(30_000, ["memberships", "staff"]),
  memberships: policy(30_000, ["memberships", "bookings", "staff"]),
  expenses: policy(15_000, ["expenses", "staff"]),
  activeRentals: policy(5_000, operations),
  handovers: policy(15_000, operations),
  maintenance: policy(30_000, ["maintenances", "vehicles"]),
  bookingImport: policy(30_000, ["bookings", "handovers", "vehicles"]),
  paymentImport: policy(60_000, ["payments", "vehicles"]),
  vehicleRevenue: policy(30_000, ["vehicles", "payments", "bookings", "maintenances"]),
  historicalRevenue: policy(120_000, ["vehicles", "payments", "bookings", "maintenances"]),
  // Its quick totals are relative to now even when a historical month is selected.
  bookingRevenue: policy(30_000, ["payments"]),
  bookingPayments: policy(60_000, [...operations, "extensions"]),
  timeline: policy(20_000, ["bookings", "handovers", "vehicles", "returns"]),
  qrCodes: policy(30_000, ["qrCodes"]),
  qrTemplates: policy(300_000, ["qrTemplates"]),
});

export function vehicleRevenuePolicy(req, now = new Date()) {
  const { from, to } = req.query || {};
  return isValidDayKey(from) && isValidDayKey(to) && from <= to && to < toDayKey(now)
    ? READ_POLICIES.historicalRevenue : READ_POLICIES.vehicleRevenue;
}

