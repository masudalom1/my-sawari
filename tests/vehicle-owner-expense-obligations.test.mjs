import { test } from "node:test";
import assert from "node:assert/strict";
import { calculateOwnerExpenseObligations as calculate } from "../src/utils/vehicleOwnerExpenseObligations.js";

const allocation = overrides => ({ totalPaise: 35000, companySharePaise: 15000, ownerSharePaise: 20000,
  companyPaidPaise: 0, ownerPaidPaise: 0, ...overrides });

test("confirmed actual payments distinguish Owner, Company and configurable Mix responsibility", () => {
  for (const [input, recovery, reimbursement] of [
    [{ companySharePaise: 0, ownerSharePaise: 35000, companyPaidPaise: 35000 }, 35000, 0],
    [{ companySharePaise: 0, ownerSharePaise: 35000, ownerPaidPaise: 35000 }, 0, 0],
    [{ companySharePaise: 35000, ownerSharePaise: 0, companyPaidPaise: 35000 }, 0, 0],
    [{ companyPaidPaise: 35000 }, 20000, 0],
    [{ companyPaidPaise: 15000, ownerPaidPaise: 20000 }, 0, 0],
    [{ ownerPaidPaise: 35000 }, 0, 15000],
  ]) assert.deepEqual(calculate(allocation(input)), { recoverableFromOwnerPaise: recovery, reimbursableToOwnerPaise: reimbursement });
});

test("unpaid and incomplete expenses never recover an unconfirmed owner share or reimburse unpaid company costs", () => {
  for (const [input, recovery, reimbursement] of [
    [{}, 0, 0],
    [{ companyPaidPaise: 10000 }, 0, 0],
    [{ companyPaidPaise: 20000 }, 5000, 0],
    [{ ownerPaidPaise: 20000 }, 0, 0],
    [{ companyPaidPaise: 5000, ownerPaidPaise: 25000 }, 0, 5000],
    [{ companySharePaise: 0, ownerSharePaise: 35000, companyPaidPaise: 10000 }, 10000, 0],
  ]) assert.deepEqual(calculate(allocation(input)), { recoverableFromOwnerPaise: recovery, reimbursableToOwnerPaise: reimbursement });
});

test("expense obligations preserve individual paise and reject invalid shares, evidence or expense overpayments", () => {
  assert.deepEqual(calculate({ totalPaise: 10029, companySharePaise: 4000, ownerSharePaise: 6029, companyPaidPaise: 10029, ownerPaidPaise: 0 }),
    { recoverableFromOwnerPaise: 6029, reimbursableToOwnerPaise: 0 });
  for (const field of ["totalPaise", "companySharePaise", "ownerSharePaise", "companyPaidPaise", "ownerPaidPaise"]) {
    for (const value of [undefined, null, "0", true, -1, .01, NaN, Infinity, 50_000_001]) assert.throws(() => calculate(allocation({ [field]: value })), RangeError);
  }
  for (const invalid of [{ totalPaise: 0, ownerSharePaise: 0, companySharePaise: 0 }, { ownerSharePaise: 20001 },
    { companyPaidPaise: 35000, ownerPaidPaise: 1 }, { companyPaidPaise: 35001 }]) assert.throws(() => calculate(allocation(invalid)), RangeError);
});
