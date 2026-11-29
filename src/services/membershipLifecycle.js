import { MEMBERSHIP_EXPIRING_SOON_DAYS } from "../../shared/membershipPlans.mjs";

const DAY_MS = 86_400_000;
export const isValidMembershipDate = (value) => value instanceof Date && Number.isFinite(value.getTime());

// Resolve at call time so dotenv has loaded before policy is read. Invalid
// configuration falls back to the catalogue's 30-day default; 0 disables it.
export function membershipExpiringSoonDays() {
  const configured = process.env.MEMBERSHIP_EXPIRING_SOON_DAYS;
  if (typeof configured !== "string" || !/^\d{1,4}$/.test(configured)) return MEMBERSHIP_EXPIRING_SOON_DAYS;
  const days = Number(configured);
  return days <= 3650 ? days : MEMBERSHIP_EXPIRING_SOON_DAYS;
}

export function membershipExpiringSoonCutoff(now, days = membershipExpiringSoonDays()) {
  return new Date(now.getTime() + days * DAY_MS);
}

// These operators evaluate the SAME ordered rules for objects and MongoDB.
// Date type checks reject missing, malformed and historical string dates.
const objectOperators = (membership) => {
  const field = (path) => path.split(".").reduce((value, key) => value?.[key], membership);
  return {
    field,
    date: (path) => isValidMembershipDate(field(path)),
    and: (...values) => values.every(Boolean),
    or: (...values) => values.some(Boolean),
    not: (value) => !value,
    ne: (left, right) => left !== right,
    lte: (left, right) => left <= right,
    gt: (left, right) => left > right,
  };
};
const mongoOperators = {
  field: (path) => `$${path}`,
  date: (path) => ({ $eq: [{ $type: `$${path}` }, "date"] }),
  and: (...values) => ({ $and: values }),
  or: (...values) => ({ $or: values }),
  not: (value) => ({ $not: [value] }),
  ne: (left, right) => ({ $ne: [left, right] }),
  lte: (left, right) => ({ $lte: [left, right] }),
  gt: (left, right) => ({ $gt: [left, right] }),
};

// Preserve the existing management lifecycle precedence. Revocation is only
// recognized from the existing revoke operation: expiry was moved to revokedAt.
// A later renewal with a future expiry is not revoked by stale audit metadata.
const RULES = [
  { status: "revoked", when: (op, now) => op.and(
    op.date("revokedAt"), op.date("expiresAt"),
    op.lte(op.field("expiresAt"), op.field("revokedAt")), op.lte(op.field("expiresAt"), now),
  ) },
  { status: "expired", when: (op, now) => op.and(op.date("expiresAt"), op.lte(op.field("expiresAt"), now)) },
  { status: "inactive", when: (op) => op.or(
    op.ne(op.field("payment.status"), "completed"), op.not(op.date("activatedAt")), op.not(op.date("expiresAt")),
  ) },
  { status: "scheduled", when: (op, now) => op.gt(op.field("activatedAt"), now) },
];

export function membershipLifecycleStatus(membership, now = new Date()) {
  if (!membership) return "none";
  const operators = objectOperators(membership);
  return RULES.find(({ when }) => when(operators, now))?.status || "active";
}

export function membershipStatusExpression(now) {
  return { $switch: {
    branches: RULES.map(({ status, when }) => ({ case: when(mongoOperators, now), then: status })),
    default: "active",
  } };
}

// /check historically returns inactive for upcoming/unverified records and
// expired for a completed, ended term. Keep that wire contract and fail-closed
// booking eligibility while sharing all date/payment predicates above.
export function membershipEligibilityStatus(membership, now = new Date()) {
  if (!membership) return "none";
  const operators = objectOperators(membership);
  if (RULES.some(({ status, when }) => ["inactive", "scheduled"].includes(status) && when(operators, now))) return "inactive";
  const status = membershipLifecycleStatus(membership, now);
  return status === "revoked" ? "expired" : status;
}

export function membershipInactiveReason(membership) {
  const status = membership?.payment?.status;
  if (status === "pending") return "payment_pending";
  if (status === "failed") return "payment_failed";
  return status !== "completed" ? "payment_unverified" : "incomplete_dates";
}

export function membershipLifecycle(membership, now = new Date(), days = membershipExpiringSoonDays()) {
  const status = membershipLifecycleStatus(membership, now);
  const open = ["active", "scheduled"].includes(status);
  return {
    status,
    statusReason: status === "inactive" ? membershipInactiveReason(membership) : null,
    // This flag is a subset of active, never an additional lifecycle bucket.
    expiringSoon: status === "active" && membership.expiresAt <= membershipExpiringSoonCutoff(now, days),
    daysLeft: open ? Math.max(0, Math.ceil((membership.expiresAt.getTime() - now.getTime()) / DAY_MS)) : 0,
    // The existing revoke operation can end any record with a future expiry.
    // Role authorization is checked separately at the API/UI boundary.
    revocable: isValidMembershipDate(membership?.expiresAt) && membership.expiresAt > now,
  };
}

export function membershipExpiringSoonMatch(now, days = membershipExpiringSoonDays()) {
  return { _status: "active", expiresAt: { $lte: membershipExpiringSoonCutoff(now, days) } };
}
