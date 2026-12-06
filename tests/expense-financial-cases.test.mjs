// Expenses → Expense, Phase 11: the financial test cases with their stated
// amounts, run against the in-memory test database only (never real records).
// Approval, partial approval, rejection and refunds are finance actions in the
// mobile backend, which is not part of this repository: they are not website
// routes and are asserted unavailable here.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";

let ctx, Expense, Wallet, WalletTransaction, User, RolePermission;
let api, user, outsider, outsiderUser, colleagueUser;
const TENANT = "Financial Cases Tenant";

const body = (overrides = {}) => ({
  category: "petrol_commercial", amount: 333, note: "Fuel for airport drop", permissionFrom: "Sazzat",
  payTo: "self", payout: { method: "upi_number", mobile: "9864012345", holderName: "Test Employee" }, ...overrides,
});
const prepaid = (source, amount, clientRequestId) => {
  const { payout: _payout, ...rest } = body({ source, amount, clientRequestId, payTo: "other", payee: { type: "petrol_pump", name: "Indian Oil" } });
  return rest;
};
const balance = async () => (await Wallet.collection.findOne({ user: user._id }))?.balance;
const cash = async () => (await User.collection.findOne({ _id: user._id })).collectionStats?.cash?.amount;
const txCount = () => WalletTransaction.countDocuments({ user: user._id });
const setWallet = value => Wallet.collection.updateOne({ user: user._id }, { $set: { balance: value, credited: value, spent: 0, refunded: 0, deducted: 0 } }, { upsert: true });

before(async () => {
  ctx = await startTestApp({ EXPENSE_ENC_KEY: "phase-11-test-only-key" });
  ({ default: Expense, Wallet, WalletTransaction } = await import("../src/models/Expense.js"));
  ({ default: User } = await import("../src/models/user.model.js"));
  ({ default: RolePermission } = await import("../src/models/rolePermission.model.js"));
  await Promise.all([Expense.createIndexes(), WalletTransaction.createIndexes(), Wallet.createIndexes()]);
  const login = async (businessName, permissions) => {
    const account = await createUserAndLogin(ctx.base, { role: "FIELD_EXECUTIVE", businessName });
    const found = await User.findOne({ email: account.email });
    if (permissions) await RolePermission.findOneAndUpdate({ businessName, role: "FIELD_EXECUTIVE" }, { $set: { permissions, updatedBy: found._id } }, { upsert: true });
    return { api: client(ctx.base, account.token), user: found };
  };
  const grant = { "page.expense.view": true, "page.expense.create": true };
  ({ api, user } = await login(TENANT, grant));
  ({ user: colleagueUser } = await login(TENANT));
  ({ api: outsider, user: outsiderUser } = await login("Other Company Rentals", grant));
  await setWallet(5000);
  await User.collection.updateOne({ _id: user._id }, { $set: { collectionStats: { cash: { amount: 2000 }, totalAmount: 2000 } } });
}, { timeout: 120000 });
after(async () => { await ctx?.stop(); });

test("A — a ₹333 payment request is only requested: no deduction, no transfer", async () => {
  const [walletBefore, cashBefore, txBefore] = [await balance(), await cash(), await txCount()];
  const created = await api("POST", "/expenses", body({ clientRequestId: "case-a" }));
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const stored = await Expense.findById(created.json.data.id).lean();
  assert.equal(stored.status, "requested");
  assert.equal(stored.amount, 333);
  assert.equal(stored.source, "request");
  for (const key of ["approvedAmount", "approvedAt", "transferredAmount", "transferredAt", "transferMethod", "walletTx"]) assert.equal(stored[key], undefined, key);
  assert.equal(await balance(), walletBefore, "no wallet deduction");
  assert.equal(await cash(), cashBefore, "no collected-cash deduction");
  assert.equal(await txCount(), txBefore, "no wallet transaction");
});

test("B — a ₹700 wallet expense from ₹5,000 leaves ₹4,300 with one linked debit, awaiting approval", async () => {
  await setWallet(5000);
  const created = await api("POST", "/expenses", prepaid("wallet", 700, "case-b"));
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.match(created.json.message, /₹700 taken from your wallet/);
  assert.equal(await balance(), 4300);
  assert.equal(await Expense.countDocuments({ requestedBy: user._id, clientRequestId: "case-b" }), 1);
  const stored = await Expense.findOne({ clientRequestId: "case-b" }).lean();
  assert.equal(stored.status, "requested", "awaiting approval");
  const debits = await WalletTransaction.find({ "expense.id": stored._id }).lean();
  assert.equal(debits.length, 1);
  assert.deepEqual([debits[0].type, debits[0].amount, debits[0].balanceAfter, debits[0].expense.refNo], ["expense", 700, 4300, stored.refNo]);
  assert.equal(String(stored.walletTx), String(debits[0]._id));
  const wallet = (await api("GET", "/expenses/wallet/me")).json.data;
  assert.deepEqual([wallet.balance, wallet.spent], [4300, 700]);
});

test("C / D — personal expense grants cannot invoke team approvals, refunds or wallet movements", async () => {
  const stored = await Expense.findOne({ clientRequestId: "case-b" }).lean();
  for (const [method, path] of [["POST", `/expenses/${stored._id}/approve`], ["POST", `/expenses/${stored._id}/reject`], ["PATCH", `/expenses/${stored._id}`], ["POST", `/expenses/${stored._id}/transfer`], ["POST", "/expenses/wallet/topup"], ["POST", "/expenses/wallet/deduct"]]) {
    assert.equal((await api(method, path, { approvedAmount: 500, reason: "x", amount: 1 })).status, path.startsWith("/expenses/wallet/") ? 403 : 404, `${method} ${path}`);
  }
  assert.equal(await balance(), 4300, "nothing was refunded or deducted by those calls");
  assert.equal((await Expense.findById(stored._id).lean()).status, "requested");
  assert.equal(await WalletTransaction.countDocuments({ "expense.id": stored._id }), 1);
});

test("E — a ₹300 collected-cash expense from ₹2,000 leaves ₹1,700 and touches no wallet", async () => {
  const walletBefore = await balance();
  const txBefore = await txCount();
  const created = await api("POST", "/expenses", prepaid("cash", 300, "case-e"));
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const stats = (await User.collection.findOne({ _id: user._id })).collectionStats;
  assert.deepEqual([stats.cash.amount, stats.totalAmount, stats.expenseSpent], [1700, 1700, 300], "the existing collectionStats fields are adjusted");
  assert.equal(await balance(), walletBefore, "no company-wallet deduction");
  assert.equal(await txCount(), txBefore);
  assert.equal((await api("GET", "/expenses/wallet/me")).json.data.collectedCash, 1700);
});

test("F — a ₹500 wallet expense with ₹100 available is refused and leaves nothing behind", async () => {
  await setWallet(100);
  const [expensesBefore, txBefore] = [await Expense.countDocuments(), await txCount()];
  const refused = await api("POST", "/expenses", prepaid("wallet", 500, "case-f"));
  assert.equal(refused.status, 400);
  assert.match(refused.json.errors.amount ?? refused.json.errors.source, /₹100/);
  assert.equal(await Expense.countDocuments(), expensesBefore, "no Expense for the failed attempt");
  assert.equal(await balance(), 100, "no balance change");
  assert.equal(await txCount(), txBefore, "no orphan wallet transaction");
  const cashRefused = await api("POST", "/expenses", prepaid("cash", 5000, "case-f-cash"));
  assert.equal(cashRefused.status, 400);
  assert.equal(await cash(), 1700);
  assert.equal(await Expense.countDocuments(), expensesBefore);
});

test("G — the same clientRequestId twice gives one Expense, one debit and one cash deduction", async () => {
  await setWallet(5000);
  const walletBody = prepaid("wallet", 700, "case-g-wallet");
  const results = await Promise.all([api("POST", "/expenses", walletBody), api("POST", "/expenses", walletBody)]);
  assert.ok(results.every(result => result.status === 201 || result.status === 200), JSON.stringify(results.map(result => result.json)));
  const again = await api("POST", "/expenses", walletBody);
  assert.equal(again.json.duplicate, true);
  const [stored] = await Expense.find({ clientRequestId: "case-g-wallet" }).lean();
  assert.equal(await Expense.countDocuments({ clientRequestId: "case-g-wallet" }), 1);
  assert.equal(await WalletTransaction.countDocuments({ "expense.id": stored._id }), 1, "no duplicate wallet transaction");
  assert.equal(await balance(), 4300, "debited once");
  const cashBody = prepaid("cash", 200, "case-g-cash");
  await Promise.all([api("POST", "/expenses", cashBody), api("POST", "/expenses", cashBody), api("POST", "/expenses", cashBody)]);
  assert.equal(await Expense.countDocuments({ clientRequestId: "case-g-cash" }), 1);
  assert.equal(await cash(), 1500, "collected cash deducted once");
});

test("H — when the expense save fails after the balance operation, everything rolls back", async () => {
  await setWallet(5000);
  const cashBefore = await cash();
  // Force the final save to fail: the next EXP number already exists.
  const taken = await Expense.findOne({ requestedBy: user._id }).sort({ createdAt: -1 }).lean();
  const seq = Number(taken.refNo.slice(4));
  const counters = mongoose.connection.collection("expensecounters");
  const { seq: saved } = await counters.findOne({ _id: "expense" });
  for (const [source, id] of [["wallet", "case-h-wallet"], ["cash", "case-h-cash"]]) {
    await counters.updateOne({ _id: "expense" }, { $set: { seq: seq - 1 } });
    const failed = await api("POST", "/expenses", prepaid(source, 700, id));
    assert.ok(failed.status >= 400, `${source}: no misleading success (${failed.status})`);
    assert.equal(failed.json.success, false);
    assert.doesNotMatch(JSON.stringify(failed.json), /E11000|duplicate key/i, "no raw database error");
    assert.equal(await Expense.countDocuments({ clientRequestId: id }), 0, "no finalized expense");
  }
  await counters.updateOne({ _id: "expense" }, { $set: { seq: saved } });
  assert.equal(await balance(), 5000, "no unexplained wallet loss");
  assert.equal(await cash(), cashBefore, "no unexplained cash loss");
  assert.equal(await WalletTransaction.countDocuments({ "expense.refNo": { $exists: false }, user: user._id, type: "expense" }), 0);
});

test("security — other people's expenses and wallets, ids, finance routes and masking", async () => {
  const own = await Expense.findOne({ clientRequestId: "case-b" }).lean();
  // Another company's employee with the same grants.
  assert.equal((await outsider("GET", `/expenses/${own._id}`)).status, 404);
  const theirs = await outsider("GET", "/expenses/my?period=all");
  assert.equal(theirs.json.total, 0);
  assert.equal((await outsider("GET", "/expenses/wallet/me")).json.data.balance, 0, "their own (empty) wallet, never this employee's");
  assert.equal((await outsider("GET", "/expenses/wallet/me/transactions")).json.data.length, 0);
  // There is no way to name another user's wallet.
  assert.equal((await outsider("GET", `/expenses/wallet/me?user=${user._id}`)).status, 400);
  assert.equal((await outsider("GET", `/expenses/wallet/${user._id}`)).status, 404, "no route takes a wallet owner");
  // Invalid and unknown expense ids.
  assert.equal((await api("GET", "/expenses/not-an-id")).status, 400);
  assert.equal((await api("GET", `/expenses/${new mongoose.Types.ObjectId()}`)).status, 404);
  // Invalid vehicle id on a Maintenance request.
  const badVehicle = await api("POST", "/expenses", body({ category: "puncture_repair", vehicleId: "abc", clientRequestId: "sec-vehicle" }));
  assert.equal(badVehicle.status, 400);
  assert.equal(badVehicle.json.errors.vehicleId, "Invalid vehicle");
  // Permission-giver user ids: only real users of the caller's company.
  for (const [value, label] of [["abc", "malformed"], [String(new mongoose.Types.ObjectId()), "unknown"], [String(outsiderUser._id), "another company's user"]]) {
    const refused = await api("POST", "/expenses", body({ permissionFrom: "", permissionFromId: value, clientRequestId: `sec-perm-${label}` }));
    assert.equal(refused.status, 400, label);
    assert.match(refused.json.errors.permissionFrom, /valid person/, label);
  }
  const accepted = await api("POST", "/expenses", body({ permissionFrom: "", permissionFromId: String(colleagueUser._id), clientRequestId: "sec-perm-ok" }));
  assert.equal(accepted.status, 201, JSON.stringify(accepted.json));
  const stored = await Expense.findById(accepted.json.data.id).lean();
  assert.equal(String(stored.permissionFrom.user), String(colleagueUser._id));
  assert.equal(stored.permissionFrom.name, colleagueUser.fullName, "the name comes from the user record");
});

test("security — bank accounts are encrypted, masked everywhere, and never use the dev key in production", async () => {
  process.env.EXPENSE_ENC_KEY = "phase-11-test-only-key";
  try {
    const created = await api("POST", "/expenses", body({ clientRequestId: "sec-bank", payout: { method: "bank", holderName: "Test Employee", accountNumber: "001234567890", ifsc: "SBIN0001234", bankName: "SBI" } }));
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const stored = await Expense.collection.findOne({ _id: new mongoose.Types.ObjectId(created.json.data.id) });
    assert.equal(stored.payout.accountLast4, "7890");
    assert.ok(stored.payout.accountNumberEnc && !stored.payout.accountNumberEnc.includes("001234567890"), "stored encrypted");
    const responses = [created.json, (await api("GET", `/expenses/${stored._id}`)).json, (await api("GET", "/expenses/my?period=all&limit=100")).json, (await api("GET", "/expenses/my/payout")).json];
    for (const response of responses) {
      const text = JSON.stringify(response);
      assert.doesNotMatch(text, /001234567890|accountNumberEnc/);
    }
    assert.equal(responses[1].data.payout.accountNumber, "••••7890");
  } finally {
    delete process.env.EXPENSE_ENC_KEY;
  }
  const environment = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    const doc = new Expense({ payout: { method: "bank" } });
    assert.throws(() => doc.setAccountNumber("001234567890"), /EXPENSE_ENC_KEY is not configured/);
  } finally {
    process.env.NODE_ENV = environment;
  }
});
