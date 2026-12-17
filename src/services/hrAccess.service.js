import mongoose from "mongoose";
import User, { USER_ROLES } from "../models/user.model.js";
import ApiError from "../utils/ApiError.js";

// Existing authenticated User identity only. No company, binding, assignment,
// ownership inference or additional permission system is involved.
const actors = new WeakSet();
export function hrActor(user) {
  if (!user?._id || user.accountStatus !== "ACTIVE" || user.deletedAt || !USER_ROLES.includes(user.role)) throw new ApiError(403, "Account access denied");
  const actor = Object.freeze({ userId: String(user._id) }); actors.add(actor); return actor;
}
export function assertHrActor(actor) {
  if (!actor || !actors.has(actor)) throw new ApiError(401, "Authentication required"); return actor;
}
export async function resolveHrActor(userId, { session = null, lock = false } = {}) {
  const user = await User.findOne({ _id: userId, accountStatus: "ACTIVE", deletedAt: null }).session(session).maxTimeMS(3000);
  if (!user) throw new ApiError(403, "Account access denied");
  if (lock) {
    if (!session?.inTransaction()) throw new TypeError("HR account validation requires its existing transaction");
    const result = await User.updateOne({ _id: user._id, accountStatus: "ACTIVE", deletedAt: null }, { $inc: { __v: 1 } }, { session });
    if (result.matchedCount !== 1) throw new ApiError(403, "Account access denied");
    // Serialize shared policy revisions with financial commands across actors.
    // Approved configuration, public versions and snapshots stay unchanged.
    const Settings = mongoose.models.EmployeePayrollSettings || (await import("../models/employeePayrollSettings.model.js")).default;
    const policy = await Settings.findOne({ status: "approved" }).sort({ effectiveFrom: -1 }).select("_id").session(session).lean();
    if (policy) await Settings.collection.updateOne({ _id: policy._id }, { $inc: { __v: 1 } }, { session });
  }
  return { scope: hrActor(user), user, configuration: await hrConfiguration(session) };
}
export function hrFilter(actor, filter = {}) {
  assertHrActor(actor);
  if (!filter || typeof filter !== "object" || Array.isArray(filter) || Object.hasOwn(filter, "company")) throw new TypeError("Use validated HR resource filters");
  return filter;
}
export async function findHrResource(Model, actor, id, { session = null } = {}) {
  if (!mongoose.isObjectIdOrHexString(id)) throw new ApiError(404, "HR resource not found");
  const row = await Model.findOne(hrFilter(actor, { _id: id })).session(session);
  if (!row) throw new ApiError(404, "HR resource not found"); return row;
}
export async function requireActiveHrUser(actor, userId, options = {}) {
  assertHrActor(actor);
  try { return (await resolveHrActor(userId, options)).user; }
  catch (error) { if (error.statusCode === 403) throw new ApiError(404, "Active user account not found"); throw error; }
}
export async function hrConfiguration(session = null) {
  const Settings = mongoose.models.EmployeePayrollSettings || (await import("../models/employeePayrollSettings.model.js")).default;
  const timezone = "Asia/Kolkata", today = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const settings = await Settings.findOne({ status: "approved", effectiveFrom: { $lte: today } }).select("configuration.timezone").sort({ effectiveFrom: -1 }).session(session).maxTimeMS(3000).lean();
  return { displayName: "My Sawari", currency: "INR", timezone: settings?.configuration?.timezone || timezone };
}
