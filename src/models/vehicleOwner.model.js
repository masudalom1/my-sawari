import mongoose from "mongoose";
import Vehicle from "./vehicle.model.js";
import { normalizeVehicleCategory } from "../../shared/vehicleCategory.mjs";
import { VEHICLE_OWNER_COLLECTION, VEHICLE_OWNER_INDEXES, assertVehicleOwnerUniqueIndex } from "../config/vehicleOwnerIndexes.js";
import { calculateVehicleOwnerAmounts, vehicleOwnerInteger, vehicleOwnerPaise, vehicleOwnerRupees,
  VEHICLE_OWNER_PAYMENT_STATUSES } from "../utils/vehicleOwnerCalculations.js";
import { encryptVehicleOwnerAccount, decryptVehicleOwnerAccount, maskVehicleOwnerAccount } from "../utils/vehicleOwnerBank.js";

const text = (maxlength, required = false) => ({
  type: String, trim: true, maxlength, required, default: required ? undefined : "",
  cast(value) {
    if (value == null) return value;
    if (typeof value !== "string") throw new TypeError("Value must be a string");
    return value;
  },
});
const optionalText = maxlength => ({ ...text(maxlength), set: value => value == null ? "" : value });
const phone = (required = false) => ({ ...(required ? text(16, true) : optionalText(16)),
  validate: { validator: value => !required && !value || /^\+?[1-9]\d{7,14}$/.test(value), message: "Enter a valid phone number as a string" } });
const money = () => ({ type: Number, default: 0, required: true,
  cast: value => vehicleOwnerRupees(vehicleOwnerPaise(value)),
  validate: { validator: value => { try { vehicleOwnerPaise(value); return true; } catch { return false; } }, message: "Enter a nonnegative INR amount with at most two decimal places" } });
const integer = (min, max, required = true) => ({ type: Number, required,
  cast: value => vehicleOwnerInteger(value, "Value", min, max),
  validate: { validator: value => !required && value === undefined || Number.isInteger(value) && value >= min && value <= max, message: `Enter an integer from ${min} to ${max}` } });
const ref = (model, required = true) => ({ type: mongoose.Schema.Types.ObjectId, ref: model, required });

function safeObject(_document, value) {
  value.accountNumber = maskVehicleOwnerAccount(value.accountLast4);
  delete value.accountNumberEnc;
  delete value.accountLast4;
  return value;
}

const vehicleOwnerSchema = new mongoose.Schema({
  vehicleId: ref("Vehicle"),
  company: ref("User"),
  vehicleName: optionalText(150),
  registrationNumber: { ...optionalText(30), uppercase: true },
  category: { type: String, enum: ["car", "bike"] },
  ownerName: text(150, true), ownerContactNumber: phone(true), alternateContactNumber: phone(),
  ownerAddress: optionalText(1000),
  accountHolderName: optionalText(150), bankName: optionalText(150),
  accountNumberEnc: { type: String, select: false },
  accountLast4: { type: String, default: "", match: /^(?:\d{4})?$/ },
  ifscCode: { ...optionalText(11), uppercase: true, validate: { validator: value => !value || /^[A-Z]{4}0[A-Z0-9]{6}$/.test(value), message: "Enter a valid IFSC code" } },
  upiId: { ...optionalText(256), validate: { validator: value => !value || /^[\w.+-]+@[a-zA-Z0-9.-]+$/.test(value), message: "Enter a valid UPI ID" } },
  month: integer(1, 12), year: integer(1, 9999),
  rate: money(), carRent: money(), extraPaidLastMonth: money(), newExpenseMade: money(),
  payable: money(), actualAmountPaid: money(), extraPaymentMade: money(), expensePlusPaid: money(), balance: money(),
  excessDeductionCredit: money(), remarks: optionalText(2000),
  ratePerDay: money(), applicableDays: integer(0, 31, false), availableDays: integer(0, 31, false),
  maxRevenue: money(), availableCarRevenue: money(),
  paymentStatus: { type: String, enum: VEHICLE_OWNER_PAYMENT_STATUSES, required: true },
  createdBy: ref("User"), updatedBy: ref("User"),
}, {
  collection: VEHICLE_OWNER_COLLECTION, timestamps: true, autoIndex: false, autoCreate: false,
  optimisticConcurrency: true,
  toJSON: { virtuals: true, transform: safeObject },
  toObject: { virtuals: true, transform: safeObject },
});

// Accept the public accountNumber field without ever storing plaintext.
vehicleOwnerSchema.virtual("accountNumber")
  .get(function () { return maskVehicleOwnerAccount(this.accountLast4); })
  .set(function (value) { this.setAccountNumber(value); });

vehicleOwnerSchema.methods.setAccountNumber = function (value) {
  const { encrypted, last4 } = encryptVehicleOwnerAccount(value);
  this.accountNumberEnc = encrypted;
  this.accountLast4 = last4;
};

// Full account access is opt-in; a future controller must authorize it and
// explicitly select +accountNumberEnc. Default serialization always masks it.
vehicleOwnerSchema.methods.toClient = function ({ revealAccount = false } = {}) {
  const result = this.toObject();
  if (revealAccount && this.accountNumberEnc) result.accountNumber = decryptVehicleOwnerAccount(this.accountNumberEnc);
  return result;
};

vehicleOwnerSchema.pre("validate", async function () {
  if (this.isModified("accountNumberEnc") || this.isModified("accountLast4")) {
    try {
      const account = decryptVehicleOwnerAccount(this.accountNumberEnc);
      if ((account && !/^\d{9,18}$/.test(account)) || (account ? account.slice(-4) : "") !== this.accountLast4) {
        throw new Error("Invalid bank account");
      }
    } catch { this.invalidate("accountNumber", "Bank account must be set through the accountNumber field with configured encryption"); }
  }
  if ((this.isNew || this.isModified("vehicleId")) && this.vehicleId && !this.$errors?.vehicleId) {
    const vehicle = await Vehicle.findOne({ _id: this.vehicleId, isDeleted: { $ne: true } })
      .select("company vehicleName displayName vehicleNumber category vehicleType type name pricePerDay")
      .session(this.$session()).lean();
    if (!vehicle) this.invalidate("vehicleId", "Select an existing vehicle that has not been deleted");
    else {
      this.company = vehicle.company;
      this.vehicleName = vehicle.displayName || vehicle.vehicleName;
      this.registrationNumber = vehicle.vehicleNumber;
      this.category = normalizeVehicleCategory(vehicle);
      if (this.isNew && !this.isDirectModified("ratePerDay")) this.ratePerDay = vehicle.pricePerDay ?? 0;
    }
  } else if (!this.isNew && ["company", "vehicleName", "registrationNumber", "category"].some(field => this.isModified(field))) {
    this.invalidate("vehicleId", "Vehicle snapshots and company can only change by selecting a vehicle");
  }

  try {
    // Derived values supplied by callers are always replaced before validation.
    const { rawPayable: _raw, ...calculated } = calculateVehicleOwnerAmounts(this);
    this.set(calculated);
  } catch (error) {
    const field = typeof error.field === "string" && this.constructor.schema.path(error.field) ? error.field : "carRent";
    this.invalidate(field, error.message);
  }
});

vehicleOwnerSchema.pre("save", async function (options) {
  if (options?.validateBeforeSave === false) throw new Error("VehicleOwner saves require backend validation and recalculation");
  await assertVehicleOwnerUniqueIndex(this.constructor.db.db);
});

// Query/bulk updates skip document validation and cross-field calculations.
// Phase 03 must load the scoped document, assign allowed inputs, then save().
const documentSaveRequired = () => { throw new Error("VehicleOwner writes must use document save() so validation and calculations run"); };
vehicleOwnerSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace"], documentSaveRequired);
vehicleOwnerSchema.pre("insertMany", documentSaveRequired);
vehicleOwnerSchema.pre("bulkWrite", documentSaveRequired);

for (const { key, name, unique } of VEHICLE_OWNER_INDEXES) vehicleOwnerSchema.index(key, { name, ...(unique && { unique }) });

export default mongoose.model("VehicleOwner", vehicleOwnerSchema);
