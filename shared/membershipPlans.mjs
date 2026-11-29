import { MEMBERSHIP_DISCOUNT_PLANS } from "./membershipDiscount.mjs";

// Prices mirror the customer backend's src/config/membership-plans.js; the
// discount terms come from membershipDiscount.mjs so there is one copy of each.
const PLAN_DETAILS = Object.freeze({
  starter: Object.freeze({ label: "Starter", price: 999 }),
  plus: Object.freeze({ label: "Plus", price: 1999 }),
  pro: Object.freeze({ label: "Pro", price: 2999 }),
});

export const MEMBERSHIP_PLAN_KEYS = Object.freeze(Object.keys(MEMBERSHIP_DISCOUNT_PLANS));

export const MEMBERSHIP_PLAN_CATALOG = Object.freeze(
  MEMBERSHIP_PLAN_KEYS.map((key) =>
    Object.freeze({ key, ...PLAN_DETAILS[key], ...MEMBERSHIP_DISCOUNT_PLANS[key] }),
  ),
);

export function membershipPlan(key) {
  return MEMBERSHIP_PLAN_CATALOG.find((plan) => plan.key === key) || null;
}

// Every channel (customer app, Operation App) sells one-year memberships.
export const MEMBERSHIP_VALIDITY_YEARS = 1;

// Payment methods staff can record for a membership sold at the counter. Online
// (Razorpay) payments only come from the customer app's checkout.
export const STAFF_MEMBERSHIP_PAYMENT_METHODS = Object.freeze(["cash", "phonepe", "gpay"]);

// Field names in payment.paymentBreakdown, as written by the other backends.
export const PAYMENT_BREAKDOWN_FIELD = Object.freeze({
  cash: "cash",
  phonepe: "phonePe",
  gpay: "gpay",
});

export const MEMBERSHIP_STATUSES = Object.freeze([
  "active",
  "scheduled",
  "inactive",
  "expired",
  "revoked",
]);

// "Expiring soon" is an active membership that ends within this many days.
export const MEMBERSHIP_EXPIRING_SOON_DAYS = 30;
