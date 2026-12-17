import User, { USER_ROLES } from "../models/user.model.js";
import asyncHandler from "../utils/asyncHandler.js";
import ApiError from "../utils/ApiError.js";
import { verifyAccessToken } from "../services/token.service.js";
import { authCacheGeneration, findUserById } from "../realtime/authCache.js";

// Token -> active user, or ApiError. Shared by REST (below) and Socket.IO
// (realtime/socketAuth.js) so both apply exactly the same rules.
export const resolveActiveUser = async (token) => {
  if (!token) {
    throw new ApiError(401, "Authentication required");
  }

  let decoded;

  try {
    decoded = verifyAccessToken(token);
  } catch {
    throw new ApiError(401, "Invalid or expired token");
  }

  // Cached until any user or permission change (see realtime/authCache.js).
  const generation = authCacheGeneration();
  const user = await findUserById(User, decoded.userId);

  if (!user) {
    throw new ApiError(401, "User not found");
  }

  if (!USER_ROLES.includes(user.role)) {
    throw new ApiError(403, "Account role is invalid");
  }

  if (user.accountStatus !== "ACTIVE") {
    throw new ApiError(403, "Account access denied");
  }

  if (user.deletedAt) {
    throw new ApiError(403, "Account deleted");
  }

  // A verified denial keeps its existing 401/403 semantics. A stale positive
  // lookup cannot authorize after a known invalidation.
  if (generation !== authCacheGeneration()) throw new ApiError(503, "Access changed while authenticating; retry the request");

  return { user, decoded, authCacheGeneration: generation };
};

const authMiddleware = asyncHandler(async (req, res, next) => {
  let token = null;

  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith("Bearer")
  ) {
    token = req.headers.authorization.split(" ")[1];
  }

  if (!token && req.cookies?.accessToken) {
    token = req.cookies.accessToken;
  }

  const { user, authCacheGeneration: generation } = await resolveActiveUser(token);

  req.user = user;
  req.authCacheGeneration = generation;

  next();
});

export default authMiddleware;
