import { currentIndiaDate } from "./indiaDateRange.js";

// Share the rent service's interval conventions with history: operational
// maintenance is [start, end), while expense downtime uses inclusive date keys.
export function ownerMaintenanceRange(row) {
  if (row.ownerExpense) {
    const expense = row.ownerExpense;
    return expense.hasDowntime ? [expense.maintenanceStartDate, expense.maintenanceEndDate, expense.rentDeductible === true] : null;
  }
  if (!(+new Date(row.endDate) > +new Date(row.startDate))) return null;
  return [currentIndiaDate(new Date(row.startDate)), currentIndiaDate(new Date(+new Date(row.endDate) - 1)), row.ownerRentDeductible === true];
}
const ordinal = key => {
  if (typeof key !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return null;
  const date = new Date(`${key}T00:00:00.000Z`);
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === key ? +date / 86400000 : null;
};
export function clipOwnerMaintenanceRange(range, from, to) {
  if (!range) return null;
  const start = from && range[0] < from ? from : range[0], end = range[1] > to ? to : range[1];
  const first = ordinal(start), last = ordinal(end);
  return first !== null && last !== null && last >= first ? { startDate: start, endDate: end, days: last - first + 1, first, last, rentDeductible: range[2] } : null;
}
export function countOwnerMaintenanceDays(ranges, from, to) {
  const intervals = ranges.map(range => clipOwnerMaintenanceRange(range, from, to)).filter(Boolean).sort((a, b) => a.first - b.first);
  let total = 0, end = -Infinity;
  for (const range of intervals) {
    total += Math.max(0, range.last - Math.max(range.first, end + 1) + 1);
    end = Math.max(end, range.last);
  }
  return total;
}
