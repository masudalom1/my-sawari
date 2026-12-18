import { VEHICLE_CATEGORY_RULES } from "../../shared/vehicleCategory.mjs";

const lower = value => ({ $toLower: { $trim: { input: { $convert: { input: value, to: "string", onError: "", onNull: "" } } } } });
const fallback = (primary, secondary) => ({ $cond: [
  { $in: [{ $ifNull: [primary, null] }, [null, "", false, 0]] }, secondary, primary,
] });
// Use the existing classifier's rules, inside MongoDB, before skip/limit.
// No fleet-wide legacy id list is materialized in the application process.
export function ownerVehicleCategoryExpression() {
  return { $let: { vars: { explicit: lower(fallback("$category", "$type")), body: lower("$vehicleType"),
    name: lower(fallback("$vehicleName", "$name")) }, in: { $switch: { branches: [
      { case: { $in: ["$$explicit", ["car", "bike"]] }, then: "$$explicit" },
      { case: { $in: ["$$body", VEHICLE_CATEGORY_RULES.carBodyTypes] }, then: "car" },
      { case: { $regexMatch: { input: "$$name", regex: VEHICLE_CATEGORY_RULES.bikeKeywords.join("|") } }, then: "bike" },
    ], default: "car" } } } };
}

export function ownerSearchStages(search, scope, vehicleCollection) {
  if (!search) return [];
  const pattern = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  return [
    { $lookup: { from: vehicleCollection, let: { vehicle: "$vehicleId" }, pipeline: [
      { $match: { ...scope.records, $expr: { $eq: ["$_id", "$$vehicle"] },
        $or: ["vehicleName", "displayName", "vehicleNumber"].map(field => ({ [field]: pattern })) } },
      { $project: { _id: 1 } },
    ], as: "_ownerVehicleMatch" } },
    { $match: { $or: [...["vehicleName", "registrationNumber", "ownerName", "ownerContactNumber"].map(field => ({ [field]: pattern })),
      { "_ownerVehicleMatch.0": { $exists: true } }] } },
    { $unset: "_ownerVehicleMatch" },
  ];
}
