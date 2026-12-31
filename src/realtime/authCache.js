// Change-invalidated cache for the two lookups every authenticated request
// makes before its controller runs: the signed-in user (auth.middleware.js)
// and that user's role policy (services/permissionResolver.js).
//
// Why: the API server and the Atlas cluster are far apart, so each database
// round trip costs a few hundred milliseconds in production, and these two
// lookups ran in series ahead of every request's own queries.
//
// Safety rules (same as realtime/responseCache.js):
//   - active only while the MongoDB change stream is running, so writes to
//     `users` or `rolepermissions` from ANY server (including the mobile
//     backend) drop the cache;
//   - a "users"/"permissions" change, a lost stream or a write request through
//     this server drops every entry at once;
//   - a value read while such a change happened is never stored;
//   - entries also expire after MAX_AGE_MS as a safety net.
// Each request still gets its own fresh Mongoose document, never a shared one.
// Set AUTH_CACHE=off to disable.

import mongoose from "mongoose";
import { isChangeStreamActive, onInvalidate } from "./changeFeed.js";

const MAX_AGE_MS = 60_000;
const MAX_ENTRIES = 1_000;
const AUTH_TOPICS = ["users", "permissions"];
const { BSON } = mongoose.mongo;

const users = new Map(); // userId -> { bytes, gen, at }
const policies = new Map(); // businessName + role -> { value, gen, at }
const pendingUsers = new Map();
const pendingPolicies = new Map();
const people = new Map(); // businessName -> { value: [{ _id, fullName }], gen, at }
const pendingPeople = new Map();
let generation = 0;
export const authCacheGeneration = () => generation;

export function invalidateAuthCache() {
  generation += 1;
  users.clear();
  policies.clear();
  pendingUsers.clear();
  pendingPolicies.clear();
  people.clear();
  pendingPeople.clear();
}

// Registered on first use, not at import: changeFeed.js -> socketAuth.js ->
// auth.middleware.js -> this file is an import cycle, so changeFeed's exports
// may not be initialised yet while this module is being evaluated.
let listening = false;
function enabled() {
  if (!listening) {
    listening = true;
    onInvalidate((topics) => {
      if (!Array.isArray(topics) || topics.some((t) => AUTH_TOPICS.includes(t))) {
        invalidateAuthCache();
      }
    });
  }
  return process.env.AUTH_CACHE !== "off" && isChangeStreamActive();
}

function getFresh(map, key) {
  const hit = map.get(key);
  if (!hit) return null;
  if (hit.gen !== generation || Date.now() - hit.at >= MAX_AGE_MS) {
    map.delete(key);
    return null;
  }
  return hit;
}

function put(map, key, entry, gen) {
  if (gen !== generation || !enabled()) return;
  map.set(key, { ...entry, gen, at: Date.now() });
  while (map.size > MAX_ENTRIES) map.delete(map.keys().next().value);
}

// Fields the schema hides by default (select: false), so a cached user has
// exactly the paths `Model.findById(id)` would have loaded.
const defaultProjections = new WeakMap();
function defaultProjection(Model) {
  let projection = defaultProjections.get(Model);
  if (!projection) {
    projection = {};
    Model.schema.eachPath((path, type) => {
      if (type?.options?.select === false) projection[path] = 0;
    });
    defaultProjections.set(Model, projection);
  }
  return projection;
}

// Same result as `await Model.findById(id)`: a new, independent document per
// call (null when not found). Missing users are not cached.
export async function findUserById(Model, id) {
  if (!enabled()) return Model.findById(id);

  const key = String(id);
  const projection = defaultProjection(Model);
  const hit = getFresh(users, key);
  if (hit) return Model.hydrate(BSON.deserialize(hit.bytes), projection);

  const bytes = await singleFlight(pendingUsers, key, async () => {
    const gen = generation;
    const raw = await Model.findById(id).lean();
    if (!raw) return null;
    const bytes = BSON.serialize(raw);
    put(users, key, { bytes }, gen);
    return bytes;
  });
  return bytes ? Model.hydrate(BSON.deserialize(bytes), projection) : null;
}

// Invalidation detaches old flights as well as stored values. A new request
// must never join a lookup started before a user/policy change or stream loss.
async function singleFlight(map, key, load) {
  let pending = map.get(key);
  if (!pending) {
    pending = Promise.resolve().then(load);
    map.set(key, pending);
  }
  try { return await pending; }
  finally { if (map.get(key) === pending) map.delete(key); }
}

// Role policy lookup by (businessName, role); `load` runs the real query and
// returns a plain object or null. Callers get their own copy.
export async function findRolePolicy(businessName, role, load) {
  if (!enabled()) return load();

  const key = `${businessName}\u0000${role}`;
  const hit = getFresh(policies, key);
  if (hit) return hit.value === null ? null : structuredClone(hit.value);
  const stored = await singleFlight(pendingPolicies, key, async () => {
    const gen = generation;
    const value = await load();
    const stored = value === null || value === undefined ? null : structuredClone(value);
    put(policies, key, { value: stored }, gen);
    return stored;
  });
  return stored === null ? null : structuredClone(stored);
}

// Everyone in a business. Lead ownership is stored per account, so every lead
// read starts with this list. Same rules as above; callers must not change it.
export async function findBusinessPeople(businessName, load) {
  if (!enabled()) return load();
  const hit = getFresh(people, businessName);
  if (hit) return hit.value;
  return singleFlight(pendingPeople, businessName, async () => {
    const gen = generation, value = await load();
    put(people, businessName, { value }, gen);
    return value;
  });
}

export function authCacheStats() {
  return { users: users.size, policies: policies.size, generation, enabled: enabled() };
}
