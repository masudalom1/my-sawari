import { cacheResponse } from "./responseCache.js";
import { READ_POLICIES } from "./readPolicies.js";

/**
 * Wraps cacheResponse while preserving any explicit "no-store" header
 * already set by route middleware (e.g. tracking DTOs, expenses, memberships)
 * so existing strict header contracts remain unchanged while gaining sub-ms
 * warm response caching.
 */
export function cacheResponsePreservingNoStore(policy) {
  const middleware = cacheResponse(policy);
  return (req, res, next) => {
    const existing = typeof res.getHeader === "function" ? res.getHeader("Cache-Control") : null;
    if (existing !== "no-store") {
      return middleware(req, res, next);
    }
    const origSet = res.set.bind(res);
    res.set = (field, value) => {
      if (String(field).toLowerCase() === "cache-control" && value === "private, no-store") {
        return origSet(field, "no-store");
      }
      return origSet(field, value);
    };
    return middleware(req, res, next);
  };
}

export function handoverListCache() {
  const activeRentalsCache = cacheResponsePreservingNoStore(READ_POLICIES.activeRentals);
  const handoversCache = cacheResponsePreservingNoStore(READ_POLICIES.handovers);
  return (req, res, next) => {
    const mw = req.query?.module === "activeRentals" ? activeRentalsCache : handoversCache;
    return mw(req, res, next);
  };
}
