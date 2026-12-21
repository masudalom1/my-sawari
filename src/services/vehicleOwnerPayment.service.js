import mongoose from "mongoose";
import VehicleOwner from "../models/vehicleOwner.model.js";
import { calculateOwnerRentSettlement } from "./vehicleOwnerRentCalculation.service.js";
import { vehicleOwnerPaise, vehicleOwnerRupees } from "../utils/vehicleOwnerCalculations.js";

export const ownerPaymentIdentity = record => String(record.ownerProfileId || record.generatedFrom || record._id);
export function appendOwnerPayment(record, actor, { beforePaid, amountPaise, ...metadata }) {
  const before = vehicleOwnerPaise(beforePaid), after = before + amountPaise;
  record.actualAmountPaid = vehicleOwnerRupees(after);
  const { amounts } = calculateOwnerRentSettlement(record);
  const entry = { _id: new mongoose.Types.ObjectId(), ...metadata, amountPaise, totalPaidBeforePaise: before, totalPaidAfterPaise: after,
    payableAtRecording: amounts.payable, balanceAfterPaise: vehicleOwnerPaise(amounts.balance), overpaidAfterPaise: vehicleOwnerPaise(amounts.extraPaymentMade),
    statusAfter: amounts.paymentStatus, vehicleId: record.vehicleId, ownerProfileId: ownerPaymentIdentity(record),
    ownerName: record.ownerName, ownerContactNumber: record.ownerContactNumber, vehicleName: record.vehicleName, registrationNumber: record.registrationNumber,
    month: record.month, year: record.year, recordedBy: actor._id, recordedByName: actor.fullName || actor.name || actor.username || "Authorized user", recordedAt: new Date() };
  record.$locals.allowOwnerPaymentAppend = true;
  if (!record.ownerPaymentHistory) record.ownerPaymentHistory = [];
  record.ownerPaymentHistory.push(entry);
  return record.ownerPaymentHistory.at(-1);
}

export function recordOwnerPaidCorrection(record, actor, beforePaid) {
  if (!record.ownerPaymentHistory?.length || !record.isModified("actualAmountPaid")) return;
  // Let Mongoose report an invalid money cast as its normal field error.
  if (record.$errors?.actualAmountPaid) return;
  let after;
  try { after = vehicleOwnerPaise(record.actualAmountPaid); } catch { return; }
  const delta = after - vehicleOwnerPaise(beforePaid);
  if (delta) appendOwnerPayment(record, actor, { beforePaid, amountPaise: delta, kind: "TOTAL_CORRECTION",
    remarks: record.remarks || "Cumulative paid total corrected in the owner editor." });
}

export function ownerPaymentDto(entry, settlementId) {
  return { _id: String(entry._id), settlementId: String(settlementId), kind: entry.kind,
    amount: vehicleOwnerRupees(entry.amountPaise), totalPaidBefore: vehicleOwnerRupees(entry.totalPaidBeforePaise), totalPaidAfter: vehicleOwnerRupees(entry.totalPaidAfterPaise),
    payableAtRecording: entry.payableAtRecording, balanceAfter: vehicleOwnerRupees(entry.balanceAfterPaise), overpaidAfter: vehicleOwnerRupees(entry.overpaidAfterPaise),
    paymentStatus: entry.statusAfter, paymentDate: entry.paymentDate || null, method: entry.method || null,
    transactionReference: entry.transactionReference, remarks: entry.remarks, confirmedOverpayment: entry.confirmOverpayment === true,
    vehicleId: String(entry.vehicleId), ownerProfileId: String(entry.ownerProfileId), ownerName: entry.ownerName, ownerContactNumber: entry.ownerContactNumber,
    vehicleName: entry.vehicleName, registrationNumber: entry.registrationNumber, month: entry.month, year: entry.year,
    recordedBy: String(entry.recordedBy), recordedByName: entry.recordedByName, recordedAt: entry.recordedAt,
    receipt: entry.receipt ? { url: `/vehicle-owners/${settlementId}/payments/${entry._id}/receipt` } : null };
}

export async function readOwnerPaymentHistory(filter, page = 1, { entryMatch, includeTotal = false, includeTotals = false, limit = 20 } = {}) {
  const base = [{ $match: filter }, { $project: { ownerPaymentHistory: 1 } }, { $unwind: "$ownerPaymentHistory" }, ...(entryMatch ? [{ $match: entryMatch }] : [])];
  const paged = [{ $sort: { "ownerPaymentHistory.recordedAt": -1, "ownerPaymentHistory._id": -1 } }, { $skip: (page - 1) * limit }, { $limit: limit + 1 }];
  const result = await VehicleOwner.aggregate([...base, ...(includeTotal ? [{ $facet: { rows: paged, count: [{ $group: { _id: null, total: { $sum: 1 },
    payments: { $sum: { $cond: [{ $eq: ["$ownerPaymentHistory.kind", "PAYMENT"] }, "$ownerPaymentHistory.amountPaise", 0] } },
    corrections: { $sum: { $cond: [{ $eq: ["$ownerPaymentHistory.kind", "TOTAL_CORRECTION"] }, "$ownerPaymentHistory.amountPaise", 0] } } } }] } }] : paged)]).option({ maxTimeMS: 15000 });
  const rows = includeTotal ? result[0]?.rows || [] : result;
  return { payments: rows.slice(0, limit).map(row => ownerPaymentDto(row.ownerPaymentHistory, row._id)), hasMorePayments: rows.length > limit,
    ...(includeTotal && { paymentCount: result[0]?.count[0]?.total || 0 }),
    ...(includeTotals && { reportTotals: { records: result[0]?.count[0]?.total || 0, payments: vehicleOwnerRupees(result[0]?.count[0]?.payments || 0),
      corrections: vehicleOwnerRupees(result[0]?.count[0]?.corrections || 0) } }) };
}
