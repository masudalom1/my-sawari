import mongoose from "mongoose";
import { MAX_VEHICLE_OWNER_PAISE, VEHICLE_OWNER_PAYMENT_STATUSES } from "../utils/vehicleOwnerCalculations.js";
import { OWNER_PAYMENT_METHODS } from "../utils/vehicleOwnerPayment.js";

const ref = model => ({ type: mongoose.Schema.Types.ObjectId, ref: model, required: true });
const paise = (signed = false) => ({ type: Number, required: true, min: signed ? -MAX_VEHICLE_OWNER_PAISE : 0,
  max: MAX_VEHICLE_OWNER_PAISE, validate: Number.isSafeInteger });
// Entries live on the existing monthly owner ledger, never in customer receipts
// or payroll. Corrections retain the editor's cumulative-paid functionality.
export default new mongoose.Schema({
  kind: { type: String, enum: ["PAYMENT", "TOTAL_CORRECTION"], required: true },
  clientRequestId: String, requestVersion: Number, confirmOverpayment: Boolean,
  amountPaise: paise(true), totalPaidBeforePaise: paise(), totalPaidAfterPaise: paise(),
  payableAtRecording: { type: Number, required: true }, balanceAfterPaise: paise(), overpaidAfterPaise: paise(),
  statusAfter: { type: String, enum: VEHICLE_OWNER_PAYMENT_STATUSES, required: true },
  paymentDate: String, method: { type: String, enum: OWNER_PAYMENT_METHODS },
  transactionReference: { type: String, trim: true, maxlength: 150, default: "" },
  remarks: { type: String, trim: true, maxlength: 2000, default: "" },
  vehicleId: ref("Vehicle"), ownerProfileId: ref("VehicleOwner"),
  ownerName: { type: String, required: true }, ownerContactNumber: { type: String, required: true },
  vehicleName: { type: String, required: true }, registrationNumber: { type: String, required: true },
  month: { type: Number, required: true, min: 1, max: 12 }, year: { type: Number, required: true, min: 1, max: 9999 },
  recordedBy: ref("User"), recordedByName: { type: String, required: true }, recordedAt: { type: Date, required: true },
  receipt: { type: new mongoose.Schema({ url: { type: String, required: true }, publicId: { type: String, required: true } },
    { _id: false, versionKey: false, strict: "throw" }), default: undefined },
}, { versionKey: false, strict: "throw" });
