// Input/output compatibility only. Existing stored records are never cleaned up.
export const REMOVED_OWNER_REVENUE_FIELDS = Object.freeze([
  "maxRevenue", "maximumRevenue", "availableCarRevenue", "availableRevenue",
  "max_revenue", "available_car_revenue",
]);
const removed = new Set(REMOVED_OWNER_REVENUE_FIELDS);
const plain = value => value && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

// Preserve dates and BSON values. Convert subdocuments before sanitizing so
// read serialization cannot modify a live Mongoose document.
export function discardRemovedOwnerFields(value) {
  if (value?.$__ && typeof value.toObject === "function") return discardRemovedOwnerFields(value.toObject({ transform: false, virtuals: false }));
  if (Array.isArray(value)) return value.map(discardRemovedOwnerFields);
  if (plain(value)) for (const key of Object.keys(value)) {
    if (removed.has(key)) delete value[key];
    else value[key] = discardRemovedOwnerFields(value[key]);
  }
  return value;
}
