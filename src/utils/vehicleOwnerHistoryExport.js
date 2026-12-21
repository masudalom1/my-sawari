import ApiError from "./ApiError.js";
import { vehicleOwnerPaise, vehicleOwnerRupees } from "./vehicleOwnerCalculations.js";

// Aggregate the exact export rows. This does not reprice any rent or expense.
export function ownerHistoryExportTotals(tab, rows) {
  const sum = (field, selected = rows) => {
    const value = selected.reduce((total, row) => {
      const amount = row[field] ?? 0;
      return total + BigInt(vehicleOwnerPaise(Math.abs(amount))) * (amount < 0 ? -1n : 1n);
    }, 0n);
    if (!Number.isSafeInteger(Number(value))) throw new ApiError(422, "The report totals exceed supported precision. Narrow the reporting period.");
    return vehicleOwnerRupees(Number(value));
  };
  if (tab === "monthly-rents") return { records: rows.length, payable: sum("payable"), paid: sum("actualAmountPaid"), outstanding: sum("balance"), overpaid: sum("extraPaymentMade") };
  if (tab === "payments") return { records: rows.length, payments: sum("amount", rows.filter(row => row.kind === "PAYMENT")), corrections: sum("amount", rows.filter(row => row.kind === "TOTAL_CORRECTION")) };
  if (tab === "maintenance") return { records: rows.length, operationalJobCost: sum("jobCost", rows.filter(row => row.source === "maintenance")), expenseAmount: sum("amount", rows.filter(row => row.source === "expense")) };
  return { records: rows.length, expenseAmount: sum("amount"), companyShare: sum("companyShare"), ownerShare: sum("ownerShare"), recovery: sum("recoverableFromOwner"), reimbursement: sum("reimbursableToOwner") };
}
