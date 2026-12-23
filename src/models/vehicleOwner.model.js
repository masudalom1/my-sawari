import mongoose from "mongoose";
import { discardRemovedOwnerFields } from "../utils/vehicleOwnerRemovedFields.js";
import Vehicle from "./vehicle.model.js";
import { normalizeVehicleCategory } from "../../shared/vehicleCategory.mjs";
import { VEHICLE_OWNER_COLLECTION, VEHICLE_OWNER_INDEXES, assertVehicleOwnerUniqueIndex } from "../config/vehicleOwnerIndexes.js";
import { vehicleOwnerInteger, vehicleOwnerPaise, vehicleOwnerRupees,
  VEHICLE_OWNER_PAYMENT_STATUSES } from "../utils/vehicleOwnerCalculations.js";
import { encryptVehicleOwnerAccount, decryptVehicleOwnerAccount, maskVehicleOwnerAccount } from "../utils/vehicleOwnerBank.js";
import validator from "validator";
import vehicleOwnerRentTermsSchema from "./vehicleOwnerRentTerms.schema.js";
import { calculateOwnerRentSettlement } from "../services/vehicleOwnerRentCalculation.service.js";
import { currentIndiaDate } from "../utils/indiaDateRange.js";
import vehicleOwnerPaymentSchema from "./vehicleOwnerPayment.schema.js";
import vehicleOwnerDocumentSchema from "./vehicleOwnerDocument.schema.js";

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
const settlementRequired = function () { return this.recordKind !== "PROFILE"; };
const moneyDefault = function () { return this.recordKind === "PROFILE" ? undefined : 0; };
const money = () => ({ type: Number, default: moneyDefault, required: settlementRequired,
  cast: value => vehicleOwnerRupees(vehicleOwnerPaise(value)),
  validate: { validator: value => { try { vehicleOwnerPaise(value); return true; } catch { return false; } }, message: "Enter a nonnegative INR amount with at most two decimal places" } });
const signedMoney = () => ({ type: Number, default: moneyDefault, required: settlementRequired,
  cast: value => { const negative = String(value).startsWith("-"); return (negative ? -1 : 1) * vehicleOwnerRupees(vehicleOwnerPaise(negative ? String(value).slice(1) : value)); },
  validate: { validator: value => { try { vehicleOwnerPaise(Math.abs(value)); return true; } catch { return false; } }, message: "Enter a valid INR amount with at most two decimals" } });
const integer = (min, max, required = true) => ({ type: Number, required,
  cast: value => vehicleOwnerInteger(value, "Value", min, max),
  validate: { validator: value => !required && value === undefined || Number.isInteger(value) && value >= min && value <= max, message: `Enter an integer from ${min} to ${max}` } });
const ref = (model, required = true) => ({ type: mongoose.Schema.Types.ObjectId, ref: model, required });

function safeObject(_document, value) {
  value.accountNumber = maskVehicleOwnerAccount(value.accountLast4);
  delete value.accountNumberEnc;
  delete value.accountLast4;
  // Receipt storage references and request keys are exposed only through the
  // scoped payment DTO and authenticated receipt endpoint.
  delete value.ownerPaymentHistory;
  delete value.documents;
  delete value.documentCleanup;
  delete value.documentAudit;
  delete value.creationRequestId;
  delete value.creationFingerprint;
  return discardRemovedOwnerFields(value);
}

const vehicleOwnerSchema = new mongoose.Schema({
  // An identity may be saved before a rent contract exists. Legacy rows remain
  // settlements. The existing unique vehicle/period index also permits exactly
  // one period-less identity per vehicle, without replacing any index.
  recordKind: { type: String, enum: ["PROFILE", "SETTLEMENT"], default: "SETTLEMENT" },
  creationRequestId: { type: String, select: false, maxlength: 80 },
  creationFingerprint: { type: String, select: false },
  vehicleId: ref("Vehicle"),
  company: ref("User"),
  vehicleName: optionalText(150),
  registrationNumber: { ...optionalText(30), uppercase: true },
  category: { type: String, enum: ["car", "bike"] },
  ownerName: text(150, true), ownerContactNumber: phone(true), alternateContactNumber: phone(),
  ownerAddress: optionalText(1000),
  ownerEmail: { ...optionalText(254), lowercase: true, validate: { validator: value => !value || validator.isEmail(value), message: "Enter a valid email address" } },
  ownerPinCode: { ...optionalText(6), validate: { validator: value => !value || /^[1-9]\d{5}$/.test(value), message: "Enter a valid six-digit PIN code" } },
  // Identity reference within the existing collection. Monthly settlement
  // snapshots can share one owner without creating a second owner profile.
  ownerProfileId: { ...ref("VehicleOwner", false), default: undefined },
  finalizedAt: { type: Date, default: undefined },
  ownerRentTerms: { type: vehicleOwnerRentTermsSchema, default: undefined },
  ownerPaymentHistory: { type: [vehicleOwnerPaymentSchema], default: undefined },
  accountHolderName: optionalText(150), bankName: optionalText(150), branchName: optionalText(150),
  documents: { type: [vehicleOwnerDocumentSchema], default: undefined, select: false },
  documentCleanup: { type: [String], default: undefined, select: false },
  documentAudit: { type: [new mongoose.Schema({ action: { type: String, enum: ["ADD", "REMOVE"] }, documentId: mongoose.Schema.Types.ObjectId,
    actor: { type: mongoose.Schema.Types.ObjectId, ref: "User" }, at: Date }, { _id: false })], default: undefined, select: false },
  accountNumberEnc: { type: String, select: false },
  accountLast4: { type: String, default: "", match: /^(?:\d{4})?$/ },
  ifscCode: { ...optionalText(11), uppercase: true, validate: { validator: value => !value || /^[A-Z]{4}0[A-Z0-9]{6}$/.test(value), message: "Enter a valid IFSC code" } },
  upiId: { ...optionalText(256), validate: { validator: value => !value || /^[\w.+-]+@[a-zA-Z0-9.-]+$/.test(value), message: "Enter a valid UPI ID" } },
  month: { ...integer(1, 12, false), required: settlementRequired }, year: { ...integer(1, 9999, false), required: settlementRequired },
  rate: money(), carRent: money(), extraPaidLastMonth: money(), newExpenseMade: money(), expenseReimbursement: money(), appliedExpenseDeductions: money(),
  payable: signedMoney(), actualAmountPaid: money(), extraPaymentMade: money(), expensePlusPaid: money(), balance: money(),
  excessDeductionCredit: money(), remarks: optionalText(2000),
  ratePerDay: money(), applicableDays: integer(0, 31, false), availableDays: integer(0, 31, false),
  paymentStatus: { type: String, enum: VEHICLE_OWNER_PAYMENT_STATUSES, required: settlementRequired },
  createdBy: ref("User"), updatedBy: ref("User"),
  generationSource: { type: String, enum: ["MANUAL", "AUTOMATIC_MONTHLY_RENT"], default: "MANUAL" },
  generatedFrom: { ...ref("VehicleOwner", false), default: undefined },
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
  if (this.recordKind === "PROFILE" && ["month", "year", "carRent", "ownerPaymentHistory", "actualAmountPaid"].some(field => this[field] != null)) {
    this.invalidate("recordKind", "Configure a valid rent agreement before creating settlement values");
  }
  if (this.recordKind === "PROFILE" && (this.rate != null || this.ownerRentTerms) && (!(this.rate > 0) || !this.ownerRentTerms?.onboardingDate)) {
    this.invalidate("rate", "A recurring owner agreement needs a positive monthly rent and onboarding date");
  }
  const [currentYear, currentMonth] = currentIndiaDate().split("-").map(Number);
  if (this.recordKind !== "PROFILE" && !this.isNew && this.isModified("ownerRentTerms") && (this.$locals.originalOwnerFinalized
    || !this.$locals.allowOwnerRentRelink && (this.year !== currentYear || this.month !== currentMonth)
    || (this.$locals.originalOwnerPaid || 0) > 0 && !this.$locals.allowPaidOwnerRentRefresh)) {
    this.invalidate("ownerRentTerms", "A paid, historical or finalized calculation cannot be refreshed automatically");
  }
  if (!this.isNew && this.$locals.originalOwnerFinalized && ["vehicleId", "month", "year", "rate", "carRent", "newExpenseMade",
    "extraPaidLastMonth", "actualAmountPaid", "expenseReimbursement", "appliedExpenseDeductions", "ownerRentTerms", "ownerPaymentHistory"].some(field => this.isModified(field))) {
    this.invalidate("finalizedAt", "Finalized settlement financial values cannot be changed");
  }
  const history = this.ownerPaymentHistory || [], originalPayments = this.$locals.originalOwnerPayments || [];
  if (history.length < originalPayments.length || originalPayments.some((value, index) => value !== JSON.stringify(history[index]?.toObject()))
    || history.length > originalPayments.length && !this.$locals.allowOwnerPaymentAppend) {
    this.invalidate("ownerPaymentHistory", "Recorded owner payments are immutable; use the authorized payment or total-correction action");
  }
  if (originalPayments.length && ["vehicleId", "month", "year", "ownerProfileId"].some(field => this.isModified(field))) {
    this.invalidate("vehicleId", "A settlement with recorded payment history cannot be moved to another vehicle, owner or period");
  }
  const requestKeys = new Set();
  for (const [index, entry] of history.entries()) {
    const expectedBefore = index ? history[index - 1].totalPaidAfterPaise : vehicleOwnerPaise(this.$locals.originalOwnerPaid || 0);
    if (index >= originalPayments.length && (entry.totalPaidBeforePaise !== expectedBefore
      || entry.totalPaidAfterPaise !== entry.totalPaidBeforePaise + entry.amountPaise
      || String(entry.vehicleId) !== String(this.vehicleId) || entry.month !== this.month || entry.year !== this.year
      || String(entry.ownerProfileId) !== String(this.ownerProfileId || this.generatedFrom || this._id))) {
      this.invalidate("ownerPaymentHistory", "Payment totals and ownership must match the settlement");
    }
    if (entry.kind === "PAYMENT") {
      const key = `${entry.recordedBy}:${entry.clientRequestId}`;
      if (requestKeys.has(key) || !entry.clientRequestId || entry.amountPaise <= 0 || !entry.paymentDate || !entry.method) this.invalidate("ownerPaymentHistory", "Invalid or duplicate payment entry");
      requestKeys.add(key);
    }
  }
  if (history.length) try {
    if (vehicleOwnerPaise(this.actualAmountPaid) !== history.at(-1).totalPaidAfterPaise) this.invalidate("actualAmountPaid", "Paid total changes require an audited payment or correction");
  } catch { this.invalidate("actualAmountPaid", "Enter a valid paid total"); }
  if ((this.appliedExpenseDeductions || 0) > (this.newExpenseMade || 0)) this.invalidate("newExpenseMade", "Expense total cannot be below its already-applied deductions");
  if (!this.isNew && (this.appliedExpenseDeductions > 0 || this.expenseReimbursement > 0)
      && ["vehicleId", "month", "year", "ownerProfileId"].some(field => this.isModified(field))) this.invalidate("vehicleId", "A settlement with applied expense adjustments cannot be moved to another vehicle, owner identity or period");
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
      if (this.recordKind !== "PROFILE" && this.isNew && !this.isDirectModified("ratePerDay")) this.ratePerDay = vehicle.pricePerDay ?? 0;
    }
  } else if (!this.isNew && ["company", "vehicleName", "registrationNumber", "category"].some(field => this.isModified(field))) {
    this.invalidate("vehicleId", "Vehicle snapshots and company can only change by selecting a vehicle");
  }

  if (this.recordKind === "PROFILE") return;
  // Personal/bank/document edits, including storage-cleanup retries, must not
  // reprice or rewrite a historical settlement. Financial writes still replace
  // all caller-supplied totals through the same authoritative calculator.
  if (!this.isNew && !["vehicleId", "month", "year", "rate", "carRent", "extraPaidLastMonth", "newExpenseMade",
    "actualAmountPaid", "expenseReimbursement", "appliedExpenseDeductions", "ownerRentTerms", "ownerPaymentHistory",
    "ratePerDay", "applicableDays", "availableDays", "payable", "balance",
    "extraPaymentMade", "expensePlusPaid", "excessDeductionCredit", "paymentStatus"].some(field => this.isModified(field))) return;
  try {
    // Derived values supplied by callers are always replaced before validation.
    const { rawPayable: _raw, ...calculated } = calculateOwnerRentSettlement(this).amounts;
    this.set(calculated);
    for (const entry of history.slice(originalPayments.length)) {
      const { amounts } = calculateOwnerRentSettlement({ ...this.toObject(), actualAmountPaid: vehicleOwnerRupees(entry.totalPaidAfterPaise) });
      entry.payableAtRecording = amounts.payable; entry.balanceAfterPaise = vehicleOwnerPaise(amounts.balance);
      entry.overpaidAfterPaise = vehicleOwnerPaise(amounts.extraPaymentMade); entry.statusAfter = amounts.paymentStatus;
    }
  } catch (error) {
    const field = typeof error.field === "string" && this.constructor.schema.path(error.field) ? error.field : "carRent";
    this.invalidate(field, error.message);
  }
});

function rememberOwnerRentState(doc) {
  doc.$locals.originalOwnerPaid = doc.actualAmountPaid || 0;
  doc.$locals.originalOwnerFinalized = Boolean(doc.finalizedAt);
  doc.$locals.originalOwnerPayments = (doc.ownerPaymentHistory || []).map(entry => JSON.stringify(entry.toObject()));
}
vehicleOwnerSchema.post("init", rememberOwnerRentState);
vehicleOwnerSchema.post("save", rememberOwnerRentState);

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
