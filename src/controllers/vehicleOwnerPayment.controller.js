import mongoose from "mongoose";
import ApiError from "../utils/ApiError.js";
import asyncHandler from "../utils/asyncHandler.js";
import { currentOwnerRentPeriod } from "../services/vehicleOwnerRent.service.js";
import { ownerFinancialContext, removeOwnerUploads } from "./vehicleOwnerExpense.controller.js";
import { appendOwnerPayment, ownerPaymentDto } from "../services/vehicleOwnerPayment.service.js";
import { normalizeOwnerPayment } from "../utils/vehicleOwnerPayment.js";
import { vehicleOwnerPaise } from "../utils/vehicleOwnerCalculations.js";
import { isOwnerCommitUnknown } from "../utils/vehicleOwnerDatabaseErrors.js";
import { recordDto } from "./vehicleOwner.controller.js";
import { readExpenseAsset } from "../services/expenseAttachments.js";
import { markChanged } from "../realtime/changeFeed.js";
import VehicleOwner from "../models/vehicleOwner.model.js";

const fail = (status, message, field, code) => {
  const error = new ApiError(status, message);
  error.responseBody = { success: false, message, ...(field && { fieldErrors: { [field]: message } }), ...(code && { code }) };
  return error;
};
const sameRequest = (entry, input, hasReceipt) => entry.amountPaise === input.amountPaise && entry.requestVersion === input.version
  && entry.paymentDate === input.paymentDate && entry.method === input.method && entry.transactionReference === input.transactionReference
  && entry.remarks === input.remarks && entry.confirmOverpayment === input.confirmOverpayment
  && String(entry.vehicleId) === input.vehicleId && Boolean(entry.receipt) === hasReceipt;

export const recordOwnerRentPayment = asyncHandler(async (req, res) => {
  let committed = false;
  try {
    if (Object.keys(req.query).length || req.files?.qr) throw fail(400, "Only an optional payment receipt is accepted.");
    let input;
    try { input = normalizeOwnerPayment(req.body); } catch (error) { throw fail(400, error.message, error.field); }
    let owner, vehicle, entry, duplicate = false;
    await VehicleOwner.db.transaction(async session => {
      ({ owner, vehicle } = await ownerFinancialContext(req, session));
      entry = owner.ownerPaymentHistory?.find(row => row.kind === "PAYMENT" && row.clientRequestId === input.clientRequestId && String(row.recordedBy) === String(req.user._id));
      if (entry) {
        if (!sameRequest(entry, input, Boolean(req.files?.receipt?.[0]))) throw fail(409, "This request identifier was already used for a different payment.");
        duplicate = true; return;
      }
      const { year, month } = currentOwnerRentPeriod();
      if (owner.year !== year || owner.month !== month || owner.finalizedAt) throw fail(409, "Record payments against an open current-month settlement. Historical and finalized settlements are preserved.");
      if (String(owner.vehicleId) !== input.vehicleId) throw fail(409, "The selected vehicle changed. Refresh the settlement.", "vehicleId");
      if (owner.__v !== input.version) throw fail(409, "The settlement changed. Refresh its totals before recording the payment.", "version");
      if (input.amountPaise > vehicleOwnerPaise(owner.balance) && !input.confirmOverpayment) {
        throw fail(409, "The payment exceeds the remaining balance. Confirm the overpayment explicitly before recording it.", "confirmOverpayment", "OWNER_RENT_OVERPAYMENT_CONFIRMATION_REQUIRED");
      }
      if (input.transactionReference && owner.ownerPaymentHistory?.some(row => row.kind === "PAYMENT" && row.method === input.method
        && row.transactionReference?.toLowerCase() === input.transactionReference.toLowerCase())) {
        throw fail(409, "This transaction reference is already recorded for this settlement.", "transactionReference");
      }
      const receipt = req.files?.receipt?.[0];
      try {
        entry = appendOwnerPayment(owner, req.user, { kind: "PAYMENT", beforePaid: owner.actualAmountPaid,
          amountPaise: input.amountPaise, clientRequestId: input.clientRequestId, requestVersion: input.version,
          paymentDate: input.paymentDate, method: input.method, transactionReference: input.transactionReference,
          remarks: input.remarks, confirmOverpayment: input.confirmOverpayment,
          ...(receipt && { receipt: { url: receipt.path, publicId: receipt.filename } }) });
      } catch (error) {
        if (error instanceof RangeError) throw fail(400, "Payment total exceeds safe INR precision.", "amount");
        throw error;
      }
      owner.updatedBy = req.user._id;
      await owner.save({ session });
    });
    committed = true;
    if (duplicate) await removeOwnerUploads(req); else req.files = undefined;
    if (!duplicate) markChanged(["vehicleOwners"], owner.company);
    res.status(duplicate ? 200 : 201).json({ success: true, duplicate, data: { payment: ownerPaymentDto(entry, owner._id), settlement: recordDto(owner, vehicle) },
      message: duplicate ? "This payment was already recorded." : "Payment recorded. No bank transfer was initiated." });
  } catch (error) {
    if (!committed && !isOwnerCommitUnknown(error)) await removeOwnerUploads(req);
    if (error instanceof mongoose.Error.VersionError) throw fail(409, "The settlement changed. Refresh before recording the payment.", "version");
    throw error;
  }
});

export const getOwnerPaymentReceipt = asyncHandler(async (req, res) => {
  if (Object.keys(req.query).length) throw fail(400, "Receipt reads do not accept query parameters.");
  if (!/^[a-f\d]{24}$/i.test(req.params.paymentId)) throw fail(400, "Invalid payment identifier.");
  const { owner } = await ownerFinancialContext(req, null, { requireVehicle: false });
  const entry = owner.ownerPaymentHistory?.id(req.params.paymentId);
  if (!entry?.receipt) throw fail(404, "Payment receipt not found.");
  const asset = await readExpenseAsset(entry, "receipt");
  res.set({ "Content-Type": asset.contentType, "X-Content-Type-Options": "nosniff" }).send(asset.bytes);
});
