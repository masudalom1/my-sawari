import mongoose from "mongoose";
import { OWNER_EXPENSE_TYPES } from "../utils/vehicleOwnerExpense.js";

const ref = (model, required = true) => ({ type: mongoose.Schema.Types.ObjectId, ref: model, required });
const paise = () => ({ type: Number, required: true, min: 0, max: 50_000_000, validate: Number.isSafeInteger });
// New linked snapshots require complete audit/ownership data. Previously saved
// allocations without a source reference remain valid without being backfilled.
const linkedTeam = function () { return this.origin === "TEAM_APPROVAL" && Boolean(this.sourceExpenseId); };
const confirmedTeam = function () { return linkedTeam.call(this) && this.paymentState === "CONFIRMED"; };
const receiptSchema = new mongoose.Schema({ url: { type: String, required: true }, publicId: String,
  fileName: { type: String, maxlength: 255 }, mimeType: String, size: { type: Number, min: 0, max: 10 * 1024 * 1024 } }, { _id: false });
const settlementSnapshot = new mongoose.Schema(Object.fromEntries(["payable", "balance", "newExpenseMade", "expenseReimbursement"].map(field =>
  [field, { type: Number, required: true, ...(field !== "payable" && { min: 0 }) }])), { _id: false, versionKey: false, strict: "throw" });
// Embedded metadata on Expense, not a model or another collection. These
// Manual allocations describe already-reported payments; team allocations also
// retain approved/unpaid obligations. Neither instructs a payout.
export default new mongoose.Schema({
  origin: { type: String, enum: ["TEAM_APPROVAL"], default: undefined },
  accountingVersion: { type: Number, enum: [2], default: undefined },
  // Team and owner views share this Expense document. Optional for existing
  // allocations; new approvals reference their own _id, never a copied cost.
  sourceExpenseId: ref("Expense", false),
  sourceExpenseReference: { type: String, maxlength: 80 },
  sourceCategoryLabel: { type: String, maxlength: 60 }, sourceSubcategoryLabel: { type: String, maxlength: 60 },
  totalPaise: { ...paise(), required: linkedTeam }, partsPaise: { ...paise(), required: linkedTeam }, servicePaise: { ...paise(), required: linkedTeam },
  // Original company funding is retained when an additional service payment
  // is awaiting the existing Record Transfer action. No wallet debit is made.
  prepaidAmountPaise: { ...paise(), required: false }, servicePaymentPaise: { ...paise(), required: false },
  paymentState: { type: String, enum: ["AWAITING_PAYMENT", "CONFIRMED"], default: undefined, required: linkedTeam },
  allocatedBy: ref("User", linkedTeam), allocatedByName: String, allocatedAt: { type: Date, required: linkedTeam },
  paymentConfirmedBy: ref("User", confirmedTeam), paymentConfirmedByName: String, paymentConfirmedAt: { type: Date, required: confirmedTeam },
  receipt: { type: receiptSchema, default: undefined },
  requestReceipt: { type: receiptSchema, default: undefined },
  ownerRecordId: ref("VehicleOwner"), ownerProfileId: ref("VehicleOwner", linkedTeam), company: ref("User"),
  ownerName: { type: String, required: true }, ownerContactNumber: { type: String, required: true },
  vehicleName: { type: String, required: true }, registrationNumber: String, ownerVersion: { type: Number, required: true, min: 0 },
  // Optional for older records; new writes preserve the original ledger period
  // even if that ledger row is subsequently edited or moved.
  ownerMonth: { type: Number, min: 1, max: 12, validate: Number.isInteger },
  ownerYear: { type: Number, min: 1, max: 9999, validate: Number.isInteger },
  expenseType: { type: String, enum: Object.keys(OWNER_EXPENSE_TYPES), required: true },
  expenseDate: { type: String, required: true }, borneBy: { type: String, enum: ["company", "owner", "mix"], required: true },
  paidBy: { type: String, enum: ["company", "owner", "both", "pending"], required: true },
  companySharePaise: paise(), ownerSharePaise: paise(), companyPaidPaise: paise(), ownerPaidPaise: paise(),
  recoverableFromOwnerPaise: paise(), reimbursableToOwnerPaise: paise(),
  hasDowntime: { type: Boolean, required: true }, maintenanceStartDate: String, maintenanceEndDate: String,
  rentDeductible: { type: Boolean, default: undefined },
  maintenanceDays: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  settlementHandling: { type: String, enum: ["MANUAL_REVIEW", "PAYMENT_CONFIRMED"], required: true },
  adjustment: { type: new mongoose.Schema({
    status: { type: String, enum: ["PENDING", "APPLIED", "NOT_REQUIRED"], required: true },
    kind: { type: String, enum: ["DEDUCTION", "REIMBURSEMENT"] }, amountPaise: paise(),
    settlementId: ref("VehicleOwner", false), appliedBy: ref("User", false), appliedByName: String, appliedAt: Date,
    before: settlementSnapshot, after: settlementSnapshot,
    period: String,
    pendingReason: { type: String, enum: ["AWAITING_PAYMENT", "NO_OPEN_UNPAID_SETTLEMENT"] },
  }, { _id: false, versionKey: false, strict: "throw" }), required: true },
}, { _id: false, versionKey: false, strict: "throw" });
