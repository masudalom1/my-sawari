import mongoose from "mongoose";
import User from "../models/user.model.js";

const CACHE_TTL_MS = 60_000;
const MAX_HOPS = 10;
const rootCache = new Map(); // userId -> { rootId: string, expiresAt: number }

export function referenceId(value) {
  if (!value) return null;
  if (typeof value === "string") {
    return /^[a-f\d]{24}$/i.test(value) ? value : null;
  }
  if (mongoose.isObjectIdOrHexString(value)) return String(value);
  if (typeof value === "object") {
    const id = value._id ?? value.id;
    if (id && id !== value) return referenceId(id);
  }
  return null;
}

export function clearTenantResolutionCache(userId = null) {
  if (!userId) {
    rootCache.clear();
    return;
  }
  const key = referenceId(userId);
  if (!key) {
    rootCache.clear();
    return;
  }
  rootCache.delete(key);
  // Any descendant pointing to/through this user could change root if ownership changed.
  for (const [entryKey, entry] of rootCache.entries()) {
    if (entry.rootId === key) rootCache.delete(entryKey);
  }
}

function directOwnerId(value) {
  if (typeof value === "string" || mongoose.isObjectIdOrHexString(value)) {
    return referenceId(value);
  }
  return referenceId(value?.company) || referenceId(value?.createdBy) || referenceId(value?._id);
}

/**
 * Resolves any user or staff owner ID up the User.company / User.createdBy
 * chain to the root company owner ID so all employees created at any depth
 * under one business owner share the same realtime room and change feed.
 *
 * Distinct root accounts (createdBy: null, company: null) always resolve to
 * their own _id even if they happen to share a placeholder businessName.
 */
export async function resolveRootCompanyId(value) {
  if (!value) return null;

  let current = directOwnerId(value);
  if (!current) return referenceId(value);

  const visited = [];
  const seen = new Set();
  const now = Date.now();

  for (let hop = 0; hop < MAX_HOPS && current; hop++) {
    const cached = rootCache.get(current);
    if (cached && cached.expiresAt > now) {
      for (const id of visited) rootCache.set(id, { rootId: cached.rootId, expiresAt: now + CACHE_TTL_MS });
      return cached.rootId;
    }

    if (seen.has(current)) break;
    seen.add(current);
    visited.push(current);

    let parent = null;
    try {
      const doc = await User.findById(current)
        .select("_id company createdBy")
        .maxTimeMS(2000)
        .lean();
      if (!doc) break;
      parent = referenceId(doc.company) || referenceId(doc.createdBy);
    } catch {
      break;
    }

    if (!parent || parent === current) break;
    current = parent;
  }

  const rootId = visited.length ? current || visited[visited.length - 1] : current;
  const expiresAt = now + CACHE_TTL_MS;
  for (const id of visited) rootCache.set(id, { rootId, expiresAt });
  if (rootId) rootCache.set(rootId, { rootId, expiresAt });
  return rootId;
}
