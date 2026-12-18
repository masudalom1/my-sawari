const CAR_BODY_TYPES = new Set([
  "suv",
  "sedan",
  "hatchback",
  "luxury",
  "tempo traveller",
  "mini bus",
  "bus",
]);

const BIKE_KEYWORDS = [
  "hunter",
  "avenis",
  "ntorq",
  "activa",
  "splendor",
  "pulsar",
  "classic",
  "scooty",
  "jupiter",
  "access",
  "dio",
  "apache",
  "bullet",
  "meteor",
  "scram",
  "himalayan",
  "fascino",
  "xoom",
  "pleasure",
  "maestro",
  "destini",
  "burgman",
  "vespa",
  "ola",
  "ather",
  "chetak",
  "duke",
  "r15",
  "unicorn",
  "shine",
  "raider",
  "ronin",
  "dominar",
  "gixxer",
  "jawa",
  "yezdi",
  "scooter",
  "motorcycle",
  "bike",
];

// Read-only inputs for database-side classification of legacy fleet rows.
// Existing vehicle classification behavior below is unchanged.
export const VEHICLE_CATEGORY_RULES = Object.freeze({
  carBodyTypes: Object.freeze([...CAR_BODY_TYPES]), bikeKeywords: Object.freeze([...BIKE_KEYWORDS]),
});

// Single source of truth for resolving a fleet vehicle's car/bike category
// across both backend booking feeds and the dashboard UI.
export function normalizeVehicleCategory(vehicle, fallback = "car") {
  const explicit = String(vehicle?.category || vehicle?.type || "")
    .trim()
    .toLowerCase();
  if (explicit === "car" || explicit === "bike") return explicit;

  const bodyType = String(vehicle?.vehicleType || "")
    .trim()
    .toLowerCase();
  if (CAR_BODY_TYPES.has(bodyType)) return "car";

  const lower = String(vehicle?.vehicleName || vehicle?.name || "").toLowerCase();
  if (BIKE_KEYWORDS.some((keyword) => lower.includes(keyword))) return "bike";

  return String(fallback).trim().toLowerCase() === "bike" ? "bike" : "car";
}
