// Responsibility and actual payments are independent. Work in integer paise
// and recover only confirmed spending beyond the payer's own responsibility.
// With an incomplete payment this is the minimum proven amount paid on the
// other party's behalf; no unpaid balance is assumed to have been advanced.
export function calculateOwnerExpenseObligations(input) {
  const fields = ["totalPaise", "companySharePaise", "ownerSharePaise", "companyPaidPaise", "ownerPaidPaise"];
  for (const field of fields) {
    if (!Number.isSafeInteger(input[field]) || input[field] < 0 || input[field] > 50_000_000) {
      throw new RangeError(`${field} must be nonnegative integer paise within the expense limit`);
    }
  }
  const { totalPaise, companySharePaise, ownerSharePaise, companyPaidPaise, ownerPaidPaise } = input;
  if (!totalPaise || companySharePaise + ownerSharePaise !== totalPaise) throw new RangeError("Expense shares must equal the positive expense total");
  if (companyPaidPaise + ownerPaidPaise > totalPaise) throw new RangeError("Confirmed expense payments cannot exceed the expense total");
  return {
    recoverableFromOwnerPaise: Math.max(0, companyPaidPaise - companySharePaise),
    reimbursableToOwnerPaise: Math.max(0, ownerPaidPaise - ownerSharePaise),
  };
}
