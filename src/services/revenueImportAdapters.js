import { revenuePaymentAmount, revenuePaymentBreakdown } from "./paymentAllocation.service.js";
import { normalizePaymentMethod } from "../../shared/paymentReporting.mjs";

// Identical compatibility boundary to /dashboard/payments/import?view=revenue.
// Keep collection entries (including their numeric/string coercion) in order.
export function revenueImportPayment(payment, vehicleId) {
  const breakdown = revenuePaymentBreakdown(payment);
  const gpay = Object.entries(payment.paymentBreakdown || {}).reduce((total, [method, value]) =>
    normalizePaymentMethod(method) === "gpay" ? total + (Number(value) || 0) : total, 0);
  return { _id: String(payment._id), vehicleId, vehicle: {
    vehicleName: payment.vehicle?.vehicleName || "", vehicleNumber: payment.vehicle?.vehicleNumber || "" },
  amount: revenuePaymentAmount(payment) + (Number(payment.amount) > 0 ? 0 : gpay), type: payment.type,
  paymentMethod: normalizePaymentMethod(payment.paymentMethod) || "cash", paymentBreakdown: { ...breakdown, gpay },
  upiLast4: payment.upiLast4 || [], isCollected: !!payment.isCollected,
  collectedAmount: payment.collectedAmount || 0, collectedPhonePe: payment.collectedPhonePe || 0,
  collectionHistory: Array.isArray(payment.collectionHistory) ? payment.collectionHistory.map(entry => ({ amount: entry.amount })) : payment.collectionHistory || [],
  bookingId: payment.bookingId ? String(payment.bookingId) : null,
  booking: { bookingAmount: payment.booking?.bookingAmount || 0 },
  customer: { fullName: payment.customer?.fullName || "" }, note: payment.note || "", createdAt: payment.createdAt };
}
