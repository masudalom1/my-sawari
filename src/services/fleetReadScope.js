import User from "../models/user.model.js";
import ApiError from "../utils/ApiError.js";
import { cachedValue } from "../realtime/responseCache.js";
import { isChangeStreamActive } from "../realtime/changeFeed.js";

// Existing website boundary for employee-owned fleet records. Historical
// owners remain eligible; creator/receiver relationships never grant access.
export async function fleetReadScope(user, resource, session = null) {
  if (!user?._id) throw new ApiError(401, "Authentication required.");
  if (user.role === "SUPER_ADMIN") return { records: {}, users: {} };
  if (typeof user.businessName !== "string" || !user.businessName.trim()) throw new ApiError(403, `${resource} access is not configured for this account.`);
  const fetchOwners = () => User.distinct("_id", { businessName: user.businessName }).session(session);
  const owners = !session && process.env.DASHBOARD_CACHE !== "off" && isChangeStreamActive()
    ? await cachedValue(`fleet-owners-v1:${user.businessName}`, fetchOwners, {
        maxAgeMs: 5 * 60_000,
        topics: ["users", "staff"],
      })
    : await fetchOwners();
  return { records: { company: { $in: owners } }, users: { businessName: user.businessName } };
}
