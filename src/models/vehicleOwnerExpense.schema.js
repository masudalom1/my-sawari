import mongoose from "mongoose";
import { OWNER_EXPENSE_TYPES } from "../utils/vehicleOwnerExpense.js";

const ref = (model, required = true) => ({ type: mongoose.Schema.Types.ObjectId, ref: model, required });
const paise = () => ({ type: Number, required: true, min: 0, max: 50_000_000, validate: Number.isSafeInteger });
const settlementSnapshot = new mongoose.Schema(Object.fromEntries(["payable", "balance", "newExpenseMade", "expenseReimbursement"].map(field =>
  [field, { type: Number, required: true, ...(field !== "payable" && { min: 0 }) }])), { _id: false, versionKey: false, strict: "throw" });
// Embedded metadata on Expense, not a model or another collection. These
// allocations describe already-reported payments; they never instruct a payout.
export default new mongoose.Schema({
  ownerRecordId: ref("VehicleOwner"), ownerProfileId: ref("VehicleOwner", false), company: ref("User"),
  ownerName: { type: String, required: true }, ownerContactNumber: { type: String, required: true },
  vehicleName: { type: String, required: true }, ownerVersion: { type: Number, required: true, min: 0 },
  // Optional for older records; new writes preserve the original ledger period
  // even if that ledger row is subsequently edited or moved.
  ownerMonth: { type: Number, min: 1, max: 12, validate: Number.isInteger },
  ownerYear: { type: Number, min: 1, max: 9999, validate: Number.isInteger },
  expenseType: { type: String, enum: Object.keys(OWNER_EXPENSE_TYPES), required: true },
  expenseDate: { type: String, required: true }, borneBy: { type: String, enum: ["company", "owner", "mix"], required: true },
  paidBy: { type: String, enum: ["company", "owner", "both"], required: true },
  companySharePaise: paise(), ownerSharePaise: paise(), companyPaidPaise: paise(), ownerPaidPaise: paise(),
  recoverableFromOwnerPaise: paise(), reimbursableToOwnerPaise: paise(),
  hasDowntime: { type: Boolean, required: true }, maintenanceStartDate: String, maintenanceEndDate: String,
  rentDeductible: { type: Boolean, default: undefined },
  maintenanceDays: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  settlementHandling: { type: String, enum: ["MANUAL_REVIEW"], required: true },
  adjustment: { type: new mongoose.Schema({
    status: { type: String, enum: ["PENDING", "APPLIED", "NOT_REQUIRED"], required: true },
    kind: { type: String, enum: ["DEDUCTION", "REIMBURSEMENT"] }, amountPaise: paise(),
    settlementId: ref("VehicleOwner", false), appliedBy: ref("User", false), appliedByName: String, appliedAt: Date,
    before: settlementSnapshot, after: settlementSnapshot,
    period: String,
  }, { _id: false, versionKey: false, strict: "throw" }), required: true },
}, { _id: false, versionKey: false, strict: "throw" });
