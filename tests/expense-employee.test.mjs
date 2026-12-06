// Expenses → Expense: the signed-in employee's own requests, wallet and collected cash.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startTestApp, client, createUserAndLogin, jpegBlob } from "./helpers/harness.mjs";

let ctx, Expense, Wallet, WalletTransaction, User, Vehicle, Category, RolePermission;
let employee, employeeUser, colleague, colleagueUser, viewOnly, viewOnlyUser, tracker, denied, vehicle;

const TENANT = "Employee Expense Tenant";
const request = (overrides = {}) => ({
  category: "petrol_commercial", amount: 450, note: "Petrol for airport drop", permissionFrom: "sazzat",
  payTo: "self", payout: { method: "upi_number", mobile: "9864012345", holderName: "Test Employee" }, ...overrides,
});
const form = (fields, files = {}) => {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.append(key, typeof value === "object" ? JSON.stringify(value) : String(value));
  for (const [key, blob] of Object.entries(files)) body.append(key, blob, `${key}.jpg`);
  return body;
};
const cashOf = async id => (await User.collection.findOne({ _id: id })).collectionStats?.cash?.amount;

before(async () => {
  ctx = await startTestApp({ EXPENSE_ENC_KEY: "test-shared-key" });
  ({ default: Expense, Wallet, WalletTransaction } = await import("../src/models/Expense.js"));
  ({ default: User } = await import("../src/models/user.model.js"));
  ({ default: Vehicle } = await import("../src/models/vehicle.model.js"));
  ({ default: Category } = await import("../src/models/ExpenseCategory.js"));
  ({ default: RolePermission } = await import("../src/models/rolePermission.model.js"));
  const login = async (role, permissions) => {
    const account = await createUserAndLogin(ctx.base, { role, businessName: TENANT });
    const user = await User.findOne({ email: account.email });
    await ctx.mongoose.model("RbacAuditLog").create({ businessName:TENANT, actor:user._id, action:"user.created", targetType:"user", targetUser:user._id, changes:{} });
    if (permissions) await RolePermission.findOneAndUpdate({ businessName: TENANT, role }, { $set: { permissions, updatedBy: user._id } }, { upsert: true });
    return { api: client(ctx.base, account.token), user };
  };
  ({ api: employee, user: employeeUser } = await login("FIELD_EXECUTIVE", { "page.expense.view": true, "page.expense.create": true }));
  ({ api: colleague, user: colleagueUser } = await login("INSPECTOR"));
  ({ api: viewOnly, user: viewOnlyUser } = await login("DRIVER_COORDINATOR", { "page.expense.view": true }));
  ({ api: tracker } = await login("FINANCE_EXECUTIVE", { "page.trackExpenses.view": true }));
  ({ api: denied } = await login("OPERATIONS", {}));
  vehicle = await Vehicle.collection.insertOne({ company: employeeUser._id, createdBy: employeeUser._id, vehicleName: "Innova Crysta", vehicleNumber: "AS01AB1234", manufacturer: "Toyota", model: "Innova", isDeleted: false });
}, { timeout: 120000 });
after(async () => { await ctx?.stop(); });

test("employee routes use their own grants; static paths are never captured by /:id", async () => {
  for (const path of ["/expenses/my", "/expenses/my/payout", "/expenses/wallet/me", "/expenses/wallet/me/transactions"]) {
    assert.equal((await employee("GET", path)).status, 200, path);
    assert.equal((await viewOnly("GET", path)).status, 200, path);
    assert.equal((await denied("GET", path)).status, 403, path);
    assert.equal((await tracker("GET", path)).status, 403, `${path}: Track Expenses alone is not the employee page`);
  }
  assert.equal((await client(ctx.base)("GET", "/expenses/my")).status, 401);
  // Create needs Expense Create, not just View.
  assert.equal((await viewOnly("POST", "/expenses", request())).status, 403);
  assert.equal((await viewOnly("POST", "/expenses/categories", { label: "Parking" })).status, 403);
  assert.equal(await Expense.countDocuments(), 0);
  // Track Expenses list and summary stay tracking-only.
  assert.equal((await employee("GET", "/expenses")).status, 403);
  assert.equal((await employee("GET", "/expenses/summary")).status, 403);
  // New team finance routes require a separate grant; unsupported methods remain absent.
  for (const path of ["/expenses/wallet/topup", "/expenses/wallet/deduct", "/expenses/abc/approve"]) {
    assert.equal((await employee("POST", path, { amount: 1 })).status, path.endsWith("approve") ? 404 : 403, path);
  }
  assert.equal((await employee("GET", "/expenses/team")).status, 403);
});

test("metadata returns the supplied form fields and the signed-in employee", async () => {
  const meta = (await employee("GET", "/expenses/meta")).json.data;
  const model = await import("../src/models/Expense.js");
  assert.equal(meta.user.name, employeeUser.fullName);
  assert.equal(String(meta.user.id), String(employeeUser._id));
  assert.equal(meta.expenseMaxDays, 60);
  assert.deepEqual(meta.permissionGivers, model.PERMISSION_GIVERS);
  assert.deepEqual(meta.walletMethods, model.WALLET_METHODS);
  assert.deepEqual(meta.statuses, ["requested", "approved", "rejected", "transferred"]);
  assert.deepEqual(meta.sources, ["request", "wallet", "cash"]);
  for (const key of ["categories", "categoryList", "mainCategories", "payTo", "payeeTypes", "payoutMethods", "transferMethods"]) assert.ok(Array.isArray(meta[key]), key);
  assert.equal(meta.canManage, false);
  assert.equal(meta.bankPayoutAvailable, true, "the fake shared key is configured before the model loads");
  assert.equal((await denied("GET", "/expenses/meta")).status, 403);
});

test("a payment request is created, idempotent, listed as the caller's own and masked", async () => {
  const body = request({ clientRequestId: "req-one" });
  const created = await employee("POST", "/expenses", body);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const row = created.json.data;
  assert.match(row.refNo, /^EXP-\d{5}$/);
  assert.match(row.id, /^[a-f\d]{24}$/);
  assert.equal(row.status, "requested");
  assert.equal(row.source, "request");
  assert.equal(row.permissionFrom, "Sazzat", "known permission givers keep their exact spelling");
  assert.equal(row.memberName, employeeUser.fullName);
  assert.equal(row.payout.mobile, "••••2345");

  const again = await employee("POST", "/expenses", body);
  assert.equal(again.status, 200);
  assert.equal(again.json.duplicate, true);
  assert.equal(again.json.data.id, row.id);
  assert.equal(await Expense.countDocuments({ requestedBy: employeeUser._id }), 1);

  // Static GET /my is the list; /:id opens the record by its MongoDB id.
  const mine = await employee("GET", "/expenses/my?period=all");
  assert.equal(mine.json.total, 1);
  assert.equal(mine.json.data[0].id, row.id);
  const detail = await employee("GET", `/expenses/${row.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.data.refNo, row.refNo);
  assert.equal(detail.json.data.payout.mobile, "••••2345");
  // Someone else's request is invisible to an Expense-only viewer…
  assert.equal((await colleague("GET", `/expenses/${row.id}`)).status, 403);
  assert.equal((await viewOnly("GET", `/expenses/${row.id}`)).status, 404);
  assert.equal((await viewOnly("GET", "/expenses/my?period=all")).json.total, 0);
  // …while Track Expenses keeps its tenant-wide view.
  assert.equal((await tracker("GET", `/expenses/${row.id}`)).status, 200);
  assert.equal((await employee("GET", `/expenses/${row.refNo}`)).status, 400, "the EXP reference is not an id");
});

test("field-wise validation messages match the supplied controller", async () => {
  const response = await employee("POST", "/expenses", { category: "nope", amount: -1, note: "x", payTo: "other", payee: { type: "alien" }, payout: { method: "upi_number", mobile: "12345", holderName: "A" }, expenseAt: "2099-01-01T00:00:00Z" });
  assert.equal(response.status, 400);
  assert.equal(response.json.message, "Please fix the highlighted fields");
  for (const key of ["category", "amount", "note", "permissionFrom", "payeeType", "payeeName", "mobile", "holderName", "expenseAt"]) assert.ok(response.json.errors[key], key);
});

test("bank transfer is refused until the shared encryption key is configured", async () => {
  const bank = request({ payout: { method: "bank", accountNumber: "50200012345678", confirmAccount: "50200012345678", ifsc: "HDFC0001234", holderName: "Test Employee" } });
  delete process.env.EXPENSE_ENC_KEY;
  const refused = await employee("POST", "/expenses", bank);
  assert.equal(refused.status, 400);
  assert.match(refused.json.errors.method, /website/);
  process.env.EXPENSE_ENC_KEY = "test-shared-key";
  try {
    const created = await employee("POST", "/expenses", { ...bank, clientRequestId: "bank-ok" });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.data.payout.accountNumber, "••••5678");
    const stored = await Expense.collection.findOne({ _id: new ctx.mongoose.Types.ObjectId(created.json.data.id) });
    assert.ok(stored.payout.accountNumberEnc && !stored.payout.accountNumberEnc.includes("50200012345678"));
    // Pre-fill never reveals the full account number on the website.
    const last = await employee("GET", "/expenses/my/payout");
    assert.equal(last.json.data.method, "bank");
    assert.equal(last.json.data.accountNumber, "••••5678");
  } finally { process.env.EXPENSE_ENC_KEY = "test-shared-key"; }
});

test("maintenance needs a vehicle and stores its snapshot", async () => {
  const missing = await employee("POST", "/expenses", request({ category: "puncture_repair" }));
  assert.equal(missing.status, 400);
  assert.equal(missing.json.errors.vehicleId, "Select the vehicle");
  const created = await employee("POST", "/expenses", request({ category: "puncture_repair", vehicleId: String(vehicle.insertedId), clientRequestId: "maint" }));
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.deepEqual(created.json.data.vehicle, { id: String(vehicle.insertedId), number: "AS01AB1234", name: "Innova Crysta" });
  const search = await employee("GET", "/expenses/my?period=all&search=as01%20ab");
  assert.deepEqual(search.json.data.map(row => row.id), [created.json.data.id]);
});

test("collected cash is really deducted, atomically, and never overspent", async () => {
  await User.collection.updateOne({ _id: employeeUser._id }, { $set: { collectionStats: { cash: { amount: 500 }, totalAmount: 500 } } });
  assert.equal((await employee("GET", "/expenses/wallet/me")).json.data.collectedCash, 500);
  const cash = request({ source: "cash", payTo: "self", payee: { type: "petrol_pump", name: "Indian Oil GS Road" }, payout: undefined, clientRequestId: "cash-1", amount: 200 });
  const created = await employee("POST", "/expenses", cash);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.data.source, "cash");
  assert.equal(created.json.data.payTo, "other", "prepaid spending always went to a shop or person");
  assert.equal(created.json.data.payout, null);
  assert.equal(await cashOf(employeeUser._id), 300);
  const stats = (await User.collection.findOne({ _id: employeeUser._id })).collectionStats;
  assert.equal(stats.expenseSpent, 200);
  assert.equal(stats.totalAmount, 300);
  const over = await employee("POST", "/expenses", { ...cash, clientRequestId: "cash-2", amount: 301 });
  assert.equal(over.status, 400);
  assert.match(over.json.errors.amount, /₹300/);
  assert.equal(await cashOf(employeeUser._id), 300);
});

test("wallet spending debits the balance once and records the transaction", async () => {
  const empty = await employee("POST", "/expenses", request({ source: "wallet", payee: { type: "garage", name: "Garage" }, clientRequestId: "w-0" }));
  assert.equal(empty.status, 400);
  assert.match(empty.json.errors.source, /wallet is empty/);
  await Wallet.collection.insertOne({ user: employeeUser._id, userName: employeeUser.fullName, balance: 1000, credited: 1000, spent: 0, refunded: 0, deducted: 0 });
  const created = await employee("POST", "/expenses", request({ source: "wallet", amount: 250, payee: { type: "garage", name: "Garage" }, clientRequestId: "w-1" }));
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const wallet = (await employee("GET", "/expenses/wallet/me")).json.data;
  assert.equal(wallet.balance, 750);
  assert.equal(wallet.spent, 250);
  const history = (await employee("GET", "/expenses/wallet/me/transactions")).json;
  assert.equal(history.wallet.balance, 750);
  assert.equal(history.data.length, 1);
  assert.equal(history.data[0].type, "expense");
  assert.equal(history.data[0].balanceAfter, 750);
  assert.equal(history.data[0].expense.refNo, created.json.data.refNo);
  const over = await employee("POST", "/expenses", request({ source: "wallet", amount: 751, payee: { type: "garage", name: "Garage" }, clientRequestId: "w-2" }));
  assert.equal(over.status, 400);
  assert.equal(await WalletTransaction.countDocuments({ user: employeeUser._id }), 1, "a refused debit leaves no transaction");
  assert.equal((await Wallet.findOne({ user: employeeUser._id })).balance, 750);
  assert.equal((await colleague("GET", "/expenses/wallet/me/transactions")).status, 403);
  assert.equal((await viewOnly("GET", "/expenses/wallet/me/transactions")).json.data.length, 0, "only the caller's own wallet");
  assert.equal((await employee("GET", "/expenses/wallet/me/transactions?before=not-a-date")).status, 400);
});

test("multipart uploads keep the QR and receipt, and failed requests delete them", async () => {
  const fields = { ...request({ clientRequestId: "qr-1" }), payout: { method: "upi_qr", holderName: "Test Employee" } };
  const created = await employee("POST", "/expenses", form(fields, { qr: jpegBlob(), receipt: jpegBlob() }));
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.data.payout.qrUri, `/expenses/${created.json.data.id}/attachments/qr`);
  assert.equal(created.json.data.receipt.url, `/expenses/${created.json.data.id}/attachments/receipt`);
  assert.ok(ctx.cloudinary.uploadOptions.slice(-2).every(options => options.folder === `my-sawari/expenses/${employeeUser.id}` && options.type === "authenticated"));
  const countBefore=await Expense.countDocuments(),removedBefore=ctx.cloudinary.destroyed.length;
  const excess=form({...fields,clientRequestId:"excess-files"},{qr:jpegBlob(),receipt:jpegBlob()});
  excess.append("receipt",jpegBlob(),"extra.jpg");
  assert.equal((await employee("POST","/expenses",excess)).status,400);
  assert.equal(await Expense.countDocuments(),countBefore);
  assert.ok(ctx.cloudinary.destroyed.length>removedBefore);
  assert.ok(ctx.cloudinary.destroyOptions.slice(removedBefore).every(options=>options.type==="authenticated"),"multer cleanup must remove the authenticated originals");
  const destroyedBefore = ctx.cloudinary.destroyed.length;
  const failed = await employee("POST", "/expenses", form({ ...fields, clientRequestId: "qr-2", note: "" }, { qr: jpegBlob(), receipt: jpegBlob() }));
  assert.equal(failed.status, 400);
  assert.equal(ctx.cloudinary.destroyed.length - destroyedBefore, 2, "orphan photos are removed");
  const missingQr = await employee("POST", "/expenses", form({ ...fields, clientRequestId: "qr-3" }));
  assert.equal(missingQr.json.errors.qr, "Upload the QR code photo");
  // Files are never uploaded for a request the caller may not make.
  const uploads = ctx.cloudinary.uploads;
  assert.equal((await viewOnly("POST", "/expenses", form(fields, { receipt: jpegBlob() }))).status, 403);
  assert.equal(ctx.cloudinary.uploads, uploads);
});

test("custom categories are created once and then reused", async () => {
  const created = await employee("POST", "/expenses/categories", { label: "Parking  Fee", mainCategory: "toll" });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.deepEqual(created.json.data, { key: "Parking Fee", label: "Parking Fee", main: "toll", custom: true, kind: "sub" });
  const reused = await employee("POST", "/expenses/categories", { label: "parking fee", mainCategory: "toll" });
  assert.equal(reused.json.reused, true);
  assert.equal(await Category.countDocuments({ labelNormalized: "parking fee" }), 1);
  assert.equal((await employee("POST", "/expenses/categories", { label: "Fuel" })).json.data.key, "fuel", "built-in mains are reused");
  assert.equal((await employee("POST", "/expenses/categories", { label: "x" })).status, 400);
  // The new category is usable immediately and shows in the employee's metadata.
  const meta = (await employee("GET", "/expenses/meta")).json.data;
  assert.ok(meta.categoryList.some(c => c.key === "Parking Fee" && c.main === "toll"));
  const spent = await employee("POST", "/expenses", request({ category: "Parking Fee", clientRequestId: "parking" }));
  assert.equal(spent.status, 201, JSON.stringify(spent.json));
  assert.equal(spent.json.data.mainCategory, "toll");
});

test("GET /my paginates, filters and keeps all-status totals for the chips", async () => {
  const all = (await employee("GET", "/expenses/my?period=all")).json;
  assert.ok(all.total >= 6);
  assert.equal(all.counts.all, all.total);
  assert.equal(all.counts.requested, all.total);
  const page = (await employee("GET", "/expenses/my?period=all&limit=2&page=2")).json;
  assert.equal(page.data.length, 2);
  assert.equal(page.hasMore, all.total > 4);
  const others = (await employee("GET", "/expenses/my?period=all&payTo=other")).json;
  assert.ok(others.data.every(row => row.payTo === "other"));
  assert.equal(others.viewTotals.other.requested.count, others.total);
  const approved = (await employee("GET", "/expenses/my?period=all&status=approved")).json;
  assert.equal(approved.total, 0);
  assert.equal(approved.counts.all, all.total, "status filters rows only");
  assert.equal((await employee("GET", "/expenses/my?period=week")).status, 400);
  assert.equal((await employee("GET", "/expenses/my?status=paid")).status, 400);
  assert.equal((await employee("GET", "/expenses/my?requestedBy=x")).status, 400, "no client-supplied scope");
  assert.equal((await employee("GET", "/expenses/my?period=custom&from=2026-12-02&to=2026-12-01")).status, 400);
});

test("GET /my summary is exact past 500 records and ignores status and search", async () => {
  // Another employee's history, inserted directly: more than the app's old 500-row cap.
  const now = new Date();
  const row = (i, fields) => ({ refNo: `EXP-SUM-${i}`, requestedBy: viewOnlyUser._id, category: "petrol_commercial", note: "Fuel", source: "request", createdAt: now, updatedAt: now, ...fields });
  let i = 0;
  const rows = [
    ...Array.from({ length: 520 }, () => row(i++, { payTo: "self", status: "requested", amount: 10 })),
    ...Array.from({ length: 3 }, () => row(i++, { payTo: "self", status: "approved", amount: 100, approvedAmount: 80 })),
    ...Array.from({ length: 2 }, () => row(i++, { payTo: "self", status: "transferred", amount: 50, approvedAmount: 50, transferredAmount: 50 })),
    row(i++, { payTo: "self", status: "rejected", amount: 30 }),
    ...Array.from({ length: 4 }, () => row(i++, { payTo: "other", status: "requested", amount: 25 })),
  ];
  await Expense.collection.insertMany(rows);
  const self = {
    requested: { amount: 5630, count: 526 }, pending: { amount: 5200, count: 520 },
    approved: { amount: 340, count: 5 }, toTransfer: { amount: 240, count: 3 },
    transferred: { amount: 100, count: 2 }, rejected: { amount: 30, count: 1 }, cut: 60,
  };
  const mine = (await viewOnly("GET", "/expenses/my?period=month&payTo=self&limit=20")).json;
  assert.deepEqual(mine.summary, self, "approved includes transferred; toTransfer does not");
  assert.equal(mine.total, 526);
  assert.equal(mine.data.length, 20);
  assert.deepEqual(mine.viewTotals.self, self);
  assert.equal(mine.viewTotals.other.requested.amount, 100);
  const approved = (await viewOnly("GET", "/expenses/my?period=month&payTo=self&status=approved")).json;
  assert.deepEqual(approved.summary, self, "status narrows rows only");
  assert.equal(approved.total, 3);
  assert.equal(approved.counts.all, 526);
  const searched = (await viewOnly("GET", "/expenses/my?period=month&payTo=self&search=no-such-note")).json;
  assert.deepEqual(searched.summary, self, "search narrows rows only");
  assert.equal(searched.total, 0);
  assert.equal(searched.counts.all, 0);
  const others = (await viewOnly("GET", "/expenses/my?period=month&payTo=other")).json;
  assert.equal(others.summary.requested.amount, 100);
  assert.equal(others.summary.requested.count, 4);
  // The employee's own totals never include this colleague's records.
  const own = (await employee("GET", "/expenses/my?period=month")).json;
  assert.ok(own.summary.requested.count < 500);
});

test("GET /my advanced filters, validated sorting and filter options", async () => {
  const at = value => new Date(`${value}+05:30`);
  const vehicleId = vehicle.insertedId;
  const row = (ref, fields) => ({ refNo: `EXP-F-${ref}`, requestedBy: viewOnlyUser._id, payTo: "self", status: "requested", category: "petrol_commercial", mainCategory: "fuel", updatedAt: new Date(), ...fields });
  await Expense.collection.insertMany([
    row("A", { amount: 100, source: "request", payout: { method: "upi_qr", holderName: "A" }, permissionFrom: { name: "Sazzat" }, note: "Puncture", mainCategory: "maintenance", vehicle: { id: vehicleId, number: "AS01ZZ9999", name: "Dzire" }, expenseAt: at("2025-01-05T10:00:00"), createdAt: at("2025-01-06T12:00:00") }),
    row("B", { amount: 250, source: "wallet", permissionFrom: { name: "Ashadul Hussain" }, note: "Toll", createdAt: at("2025-01-10T09:00:00") }),
    row("C", { amount: 40, source: "cash", permissionFrom: { name: "Custom Boss" }, note: "Tea", expenseAt: at("2025-01-02T08:00:00"), createdAt: at("2025-01-03T08:00:00") }),
    row("D", { amount: 75, payout: { method: "cash", holderName: "D" }, permissionFrom: { name: "Sazzat" }, note: "Old record", expenseAt: at("2025-01-19T08:00:00"), createdAt: at("2025-01-20T08:00:00") }),
  ]);
  const refs = async query => {
    const response = await viewOnly("GET", `/expenses/my?period=custom&from=2025-01-01&to=2025-01-31&${query}`);
    assert.equal(response.status, 200, `${query}: ${JSON.stringify(response.json)}`);
    return response.json.data.map(e => e.refNo.slice(-1)).join("");
  };
  assert.equal(await refs(""), "DBAC", "latest requests first by default");
  assert.equal(await refs("sort=oldest"), "CABD");
  assert.equal(await refs("sort=amountHigh"), "BADC");
  assert.equal(await refs("sort=amountLow"), "CDAB");
  assert.equal(await refs("sort=expenseDate"), "DACB", "records without a spent date sort last");
  assert.equal(await refs("source=request"), "DA", "records from before sources count as requests");
  assert.equal(await refs("source=wallet"), "B");
  assert.equal(await refs("method=upi_qr"), "A");
  assert.equal(await refs("minAmount=75&maxAmount=100"), "DA");
  assert.equal(await refs("permissionFrom=sazzat"), "DA");
  assert.equal(await refs("permissionFrom=Custom%20Boss"), "C");
  assert.equal(await refs("spentFrom=2025-01-05&spentTo=2025-01-10"), "BA", "spent date falls back to the request date");
  assert.equal(await refs("spentTo=2025-01-04"), "C");
  assert.equal(await refs(`vehicleId=${vehicleId}`), "A");
  assert.equal(await refs("search=as01%20zz"), "A");
  assert.equal(await refs("search=dzire"), "A");
  assert.equal(await refs("search=custom%20boss"), "C", "permission giver");
  assert.equal(await refs("search=EXP-F-B"), "B", "reference");
  assert.equal(await refs("search=maint"), "A", "main category");
  assert.equal(await refs("search=(tea"), "", "search input is escaped");
  assert.equal(await refs("search=tea&limit=1&page=1"), "C", "search runs before pagination");
  const wallet = (await viewOnly("GET", "/expenses/my?period=custom&from=2025-01-01&to=2025-01-31&source=wallet")).json;
  assert.deepEqual([wallet.total, wallet.counts.all, wallet.counts.requested], [1, 1, 1], "counts follow the filters");
  assert.equal(wallet.sort, "latest");
  assert.ok(wallet.filterOptions.vehicles.some(v => v.id === String(vehicleId) && v.number === "AS01ZZ9999"));
  assert.ok(wallet.filterOptions.permissionFrom.includes("Custom Boss"));
  assert.ok(wallet.filterOptions.permissionFrom.includes("Sazzat"));
  for (const query of ["sort=newest", "minAmount=-1", "minAmount=abc", "minAmount=200&maxAmount=100", "spentFrom=2025-02-30", "spentFrom=2025-01-10&spentTo=2025-01-01", "method=wallet", "source=bank", `permissionFrom=${"x".repeat(81)}`]) {
    assert.equal((await viewOnly("GET", `/expenses/my?${query}`)).status, 400, query);
  }
  // Another employee never sees these records or their filter choices.
  const own = (await employee("GET", "/expenses/my?period=custom&from=2025-01-01&to=2025-01-31")).json;
  assert.equal(own.total, 0);
  assert.ok(!own.filterOptions.permissionFrom.includes("Custom Boss"));
});

test("GET /vehicles lists non-removed fleet vehicles for the Maintenance picker", async () => {
  await Vehicle.collection.insertMany([
    { company: colleagueUser._id, vehicleName: "Swift Dzire", vehicleNumber: "AS01CD5678", manufacturer: "Maruti", model: "Dzire", isDeleted: false },
    { company: employeeUser._id, vehicleName: "Removed Car", vehicleNumber: "AS01XX0000", isDeleted: true },
  ]);
  const all = await employee("GET", "/expenses/vehicles");
  assert.equal(all.status, 200, JSON.stringify(all.json));
  const numbers = all.json.data.map(v => v.number);
  assert.ok(numbers.includes("AS01AB1234"));
  assert.ok(numbers.includes("AS01CD5678"), "unified fleet: another company's vehicle is listed");
  assert.ok(!numbers.includes("AS01XX0000"), "removed vehicles are excluded");
  assert.deepEqual(Object.keys(all.json.data[0]).sort(), ["id", "manufacturer", "model", "name", "number"]);
  const found = (await employee("GET", "/expenses/vehicles?search=as01%20cd")).json.data;
  assert.deepEqual(found.map(v => [v.number, v.name, v.manufacturer, v.model]), [["AS01CD5678", "Swift Dzire", "Maruti", "Dzire"]]);
  assert.deepEqual((await employee("GET", "/expenses/vehicles?search=maruti")).json.data.map(v => v.number), ["AS01CD5678"]);
  assert.equal((await employee("GET", "/expenses/vehicles?search=(")).status, 200, "search input is escaped");
  const limited = (await employee("GET", "/expenses/vehicles?limit=1")).json;
  assert.equal(limited.data.length, 1);
  assert.equal(limited.hasMore, true);
  assert.equal((await employee("GET", "/expenses/vehicles?limit=51")).status, 400);
  assert.equal((await employee("GET", "/expenses/vehicles?company=x")).status, 400);
  assert.equal((await viewOnly("GET", "/expenses/vehicles")).status, 403, "only people who can send requests");
  assert.equal((await denied("GET", "/expenses/vehicles")).status, 403);
});

test("wallet and collected-cash expenses commit atomically: a failed save deducts nothing and keeps no photos", async () => {
  // Real unique indexes (production has them; tests skip autoIndex) and a
  // counter pointed at a number already used, so the save fails mid-transaction.
  await Expense.createIndexes();
  await WalletTransaction.createIndexes();
  const counters = Expense.db.collection("expensecounters");
  const seqOf = refNo => Number(refNo.slice(4));
  const wallet = async () => (await Wallet.collection.findOne({ user: employeeUser._id })).balance;
  const stats = async () => (await User.collection.findOne({ _id: employeeUser._id })).collectionStats;

  const usedTx = await WalletTransaction.findOne({ refNo: /^WAL-/ }).lean();
  await counters.updateOne({ _id: "wallet" }, { $set: { seq: seqOf(usedTx.refNo) - 1 } }, { upsert: true });
  const balance = await wallet(), txCount = await WalletTransaction.countDocuments(), destroyed = ctx.cloudinary.destroyed.length;
  const { payout: _unused, ...fields } = request({ source: "wallet", amount: 100, payee: { type: "garage", name: "Garage" }, clientRequestId: "atomic-w" });
  const failed = await employee("POST", "/expenses", form(fields, { receipt: jpegBlob() }));
  assert.ok(failed.status >= 400 && !failed.json?.errors, `expected a save failure, got ${failed.status} ${JSON.stringify(failed.json)}`);
  assert.equal(await wallet(), balance, "the wallet debit was rolled back");
  assert.equal(await WalletTransaction.countDocuments(), txCount, "no wallet transaction");
  assert.equal(await Expense.countDocuments({ clientRequestId: "atomic-w" }), 0, "no expense");
  assert.equal(ctx.cloudinary.destroyed.length, destroyed + 1, "the unused receipt photo is deleted");
  await counters.updateOne({ _id: "wallet" }, { $set: { seq: 90000 } });

  const usedExpense = await Expense.findOne({ refNo: /^EXP-\d+$/ }).lean();
  await counters.updateOne({ _id: "expense" }, { $set: { seq: seqOf(usedExpense.refNo) - 1 } }, { upsert: true });
  const before = await stats();
  const cash = await employee("POST", "/expenses", request({ source: "cash", amount: 50, payout: undefined, payee: { type: "petrol_pump", name: "Indian Oil" }, clientRequestId: "atomic-c" }));
  assert.ok(cash.status >= 400 && !cash.json?.errors, `expected a save failure, got ${cash.status} ${JSON.stringify(cash.json)}`);
  assert.deepEqual(await stats(), before, "collected cash, total and expenseSpent are untouched");
  assert.equal(await Expense.countDocuments({ clientRequestId: "atomic-c" }), 0);
  await counters.updateOne({ _id: "expense" }, { $set: { seq: 90000 } });

  // With the counter fixed the same requests succeed, once.
  const retried = await employee("POST", "/expenses", form(fields, { receipt: jpegBlob() }));
  assert.equal(retried.status, 201, JSON.stringify(retried.json));
  assert.equal(await wallet(), balance - 100);
  assert.equal(await WalletTransaction.countDocuments({ "expense.id": new mongoose.Types.ObjectId(retried.json.data.id) }), 1);
  assert.equal(ctx.cloudinary.destroyed.length, destroyed + 1, "a committed expense keeps its photo");
});

test("simultaneous and repeated submits of one request create one expense and deduct once", async () => {
  const wallet = async () => (await Wallet.collection.findOne({ user: employeeUser._id })).balance;
  const start = await wallet();
  const body = request({ source: "wallet", amount: 40, payee: { type: "garage", name: "Garage" }, clientRequestId: "race-w", payout: undefined });
  const results = await Promise.all([1, 2, 3].map(() => employee("POST", "/expenses", body)));
  assert.ok(results.every(result => result.status === 200 || result.status === 201), JSON.stringify(results.map(result => [result.status, result.json?.message])));
  assert.equal(new Set(results.map(result => result.json.data.id)).size, 1, "every reply is the same expense");
  assert.equal(results.filter(result => result.status === 201).length, 1);
  assert.equal(await Expense.countDocuments({ clientRequestId: "race-w" }), 1);
  assert.equal(await wallet(), start - 40, "debited once");
  const id = new mongoose.Types.ObjectId(results[0].json.data.id);
  assert.equal(await WalletTransaction.countDocuments({ "expense.id": id }), 1);

  // A retry after a timeout returns the saved request and changes nothing.
  const again = await employee("POST", "/expenses", body);
  assert.equal(again.status, 200);
  assert.equal(again.json.duplicate, true);
  assert.equal(await wallet(), start - 40);

  const cashBefore = await cashOf(employeeUser._id);
  const cashBody = request({ source: "cash", amount: 10, payee: { type: "petrol_pump", name: "Indian Oil" }, clientRequestId: "race-c", payout: undefined });
  const cash = await Promise.all([1, 2].map(() => employee("POST", "/expenses", cashBody)));
  assert.ok(cash.every(result => result.status < 300));
  assert.equal(await Expense.countDocuments({ clientRequestId: "race-c" }), 1);
  assert.equal(await cashOf(employeeUser._id), cashBefore - 10, "collected cash deducted once");
});

test("requests are always created for the signed-in employee, as requested, with an EXP reference", async () => {
  const created = await employee("POST", "/expenses", request({ clientRequestId: "owner-check", requestedBy: String(colleagueUser._id), status: "approved", approvedAmount: 450, refNo: "EXP-HACK" }));
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const stored = await Expense.findById(created.json.data.id).lean();
  assert.equal(String(stored.requestedBy), String(employeeUser._id), "never on behalf of someone else");
  assert.equal(stored.status, "requested", "no client-chosen status");
  assert.equal(stored.approvedAmount, undefined);
  assert.match(stored.refNo, /^EXP-\d{5,}$/);
});

test("wallet history pages by cursor without skipping equal timestamps and filters money in / out first", async () => {
  const at = new Date("2026-11-20T10:00:00.000Z");
  const types = ["topup", "expense", "refund", "deduct", "expense", "topup", "expense"];
  const docs = types.map((type, index) => ({ _id: new mongoose.Types.ObjectId(), user: viewOnlyUser._id, type, amount: 10 + index, balanceAfter: 100 + index, refNo: `WAL-P10-${index}`, createdAt: index < 5 ? at : new Date(at.getTime() - index * 1000), updatedAt: at }));
  await WalletTransaction.collection.insertMany(docs);
  const page = async query => (await viewOnly("GET", `/expenses/wallet/me/transactions?${query}`)).json;
  // Walk every page of two: each record exactly once, newest first.
  const seen = [];
  let cursor = "";
  for (let guard = 0; guard < 10; guard += 1) {
    const result = await page(`limit=2${cursor}`);
    seen.push(...result.data.map(tx => tx.refNo));
    assert.equal(result.hasMore, Boolean(result.nextCursor));
    if (!result.hasMore) break;
    cursor = `&before=${encodeURIComponent(result.nextCursor.before)}&beforeId=${result.nextCursor.beforeId}`;
  }
  assert.equal(seen.length, docs.length);
  assert.equal(new Set(seen).size, docs.length, "no record repeated or skipped at the shared timestamp");
  // Direction filters before pagination, so a page is never short of matches.
  const moneyIn = await page("direction=in&limit=2");
  assert.deepEqual(moneyIn.data.map(tx => tx.type).sort(), ["refund", "topup"]);
  assert.equal(moneyIn.hasMore, true);
  const restIn = await page(`direction=in&limit=2&before=${encodeURIComponent(moneyIn.nextCursor.before)}&beforeId=${moneyIn.nextCursor.beforeId}`);
  assert.deepEqual(restIn.data.map(tx => tx.type), ["topup"]);
  assert.equal(restIn.hasMore, false);
  const out = await page("direction=out&limit=50");
  assert.equal(out.data.length, 4);
  assert.ok(out.data.every(tx => ["expense", "deduct"].includes(tx.type)));
  // The original `before` contract still works on its own.
  assert.equal((await page(`before=${encodeURIComponent(at.toISOString())}`)).data.length, 2);
  for (const bad of ["direction=sideways", "beforeId=abc&before=2026-01-01", `beforeId=${docs[0]._id}`, "before=2026-01-01&before=2026-01-02"]) {
    assert.equal((await viewOnly("GET", `/expenses/wallet/me/transactions?${bad}`)).status, 400, bad);
  }
  // Another employee's history is never reachable.
  assert.ok((await employee("GET", "/expenses/wallet/me/transactions?limit=200")).json.data.every(tx => !tx.refNo.startsWith("WAL-P10")));
  await WalletTransaction.collection.deleteMany({ refNo: /^WAL-P10/ });
});

test("expense details show the owner's verified funding records and stay owner-scoped", async () => {
  const wallet = await Expense.findOne({ requestedBy: employeeUser._id, source: "wallet" }).lean();
  const cash = await Expense.findOne({ requestedBy: employeeUser._id, source: "cash" }).lean();
  const own = (await employee("GET", `/expenses/${wallet._id}`)).json.data;
  const debit = await WalletTransaction.findOne({ "expense.id": wallet._id, type: "expense" }).lean();
  assert.equal(own.funding.source, "wallet");
  assert.equal(own.funding.debit.refNo, debit.refNo);
  assert.equal(own.funding.debit.amount, wallet.amount);
  assert.equal(own.funding.refund, null, "no refund is claimed without a refund record");
  // A refund written by the mobile backend on rejection is shown as recorded.
  await WalletTransaction.collection.insertOne({ user: employeeUser._id, type: "refund", amount: wallet.amount, balanceAfter: 999, refNo: "WAL-REFUND-1", expense: { id: wallet._id, refNo: wallet.refNo }, by: { name: "Finance" }, createdAt: new Date(), updatedAt: new Date() });
  const refunded = (await employee("GET", `/expenses/${wallet._id}`)).json.data.funding.refund;
  assert.deepEqual({ refNo: refunded.refNo, amount: refunded.amount, balanceAfter: refunded.balanceAfter, by: refunded.by }, { refNo: "WAL-REFUND-1", amount: wallet.amount, balanceAfter: 999, by: "Finance" });
  await WalletTransaction.collection.deleteOne({ refNo: "WAL-REFUND-1" });
  assert.deepEqual((await employee("GET", `/expenses/${cash._id}`)).json.data.funding, { source: "cash", ledger: false });
  const requestRow = await Expense.findOne({ requestedBy: employeeUser._id, source: "request", "payout.method": "upi_number" }).lean();
  const details = (await employee("GET", `/expenses/${requestRow._id}`)).json.data;
  assert.equal(details.funding, null);
  assert.match(details.payout.mobile, /^••••\d{4}$/, "UPI mobile is masked on the details page");
  assert.equal(JSON.stringify(details).includes("accountNumberEnc"), false);
  // Others in the same company cannot open it; Track Expenses keeps its shape.
  assert.equal((await viewOnly("GET", `/expenses/${wallet._id}`)).status, 404);
  assert.equal((await colleague("GET", `/expenses/${wallet._id}`)).status, 403);
  const tracked = await tracker("GET", `/expenses/${wallet._id}`);
  assert.equal(tracked.status, 200);
  assert.equal("funding" in tracked.json.data, false);
});
