/**
 * Resolves paymentDate (Date), paymentTime (String), and customPaymentDate (Date)
 * from incoming payload fields. If a payment was made (e.g. advancePaid > 0 or
 * amountReceivedNow > 0) and no explicit date/time was supplied, fallbackNow=true
 * populates the current timestamp in Asia/Kolkata (IST).
 */
export const resolvePaymentDateTime = (
  paymentDate,
  paymentTime,
  customPaymentDate,
  fallbackNow = false
) => {
  const rawDate = paymentDate || customPaymentDate || null;
  let finalPaymentDate = null;
  let finalPaymentTime = "";

  if (rawDate) {
    const d = new Date(rawDate);
    if (!isNaN(d.getTime())) {
      finalPaymentDate = d;
      finalPaymentTime = d.toLocaleTimeString("en-IN", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
        timeZone: "Asia/Kolkata",
      });
    }
  } else if (fallbackNow) {
    finalPaymentDate = new Date();
    finalPaymentTime = finalPaymentDate.toLocaleTimeString("en-IN", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
      timeZone: "Asia/Kolkata",
    });
  }

  if (paymentTime) {
    if (typeof paymentTime === "string" && paymentTime.trim()) {
      finalPaymentTime = paymentTime.trim();
    } else if (paymentTime instanceof Date && !isNaN(paymentTime.getTime())) {
      finalPaymentTime = paymentTime.toLocaleTimeString("en-IN", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
        timeZone: "Asia/Kolkata",
      });
    }
  }

  let finalCustomPaymentDate = null;
  if (customPaymentDate) {
    const cpd = new Date(customPaymentDate);
    if (!isNaN(cpd.getTime())) {
      finalCustomPaymentDate = cpd;
    }
  }

  if (!finalCustomPaymentDate && finalPaymentDate) {
    finalCustomPaymentDate = finalPaymentDate;
  }

  return {
    paymentDate: finalPaymentDate,
    paymentTime: finalPaymentTime,
    customPaymentDate: finalCustomPaymentDate,
  };
};
