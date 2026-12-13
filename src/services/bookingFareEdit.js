// Shared with the registered booking editor. Preserve historical, unitemized
// fare and receipts rather than rebuilding a booking from today's prices.
const FARE_FIELDS = ["vehicleRent", "pickupCharge", "dropCharge", "fastagAmount"];
export function prepareBookingFareEdit(booking) {
  const hasVehicleRent = !booking.$isDefault("payment.vehicleRent");
  booking.constructor.schema.eachPath(path => {
    if (path.startsWith("payment.") && booking.$isDefault(path)) booking.$ignore(path);
  });
  booking.$locals.bookingPaymentSnapshot = {
    paid: Number(booking.payment?.bookingAmountPaid) || 0,
    security: Number(booking.payment?.securityDeposit) || 0,
    collected: Number(booking.payment?.totalCollected) || 0,
  };
  return {
    ...Object.fromEntries(["totalAmount", ...FARE_FIELDS].map(key => [key, Number(booking.payment?.[key]) || 0])),
    hasVehicleRent,
  };
}
export function applyBookingFareEdit(booking, originalFare) {
  if (!FARE_FIELDS.some(key => booking.isModified(`payment.${key}`))) return;
  const delta = FARE_FIELDS.reduce((sum, key) => sum + Number(booking.payment[key] || 0) - originalFare[key], 0);
  booking.payment.totalAmount = Math.max(0, Math.round((originalFare.totalAmount + delta) * 100) / 100);
}
