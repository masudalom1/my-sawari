import validator from "validator";

export const VEHICLE_OWNER_PERSONAL_FIELDS = Object.freeze([
  "ownerName", "ownerContactNumber", "alternateContactNumber", "ownerEmail", "ownerAddress", "ownerPinCode",
]);

export function indianOwnerMobile(value) {
  if (typeof value !== "string") return "";
  const clean = value.trim().replace(/[\s()-]/g, "");
  return /^(?:(?:\+?91)|0)?([6-9]\d{9})$/.exec(clean)?.[1] || "";
}

// This stricter contract belongs to Add Vehicle. Historical monthly records
// retain their existing optional address and international contact support.
export function validateVehicleOwnerPersonal(input) {
  const errors = {}, text = name => typeof input[name] === "string" ? input[name].trim() : "";
  if (!text("ownerName") || text("ownerName").length > 150) errors.ownerName = "Enter the owner's full name (up to 150 characters).";
  if (!indianOwnerMobile(input.ownerContactNumber)) errors.ownerContactNumber = "Enter a valid Indian mobile number starting with 6, 7, 8 or 9.";
  if (input.alternateContactNumber != null && typeof input.alternateContactNumber !== "string" || text("alternateContactNumber") && !indianOwnerMobile(input.alternateContactNumber)) errors.alternateContactNumber = "Enter a valid Indian alternate mobile number.";
  if (!text("ownerAddress") || text("ownerAddress").length > 1000) errors.ownerAddress = "Enter the complete address (up to 1000 characters).";
  if (input.ownerEmail != null && typeof input.ownerEmail !== "string" || text("ownerEmail") && (text("ownerEmail").length > 254 || !validator.isEmail(text("ownerEmail")))) errors.ownerEmail = "Enter a valid email address.";
  if (input.ownerPinCode != null && typeof input.ownerPinCode !== "string" || text("ownerPinCode") && !/^[1-9]\d{5}$/.test(text("ownerPinCode"))) errors.ownerPinCode = "Enter a valid six-digit PIN code.";
  return errors;
}
