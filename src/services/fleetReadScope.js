import User from "../models/user.model.js";
import ApiError from "../utils/ApiError.js";

// Existing website boundary for employee-owned fleet records. Historical
// owners remain eligible; creator/receiver relationships never grant access.
export async function fleetReadScope(user, resource, session = null) {
  if (!user?._id) throw new ApiError(401, "Authentication required.");
  if (user.role === "SUPER_ADMIN") return { records: {}, users: {} };
  if (typeof user.businessName !== "string" || !user.businessName.trim()) throw new ApiError(403, `${resource} access is not configured for this account.`);
  const owners = await User.distinct("_id", { businessName: user.businessName }).session(session);
  return { records: { company: { $in: owners } }, users: { businessName: user.businessName } };
}
