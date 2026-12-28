import User from "../models/user.model.js";
import ApiError from "../utils/ApiError.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { resolveUserPermissions } from "../services/permissionResolver.js";
import { canManageBusinessLeads } from "../services/leadManagement.service.js";
import { LEAD_PROVIDERS } from "./config.js";
import { receiptIndexReady, leadEventIndexesReady } from "./lead-ingestion.service.js";
import { leadSyncConfig } from "./lead-sync.service.js";

export async function ingestionUser(userId, businessName) {
  const user = await User.findById(userId).select("role businessName accountStatus deletedAt permissionOverrides").lean();
  if (businessName && user && user.businessName !== businessName) throw new ApiError(403, "Integration access is restricted to its business.");
  if (!user || user.accountStatus !== "ACTIVE" || user.deletedAt || !user.businessName?.trim() || !canManageBusinessLeads(user)) throw new ApiError(503, "The ingestion user is unavailable.");
  const access = await resolveUserPermissions(user, { fresh: true });
  if (![PERMISSIONS.leads.view, PERMISSIONS.leads.create].every(key => access.effectivePermissions[key] === true)) throw new ApiError(503, "The ingestion user is not authorized.");
  return user;
}

// `requester` is the signed-in manager, or null for the server's own schedule.
export async function leadSyncTarget(provider, requester = null) {
  if (requester && !canManageBusinessLeads(requester)) throw new ApiError(403, "Only lead managers can sync enquiries.");
  const sync = leadSyncConfig(provider);
  if (!sync.enabled) throw new ApiError(404, "History sync is disabled or unsupported for this provider.");
  // Fetching is outbound: it needs no callback number, secret or enable flag.
  const config = { provider, source: LEAD_PROVIDERS[provider].source,
    ...(provider === "wati" ? {} : { number: sync.number, anyNumber: !sync.number }) };
  if (sync.issues.length) throw new ApiError(503, "History sync is not configured.");
  // Reuse any existing application-wide business binding. Wati does not require
  // a receiver account setting; otherwise the authenticated manager owns the import.
  const bound = process.env.LEAD_INTEGRATION_USER_ID?.trim();
  const userId = provider === "wati" ? bound || requester?._id : bound;
  if (!/^[a-f\d]{24}$/i.test(String(userId || ""))) throw new ApiError(503, "The ingestion user is unavailable.");
  const user = await ingestionUser(userId, requester?.businessName);
  if (!(provider === "wati" ? await receiptIndexReady() : await leadEventIndexesReady())) throw new ApiError(503, "Lead indexes must be deployed before syncing.");
  return { config, sync, user };
}
