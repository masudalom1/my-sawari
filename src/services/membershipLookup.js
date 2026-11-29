import Customer from "../models/customer.model.js";
import Membership from "../models/membership.model.js";

export const MEMBERSHIP_AMBIGUITY_MESSAGE = "More than one customer matches this mobile number. Please resolve the duplicate customer records before checking membership.";

export function normalizeMobileNumber(value) {
  if (typeof value !== "string" || !/^\+?[\d\s()-]+$/.test(value.trim())) return "";
  let digits = value.replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  return /^\d{10}$/.test(digits) ? digits : "";
}

export const isValidMembershipDate = (value) => value instanceof Date && !Number.isNaN(value.getTime());

export function membershipStatus(membership, now = new Date()) {
  if (!membership) return "none";
  if (membership.payment?.status !== "completed") return "inactive";
  if (!isValidMembershipDate(membership.activatedAt) || !isValidMembershipDate(membership.expiresAt)) return "inactive";
  if (membership.activatedAt > now) return "inactive";
  return membership.expiresAt > now ? "active" : "expired";
}

// The one customer for a mobile number: same normalization everywhere, and
// never a guess when the shared collection holds two records for a number.
export async function findCustomerByMobile(value, { session = null, select = "_id" } = {}) {
  const mobileNumber = normalizeMobileNumber(value);
  if (!mobileNumber) return { mobileNumber: "", status: "customer_not_found", customer: null };
  const customers = await Customer.find({ mobileNumber }).select(select).limit(2).session(session).lean();
  if (!customers.length) return { mobileNumber, status: "customer_not_found", customer: null };
  if (customers.length > 1) return { mobileNumber, status: "ambiguous", customer: null };
  return { mobileNumber, status: "found", customer: customers[0] };
}

// Shared by the read-only lookup and booking creation. Always resolves the
// actual Customer ObjectId first, with the same normalization/ambiguity guard.
export async function lookupMembershipByMobile(value, { session = null } = {}) {
  const { status, customer } = await findCustomerByMobile(value, { session });
  if (status !== "found") return { status, membership: null };
  const membership = await Membership.findOne({ customerId: customer._id })
    .select("membershipId plan activatedAt expiresAt totalSaved payment.status")
    .session(session)
    .lean();
  return { status: membershipStatus(membership), membership };
}
