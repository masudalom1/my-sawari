import { currentIndiaDate, parseIndiaDate } from "./indiaDateRange.js";
import { vehicleOwnerPaise } from "./vehicleOwnerCalculations.js";

export const OWNER_PAYMENT_METHODS = ["cash", "upi", "bank_transfer", "cheque", "other"];
const fields = new Set(["vehicleId", "version", "clientRequestId", "amount", "paymentDate", "method", "transactionReference", "remarks", "confirmOverpayment"]);
const invalid = (field, message) => { throw Object.assign(new Error(message), { field, statusCode: 400 }); };
export function normalizeOwnerPayment(body, now = new Date()) {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !fields.has(key))) invalid("form", "Unsupported payment fields.");
  if (typeof body.vehicleId !== "string" || !/^[a-f\d]{24}$/i.test(body.vehicleId)) invalid("vehicleId", "Reload the selected vehicle.");
  if (!["number", "string"].includes(typeof body.version) || !/^(0|[1-9]\d*)$/.test(String(body.version)) || !Number.isSafeInteger(Number(body.version))) invalid("version", "Refresh the settlement before recording a payment.");
  if (typeof body.clientRequestId !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(body.clientRequestId)) invalid("clientRequestId", "Invalid payment request identifier.");
  let amountPaise;
  try { amountPaise = vehicleOwnerPaise(body.amount, "amount"); } catch { invalid("amount", "Enter a positive INR amount with at most two decimal places."); }
  if (!amountPaise) invalid("amount", "Payment amount must be greater than zero.");
  try { parseIndiaDate(body.paymentDate, "Payment date"); } catch { invalid("paymentDate", "Enter a valid payment date."); }
  if (body.paymentDate > currentIndiaDate(now)) invalid("paymentDate", "Record only payments already made; the date cannot be in the future.");
  if (!OWNER_PAYMENT_METHODS.includes(body.method)) invalid("method", "Select a payment method.");
  const text = (field, max) => {
    const value = body[field] ?? "";
    if (typeof value !== "string" || value.trim().length > max) invalid(field, `Enter at most ${max} characters.`);
    return value.trim();
  };
  if (body.confirmOverpayment !== undefined && ![true, false, "true", "false"].includes(body.confirmOverpayment)) invalid("confirmOverpayment", "Confirm the overpayment explicitly.");
  return { vehicleId: body.vehicleId.toLowerCase(), version: Number(body.version), clientRequestId: body.clientRequestId, amountPaise,
    paymentDate: body.paymentDate, method: body.method, transactionReference: text("transactionReference", 150), remarks: text("remarks", 500),
    confirmOverpayment: body.confirmOverpayment === true || body.confirmOverpayment === "true" };
}
