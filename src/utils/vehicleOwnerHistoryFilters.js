import ApiError from "./ApiError.js";
import { currentIndiaDate, parseIndiaDate } from "./indiaDateRange.js";
import { OWNER_EXPENSE_TYPES } from "./vehicleOwnerExpense.js";
import { OWNER_PAYMENT_METHODS } from "./vehicleOwnerPayment.js";
import { VEHICLE_OWNER_PAYMENT_STATUSES } from "./vehicleOwnerCalculations.js";

export const OWNER_HISTORY_FILTER_KEYS = ["period", "from", "to", "paymentStatus", "expenseType", "borneBy", "method"];
const periods = ["all", "this-month", "last-month", "last-6-months", "this-year", "last-year", "custom"];
const monthStart = (year, month) => new Date(Date.UTC(year, month - 1, 1)).toISOString().slice(0, 10);
const previousDay = date => new Date(Date.parse(`${date}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
export function parseOwnerHistoryFilters(query = {}, tab, now = new Date()) {
  const period = query.period ?? "all", today = currentIndiaDate(now), [year, month] = today.split("-").map(Number);
  if (!periods.includes(period)) throw new ApiError(400, "Select a valid history reporting period.");
  let from = null, to = today;
  if (period === "custom") {
    parseIndiaDate(query.from, "from"); parseIndiaDate(query.to, "to");
    if (query.from > query.to) throw new ApiError(400, "The reporting start date must not follow its end date.");
    from = query.from; to = query.to;
  } else {
    if (query.from !== undefined || query.to !== undefined) throw new ApiError(400, "Custom dates require Custom Date Range.");
    if (period === "this-month") from = monthStart(year, month);
    if (period === "last-month") { from = monthStart(year, month - 1); to = previousDay(monthStart(year, month)); }
    if (period === "last-6-months") from = monthStart(year, month - 5);
    if (period === "this-year") from = monthStart(year, 1);
    if (period === "last-year") { from = monthStart(year - 1, 1); to = `${year - 1}-12-31`; }
  }
  const filters = { period, from, to };
  for (const [key, values, tabs] of [["paymentStatus", VEHICLE_OWNER_PAYMENT_STATUSES, ["monthly-rents", "payments"]],
    ["expenseType", Object.keys(OWNER_EXPENSE_TYPES), ["expenses", "maintenance"]], ["borneBy", ["company", "owner", "mix"], ["expenses", "maintenance"]],
    ["method", OWNER_PAYMENT_METHODS, ["payments"]]]) {
    if (query[key] !== undefined) {
      if (!tabs.includes(tab) || !values.includes(query[key])) throw new ApiError(400, `Invalid or inapplicable history filter: ${key}.`);
      filters[key] = query[key];
    }
  }
  return filters;
}

// Transaction dates belong to payments, independently of their settlement month.
// A cumulative-total correction has an audit date, not an invented payment date.
export function ownerPaymentHistoryMatch(filters, from, to, now) {
  return { "ownerPaymentHistory.recordedAt": { $lte: now },
    ...(filters.method && { "ownerPaymentHistory.method": filters.method }),
    ...(filters.paymentStatus && { "ownerPaymentHistory.statusAfter": filters.paymentStatus }),
    $expr: { $and: [
      ...(from ? [{ $gte: [{ $ifNull: ["$ownerPaymentHistory.paymentDate", { $dateToString: { date: "$ownerPaymentHistory.recordedAt", format: "%Y-%m-%d", timezone: "Asia/Kolkata" } }] }, from] }] : []),
      { $lte: [{ $ifNull: ["$ownerPaymentHistory.paymentDate", { $dateToString: { date: "$ownerPaymentHistory.recordedAt", format: "%Y-%m-%d", timezone: "Asia/Kolkata" } }] }, to] },
    ] } };
}
