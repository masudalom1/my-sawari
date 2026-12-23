// Team reports read only the original Expense financial fields. Embedded owner
// costs are a separate ledger view, never another company expense to add here.
const known = value => typeof value === "number" && Number.isFinite(value) ? Math.round(value * 100) : null;
const rupees = value => value === null ? null : value / 100;
export function expenseReportAmounts(row) {
  const requested = known(row.amount), approved = known(row.approvedAmount), recordedPaid = known(row.transferredAmount);
  const paid = recordedPaid ?? (row.status === "transferred" ? null : 0);
  const difference = requested !== null && approved !== null ? requested - approved : null;
  const pending = row.status === "requested" ? requested : row.status === "rejected" ? 0
    : approved !== null && paid !== null ? Math.max(0, approved - paid) : null;
  const needsReview = approved !== null && requested !== null && approved > requested
    || paid !== null && approved !== null && paid > approved
    || recordedPaid !== null && row.status !== "transferred";
  return { requestedAmount: rupees(requested), approvedAmount: rupees(approved), paidAmount: rupees(paid),
    pendingAmount: rupees(pending), difference: rupees(difference), needsReview };
}

// Equivalent Mongo expressions keep filtered totals authoritative for the full
// result set, rather than summing a page or adding linked owner history records.
const money = field => ({ $cond: [{ $isNumber: `$${field}` }, `$${field}`, null] });
const requested = money("amount"), approved = money("approvedAmount"), recordedPaid = money("transferredAmount");
const paid = { $ifNull: [recordedPaid, { $cond: [{ $eq: ["$status", "transferred"] }, null, 0] }] };
const present = (...values) => ({ $and: values.map(value => ({ $ne: [value, null] })) });
const difference = { $cond: [present(requested, approved), { $subtract: [requested, approved] }, null] };
const pending = { $switch: { branches: [
  { case: { $eq: ["$status", "requested"] }, then: requested },
  { case: { $eq: ["$status", "rejected"] }, then: 0 },
], default: { $cond: [present(approved, paid), { $max: [0, { $subtract: [approved, paid] }] }, null] } } };
const review = { $or: [
  { $and: [present(requested, approved), { $gt: [approved, requested] }] },
  { $and: [present(approved, paid), { $gt: [paid, approved] }] },
  { $and: [present(recordedPaid), { $ne: ["$status", "transferred"] }] },
] };
const expressions = { requestedAmount: requested, approvedAmount: approved, paidAmount: paid, pendingAmount: pending, difference };
export const expenseReportGroupFields = Object.fromEntries([
  ...Object.entries(expressions).map(([key, expression]) => [`report_${key}`, { $sum: { $toDecimal: expression } }]),
  ["report_needsReview", { $sum: { $cond: [review, 1, 0] } }],
  ...["approvedAmount", "paidAmount", "pendingAmount"].map(key => [`report_missing_${key}`, { $sum: { $cond: [{ $eq: [expressions[key], null] }, 1, 0] } }]),
]);
export function expenseReportTotals(row) {
  return { ...Object.fromEntries(Object.keys(expressions).map(key => [key, Math.round(Number(row[`report_${key}`] ?? 0) * 100) / 100])),
    needsReview: row.report_needsReview || 0,
    missingApprovedAmount: row.report_missing_approvedAmount || 0, missingPaidAmount: row.report_missing_paidAmount || 0,
    missingPendingAmount: row.report_missing_pendingAmount || 0 };
}
