// models/Expense.js
// Daily company expense / payment request
//
// Flow:  requested ──approve──▶ approved ──transfer──▶ transferred
//            └────────reject──▶ rejected
//
// Pay to:  "self"  → reimburse the employee
//          "other" → pay a vendor (petrol pump, garage, car care, servicing center…)
//
// Category:  employee picks a SUB category (e.g. "puncture_repair") → mainCategory is set automatically
//            (fuel | toll | maintenance | compliance | gps | others) – used for totals / graphs
//
// Vehicle:   required for Maintenance (which car the work was done on) – id + number/name snapshot
//
// Source:    "request" → finance pays later (payout details needed)
//            "wallet"  → employee already paid from their company wallet (no payout, amount deducted at once)
//            "cash"    → employee already paid from the customer cash they collected
//                        (no payout, amount deducted at once from user.collectionStats.cash)
//
// Website integration: the supplied Expense, Wallet and WalletTransaction schemas
// are reused as-is (same collections as the mobile backend). Auto-create and
// auto-index stay off: the shared production indexes are owned by the mobile backend.
//
// Payout (where the money goes): UPI QR photo (Cloudinary) | UPI mobile no. | bank details | cash
// Receipt: optional bill / receipt photo (Cloudinary)
//   + holderName is required for every method (finance confirms it before paying)
//   + bank account number is stored ENCRYPTED (AES-256-GCM), only finance can read it

import mongoose from "mongoose";
import { calculateOwnerExpenseObligations } from "../utils/vehicleOwnerExpenseObligations.js";
import { hasTeamOwnerAllocation, ownerExpenseReadMatch, isMaintenanceExpense, teamOwnerSourceDto, validateTeamApprovalAmount } from "../utils/teamMaintenanceAllocation.js";
import crypto from "crypto";
import vehicleOwnerExpenseSchema from "./vehicleOwnerExpense.schema.js";
import { normalizeOwnerExpense } from "../utils/vehicleOwnerExpense.js";
import { vehicleOwnerPaise } from "../utils/vehicleOwnerCalculations.js";

// ─────────────────────────────────────────────────────────────
// CONSTANTS (shared with controller / frontend)
// ─────────────────────────────────────────────────────────────
// Main categories (for graphs / reports)
export const MAIN_CATEGORIES = [
  { key: "fuel", label: "Fuel" },
  { key: "toll", label: "Toll & Fastag" },
  { key: "maintenance", label: "Maintenance" },
  { key: "compliance", label: "Fines & Compliance" },
  { key: "gps", label: "GPS & Device" },
  { key: "office_expense", label: "Office Expense" },
  { key: "others", label: "Others" },
];

// Sub categories (what the employee picks) → main.  SAME keys as the app (Expense.jsx / TeamExpense.jsx)
// Maintenance = small jobs / parts usually under ₹1,000
export const CATEGORY_LIST = [
  // fuel
  { key: "petrol_commercial", label: "Petrol - Commercial", main: "fuel" },
  { key: "cng_commercial", label: "CNG - Commercial", main: "fuel" },
  { key: "petrol_cab_service", label: "Petrol Cab Service", main: "fuel" },
  { key: "def_urea", label: "DEF / Urea", main: "fuel" },
  // toll & fastag
  { key: "fastag", label: "Fastag", main: "toll" },
  { key: "fastag_annual_pass", label: "Fastag Annual Pass", main: "toll" },
  // maintenance
  { key: "puncture_repair", label: "Puncture Repair", main: "maintenance" },
  { key: "tube_fitting", label: "Tube / Tube Fitting", main: "maintenance" },
  { key: "tyre_fitting", label: "Tyre Fitting Charge", main: "maintenance" },
  { key: "wheel_alignment", label: "Wheel Alignment / Balancing", main: "maintenance" },
  { key: "tyre_rotation", label: "Tyre Rotation", main: "maintenance" },
  { key: "brake_oil", label: "Brake Oil (DOT 4)", main: "maintenance" },
  { key: "brake_adjustment", label: "Brake Shoe Clean / Adjust", main: "maintenance" },
  { key: "headlight_bulb", label: "Headlight / Bulb", main: "maintenance" },
  { key: "horn", label: "Horn", main: "maintenance" },
  { key: "fuse_wiring", label: "Fuse / Wiring Repair", main: "maintenance" },
  { key: "spark_plug", label: "Spark Plug", main: "maintenance" },
  { key: "coolant", label: "Coolant", main: "maintenance" },
  { key: "distilled_water", label: "Distilled Water", main: "maintenance" },
  { key: "gear_oil", label: "Gear Oil", main: "maintenance" },
  { key: "filter_change", label: "Oil / Air / AC Filter", main: "maintenance" },
  { key: "fan_belt", label: "Fan Belt", main: "maintenance" },
  { key: "radiator_cap", label: "Radiator Cap / Water Tank", main: "maintenance" },
  { key: "wiper_blade", label: "Wiper Blade", main: "maintenance" },
  { key: "number_plate", label: "Number Plate Fitting", main: "maintenance" },
  { key: "bumper_repair", label: "Bumper Repair / Clip", main: "maintenance" },
  { key: "mirror_repair", label: "Mirror / ORVM Repair", main: "maintenance" },
  { key: "glass_fitting", label: "Glass Fitting", main: "maintenance" },
  { key: "door_lock_handle", label: "Door Lock / Handle", main: "maintenance" },
  { key: "seat_repair", label: "Seat Repair / Welding", main: "maintenance" },
  { key: "computer_scanning", label: "Computer Scanning", main: "maintenance" },
  { key: "jump_start", label: "Jump Start", main: "maintenance" },
  { key: "mechanic_charge", label: "Mechanic / Making Charge", main: "maintenance" },
  { key: "tools", label: "Tools (Jack, Spanner…)", main: "maintenance" },
  { key: "mobile_stand", label: "Mobile Stand", main: "maintenance" },
  // fines & compliance
  { key: "fine", label: "Fine / Challan", main: "compliance" },
  { key: "pollution", label: "Pollution (PUC)", main: "compliance" },
  // gps & device
  { key: "gps_sim_recharge", label: "GPS Sim Recharge", main: "gps" },
  { key: "gps_fitting", label: "GPS Fitting", main: "gps" },
  // office expense (no vehicle required)
  { key: "office_light", label: "Light / Electricity", main: "office_expense" },
  { key: "office_water", label: "Drinking Water", main: "office_expense" },
  { key: "office_tea_snacks", label: "Tea / Snacks", main: "office_expense" },
  { key: "office_stationery", label: "Stationery / Print", main: "office_expense" },
  { key: "office_wifi", label: "Wi-Fi / Internet", main: "office_expense" },
  { key: "office_cleaning", label: "Office Cleaning / Supplies", main: "office_expense" },
  { key: "office_other", label: "Other (Office)", main: "office_expense" },
  // others
  { key: "miscellaneous", label: "Miscellaneous", main: "others" },
  { key: "other", label: "Other", main: "others" }, // needs subCategory text
];

export const DETAILS_REQUIRED_CATEGORIES = new Set(["other", "office_other"]);
const VEHICLE_ALLOWED_MAINS = new Set(["maintenance", "fuel", "toll", "compliance", "gps"]);
const VEHICLE_PICKUP_KEYS = new Set(["petrol", "toll", "parking"]);

export const itemAllowsVehicle = (category, mainCategory) => {
  const main = mainCategory || mainOf(category);
  if (VEHICLE_ALLOWED_MAINS.has(main)) return true;
  if (main === "pickup/drop") return VEHICLE_PICKUP_KEYS.has(String(category || ""));
  return false;
};

const CATEGORY_LABEL_BY_KEY = Object.fromEntries(CATEGORY_LIST.map((c) => [c.key, c.label]));
const MAIN_LABEL_BY_KEY = Object.fromEntries(MAIN_CATEGORIES.map((m) => [m.key, m.label]));
export const CATEGORIES = CATEGORY_LIST.map((c) => c.key); // valid sub keys
export const MAIN_CATEGORY_KEYS = MAIN_CATEGORIES.map((m) => m.key);
export const CATEGORY_TO_MAIN = Object.fromEntries(CATEGORY_LIST.map((c) => [c.key, c.main]));
/** main key of a sub key (old / unknown keys → "others") */
export const mainOf = (category) => CATEGORY_TO_MAIN[category] ?? "others";

// "Permission taken from" quick options (anyone else = typed name in the app)
export const PERMISSION_GIVERS = ["Ashadul Hussain", "Sazzat"];

export const PAY_TO = ["self", "other"];

export const PAYEE_TYPES = [
  "petrol_pump",
  "cng_station",
  "garage",
  "car_care",
  "service_center",
  "tyre_shop",
  "spare_parts",
  "rapido",
  "other_driving",
  "office_utility",
  "person",
  "other",
];

export const PAYOUT_METHODS = ["upi_qr", "upi_number", "bank", "cash"]; // what the employee asked for
export const TRANSFER_METHODS = ["upi", "bank", "cash"]; // what finance actually used
export const STATUSES = ["requested", "approved", "rejected", "transferred"];
export const EXPENSE_SOURCES = ["request", "wallet", "cash"]; // wallet / cash: approve → "transferred" (settled)
// already paid by the employee (no payout details, money taken at once)
export const PREPAID_SOURCES = ["wallet", "cash"];
export const WALLET_TX_TYPES = ["topup", "deduct", "expense", "refund"]; // topup/refund = money in · deduct/expense = money out
export const WALLET_METHODS = ["upi", "bank", "cash"];

// ─────────────────────────────────────────────────────────────
// ENCRYPTION (bank account number)
// Set EXPENSE_ENC_KEY in .env (any long random string). Never change it after going live.
// ─────────────────────────────────────────────────────────────
if (!process.env.EXPENSE_ENC_KEY && process.env.NODE_ENV === "production") {
  // eslint-disable-next-line no-console
  console.warn("⚠️  EXPENSE_ENC_KEY is not set – bank account numbers are not safely encrypted!");
}
const configuredExpenseKey = process.env.EXPENSE_ENC_KEY;
export const expenseEncryptionAvailable = () => Boolean(configuredExpenseKey && configuredExpenseKey !== "dev-only-expense-key-change-me" && process.env.EXPENSE_ENC_KEY === configuredExpenseKey);
const ENC_KEY = crypto
  .createHash("sha256")
  .update(process.env.EXPENSE_ENC_KEY || "dev-only-expense-key-change-me")
  .digest();

function encrypt(plain) {
  // Website guard: never store an account number under the development key in
  // production (mobile finance could not decrypt it). The key itself is not
  // changed or rotated here; set EXPENSE_ENC_KEY to the mobile backend's value.
  if (!process.env.EXPENSE_ENC_KEY && process.env.NODE_ENV === "production") {
    throw new Error("EXPENSE_ENC_KEY is not configured");
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", ENC_KEY, iv);
  const enc = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, enc].map((b) => b.toString("base64")).join(".");
}

function decrypt(payload) {
  if (!payload) return null;
  try {
    const [iv, tag, enc] = payload.split(".").map((p) => Buffer.from(p, "base64"));
    const decipher = crypto.createDecipheriv("aes-256-gcm", ENC_KEY, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────
// REF NO. COUNTER  → EXP-00001, EXP-00002 …
// ─────────────────────────────────────────────────────────────
const counterSchema = new mongoose.Schema({ _id: String, seq: { type: Number, default: 0 } }, { versionKey: false, autoCreate: false, autoIndex: false });
const ExpenseCounter = mongoose.models.ExpenseCounter || mongoose.model("ExpenseCounter", counterSchema);

// ─────────────────────────────────────────────────────────────
// SUB SCHEMAS
// ─────────────────────────────────────────────────────────────
const personSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    name: { type: String, trim: true, maxlength: 60 },
  },
  { _id: false },
);

const payeeSchema = new mongoose.Schema(
  {
    type: { type: String, enum: PAYEE_TYPES, required: true },
    name: { type: String, trim: true, required: true, maxlength: 80 },
  },
  { _id: false },
);

const payoutSchema = new mongoose.Schema(
  {
    method: { type: String, enum: PAYOUT_METHODS, required: true },
    holderName: { type: String, trim: true, required: true, maxlength: 80 }, // required for every method
    qrUrl: { type: String }, // upi_qr – Cloudinary secure URL
    qrPublicId: { type: String }, // upi_qr – Cloudinary public_id (to delete / replace)
    mobile: { type: String, match: /^[6-9]\d{9}$/ }, // upi_number
    accountNumberEnc: { type: String, select: false }, // bank – encrypted
    accountLast4: { type: String }, // bank – for masked display
    ifsc: { type: String, uppercase: true, match: /^[A-Z]{4}0[A-Z0-9]{6}$/ }, // bank
    bankName: { type: String, trim: true, maxlength: 80 }, // bank (optional)
  },
  { _id: false },
);

// snapshot so lists / reports still show the car even if it is renamed or deleted later
const vehicleRefSchema = new mongoose.Schema(
  {
    id: { type: mongoose.Schema.Types.ObjectId, ref: "Vehicle", required: true },
    number: { type: String, trim: true, uppercase: true, maxlength: 20 },
    name: { type: String, trim: true, maxlength: 80 },
  },
  { _id: false },
);

const receiptSchema = new mongoose.Schema(
  {
    url: { type: String, trim: true }, // Cloudinary secure URL
    publicId: { type: String, trim: true }, // Cloudinary public_id (to delete / replace)
    fileName: { type: String, maxlength: 255 }, mimeType: String, size: { type: Number, min: 0, max: 10 * 1024 * 1024 },
  },
  { _id: false },
);

// ─────────────────────────────────────────────────────────────
// EXPENSE
// ─────────────────────────────────────────────────────────────
const expenseSchema = new mongoose.Schema(
  {
    recordType: { type: String, enum: ["payment_request", "vehicle_owner"], default: undefined },
    ownerExpense: { type: vehicleOwnerExpenseSchema, default: undefined },
    refNo: { type: String, unique: true, index: true },
    clientRequestId: { type: String, trim: true }, // idempotency – stops double submit

    requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    requestedByName: { type: String, trim: true }, // snapshot for lists / reports
    // Owner cost creator remains requestedBy; this actor changes only when an
    // authorized manual adjustment is applied. Legacy requests are unaffected.
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: undefined },

    category: { type: String, required: true, index: true }, // predefined or reusable custom sub category key
    categoryLabel: { type: String, trim: true, maxlength: 60 },
    mainCategory: { type: String, index: true }, // predefined or custom main category key
    mainCategoryLabel: { type: String, trim: true, maxlength: 60 },
    subCategory: {
      type: String,
      trim: true,
      maxlength: 40,
      required: [
        function () {
          return this.recordType !== "vehicle_owner" && DETAILS_REQUIRED_CATEGORIES.has(this.category);
        },
        "Sub category is required when category is Other",
      ],
    },
    vehicle: { type: vehicleRefSchema, default: undefined }, // Maintenance → required (see pre validate)
    // when the money was actually spent (employee picks it, default = time of request)
    expenseAt: { type: Date, index: true },
    amount: { type: Number, required: true, min: [1, "Amount must be at least ₹1"], max: [500000, "Amount too high"] },
    note: { type: String, trim: true, required: true, maxlength: 200 },
    permissionFrom: { type: personSchema, required: function () { return this.recordType !== "vehicle_owner"; } },
    permissionFromCustom: { type: Boolean, default: false }, // true = typed name ("Other"), not from the list

    payTo: { type: String, enum: PAY_TO, required: function () { return this.recordType !== "vehicle_owner"; }, index: true },
    payee: {
      type: payeeSchema,
      required: [
        function () {
          return this.payTo === "other";
        },
        "Payee is required when paying someone else",
      ],
    },
    source: { type: String, enum: EXPENSE_SOURCES, default: "request", index: true },
    walletTx: { type: mongoose.Schema.Types.ObjectId, ref: "WalletTransaction" }, // the wallet debit (source = wallet)
    payout: {
      type: payoutSchema,
      required: [
        function () {
          return this.recordType !== "vehicle_owner" && !PREPAID_SOURCES.includes(this.source);
        },
        "Payment details are required",
      ],
    },
    receipt: { type: receiptSchema, default: undefined }, // optional bill / receipt photo

    status: { type: String, enum: [...STATUSES, "recorded"], default: "requested", index: true },

    // approve
    approvedAmount: { type: Number, min: 0 },
    approveNote: { type: String, trim: true, maxlength: 200 },
    approvedBy: personSchema,
    approvedAt: Date,

    // reject
    rejectReason: { type: String, trim: true, maxlength: 200 },
    rejectedBy: personSchema,
    rejectedAt: Date,

    // transfer
    transferredAmount: { type: Number, min: 0 },
    // "wallet" = settled from wallet · "collected_cash" = settled from the employee's collected cash
    transferMethod: { type: String, enum: [...TRANSFER_METHODS, "wallet", "collected_cash"] },
    transferRef: { type: String, trim: true, maxlength: 60 },
    transferNote: { type: String, trim: true, maxlength: 200 },
    transferredBy: personSchema,
    transferredAt: Date,
  },
  { timestamps: true, autoCreate: false, autoIndex: false }, // createdAt = requestedAt; existing shared indexes are preserved.
);

// Lists are filtered by date + status + payTo
expenseSchema.index({ createdAt: -1 });
expenseSchema.index({ requestedBy: 1, createdAt: -1 });
expenseSchema.index({ status: 1, createdAt: -1 });
expenseSchema.index({ mainCategory: 1, createdAt: -1 }); // graphs
expenseSchema.index({ "vehicle.id": 1, createdAt: -1 }); // spend per vehicle
expenseSchema.index(
  { requestedBy: 1, clientRequestId: 1 },
  { unique: true, partialFilterExpression: { clientRequestId: { $type: "string" } } },
);
// Additive, opt-in uniqueness: legacy/manual/company records have no source
// reference. autoIndex remains off; declaring this never changes a live DB.
expenseSchema.index(
  { "ownerExpense.sourceExpenseId": 1 },
  { name: "owner_expense_team_source_unique", unique: true,
    partialFilterExpression: { "ownerExpense.sourceExpenseId": { $type: "objectId" } } },
);

// Payout fields must match the chosen method
expenseSchema.pre("validate", function () {
  if (this.$locals.teamRequestedAmount !== undefined && this.amount !== this.$locals.teamRequestedAmount) {
    this.invalidate("amount", "The original requested amount cannot be changed"); return;
  }
  const sourceId = this.ownerExpense?.sourceExpenseId;
  if (sourceId && (!hasTeamOwnerAllocation(this) || this.recordType === "vehicle_owner" || String(sourceId) !== String(this._id))
    || this.$locals.teamOwnerSourceId && String(sourceId) !== this.$locals.teamOwnerSourceId
    || this.isNew && hasTeamOwnerAllocation(this) && !sourceId) {
    this.invalidate("ownerExpense.sourceExpenseId", "A Team owner allocation must retain its original expense ID"); return;
  }
  if (this.$locals.teamExpenseReference && this.refNo !== this.$locals.teamExpenseReference
    || this.$locals.teamSourceReference && this.ownerExpense?.sourceExpenseReference !== this.$locals.teamSourceReference
    || hasTeamOwnerAllocation(this) && this.ownerExpense.sourceExpenseReference && this.ownerExpense.sourceExpenseReference !== this.refNo) {
    this.invalidate("refNo", "The original Team Expense reference cannot be changed"); return;
  }
  if (this.$locals.ownerExpenseRecord && !this.isNew) {
    if (!this.isModified()) return;
    if (this.$locals.ownerAdjustmentStatus !== "PENDING" || !this.$locals.applyOwnerAdjustment
      || this.directModifiedPaths().some(path => !["ownerExpense.adjustment", "updatedBy", "updatedAt"].includes(path))) {
      this.invalidate("ownerExpense", "Recorded owner expenses cannot be overwritten"); return;
    }
    const adjustment = this.ownerExpense.adjustment;
    if (adjustment.status !== "APPLIED" || !adjustment.settlementId || !adjustment.appliedBy || !adjustment.appliedAt
      || String(this.updatedBy) !== String(adjustment.appliedBy)) this.invalidate("ownerExpense.adjustment", "An applied adjustment requires its settlement, actor and time");
    return;
  }
  if (this.recordType === "vehicle_owner") {
    if (!this.ownerExpense || !this.vehicle?.id) { this.invalidate("ownerExpense", "Vehicle and owner expense details are required"); return; }
    const value = this.ownerExpense;
    try {
      const validated = normalizeOwnerExpense({ vehicleId: String(this.vehicle.id), ownerVersion: value.ownerVersion,
        clientRequestId: this.clientRequestId, expenseType: value.expenseType, expenseDate: value.expenseDate, amount: this.amount,
        borneBy: value.borneBy, paidBy: value.paidBy, hasDowntime: value.hasDowntime, rentDeductible: value.rentDeductible, remarks: this.note,
        ...(value.borneBy === "mix" && { companyShare: value.companySharePaise / 100, ownerShare: value.ownerSharePaise / 100 }),
        ...(value.paidBy === "both" && { companyPaid: value.companyPaidPaise / 100, ownerPaid: value.ownerPaidPaise / 100 }),
        ...(value.hasDowntime && { maintenanceStartDate: value.maintenanceStartDate, maintenanceEndDate: value.maintenanceEndDate }) });
      for (const key of ["companySharePaise", "ownerSharePaise", "companyPaidPaise", "ownerPaidPaise", "recoverableFromOwnerPaise", "reimbursableToOwnerPaise", "maintenanceDays"]) value[key] = validated[key];
      value.settlementHandling = "MANUAL_REVIEW";
      if (this.isNew) value.rentDeductible = validated.rentDeductible;
      const adjustmentAmount = validated.recoverableFromOwnerPaise || validated.reimbursableToOwnerPaise;
      value.adjustment = { status: adjustmentAmount ? "PENDING" : "NOT_REQUIRED", amountPaise: adjustmentAmount,
        ...(adjustmentAmount && { kind: validated.recoverableFromOwnerPaise ? "DEDUCTION" : "REIMBURSEMENT" }) };
      this.status = "recorded";
      if (this.isNew) this.updatedBy = this.requestedBy;
      this.source = undefined; this.payTo = undefined; this.payee = undefined; this.payout = undefined; this.permissionFrom = undefined;
      this.expenseAt = new Date(`${value.expenseDate}T00:00:00.000+05:30`);
    } catch (error) { this.invalidate(error.field || "ownerExpense", error.message); }
    if (!this.isNew && this.isModified()) this.invalidate("ownerExpense", "Recorded owner expenses cannot be overwritten");
    return;
  }
  if (hasTeamOwnerAllocation(this)) {
    // Historical component allocations keep their recorded values. Apply the
    // additional-service rule when the linked approval is first recorded.
    if (this.isNew || this.$locals.teamRequestedAmount === undefined) {
      try { validateTeamApprovalAmount(this, this.approvedAmount, this.ownerExpense, mainOf(this.category)); }
      catch (error) { this.invalidate("approvedAmount", error.message); return; }
    }
    const value = this.ownerExpense, paid = value.paymentState === "CONFIRMED", prepaidService = value.prepaidAmountPaise > 0;
    let obligations;
    try { obligations = calculateOwnerExpenseObligations({ totalPaise: value.totalPaise, companySharePaise: value.companySharePaise,
      ownerSharePaise: value.ownerSharePaise, companyPaidPaise: value.companyPaidPaise, ownerPaidPaise: value.ownerPaidPaise }); }
    catch (error) { this.invalidate("ownerExpense", error.message); return; }
    if (!this.$locals.teamOwnerAllocationWrite && (this.isNew || this.isModified("ownerExpense"))) this.invalidate("ownerExpense", "Team allocations require the maintenance approval workflow");
    if (!isMaintenanceExpense(this, mainOf(this.category)) || !this.vehicle?.id || !["approved", "transferred"].includes(this.status)
      || !Number.isSafeInteger(value.totalPaise) || Math.round(this.approvedAmount * 100) !== (value.accountingVersion === 2 ? value.partsPaise : value.totalPaise)
      || value.accountingVersion === 2 && value.partsPaise !== Math.round(this.amount * 100)
      || value.partsPaise + value.servicePaise !== value.totalPaise || value.ownerSharePaise + value.companySharePaise !== value.totalPaise
      || !["owner", "mix"].includes(value.borneBy) || value.borneBy === "owner" && value.ownerSharePaise !== value.totalPaise
      || value.ownerPaidPaise !== 0 || value.companyPaidPaise !== (value.accountingVersion === 2 ? this.status === "transferred" || PREPAID_SOURCES.includes(this.source) ? value.partsPaise : 0 : paid ? value.totalPaise : prepaidService ? value.prepaidAmountPaise : 0)
      || value.paidBy !== (value.companyPaidPaise ? "company" : "pending")
      || value.recoverableFromOwnerPaise !== obligations.recoverableFromOwnerPaise || value.reimbursableToOwnerPaise !== obligations.reimbursableToOwnerPaise
      || (value.accountingVersion === 2 ? paid !== (value.companyPaidPaise === value.totalPaise) || this.status === "transferred" && Math.round(this.transferredAmount * 100) !== value.partsPaise : paid !== (this.status === "transferred") || paid && Math.round(this.transferredAmount * 100) !== value.totalPaise)
      || value.hasDowntime || value.rentDeductible || value.maintenanceDays !== 0
      || value.settlementHandling !== "PAYMENT_CONFIRMED") this.invalidate("ownerExpense", "Invalid approved maintenance allocation or payment state");
    if (prepaidService && (!PREPAID_SOURCES.includes(this.source) || value.prepaidAmountPaise !== vehicleOwnerPaise(this.amount)
      || value.prepaidAmountPaise !== value.partsPaise || !(value.servicePaise > 0) || value.servicePaymentPaise !== (paid ? value.servicePaise : 0))) {
      this.invalidate("ownerExpense", "Additional service payment must preserve the original funding and confirm only the remaining charge");
    }
    const adjustment = value.adjustment, amount = obligations.recoverableFromOwnerPaise;
    if (!adjustment || adjustment.amountPaise !== amount
      || (amount ? !["PENDING", "APPLIED"].includes(adjustment.status) : adjustment.status !== (!paid && value.ownerSharePaise ? "PENDING" : "NOT_REQUIRED"))
      || (amount || !paid && value.ownerSharePaise) && adjustment.kind !== "DEDUCTION"
      || adjustment.status === "APPLIED" && (!adjustment.settlementId || !adjustment.appliedBy || !adjustment.appliedAt || !adjustment.before || !adjustment.after)) {
      this.invalidate("ownerExpense.adjustment", "The rent adjustment must match confirmed payments and retain its application audit");
    }
  } else if (this.ownerExpense || this.status === "recorded") this.invalidate("recordType", "Owner allocations require an owner expense record");
  if (PREPAID_SOURCES.includes(this.source)) {
    this.payTo = "other"; // wallet / collected cash always went to a shop / person
    this.payout = undefined;
  }
  const p = this.payout;
  if (p) {
    if (p.method === "upi_qr" && !p.qrUrl) this.invalidate("payout.qrUrl", "QR photo is required for UPI QR");
    if (p.method === "upi_number" && !p.mobile) this.invalidate("payout.mobile", "Mobile number is required");
    if (p.method === "bank") {
      if (!p.accountLast4) this.invalidate("payout.accountNumber", "Account number is required");
      if (!p.ifsc) this.invalidate("payout.ifsc", "IFSC is required");
    }
  }
  if (this.payTo === "self") this.payee = undefined;
  if (!DETAILS_REQUIRED_CATEGORIES.has(this.category)) this.subCategory = undefined;
  if (CATEGORY_TO_MAIN[this.category]) this.mainCategory = mainOf(this.category);
  else if (this.category && !this.mainCategory) this.invalidate("mainCategory", "Main category is required for a custom category");
  // vehicle required for Maintenance, allowed for other vehicle categories when provided
  if (!itemAllowsVehicle(this.category, this.mainCategory)) this.vehicle = undefined;
  else if (this.isNew && this.mainCategory === "maintenance" && !this.vehicle?.id) this.invalidate("vehicleId", "Select the vehicle");
  if (!this.expenseAt) this.expenseAt = this.createdAt ?? new Date();
});

// Existing employee requests, approvals, wallet operations and their reports
// retain their original population. Owner cost records are explicitly queried
// by the owner API, and cannot accidentally be approved/transferred a second time.
expenseSchema.pre(["find", "findOne", "countDocuments", "distinct", "findOneAndUpdate", "updateOne", "updateMany", "deleteOne", "deleteMany", "findOneAndDelete", "replaceOne", "findOneAndReplace"], async function () {
  const write = ["findOneAndUpdate", "updateOne", "updateMany", "deleteOne", "deleteMany", "findOneAndDelete", "replaceOne", "findOneAndReplace"].includes(this.op);
  if (this.getFilter().recordType === "vehicle_owner") {
    if (write) throw new Error("Recorded owner expenses cannot be overwritten or deleted");
    this.setQuery(ownerExpenseReadMatch(this.getFilter()));
  } else this.where({ recordType: { $ne: "vehicle_owner" } });
  if (write && Object.keys(this.getUpdate()?.$set || {}).some(key => key === "ownerExpense" || key.startsWith("ownerExpense.")) && !this.getOptions().teamOwnerAllocationWrite) throw new Error("Owner allocations require the approval workflow");
  if (write && Object.values(this.getUpdate() || {}).some(fields => fields && typeof fields === "object"
    && ["ownerExpense.sourceExpenseId", "ownerExpense.sourceExpenseReference"].some(path => Object.hasOwn(fields, path) || Object.values(fields).includes(path)))) {
    throw new Error("The Team expense source is assigned only with its approval allocation");
  }
  const changesReference = Object.values(this.getUpdate() || {}).some(fields => fields && typeof fields === "object"
    && (Object.hasOwn(fields, "refNo") || Object.values(fields).includes("refNo")));
  const changesAmount = Array.isArray(this.getUpdate()) || Object.hasOwn(this.getUpdate() || {}, "amount") || Object.values(this.getUpdate() || {}).some(fields => fields && typeof fields === "object"
    && (Object.hasOwn(fields, "amount") || Object.values(fields).includes("amount")));
  if (write && changesAmount && await this.model.exists({ ...this.getFilter(), "ownerExpense.origin": "TEAM_APPROVAL" }).session(this.getOptions().session || null)) {
    throw new Error("The original requested amount cannot be changed");
  }
  if (write && (changesReference || ["deleteOne", "deleteMany", "findOneAndDelete", "replaceOne", "findOneAndReplace"].includes(this.op))) {
    const linked = await this.model.findOne({ ...this.getFilter(), "ownerExpense.origin": "TEAM_APPROVAL" })
      .select("_id").session(this.getOptions().session || null).lean();
    if (linked) throw new Error("The original Team Expense reference and linked record cannot be changed or deleted");
  }
  const allocation = this.getUpdate()?.$set?.ownerExpense;
  if (write && allocation?.origin === "TEAM_APPROVAL" && (!mongoose.isObjectIdOrHexString(this.getFilter()._id)
    || !mongoose.isObjectIdOrHexString(allocation.sourceExpenseId) || String(allocation.sourceExpenseId) !== String(this.getFilter()._id))) {
    throw new Error("A Team owner allocation must reference the original expense ID");
  }
  if (write && allocation?.origin === "TEAM_APPROVAL") {
    const original = await this.model.findOne(this.getFilter()).select("amount category mainCategory ownerExpense.origin")
      .session(this.getOptions().session || null).lean();
    if (original && !hasTeamOwnerAllocation(original)) validateTeamApprovalAmount(original, this.getUpdate().$set.approvedAmount, allocation, mainOf(original.category));
  }
  delete this.getOptions().teamOwnerAllocationWrite;
});
expenseSchema.pre("aggregate", function () {
  if (this.pipeline()[0]?.$match?.recordType === "vehicle_owner") this.pipeline()[0].$match = ownerExpenseReadMatch(this.pipeline()[0].$match);
  else this.pipeline().unshift({ $match: { recordType: { $ne: "vehicle_owner" } } });
});
function rememberOwnerExpense(doc) {
  doc.$locals.ownerExpenseRecord = doc.recordType === "vehicle_owner";
  doc.$locals.ownerAdjustmentStatus = doc.ownerExpense?.adjustment?.status;
  doc.$locals.teamOwnerSourceId = doc.ownerExpense?.sourceExpenseId && String(doc.ownerExpense.sourceExpenseId);
  doc.$locals.teamExpenseReference = hasTeamOwnerAllocation(doc) && doc.refNo;
  doc.$locals.teamSourceReference = doc.ownerExpense?.sourceExpenseReference;
  doc.$locals.teamRequestedAmount = hasTeamOwnerAllocation(doc) ? doc.amount : undefined;
}
expenseSchema.post("init", rememberOwnerExpense);
expenseSchema.post("save", rememberOwnerExpense);
expenseSchema.pre("deleteOne", { document: true, query: false }, function () {
  if (this.$locals.ownerExpenseRecord || this.recordType === "vehicle_owner" || hasTeamOwnerAllocation(this)) throw new Error("Recorded owner expenses cannot be deleted");
});

// Auto ref no.
expenseSchema.pre("save", async function (options) {
  if ((this.$locals.ownerExpenseRecord || this.recordType === "vehicle_owner" || hasTeamOwnerAllocation(this)) && options?.validateBeforeSave === false) throw new Error("Owner expenses require backend validation");
  if (this.refNo) return;
  const c = await ExpenseCounter.findOneAndUpdate(
    { _id: "expense" },
    { $inc: { seq: 1 } },
    { new: true, upsert: true, session: this.$session() },
  );
  this.refNo = `EXP-${String(c.seq).padStart(5, "0")}`;
});

/** Store a bank account number (encrypted) */
expenseSchema.methods.setAccountNumber = function (accountNumber) {
  const clean = String(accountNumber || "").replace(/\D/g, "");
  this.payout.accountNumberEnc = encrypt(clean);
  this.payout.accountLast4 = clean.slice(-4);
};

/**
 * Shape sent to the app (same field names as the React Native screens)
 * revealAccount = true only for finance (full bank account number)
 */
expenseSchema.methods.toClient = function ({ revealAccount = false } = {}) {
  const e = this.toObject({ virtuals: false });
  const p = e.payout || {};
  const categoryKey = CATEGORY_TO_MAIN[e.category] ? e.category : e.categoryLabel ?? e.category;
  const storedMainCategory = e.mainCategory ?? mainOf(e.category);
  const mainCategoryKey = MAIN_LABEL_BY_KEY[storedMainCategory]
    ? storedMainCategory
    : e.mainCategoryLabel ?? storedMainCategory;
  const payout = {
    method: p.method,
    holderName: p.holderName,
    qrUri: p.qrUrl || null,
    mobile: p.mobile,
    accountNumber:
      p.method === "bank"
        ? revealAccount && p.accountNumberEnc
          ? decrypt(p.accountNumberEnc)
          : p.accountLast4
            ? `••••${p.accountLast4}`
            : undefined
        : undefined,
    ifsc: p.ifsc,
    bankName: p.bankName,
  };
  Object.keys(payout).forEach((k) => payout[k] === undefined && delete payout[k]);

  return {
    id: e._id,
    refNo: e.refNo,
    memberId: e.requestedBy,
    memberName: e.requestedByName,
    category: categoryKey,
    categoryLabel: e.categoryLabel ?? CATEGORY_LABEL_BY_KEY[e.category] ?? e.category,
    mainCategory: mainCategoryKey,
    mainCategoryLabel: e.mainCategoryLabel ?? MAIN_LABEL_BY_KEY[storedMainCategory] ?? storedMainCategory,
    subCategory: e.subCategory,
    vehicle: e.vehicle?.id ? { id: e.vehicle.id, number: e.vehicle.number, name: e.vehicle.name } : null,
    amount: e.amount,
    expenseAt: e.expenseAt ?? e.createdAt, // old records → request time
    note: e.note,
    permissionFrom: e.permissionFrom?.name,
    permissionFromCustom: !!e.permissionFromCustom,
    payTo: e.payTo,
    payee: e.payee,
    payout: p.method ? payout : null, // null for wallet / collected-cash spending (already paid)
    receipt: e.receipt?.url ? { url: e.receipt.url } : null,
    ...(hasTeamOwnerAllocation(e) && { maintenanceAllocation: {
      ...teamOwnerSourceDto(e),
      ...(e.ownerExpense.accountingVersion === 2 && { accountingVersion: 2, hasOwnerReceipt: Boolean(e.ownerExpense.receipt?.url || e.ownerExpense.requestReceipt?.url) }),
      borneBy: e.ownerExpense.borneBy, expenseAmount: e.ownerExpense.partsPaise / 100, serviceAmount: e.ownerExpense.servicePaise / 100,
      ownerShare: e.ownerExpense.ownerSharePaise / 100, companyShare: e.ownerExpense.companySharePaise / 100,
      paymentState: e.ownerExpense.paymentState, ownerName: e.ownerExpense.ownerName,
      companyPaid: e.ownerExpense.companyPaidPaise / 100,
      ...(e.ownerExpense.prepaidAmountPaise > 0 && { prepaidAmount: e.ownerExpense.prepaidAmountPaise / 100,
        pendingServiceAmount: e.ownerExpense.paymentState === "CONFIRMED" ? 0 : e.ownerExpense.servicePaise / 100,
        servicePaymentAmount: (e.ownerExpense.servicePaymentPaise || 0) / 100 }),
      ownerRecordId: String(e.ownerExpense.ownerRecordId), ownerProfileId: String(e.ownerExpense.ownerProfileId || e.ownerExpense.ownerRecordId), ownerContactNumber: e.ownerExpense.ownerContactNumber,
      adjustmentStatus: e.ownerExpense.adjustment.status, settlementId: e.ownerExpense.adjustment.settlementId,
    } }),
    source: e.source ?? "request",
    status: e.status,
    requestedAt: e.createdAt,

    approvedAmount: e.approvedAmount,
    approveNote: e.approveNote,
    approvedBy: e.approvedBy?.name,
    approvedAt: e.approvedAt,

    rejectReason: e.rejectReason,
    rejectedBy: e.rejectedBy?.name,
    rejectedAt: e.rejectedAt,

    transferredAmount: e.transferredAmount,
    transferMethod: e.transferMethod,
    transferRef: e.transferRef,
    transferNote: e.transferNote,
    transferredBy: e.transferredBy?.name,
    transferredAt: e.transferredAt,
  };
};

const Expense = mongoose.models.Expense || mongoose.model("Expense", expenseSchema);

export default Expense;
// ═════════════════════════════════════════════════════════════
// WALLET  – company money given to staff in advance
//   balance never goes below 0 (debits use an atomic { balance: { $gte: amount } } check)
//   lifetime totals: credited (topup) · spent (expense) · refunded (refund) · deducted (taken back)
// ═════════════════════════════════════════════════════════════
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const walletSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    userName: { type: String, trim: true },
    balance: { type: Number, default: 0, min: [0, "Wallet balance can't be negative"] },
    credited: { type: Number, default: 0 },
    spent: { type: Number, default: 0 },
    refunded: { type: Number, default: 0 },
    deducted: { type: Number, default: 0 },
    lastTopUp: { amount: Number, at: Date, by: String },
    lastTxAt: Date,
  },
  { timestamps: true, autoCreate: false, autoIndex: false },
);

walletSchema.methods.toClient = function () {
  return {
    userId: this.user,
    userName: this.userName,
    balance: round2(this.balance),
    credited: round2(this.credited),
    spent: round2(this.spent - this.refunded), // net spent (refunds of rejected / cut expenses removed)
    refunded: round2(this.refunded),
    deducted: round2(this.deducted),
    lastTopUp: this.lastTopUp?.at ? this.lastTopUp : null,
    lastTxAt: this.lastTxAt ?? null,
  };
};

export const Wallet = mongoose.models.Wallet || mongoose.model("Wallet", walletSchema);

const walletTxSchema = new mongoose.Schema(
  {
    refNo: { type: String, unique: true, sparse: true }, // WAL-00001
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    userName: { type: String, trim: true },
    type: { type: String, enum: WALLET_TX_TYPES, required: true, index: true },
    amount: { type: Number, required: true, min: [0.01, "Amount must be more than 0"] },
    balanceAfter: { type: Number }, // set right after the balance update
    method: { type: String, enum: WALLET_METHODS }, // topup / deduct
    ref: { type: String, trim: true, maxlength: 60 }, // UPI / UTR
    note: { type: String, trim: true, maxlength: 200 },
    expense: {
      id: { type: mongoose.Schema.Types.ObjectId, ref: "Expense" },
      refNo: String,
      payeeName: String,
    },
    by: personSchema, // who did it (finance for topup / deduct, employee for expense)
    clientRequestId: { type: String, trim: true }, // idempotency for topup / deduct
  },
  { timestamps: true, autoCreate: false, autoIndex: false },
);
walletTxSchema.index({ user: 1, createdAt: -1 });
walletTxSchema.index({ createdAt: -1, type: 1 });
walletTxSchema.index(
  { user: 1, clientRequestId: 1 },
  { unique: true, partialFilterExpression: { clientRequestId: { $type: "string" } } },
);
// one debit / one refund per expense – a retry can never take or give the money twice
walletTxSchema.index(
  { "expense.id": 1, type: 1 },
  { unique: true, partialFilterExpression: { "expense.id": { $exists: true } } },
);

walletTxSchema.pre("save", async function () {
  if (this.refNo) return;
  const c = await ExpenseCounter.findOneAndUpdate({ _id: "wallet" }, { $inc: { seq: 1 } }, { new: true, upsert: true, session: this.$session() });
  this.refNo = `WAL-${String(c.seq).padStart(5, "0")}`;
});

walletTxSchema.methods.toClient = function () {
  return {
    id: this._id,
    refNo: this.refNo,
    userId: this.user,
    userName: this.userName,
    type: this.type,
    amount: round2(this.amount),
    balanceAfter: this.balanceAfter != null ? round2(this.balanceAfter) : null,
    method: this.method,
    ref: this.ref,
    note: this.note,
    expense: this.expense?.id ? { id: this.expense.id, refNo: this.expense.refNo, payeeName: this.expense.payeeName } : null,
    by: this.by?.name,
    at: this.createdAt,
  };
};

export const WalletTransaction =
  mongoose.models.WalletTransaction || mongoose.model("WalletTransaction", walletTxSchema);
