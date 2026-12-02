import ApiError from "../utils/ApiError.js";

const DAY = 86400000;
const money = (value, label, fallback) => {
  if (value == null && fallback !== undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || !Number.isSafeInteger(Math.round(value * 100))) throw new ApiError(409, `Recorded ${label} is unavailable or invalid. Review the rental before modifying it.`);
  return Math.round(value * 100);
};
export function inputAmount(value, label) {
  if (!["string", "number"].includes(typeof value) || !/^\d+(?:\.\d{1,2})?$/.test(String(value)) || !Number.isSafeInteger(Math.round(Number(value) * 100))) throw new ApiError(400, `Enter a valid non-negative ${label} with at most two decimal places.`);
  return Math.round(Number(value) * 100);
}
const rupees = value => value / 100;
export const rentalVersion = row => `${row.updatedAt instanceof Date ? row.updatedAt.toISOString() : "legacy"}:${row.rentalRevision || 0}`;

// Values are integer paise. The saved receipt components establish net money
// held; a conflicting saved total must be reviewed before another edit/payment.
export function rentalPaymentTotals(row) {
  const p = row.payment || {}, b = p.billSummary || {};
  const advance = money(b.bookingAmountPaid ?? p.bookingAmountPaid, "booking advance", null);
  const cumulative = money(b.amountReceivedNow ?? p.amountReceivedNow, "cumulative rental receipts", null);
  const refunded = money(p.refundedAmount ?? b.refundedAmount, "refunds already issued", 0);
  if (advance === null || cumulative === null) throw new ApiError(409, "Recorded booking advance or cumulative rental receipts are unavailable.");
  if (b.refundedAmount != null && money(b.refundedAmount, "saved refunds") !== refunded) throw new ApiError(409, "Recorded refund snapshots do not agree. Review the rental before modifying it.");
  const collected = advance + cumulative - refunded;
  if (!Number.isSafeInteger(advance + cumulative) || !Number.isSafeInteger(collected) || collected < 0) throw new ApiError(409, "Recorded net collections are invalid.");
  const savedCollected = money(b.totalCollected ?? p.totalCollected, "net collections", null);
  if (savedCollected !== null && savedCollected !== collected) throw new ApiError(409, "Recorded net collections do not match advances, cumulative receipts and issued refunds. Review the rental before modifying it.");
  return { advance, cumulative, refunded, collected };
}

// One calculation path for read-only quotes and PUT commit. Rental duration keeps
// the mounted updateRental's elapsed-day rule, not New Booking's cut-off rule.
export function rentalQuote(row, change = {}) {
  const p = row.payment || {}, b = p.billSummary || {};
  const saved = (key, fallback = 0) => money(b[key] ?? p[key === "fastTagPayable" ? "fastTagPayableAmount" : key], key, fallback);
  const benefit = key => money(b[key] ?? p[key] ?? row[key], key, 0);
  const originalFare = saved("totalFare", null);
  if (originalFare === null) throw new ApiError(409, "Recorded rental fare is unavailable.");
  const pickup = new Date(row.trip?.pickupDateTime), oldDrop = new Date(row.trip?.dropDateTime), drop = change.dropDateTime === undefined ? oldDrop : new Date(change.dropDateTime);
  if (![pickup, oldDrop, drop].every(v => Number.isFinite(v.getTime())) || drop <= pickup) throw new ApiError(400, "Return date and time must be after pickup.");
  const changed = drop.getTime() !== oldDrop.getTime(), reduction = changed && drop < oldDrop;
  const days = changed ? Math.max(1, Math.ceil((drop - pickup) / DAY)) : row.trip?.numberOfDays;
  if (!Number.isInteger(days) || days < 1 || !Number.isInteger(row.trip?.numberOfDays) || row.trip.numberOfDays < 1) throw new ApiError(409, "Recorded rental duration is unavailable.");
  const adjustment = change.extensionPrice === undefined ? 0 : inputAmount(change.extensionPrice, "rental adjustment");
  if (!changed && adjustment) throw new ApiError(400, "A rental adjustment requires a changed return time.");
  const fare = originalFare + (reduction ? -adjustment : adjustment);
  if (fare < 0) throw new ApiError(400, "The reduction cannot exceed recorded rental rent.");
  const membership = benefit("membershipDiscount"), coupon = benefit("couponDiscount"), cashUsed = benefit("sawariCashUsed");
  const protectedBenefits = membership + coupon + cashUsed;
  for (const [key, recorded] of [["membershipDiscount", membership], ["couponDiscount", coupon], ["sawariCashUsed", cashUsed]]) {
    if (change[key] !== undefined && inputAmount(change[key], key) !== recorded) throw new ApiError(400, "Recorded membership, coupon and Sawari Cash benefits cannot be changed through rental edits.");
  }
  const previousManual = money(b.manualDiscount ?? p.manualDiscount, "staff discount", Math.max(0, saved("discountAmount") - protectedBenefits));
  let manual = previousManual;
  if (saved("discountAmount") !== protectedBenefits + manual) throw new ApiError(409, "Recorded discount components do not match the saved discount total. Review the rental before modifying it.");
  const originalTotal = saved("totalAmount", null);
  const originalGross = originalFare + saved("fastTagPayable") + saved("securityDeposit") + saved("extraCharges") + saved("pickupCharge") + saved("dropCharge") + saved("driverCharge");
  if (originalTotal === null || originalTotal !== Math.max(0, originalGross - saved("discountAmount"))) throw new ApiError(409, "The saved bill does not match its recorded charges. Review the rental before modifying it.");
  if (change.manualDiscount !== undefined) manual = inputAmount(change.manualDiscount, "staff discount");
  else if (change.discountAmount !== undefined) {
    manual = inputAmount(change.discountAmount, "discount") - protectedBenefits;
    if (manual < 0) throw new ApiError(400, "The total discount cannot remove recorded benefits.");
  }
  if (change.discountAmount !== undefined && inputAmount(change.discountAmount, "discount") !== protectedBenefits + manual) throw new ApiError(400, "The staff discount and total discount must agree.");
  const choose = (key, inputKey = key) => change[inputKey] === undefined ? saved(key) : inputAmount(change[inputKey], key);
  const fastag = choose("fastTagPayable", "fastagCharges"), security = choose("securityDeposit"), extra = choose("extraCharges"), pickupCharge = saved("pickupCharge"), dropCharge = saved("dropCharge"), driver = saved("driverCharge");
  const discount = protectedBenefits + manual, gross = fare + fastag + security + extra + pickupCharge + dropCharge + driver;
  if (![gross, discount].every(Number.isSafeInteger)) throw new ApiError(400, "The rental amounts are too large.");
  const total = Math.max(0, gross - discount);
  const { advance, cumulative: receivedPreviously, refunded, collected: previousCollected } = rentalPaymentTotals(row);
  const received = change.amountReceivedNow === undefined ? 0 : inputAmount(change.amountReceivedNow, "amount received");
  const dueBefore = Math.max(0, total - previousCollected);
  if (received > dueBefore) throw new ApiError(400, "Amount received cannot exceed the updated outstanding balance.");
  const collected = previousCollected + received, balance = Math.max(0, total - collected), refundDue = Math.max(0, collected - total);
  if (!Number.isSafeInteger(receivedPreviously + received) || !Number.isSafeInteger(collected)) throw new ApiError(400, "The cumulative rental receipts are too large.");
  const bill = Object.fromEntries(Object.entries({ totalFare: fare, driverCharge: driver, fastTagPayable: fastag, pickupCharge, dropCharge, securityDeposit: security, extraCharges: extra,
    membershipDiscount: membership, couponDiscount: coupon, sawariCashUsed: cashUsed, manualDiscount: manual, discountAmount: discount, totalAmount: total,
    bookingAmountPaid: advance, amountReceivedNow: receivedPreviously + received, totalCollected: collected, balanceAmount: balance, refundedAmount: refunded, refundDue }).map(([key, value]) => [key, rupees(value)]));
  return { bill, paymentStatus: balance === 0 ? "paid" : collected > 0 ? "partial" : "pending", version: rentalVersion(row),
    previousTotalBill: rupees(originalTotal), updatedTotalBill: rupees(total), previousDuration: row.trip.numberOfDays, updatedDuration: days,
    extensionAmount: changed && !reduction ? rupees(adjustment) : 0, reductionAmount: reduction ? rupees(adjustment) : 0,
    totalPreviouslyReceived: rupees(previousCollected), amountReceivedNow: rupees(received), projectedBalance: rupees(balance), projectedRefundDue: rupees(refundDue),
    warnings: [...(reduction ? ["Reduction amounts require an authorized manual amount; no proportional credit is applied automatically."] : []), "Availability and the saved rental version are rechecked when saving."],
    pickupAt: pickup.toISOString(), dropAt: drop.toISOString(), previousDropAt: oldDrop.toISOString(), days, previousDays: row.trip.numberOfDays, changed,
    type: changed ? reduction ? "reduction" : "extension" : null, adjustment: rupees(adjustment), receivedNow: rupees(received), dueBeforePayment: rupees(dueBefore),
    financialChanged: fare !== originalFare || fastag !== saved("fastTagPayable") || security !== saved("securityDeposit") || extra !== saved("extraCharges") || manual !== previousManual,
    // There is no verified proportional reduction policy. Only an authorized
    // manual amount can reduce the existing rent; the original fare is retained.
    suggestedAdjustment: reduction ? null : Math.round(originalFare / row.trip.numberOfDays * Math.abs(days - row.trip.numberOfDays)) / 100 };
}
