import { supportsReadIndex } from "./readPerformanceIndexes.js";

export const VEHICLE_OWNER_COLLECTION = "vehicleowners";
export const VEHICLE_OWNER_INDEXES = Object.freeze([
  Object.freeze({ name: "vehicle_owner_vehicle_period_unique", key: Object.freeze({ vehicleId: 1, year: 1, month: 1 }), unique: true }),
  Object.freeze({ name: "vehicle_owner_period_list", key: Object.freeze({ year: -1, month: -1, updatedAt: -1, _id: -1 }) }),
  Object.freeze({ name: "vehicle_owner_company_period_list", key: Object.freeze({ company: 1, year: -1, month: -1, updatedAt: -1, _id: -1 }) }),
]);

const sameKey = (a, b) => JSON.stringify(Object.entries(a || {})) === JSON.stringify(Object.entries(b));
export function vehicleOwnerIndexMatches(index, definition) {
  if (index.hidden || index.sparse || index.partialFilterExpression || index.collation || index.expireAfterSeconds !== undefined) return false;
  return definition.unique ? index.unique === true && sameKey(index.key, definition.key) : supportsReadIndex(index, definition);
}

export function planVehicleOwnerIndexes(indexes) {
  return VEHICLE_OWNER_INDEXES.map(definition => {
    const covered = indexes.find(index => vehicleOwnerIndexMatches(index, definition));
    const conflict = indexes.some(index => index.name === definition.name || sameKey(index.key, definition.key));
    return { ...definition, action: covered ? "covered" : conflict ? "review_conflict" : "create",
      ...(covered && { coveredBy: covered.name }) };
  });
}

export async function readVehicleOwnerIndexes(db) {
  try { return await db.collection(VEHICLE_OWNER_COLLECTION).indexes({ maxTimeMS: 5000 }); }
  catch (error) { if (error.code === 26) return []; throw error; }
}

// No startup DDL and no dependency on HR readiness. A save cannot open a
// uniqueness gap while autoIndex is disabled or after an index was removed.
export async function assertVehicleOwnerUniqueIndex(db) {
  const indexes = await readVehicleOwnerIndexes(db);
  if (!indexes.some(index => vehicleOwnerIndexMatches(index, VEHICLE_OWNER_INDEXES[0]))) {
    throw new Error("VehicleOwner unique index is missing; run the approved vehicle-owner:indexes:apply migration before saving records");
  }
}
