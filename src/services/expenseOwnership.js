import User from "../models/user.model.js";
import RbacAuditLog from "../models/rbacAuditLog.model.js";
import ApiError from "../utils/ApiError.js";

export const EXPENSE_OWNERSHIP_WARNING = "Company reports exclude expenses and wallets without verifiable employee creation history and record timestamps. Moved or ambiguous historical ownership requires review; no records have been reassigned.";

// The employee creation audit records the administrator's company at creation.
// Current membership alone cannot establish ownership of historical money.
export async function expenseOwners(user, session = null) {
  if (user.role !== "SUPER_ADMIN" && !user.businessName?.trim()) throw new ApiError(403, "Expense access is not configured for this account");
  const users = await User.find(user.role === "SUPER_ADMIN" ? {} : { businessName: user.businessName })
    .select("fullName mobileNumber role accountStatus deletedAt businessName createdAt").session(session).lean();
  if (user.role === "SUPER_ADMIN") return users.map(owner => ({ ...owner, ownershipSince: null }));
  const events = await RbacAuditLog.find({ targetType: "user", targetUser: { $in: users.map(owner => owner._id) } })
    .select("targetUser businessName action changes.businessName createdAt").session(session).lean();
  const histories = new Map();
  for (const event of events) {
    const key = String(event.targetUser);
    if (!histories.has(key)) histories.set(key, []);
    histories.get(key).push(event);
  }
  return users.flatMap(owner => {
    const history = histories.get(String(owner._id)) || [];
    const creation = history.filter(event => event.action === "user.created");
    const event = creation[0];
    if (creation.length !== 1 || event.businessName !== owner.businessName || !(event.createdAt instanceof Date) || !(owner.createdAt instanceof Date)
      || event.createdAt < owner.createdAt || history.some(entry => entry.businessName !== owner.businessName || entry.changes?.businessName)) return [];
    return [{ ...owner, ownershipSince: event.createdAt }];
  });
}

// A removed User can still have company money. Only immutable, unambiguous
// creation history can establish that wallet's original ownership; a current
// User in another company must never be treated as a missing former employee.
export async function expenseWalletOwners(user, session = null) {
  const owners = await expenseOwners(user, session);
  if (user.role === "SUPER_ADMIN") return owners;
  const created = await RbacAuditLog.distinct("targetUser", { targetType: "user", action: "user.created", businessName: user.businessName }).session(session);
  const existing = new Set((await User.distinct("_id", { _id: { $in: created } }).session(session)).map(String));
  const missing = created.filter(value => !existing.has(String(value)));
  if (!missing.length) return owners;
  const events = await RbacAuditLog.find({ targetType: "user", targetUser: { $in: missing } })
    .select("targetUser businessName action changes.businessName createdAt").session(session).lean();
  const histories = new Map();
  for (const event of events) {
    const key = String(event.targetUser);
    if (!histories.has(key)) histories.set(key, []);
    histories.get(key).push(event);
  }
  for (const history of histories.values()) {
    const creation = history.filter(event => event.action === "user.created");
    if (creation.length !== 1 || !(creation[0].createdAt instanceof Date) || history.some(event => event.businessName !== user.businessName || event.changes?.businessName)) continue;
    owners.push({ _id: creation[0].targetUser, ownershipSince: creation[0].createdAt, accountStatus: "DELETED", missing: true });
  }
  return owners;
}

export function ownedMoneyMatch(owners, field) {
  return owners.length ? { $or: owners.map(owner => ({ [field]: owner._id, ...(owner.ownershipSince && { createdAt: { $gte: owner.ownershipSince } }) })) } : { [field]: { $in: [] } };
}

export async function expenseReadScope(user, session = null) {
  if (user.role === "SUPER_ADMIN") return { match: {}, categoryMatch: {} };
  const owners = await expenseOwners(user, session);
  const categoryOwners = await User.distinct("_id", { businessName: user.businessName }).session(session);
  return { match: ownedMoneyMatch(owners, "requestedBy"), categoryMatch: { createdBy: { $in: categoryOwners } }, ownershipWarning: EXPENSE_OWNERSHIP_WARNING };
}

export function verifiableWallet(wallet, owner) {
  return !wallet || !owner.ownershipSince || wallet.createdAt instanceof Date && wallet.createdAt >= owner.ownershipSince;
}
