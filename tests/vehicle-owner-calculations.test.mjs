import { test } from "node:test";
import assert from "node:assert/strict";
import { calculateVehicleOwnerAmounts as calculate, vehicleOwnerMonthDays, vehicleOwnerPaise } from "../src/utils/vehicleOwnerCalculations.js";

const row = values => ({ month: 11, year: 2026, ...values });

test("sheet examples, separate rates, and manually entered prior payments", () => {
  const paid = calculate(row({ rate: 15000, carRent: 11000, newExpenseMade: 3050, actualAmountPaid: 7950, ratePerDay: 1000 }));
  assert.equal(paid.payable, 7950); assert.equal(paid.balance, 0); assert.equal(paid.extraPaymentMade, 0);
  assert.equal(paid.expensePlusPaid, 11000); assert.equal(paid.maxRevenue, undefined); assert.equal(paid.paymentStatus, "PAID");
  const unpaid = calculate(row({ carRent: 13000, extraPaidLastMonth: 50 }));
  assert.equal(unpaid.payable, 12950); assert.equal(unpaid.balance, 12950); assert.equal(unpaid.paymentStatus, "UNPAID");
  assert.equal(calculate(row({ carRent: 13000 })).payable, 13000, "there is no previous-month lookup or carry");
});

test("all payment states include zero payable and exact coverage", () => {
  for (const [carRent, actualAmountPaid, status, balance, extra] of [
    [0, 0, "PAID", 0, 0], [100, 0, "UNPAID", 100, 0], [100, 40, "PARTIALLY_PAID", 60, 0],
    [100, 100, "PAID", 0, 0], [100, 125, "OVERPAID", 0, 25], [0, 5, "OVERPAID", 0, 5],
  ]) {
    const result = calculate(row({ carRent, actualAmountPaid }));
    assert.equal(result.paymentStatus, status); assert.equal(result.balance, balance); assert.equal(result.extraPaymentMade, extra);
  }
});

test("excess deductions remain separate from cash overpayment", () => {
  const result = calculate(row({ carRent: 100, extraPaidLastMonth: 80, newExpenseMade: 50, actualAmountPaid: 10 }));
  assert.equal(result.rawPayable, -30); assert.equal(result.excessDeductionCredit, 30);
  assert.equal(result.payable, 0); assert.equal(result.extraPaymentMade, 10); assert.equal(result.expensePlusPaid, 60);
});

test("calendar defaults include leap years and partial-month revenue never prorates rent", () => {
  assert.equal(vehicleOwnerMonthDays(2, 2024), 29); assert.equal(vehicleOwnerMonthDays(2, 2100), 28);
  assert.equal(vehicleOwnerMonthDays(2, 2000), 29); assert.equal(vehicleOwnerMonthDays(2, 4), 29);
  assert.equal(calculate({ month: 2, year: 2024 }).applicableDays, 29);
  const partial = calculate(row({ carRent: 11000, ratePerDay: 1100, applicableDays: 15, availableDays: 10 }));
  assert.equal(partial.maxRevenue, undefined); assert.equal(partial.availableCarRevenue, undefined); assert.equal(partial.payable, 11000);
  assert.equal(calculate(row({ applicableDays: 0 })).availableDays, 0);
});

test("paise arithmetic avoids binary rounding in sums and products", () => {
  const result = calculate(row({ carRent: "0.30", newExpenseMade: "0.10", actualAmountPaid: "0.20", ratePerDay: "0.10", availableDays: 3 }));
  assert.equal(result.payable, 0.2); assert.equal(result.expensePlusPaid, 0.3); assert.equal(result.availableCarRevenue, undefined);
  assert.equal(result.balance, 0); assert.equal(result.paymentStatus, "PAID");
  assert.equal(vehicleOwnerPaise("001.20"), 120);
});

test("invalid money, periods, days and unsafe calculated amounts are rejected", () => {
  for (const field of ["rate", "carRent", "extraPaidLastMonth", "newExpenseMade", "actualAmountPaid", "ratePerDay"]) {
    for (const value of [-1, NaN, Infinity, "", "-1", "1.001", true, null, {}, []]) {
      assert.throws(() => calculate(row({ [field]: value })), undefined, `${field}: ${String(value)}`);
    }
  }
  for (const values of [{ month: 0 }, { month: 13 }, { month: 1.5 }, { year: 0 }, { year: 10000 },
    { applicableDays: 31 }, { applicableDays: -1 }, { applicableDays: null }, { availableDays: 31 },
    { availableDays: 1.5 }, { applicableDays: 5, availableDays: 6 }]) assert.throws(() => calculate(row(values)));
  assert.doesNotThrow(() => calculate(row({ ratePerDay: 10_000_000_000_000 })));
  assert.throws(() => calculate(row({ carRent: 10_000_000_000_000.01 })), /safe INR precision/);
});
