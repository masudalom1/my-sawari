import RolePermission from "../models/rolePermission.model.js";
import {
  getEffectivePermissions,
  normalizeStoredRolePermissionMap,
  RBAC_PERMISSION_KEYS,
  toPlainPermissionMap,
} from "../config/rbacPermissions.js";
import { USER_ROLES } from "../models/user.model.js";
import ApiError from "../utils/ApiError.js";
import { authCacheGeneration, findRolePolicy } from "../realtime/authCache.js";
import { isHrRequest } from "../utils/requestLogging.js";

const requestResolutions = new WeakMap();

export async function resolveUserPermissions(user, { fresh = false } = {}) {
  if (!user?._id || !user.role) {
    throw new ApiError(401, "Authenticated user identity is required");
  }
  if (!USER_ROLES.includes(user.role)) {
    throw new ApiError(403, "Account role is invalid");
  }

  const isSuperAdmin = user.role === "SUPER_ADMIN";
  const businessName = user.businessName;
  if (!isSuperAdmin && !businessName) {
    throw new ApiError(403, "Permission access is not configured for this account");
  }

  let policy = null;
  if (!isSuperAdmin) {
    const load = async () => {
      const found = await RolePermission.findOne({
        businessName,
        role: user.role,
      })
        .select("permissions updatedAt")
        .lean();
      return found ? { permissions: found.permissions ?? null, revision: found.updatedAt?.getTime?.() || 0 } : null;
    };
    policy = fresh ? await load() : await findRolePolicy(businessName, user.role, load);
  }

  const rolePermissions = isSuperAdmin
    ? Object.fromEntries(RBAC_PERMISSION_KEYS.map((key) => [key, true]))
    : normalizeStoredRolePermissionMap(policy?.permissions, user.role);
  const overrides = toPlainPermissionMap(user.permissionOverrides);
  const effectivePermissions = getEffectivePermissions(
    rolePermissions,
    overrides,
    user.role,
  );
  const rolePermissionCount = Object.keys(rolePermissions).length;
  const roleAllowedPermissionCount = Object.values(rolePermissions).filter(
    (allowed) => allowed === true,
  ).length;

  return {
    ...(fresh && { permissionRevision: policy?.revision || 0 }),
    role: user.role,
    rolePermissions,
    overrides,
    effectivePermissions,
    configured: isSuperAdmin || Boolean(policy),
    policyState: isSuperAdmin
      ? "protected"
      : !policy
        ? "unconfigured"
        : roleAllowedPermissionCount === 0
          ? "no-access"
          : "configured",
    rolePermissionCount,
    roleAllowedPermissionCount,
    effectivePermissionCount: Object.values(effectivePermissions).filter(
      (allowed) => allowed === true,
    ).length,
  };
}

export function resolveRequestPermissions(req) {
  if (!req?.user) {
    return Promise.reject(
      new ApiError(401, "Authenticated user identity is required"),
    );
  }

  const generation = authCacheGeneration();
  let entry = requestResolutions.get(req);
  const changed = () => new ApiError(503, "Access changed while authorizing; retry the request");
  if ((req.authCacheGeneration !== undefined && req.authCacheGeneration !== generation) || (entry && entry.generation !== generation)) {
    return Promise.reject(changed());
  }
  if (!entry) {
    const resolution = resolveUserPermissions(req.user, { fresh: isHrRequest(req) }).then(access => {
      if (generation !== authCacheGeneration()) throw changed();
      return access;
    });
    entry = { generation, resolution };
    requestResolutions.set(req, entry);
  }
  return entry.resolution;
}

export default resolveUserPermissions;
