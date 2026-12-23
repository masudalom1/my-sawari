import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";

let ctx, admin, viewer, denied, anon, Expense, Category, User, RolePermission, owner;
let requested, transferred, foreign, orphan;
before(async () => {
  ctx = await startTestApp({ EXPENSE_ROLE_CHECK: "false" }, { monitorCommands: true });
  ({ default: Expense } = await import("../src/models/Expense.js"));
  ({ default: Category } = await import("../src/models/ExpenseCategory.js"));
  ({ default: User } = await import("../src/models/user.model.js"));
  ({ default: RolePermission } = await import("../src/models/rolePermission.model.js"));
  anon = client(ctx.base);
  const superAdmin = await createUserAndLogin(ctx.base);
  admin = client(ctx.base, superAdmin.token);
  const staff = await createUserAndLogin(ctx.base, { role: "FINANCE_EXECUTIVE", businessName: "Expense Tenant" });
  owner = await User.findOne({ email: staff.email });
  await User.collection.updateOne({ _id:owner._id },{ $set:{ createdAt:new Date("2000-01-01T00:00:00Z") } });
  await ctx.mongoose.model("RbacAuditLog").create({ businessName:owner.businessName, actor:owner._id, action:"user.created", targetType:"user", targetUser:owner._id, changes:{}, createdAt:new Date("2000-01-01T00:00:01Z") });
  await User.updateOne({ _id: owner._id }, { $set: { fullName: "Expense Requester" } });
  await RolePermission.create({ businessName: "Expense Tenant", role: "FINANCE_EXECUTIVE", permissions: { "page.trackExpenses.view": true }, updatedBy: owner._id });
  viewer = client(ctx.base, staff.token);
  const noGrant = await createUserAndLogin(ctx.base, { role: "OPERATIONS", businessName: "Expense Tenant" });
  denied = client(ctx.base, noGrant.token);
  const other = await createUserAndLogin(ctx.base, { businessName: "Another Tenant" });
  const outside = await User.findOne({ email: other.email });
  const oid = () => new ctx.mongoose.Types.ObjectId();
  const base = { requestedBy: owner._id, requestedByName: "Stored Requester", category: "petrol_commercial", note: "Travel fuel", amount: 100, status: "requested", payTo: "self", expenseAt: new Date("2026-11-28T11:00:00Z"), createdAt: new Date("2026-11-28T11:00:00Z"), updatedAt: new Date("2026-11-28T11:00:00Z") };
  const rows = [
    { ...base, _id: oid(), refNo: "EXP-00001", category: "foods_custom", categoryLabel: "Foods", mainCategory: "others", note: "1 ltr milk", amount: 86, permissionFrom: { name: "Stored permission" }, payout: { method: "bank", holderName: "Test holder", accountLast4: "1234", accountNumberEnc: "do-not-return-encrypted-value", ifsc: "TEST0000001", bankName: "Test bank" }, receipt: { url: "https://example.test/receipt.pdf", publicId: "private-public-id" } },
    { ...base, _id: oid(), refNo: "EXP-00002", amount: 500, status: "approved", approvedAmount: 450, approveNote: "Approved less", approvedBy: { name: "Finance person" }, approvedAt: new Date("2026-11-28T11:05:00Z") },
    { ...base, _id: oid(), refNo: "EXP-00003", category: "bumper_repair", mainCategory: "maintenance", amount: 4100, approvedAmount: 4000, transferredAmount: 3900, status: "transferred", transferMethod: "wallet", source: "wallet", payTo: "other", payee: { name: "Repair garage", type: "garage" }, transferRef: "SETTLE-1", transferredBy: { name: "Finance person" }, transferredAt: new Date("2026-11-28T11:10:00Z"), vehicle: { id: oid(), number: "AS01AB1234", name: "Stored vehicle" } },
    { ...base, _id: oid(), refNo: "EXP-00004", amount: 200, status: "rejected", source: "cash", rejectReason: "Duplicate claim", rejectedBy: { name: "Finance person" } },
    { ...base, _id: oid(), refNo: "EXP-FOREIGN", requestedBy: outside._id, requestedByName: "Outside business", amount: 9999 },
    { ...base, _id: oid(), refNo: "EXP-ORPHAN", requestedBy: oid(), requestedByName: "Deleted requester snapshot", amount: 7 },
    { ...base, _id: oid(), refNo: "EXP-LEGACY", requestedByName: undefined, amount: 10, status: "transferred", source: "cash", transferMethod: "collected_cash", expenseAt: undefined, createdAt: new Date("2026-11-28T18:29:59.999Z") },
    { ...base, _id: oid(), refNo: "EXP-NEXT-IST-DAY", expenseAt: new Date("2026-11-28T18:30:00.000Z"), amount: 15 },
    { ...base, _id: oid(), refNo: "EXP-CUSTOM-MAIN", category: "legacy_food", categoryLabel: "Staff lunch", mainCategory: "Staff welfare", mainCategoryLabel: "Staff welfare", amount: 25 },
  ];
  // Raw inserts intentionally include historical records absent newer fields.
  await Expense.collection.insertMany(rows);
  [requested, , transferred, , foreign, orphan] = rows;
  await Category.collection.insertMany([
    { key: "foods_custom", label: "Foods", labelNormalized: "foods", kind: "sub", mainCategory: "others", createdBy: owner._id },
    { key: "staff_welfare", label: "Staff welfare", labelNormalized: "staff welfare", kind: "main", createdBy: owner._id },
    { key: "legacy_food", label: "Staff lunch", labelNormalized: "staff lunch", kind: "sub", mainCategory: "staff_welfare", createdBy: owner._id },
    { key: "foreign_private_category", label: "Private category", labelNormalized: "private category", kind: "main", createdBy: outside._id },
  ]);
}, { timeout: 120000 });
after(async () => { await ctx?.stop(); });

test("mounted expense routes read the existing model collections and preserve both wire formats", async () => {
  assert.equal(Expense.collection.name, "expenses");
  assert.equal(Category.collection.name, "expensecategories");
  const list = await viewer("GET", "/expenses?page=1&limit=20&search=EXP-00001");
  assert.equal(list.status, 200);
  assert.equal(list.json.page, 1);
  assert.equal(list.json.limit, 20);
  assert.equal(list.json.total, 1);
  assert.equal(list.json.hasMore, false);
  assert.equal(list.json.data[0]._id, String(requested._id));
  assert.equal(list.json.data[0].id, undefined);
  assert.equal(list.json.data[0].requestedByName, "Stored Requester");
  assert.equal(list.json.data[0].createdAt, "2026-11-28T11:00:00.000Z");
  const detail = await viewer("GET", `/expenses/${requested._id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.data.id, String(requested._id));
  assert.equal(detail.json.data.memberId, String(owner._id));
  assert.equal(detail.json.data.memberName, "Stored Requester");
  assert.equal(detail.json.data.requestedAt, "2026-11-28T11:00:00.000Z");
  assert.equal(detail.json.data._id, undefined);
  assert.equal(detail.json.data.createdAt, undefined);
  assert.equal(detail.json.data.permissionFrom, "Stored permission");
  assert.equal((await viewer("GET", "/expenses/EXP-00001")).status, 400);
  assert.equal((await viewer("GET", "/expenses")).json.limit, 20);
});

test("authentication and the dedicated view grant protect every expense read", async () => {
  for (const route of ["/expenses", "/expenses/meta", "/expenses/summary", "/expenses/report", `/expenses/${requested._id}`]) {
    assert.equal((await anon("GET", route)).status, 401);
    assert.equal((await denied("GET", route)).status, 403);
    assert.equal((await viewer("GET", route)).status, 200);
  }
});

test("Track financials and complete filtered reports count Team costs once without owner service", async () => {
  const oid = () => new ctx.mongoose.Types.ObjectId(), token = "TRACK-SEPARATED-FINANCIALS";
  const base = { requestedBy: owner._id, requestedByName: "Stored Requester", category: "bumper_repair", mainCategory: "maintenance", note: token,
    expenseAt: new Date("2026-11-28T11:00:00Z"), createdAt: new Date("2026-11-28T11:00:00Z"), source: "request" };
  const linkedId = oid();
  const rows = [
    { ...base, _id: linkedId, refNo: "EXP-REPORT-LINK", amount: 1, approvedAmount: 1, transferredAmount: 1, status: "transferred",
      receipt: { url: "https://example.test/original.png", publicId: "private-original-report" },
      ownerExpense: { origin: "TEAM_APPROVAL", accountingVersion: 2, sourceExpenseId: linkedId, partsPaise: 100, servicePaise: 6700, totalPaise: 6800,
        ownerSharePaise: 6800, companySharePaise: 0, ownerRecordId: oid(), borneBy: "owner", adjustment: { status: "PENDING" },
        receipt: { url: "https://example.test/private-owner.png", publicId: "private-owner-report" } } },
    { ...base, _id: oid(), refNo: "EXP-REPORT-REDUCED", amount: 100, approvedAmount: 80, status: "approved" },
    { ...base, _id: oid(), refNo: "EXP-REPORT-OTHER", category: "petrol_commercial", mainCategory: "fuel", amount: 150, approvedAmount: 120, transferredAmount: 120, status: "transferred", source: "wallet" },
    { ...base, _id: oid(), refNo: "EXP-REPORT-MIX", amount: 100, approvedAmount: 100, transferredAmount: 100, status: "transferred",
      ownerExpense: { origin: "TEAM_APPROVAL", accountingVersion: 2, partsPaise: 10000, servicePaise: 10000, totalPaise: 20000, ownerSharePaise: 15000, companySharePaise: 5000 } },
    { ...base, _id: oid(), refNo: "EXP-REPORT-OWNER-ONLY", recordType: "vehicle_owner", amount: 68, approvedAmount: 68, transferredAmount: 68, status: "recorded" },
  ];
  await Expense.collection.insertMany(rows);
  try {
    const list = await viewer("GET", `/expenses?search=${token}&limit=1`);
    assert.equal(list.status, 200); assert.equal(list.json.total, 4); assert.equal(list.json.data.length, 1);
    const report = await viewer("GET", `/expenses/report?search=${token}&limit=1&sort=amountAsc`);
    assert.equal(report.status, 200, JSON.stringify(report.json));
    const result = report.json.data;
    assert.equal(result.records.length, 4, "Reports must include every matching page");
    assert.deepEqual(result.records.map(row => row.amount), [1, 100, 100, 150]);
    assert.deepEqual(result.records[0].financials, { requestedAmount: 1, approvedAmount: 1, paidAmount: 1, pendingAmount: 0, difference: 0, needsReview: false });
    assert.deepEqual(result.summary.financials, { requestedAmount: 351, approvedAmount: 301, paidAmount: 221, pendingAmount: 80, difference: 50,
      needsReview: 0, missingApprovedAmount: 0, missingPaidAmount: 0, missingPendingAmount: 0 });
    assert.deepEqual(list.json.summary.financials, result.summary.financials);
    const overview = await viewer("GET", `/expenses/summary?search=${token}&status=approved`);
    assert.deepEqual(overview.json.data.financials, result.summary.financials);
    const detail = await viewer("GET", `/expenses/${linkedId}`);
    assert.deepEqual(detail.json.data.financials, result.records[0].financials);
    assert.equal(detail.json.data.maintenanceAllocation, undefined);
    assert.equal((await viewer("GET", `/expenses/${rows.at(-1)._id}`)).status, 404);
    const serialized = JSON.stringify(result);
    for (const secret of ["ownerExpense", "maintenanceAllocation", "servicePaise", "private-owner", "private-original", "payout", "accountNumber"]) assert.ok(!serialized.includes(secret), secret);
    const filtered = await viewer("GET", `/expenses/report?search=${token}&status=approved&mainCategory=maintenance&source=request&fromDate=2026-11-28&toDate=2026-11-28`);
    assert.equal(filtered.json.data.records.length, 1);
    assert.equal(filtered.json.data.summary.financials.pendingAmount, 80);
    assert.equal(filtered.json.data.filters.status, "approved");
    const noRows = await viewer("GET", `/expenses/report?search=${token}&toDate=2026-11-27`);
    assert.equal(noRows.json.data.summary.total, 0); assert.deepEqual(noRows.json.data.records, []);
    assert.equal((await viewer("GET", "/expenses/report?page=2")).status, 400);
    assert.equal((await viewer("GET", "/expenses/report?recordType=vehicle_owner")).status, 400);
    assert.equal((await viewer("GET", "/expenses/report?search=EXP-FOREIGN")).json.data.records.length, 0);
  } finally { await Expense.collection.deleteMany({ _id: { $in: rows.map(row => row._id) } }); }
});

test("Track reports preserve genuine legacy mismatches, unknown payments, zeros and exact decimal totals", async () => {
  const token = "TRACK-REPORT-HISTORICAL", oid = () => new ctx.mongoose.Types.ObjectId();
  const base = { requestedBy: owner._id, category: "petrol_commercial", note: token, source: "request", createdAt: new Date("2026-11-28T11:00:00Z") };
  const rows = [
    { ...base, _id: oid(), refNo: "EXP-REPORT-OLD", amount: 1, approvedAmount: 68, status: "approved", ownerExpense: { origin: "TEAM_APPROVAL", servicePaise: 6700 } },
    { ...base, _id: oid(), refNo: "EXP-REPORT-MISSING", amount: 50, approvedAmount: 45, status: "transferred" },
    { ...base, _id: oid(), refNo: "EXP-REPORT-ZERO", amount: 50, approvedAmount: 0, transferredAmount: 0, status: "transferred" },
    { ...base, _id: oid(), refNo: "EXP-REPORT-DECIMAL-A", amount: .1, status: "requested" },
    { ...base, _id: oid(), refNo: "EXP-REPORT-DECIMAL-B", amount: .2, status: "requested" },
  ];
  await Expense.collection.insertMany(rows);
  try {
    const report = await viewer("GET", `/expenses/report?search=${token}`);
    assert.equal(report.status, 200, JSON.stringify(report.json));
    const { records, summary } = report.json.data, byRef = ref => records.find(row => row.refNo === ref).financials;
    assert.deepEqual(byRef("EXP-REPORT-OLD"), { requestedAmount: 1, approvedAmount: 68, paidAmount: 0, pendingAmount: 68, difference: -67, needsReview: true });
    assert.equal(byRef("EXP-REPORT-MISSING").paidAmount, null); assert.equal(byRef("EXP-REPORT-MISSING").pendingAmount, null);
    assert.equal(byRef("EXP-REPORT-ZERO").paidAmount, 0); assert.equal(byRef("EXP-REPORT-ZERO").pendingAmount, 0);
    assert.equal(summary.financials.requestedAmount, 101.3);
    assert.equal(summary.financials.pendingAmount, 68.3); assert.equal(summary.financials.needsReview, 1);
    assert.equal(summary.financials.missingPaidAmount, 1); assert.equal(summary.financials.missingPendingAmount, 1);
    const stored = await Expense.collection.findOne({ _id: rows[0]._id });
    assert.equal(stored.approvedAmount, 68); assert.equal(stored.ownerExpense.servicePaise, 6700);
  } finally { await Expense.collection.deleteMany({ _id: { $in: rows.map(row => row._id) } }); }
});

test("list and overview use the entire authorized result, independently of page size", async () => {
  const { status, json, headers } = await viewer("GET", "/expenses?limit=1");
  assert.equal(status, 200);
  assert.equal(json.data.length, 1);
  assert.equal(json.total, 7);
  assert.equal(json.summary.totalAmount, 4936);
  assert.equal(json.summary.requested.amount, 126);
  assert.equal(json.summary.approved.amount, 450);
  assert.equal(json.summary.transferred.amount, 3900);
  assert.equal(json.summary.rejected.amount, 200);
  assert.equal(json.summary.missingTransferredAmount, 1);
  assert.equal(json.summary.scope, "filtered");
  assert.equal(headers.get("cache-control"), "no-store");
  assert.equal(json.hasMore, true);
});

test("overview keeps the full authorized status breakdown while the list retains its status filter", async () => {
  const expected = { requested: { count: 3, amount: 126 }, approved: { count: 1, amount: 450 }, transferred: { count: 2, amount: 3900 }, rejected: { count: 1, amount: 200 } };
  for (const status of Object.keys(expected)) {
    const query = `status=${status}&page=2&limit=1&sort=amountAsc`;
    const overview = await viewer("GET", `/expenses/summary?${query}`);
    assert.equal(overview.status, 200);
    assert.equal(overview.json.data.total, 7);
    assert.equal(overview.json.data.totalAmount, 4936);
    assert.equal(overview.json.data.scope, "filtered_all_statuses");
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(overview.json.data[key], value);
    const list = await viewer("GET", `/expenses?${query}`);
    assert.equal(list.json.total, expected[status].count);
    assert.equal(list.json.summary.total, expected[status].count);
    assert.equal(list.json.summary.scope, "filtered");
    assert.ok(list.json.data.every(row => row.status === status));
  }
});

test("overview retains search, category, source, payee and date filters when the table status has no rows", async () => {
  const query = "search=Travel%20fuel&mainCategory=fuel&category=petrol_commercial&source=request&payTo=self&fromDate=2026-11-28&toDate=2026-11-28&status=requested";
  const overview = await viewer("GET", `/expenses/summary?${query}`);
  assert.equal(overview.status, 200);
  assert.equal(overview.json.data.total, 1);
  assert.equal(overview.json.data.totalAmount, 500);
  assert.equal(overview.json.data.approved.amount, 450);
  assert.equal(overview.json.data.requested.amount, 0);
  assert.equal((await viewer("GET", `/expenses?${query}`)).json.total, 0);
  const custom = await viewer("GET", "/expenses/summary?category=Foods&search=milk&fromDate=2026-11-28&toDate=2026-11-28");
  assert.equal(custom.json.data.total, 1);
  assert.equal(custom.json.data.totalAmount, 86);
});

test("overview uses recorded approved and settled amounts once, preserving missing and zero amount distinctions", async () => {
  const token = "OVERVIEW-FINANCIAL-FIXTURES";
  const base = { requestedBy: owner._id, requestedByName: "Stored Requester", category: "petrol_commercial", note: token, source: "request", expenseAt: new Date("2026-11-28T11:00:00Z"), createdAt: new Date("2026-11-28T11:00:00Z") };
  const rows = [
    { status: "requested", amount: 100.25 },
    { status: "approved", amount: 200, approvedAmount: 180.5 },
    { status: "transferred", amount: 300, approvedAmount: 290, transferredAmount: 280.25, source: "wallet", transferMethod: "wallet" },
    { status: "rejected", amount: 50.5 },
    { status: "approved", amount: 80, approvedAmount: null },
    { status: "approved", amount: 40, approvedAmount: 0 },
    { status: "transferred", amount: 70 },
    { status: "transferred", amount: 60, transferredAmount: 0 },
    { status: "transferred", amount: 90, transferredAmount: 88.1, source: "cash", transferMethod: "collected_cash" },
    { status: "requested", amount: 9999, requestedBy: foreign.requestedBy },
  ].map((row, index) => ({ ...base, ...row, _id: new ctx.mongoose.Types.ObjectId(), refNo: `EXP-OVERVIEW-${index}` }));
  await Expense.collection.insertMany(rows);
  try {
    const { status, json } = await viewer("GET", `/expenses/summary?search=${token}&status=approved&limit=1`);
    assert.equal(status, 200);
    assert.equal(json.data.total, 9);
    assert.equal(json.data.totalAmount, 990.75);
    assert.deepEqual(json.data.requested, { count: 1, amount: 100.25 });
    assert.deepEqual(json.data.approved, { count: 3, amount: 180.5 });
    assert.deepEqual(json.data.transferred, { count: 4, amount: 368.35 });
    assert.deepEqual(json.data.rejected, { count: 1, amount: 50.5 });
    assert.equal(json.data.missingApprovedAmount, 1);
    assert.equal(json.data.missingTransferredAmount, 1);
    const filtered = await viewer("GET", `/expenses?search=${token}&status=approved&limit=1`);
    assert.equal(filtered.json.total, 3);
    assert.equal(filtered.json.summary.totalAmount, 320);
    assert.equal(filtered.json.summary.approved.amount, 180.5);
    assert.equal(filtered.json.summary.transferred.amount, 0);
  } finally {
    // Only these fixtures in the isolated harness database are removed.
    await Expense.collection.deleteMany({ _id: { $in: rows.map(row => row._id) } });
  }
});

test("tenant access applies to details and summaries, while super admin can inspect orphan snapshots", async () => {
  assert.equal((await viewer("GET", `/expenses/${foreign._id}`)).status, 404);
  assert.equal((await viewer("GET", `/expenses/${orphan._id}`)).status, 404);
  const all = await admin("GET", "/expenses");
  assert.equal(all.json.total, 9);
  const detail = await admin("GET", `/expenses/${orphan._id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.data.requester.found, false);
  assert.equal(detail.json.data.requester.name, "Deleted requester snapshot");
});

test("bank accounts stay masked and response projections exclude private storage fields", async () => {
  const detail = await viewer("GET", `/expenses/${requested._id}`);
  assert.equal(detail.json.data.payout.accountNumber, "••••1234");
  assert.equal(detail.json.data.payout.holderName, "Test holder");
  assert.equal(detail.json.data.receipt.url, `/expenses/${requested._id}/attachments/receipt`);
  assert.equal(detail.json.data.requester.role, "FINANCE_EXECUTIVE");
  const serialized = JSON.stringify(detail.json);
  for (const secret of ["do-not-return-encrypted-value", "accountNumberEnc", "private-public-id", "password", "permissionOverrides"]) assert.ok(!serialized.includes(secret));
  const list = await viewer("GET", "/expenses?search=EXP-00001");
  assert.equal(list.json.data[0].payout, undefined);
});

test("tracking projects only authorized fields from stored relationship snapshots", async () => {
  const row = {
    _id: new ctx.mongoose.Types.ObjectId(), refNo: "EXP-SNAPSHOT-PROJECTION", requestedBy: owner._id, requestedByName: "Stored Requester",
    category: "bumper_repair", mainCategory: "maintenance", amount: 86, status: "requested", note: "Snapshot projection fixture", source: "request", payTo: "other", createdAt: new Date("2026-11-28T11:00:00Z"),
    permissionFrom: { user: owner._id, name: "Stored permission giver", accountNumberEnc: "private-permission-snapshot" },
    payee: { name: "Stored vendor", type: "garage", accountNumber: "private-payee-snapshot" },
    vehicle: { id: new ctx.mongoose.Types.ObjectId(), number: "AS01AB1234", name: "Stored car", privateDetails: "private-vehicle-snapshot" },
  };
  await Expense.collection.insertOne(row);
  try {
    const list = await viewer("GET", "/expenses?search=EXP-SNAPSHOT-PROJECTION");
    const detail = await viewer("GET", `/expenses/${row._id}`);
    assert.equal(list.status, 200);
    assert.equal(detail.status, 200);
    for (const result of [list, detail]) for (const secret of ["private-permission-snapshot", "private-payee-snapshot", "private-vehicle-snapshot", "accountNumberEnc", "privateDetails"]) {
      assert.equal(JSON.stringify(result.json).includes(secret), false, "Unexpected stored snapshot fields must not reach the tracking response");
    }
    assert.deepEqual(list.json.data[0].payee, { name: "Stored vendor", type: "garage" });
    assert.deepEqual(detail.json.data.payee, { name: "Stored vendor", type: "garage" });
    assert.equal(list.json.data[0].permissionFrom.name, "Stored permission giver");
    assert.equal(list.json.data[0].vehicle.name, "Stored car");
    assert.equal(detail.json.data.vehicle.id, String(row.vehicle.id));
  } finally { await Expense.collection.deleteOne({ _id: row._id }); }
});

test("complete detail reads preserve workflow fields and mask UPI numbers on the tracking route", async () => {
  const base = { requestedBy: owner._id, requestedByName: "Stored Employee", category: "other", categoryLabel: "Other", mainCategory: "others", subCategory: "Stored custom expense", amount: 500, note: "Complete original expense description", source: "request", payTo: "other", payee: { name: "Vendor snapshot", type: "person" }, permissionFrom: { name: "Permission giver" }, permissionFromCustom: true, expenseAt: new Date("2026-11-27T11:00:00Z"), createdAt: new Date("2026-11-28T11:00:00Z"), receipt: { url: "https://res.cloudinary.com/test-cloud/image/upload/receipt.jpg", publicId: "private-receipt-id" } };
  const rows = [
    { status: "requested", payout: { method: "upi_qr", holderName: "QR receiver", qrUrl: "https://res.cloudinary.com/test-cloud/image/upload/qr.jpg" }, vehicle: { number: "AS02LEGACY", name: "Historical vehicle snapshot" } },
    { status: "approved", payout: { method: "upi_number", holderName: "UPI receiver", mobile: "9876543210" }, approvedAmount: 450, approvedBy: { name: "Different approver" }, approvedAt: new Date("2026-11-28T12:00:00Z"), approveNote: "Partial approval note" },
    { status: "transferred", payout: { method: "bank", holderName: "Bank receiver", accountLast4: "123456789012", accountNumberEnc: "private-encrypted-bank", ifsc: "TEST0123456", bankName: "Recorded bank" }, approvedAmount: 450, transferredAmount: 440, transferMethod: "upi", transferRef: "ACTUAL-TRANSFER-REF", transferredBy: { name: "Transfer actor" }, transferredAt: new Date("2026-11-28T13:00:00Z"), transferNote: "Actual transfer note", vehicle: { id: new ctx.mongoose.Types.ObjectId(), number: "AS01AB1234", name: "Stored vehicle" } },
    { status: "rejected", payout: { method: "cash", holderName: "Cash receiver" }, rejectReason: "Duplicate receipt", rejectedBy: { name: "Rejector" }, rejectedAt: new Date("2026-11-28T14:00:00Z") },
  ].map((row, index) => ({ ...base, ...row, _id: new ctx.mongoose.Types.ObjectId(), refNo: `EXP-FULL-DETAIL-${index}` }));
  await Expense.collection.insertMany(rows);
  try {
    const results = [];
    for (const row of rows) {
      const result = await viewer("GET", `/expenses/${row._id}`);
      assert.equal(result.status, 200);
      const data = result.json.data;
      results.push(data);
      assert.equal(data.id, String(row._id));
      assert.equal(data.memberId, String(owner._id));
      assert.equal(data.memberName, "Stored Employee");
      assert.equal(data.requestedAt, "2026-11-28T11:00:00.000Z");
      assert.equal(data.expenseAt, "2026-11-27T11:00:00.000Z");
      assert.equal(data.permissionFrom, "Permission giver");
      assert.equal(data.permissionFromCustom, true);
      assert.equal(data.subCategory, "Stored custom expense");
      assert.equal(data.payee.name, "Vendor snapshot");
      assert.equal(data.note, base.note);
      for (const secret of ["9876543210", "123456789012", "private-encrypted-bank", "accountNumberEnc", "private-receipt-id"]) assert.ok(!JSON.stringify(result.json).includes(secret));
    }
    assert.equal(results[0].payout.qrUri, null,"monitoring permission cannot reveal payout QR data");
    assert.equal(results[0].vehicle.id, null);
    assert.equal(results[0].vehicle.number, "AS02LEGACY");
    assert.equal(results[1].payout.mobile, "••••3210");
    assert.equal(results[1].approvedBy, "Different approver");
    assert.equal(results[1].approvedAmount, 450);
    assert.equal(results[1].approveNote, "Partial approval note");
    assert.equal(results[2].payout.accountNumber, "••••9012");
    assert.equal(results[2].transferredAmount, 440);
    assert.equal(results[2].transferMethod, "upi");
    assert.equal(results[2].payout.method, "bank");
    assert.equal(results[2].transferRef, "ACTUAL-TRANSFER-REF");
    assert.equal(results[2].vehicle.name, "Stored vehicle");
    assert.equal(results[3].rejectReason, "Duplicate receipt");
    assert.equal(results[3].rejectedBy, "Rejector");
    // The shared model's mobile response remains unchanged.
    const model = await Expense.findById(rows[1]._id);
    assert.equal(model.toClient().payout.mobile, "9876543210");
  } finally { await Expense.collection.deleteMany({ _id: { $in: rows.map(row => row._id) } }); }
});

test("search covers references, notes, stored and resolved requesters, labels and vehicles on the server", async () => {
  for (const [search, total] of [["EXP-00001", 1], ["1 ltr milk", 1], ["Stored Requester", 6], ["Expense Requester", 7], ["Foods", 1], ["Bumper Repair", 1], ["Stored permission", 1], ["AS01AB1234", 1], [".*", 0]]) {
    const result = await viewer("GET", `/expenses?limit=1&search=${encodeURIComponent(search)}`);
    assert.equal(result.status, 200, search);
    assert.equal(result.json.total, total, search);
  }
});

test("main-category search resolves verified legacy relationships without overriding a stored main category", async () => {
  const base = { requestedBy: owner._id, requestedByName: "Stored Requester", category: "pollution", note: "MAINLABEL-SEARCH", amount: 1, status: "requested", createdAt: new Date("2026-11-28T11:00:00Z") };
  const rows = [
    { ...base, _id: new ctx.mongoose.Types.ObjectId(), refNo: "EXP-SEARCH-LEGACY", permissionFrom: { name: "Supervisor permission" } },
    { ...base, _id: new ctx.mongoose.Types.ObjectId(), refNo: "EXP-SEARCH-EXPLICIT", mainCategory: "others" },
  ];
  await Expense.collection.insertMany(rows);
  try {
    const response = await viewer("GET", `/expenses?search=${encodeURIComponent("Fines & Compliance")}`);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.data.map(row => row.refNo), ["EXP-SEARCH-LEGACY"]);
    const permission = await viewer("GET", "/expenses?search=Supervisor%20permission");
    assert.deepEqual(permission.json.data.map(row => row.refNo), ["EXP-SEARCH-LEGACY"]);
  } finally {
    await Expense.collection.deleteMany({ _id: { $in: rows.map(row => row._id) } });
  }
});

test("combined filters use custom category aliases and include historical main-category omissions", async () => {
  const custom = await viewer("GET", "/expenses?mainCategory=staff_welfare&category=legacy_food&status=requested");
  assert.equal(custom.status, 200);
  assert.equal(custom.json.total, 1);
  const legacy = await viewer("GET", "/expenses?mainCategory=fuel&status=approved&source=request&payTo=self");
  assert.equal(legacy.json.total, 1);
  assert.equal(legacy.json.data[0].refNo, "EXP-00002");
  const wallet = await viewer("GET", "/expenses?source=wallet&status=transferred");
  assert.equal(wallet.json.total, 1);
  assert.equal(wallet.json.summary.totalAmount, 4100);
  assert.equal(wallet.json.summary.transferred.amount, 3900);
});

test("same-label custom subcategories keep their actual main relationships and legacy aliases", async () => {
  const categoryId = new ctx.mongoose.Types.ObjectId();
  const expenseId = new ctx.mongoose.Types.ObjectId();
  // Missing kind is a verified legacy subcategory format used by the mobile API.
  await Category.collection.insertOne({ _id: categoryId, key: "foods_workshop", label: "Foods", labelNormalized: "foods", mainCategory: "maintenance", createdBy: owner._id });
  await Expense.collection.insertOne({ _id: expenseId, refNo: "EXP-WORKSHOP-FOODS", requestedBy: owner._id, requestedByName: "Stored Requester", category: "foods_workshop", mainCategory: "maintenance", note: "Workshop lunch", amount: 37, status: "requested", createdAt: new Date("2026-11-28T11:00:00Z") });
  try {
    const all = await viewer("GET", "/expenses?category=Foods");
    assert.equal(all.json.total, 2);
    const workshop = await viewer("GET", "/expenses?mainCategory=maintenance&category=Foods");
    assert.deepEqual(workshop.json.data.map(row => row.refNo), ["EXP-WORKSHOP-FOODS"]);
    const others = await viewer("GET", "/expenses?mainCategory=others&category=Foods");
    assert.deepEqual(others.json.data.map(row => row.refNo), ["EXP-00001"]);
    const meta = await viewer("GET", "/expenses/meta");
    assert.ok(meta.json.data.categoryList.some(row => row.key === "Foods" && row.main === "maintenance" && row.aliases.includes("foods_workshop")));
  } finally {
    await Expense.collection.deleteOne({ _id: expenseId });
    await Category.collection.deleteOne({ _id: categoryId });
  }
});

test("date filters use inclusive IST dates with fallback for records missing expenseAt", async () => {
  const result = await viewer("GET", "/expenses?fromDate=2026-11-28&toDate=2026-11-28");
  assert.equal(result.status, 200);
  assert.equal(result.json.total, 6);
  const legacy = result.json.data.find(row => row.refNo === "EXP-LEGACY");
  assert.ok(legacy);
  // Raw BSON inserts store this undefined fixture field as null. The list must
  // retain that document value; only the frontend display applies the fallback.
  assert.equal(legacy.expenseAt, null);
  assert.equal(legacy.createdAt, "2026-11-28T18:29:59.999Z");
  assert.ok(!result.json.data.some(row => row.refNo === "EXP-NEXT-IST-DAY"));
});

test("combined date filters include entire IST days and use createdAt only when expenseAt is absent", async () => {
  const token = "IST-BOUNDARY-FIXTURES";
  const start = new Date("2026-11-27T18:30:00.000Z");
  const end = new Date("2026-11-28T18:29:59.999Z");
  const before = new Date("2026-11-27T18:29:59.999Z");
  const after = new Date("2026-11-28T18:30:00.000Z");
  const base = { requestedBy: owner._id, requestedByName: "Stored Requester", category: "petrol_commercial", amount: 1, note: token, status: "requested", source: "cash", payTo: "self" };
  const rows = [
    { refNo: "EXP-DATE-BEFORE", expenseAt: before, createdAt: start },
    { refNo: "EXP-DATE-START", expenseAt: start, createdAt: new Date("2026-11-30T12:00:00Z") },
    { refNo: "EXP-DATE-END", expenseAt: end, createdAt: new Date("2026-11-26T12:00:00Z") },
    { refNo: "EXP-DATE-AFTER", expenseAt: after, createdAt: end },
    { refNo: "EXP-LEGACY-START", createdAt: start },
    { refNo: "EXP-LEGACY-END", expenseAt: null, createdAt: end },
    { refNo: "EXP-LEGACY-BEFORE", createdAt: before },
    { refNo: "EXP-LEGACY-AFTER", expenseAt: null, createdAt: after },
  ].map(row => ({ ...base, ...row, _id: new ctx.mongoose.Types.ObjectId() }));
  await Expense.collection.insertMany(rows);
  try {
    const filters = `search=${token}&mainCategory=fuel&category=petrol_commercial&source=cash&payTo=self&status=requested`;
    const response = await viewer("GET", `/expenses?${filters}&fromDate=2026-11-28&toDate=2026-11-28`);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.data.map(row => row.refNo).sort(), ["EXP-DATE-END", "EXP-DATE-START", "EXP-LEGACY-END", "EXP-LEGACY-START"]);
    const summary = await viewer("GET", `/expenses/summary?${filters}&fromDate=2026-11-28&toDate=2026-11-28`);
    assert.equal(summary.json.data.total, 4);
    assert.equal((await viewer("GET", `/expenses?${filters}&fromDate=2026-11-28`)).json.total, 6);
    assert.equal((await viewer("GET", `/expenses?${filters}&toDate=2026-11-28`)).json.total, 6);
  } finally {
    await Expense.collection.deleteMany({ _id: { $in: rows.map(row => row._id) } });
  }
});

test("sorting and pagination have stable non-overlapping pages", async () => {
  const first = await viewer("GET", "/expenses?sort=amountDesc&limit=2");
  const second = await viewer("GET", "/expenses?sort=amountDesc&limit=2&page=2");
  assert.deepEqual(first.json.data.map(row => row.amount), [4100, 500]);
  assert.deepEqual(second.json.data.map(row => row.amount), [200, 86]);
  assert.equal(new Set([...first.json.data, ...second.json.data].map(row => row._id)).size, 4);
  assert.equal((await viewer("GET", "/expenses?sort=amountAsc&limit=1")).json.data[0].amount, 10);
});

test("default expense-date ordering uses createdAt as its tie-breaker across pages", async () => {
  const token = "TABLE-DEFAULT-ORDER";
  const base = { requestedBy: owner._id, requestedByName: "Stored Requester", category: "petrol_commercial", note: token, amount: 86, status: "requested" };
  const rows = [
    { refNo: "EXP-ORDER-OLD-EXPENSE", expenseAt: new Date("2026-11-27T11:00:00Z"), createdAt: new Date("2026-11-30T11:00:00Z") },
    { refNo: "EXP-ORDER-OLD-REQUEST", expenseAt: new Date("2026-11-28T11:00:00Z"), createdAt: new Date("2026-11-28T11:00:00Z") },
    { refNo: "EXP-ORDER-NEW-REQUEST", expenseAt: new Date("2026-11-28T11:00:00Z"), createdAt: new Date("2026-11-29T11:00:00Z") },
  ].map(row => ({ ...base, ...row, _id: new ctx.mongoose.Types.ObjectId() }));
  await Expense.collection.insertMany(rows);
  try {
    const first = await viewer("GET", `/expenses?search=${token}`);
    assert.equal(first.json.limit, 20);
    assert.deepEqual(first.json.data.map(row => row.refNo), ["EXP-ORDER-NEW-REQUEST", "EXP-ORDER-OLD-REQUEST", "EXP-ORDER-OLD-EXPENSE"]);
    for (let page = 1; page <= 3; page++) {
      const result = await viewer("GET", `/expenses?search=${token}&limit=1&page=${page}`);
      assert.equal(result.json.total, 3);
      assert.equal(result.json.page, page);
      assert.equal(result.json.hasMore, page < 3);
      assert.equal(result.json.data[0]._id, first.json.data[page - 1]._id);
    }
  } finally { await Expense.collection.deleteMany({ _id: { $in: rows.map(row => row._id) } }); }
});

test("metadata and static summary routes are read-only and tenant scoped", async () => {
  const meta = await viewer("GET", "/expenses/meta");
  assert.equal(meta.json.data.canManage, false);
  assert.ok(meta.json.data.mainCategories.some(row => row.key === "Staff welfare" && row.custom));
  assert.ok(meta.json.data.categoryList.some(row => row.key === "Staff lunch" && row.main === "Staff welfare"));
  assert.deepEqual(meta.json.data.categories, meta.json.data.categoryList.map(row => row.key));
  const model = await import("../src/models/Expense.js");
  assert.deepEqual(meta.json.data.mainCategories.filter(row => !row.custom), model.MAIN_CATEGORIES);
  assert.ok(meta.json.data.mainCategories.some(row => row.key === "Staff welfare" && row.aliases.includes("staff_welfare")));
  for (const [key, values] of Object.entries({ statuses: model.STATUSES, sources: model.EXPENSE_SOURCES, payoutMethods: model.PAYOUT_METHODS, payeeTypes: model.PAYEE_TYPES, transferMethods: model.TRANSFER_METHODS })) assert.deepEqual(meta.json.data[key], values);
  assert.ok(!JSON.stringify(meta.json).includes("foreign_private_category"));
  const summary = await viewer("GET", "/expenses/summary?status=rejected");
  assert.equal(summary.status, 200);
  assert.equal(summary.json.data.total, 7);
  assert.equal(summary.json.data.scope, "filtered_all_statuses");
  assert.equal(summary.json.data.rejected.amount, 200);
  for (const method of ["POST", "PATCH", "DELETE"]) {
    assert.equal((await viewer(method, `/expenses/${requested._id}/approve`, {})).status, method === "PATCH" ? 403 : 404);
  }
  assert.equal((await viewer("GET", `/expenses/${requested._id}`)).json.data.status, "requested");
});

test("metadata reads newly created mobile categories without a server restart", async () => {
  const before = await viewer("GET", "/expenses/meta");
  assert.ok(!before.json.data.categories.includes("Staff breakfast"));
  await Category.create({ key: "late_breakfast", label: "Staff breakfast", labelNormalized: "staff breakfast", mainCategory: "others", createdBy: owner._id });
  const after = await viewer("GET", "/expenses/meta");
  assert.ok(after.json.data.categories.includes("Staff breakfast"));
  assert.ok(after.json.data.categoryList.some(row => row.key === "Staff breakfast" && row.main === "others" && row.custom));
  assert.equal((await viewer("GET", "/expenses?category=Staff%20breakfast")).status, 200);
});

test("settlement details preserve requested, approved and transferred amounts separately", async () => {
  const { json } = await viewer("GET", `/expenses/${transferred._id}`);
  assert.equal(json.data.amount, 4100);
  assert.equal(json.data.approvedAmount, 4000);
  assert.equal(json.data.transferredAmount, 3900);
  assert.equal(json.data.source, "wallet");
  assert.equal(json.data.transferMethod, "wallet");
  assert.equal(json.data.transferRef, "SETTLE-1");
  assert.equal(json.data.vehicle.number, "AS01AB1234");
  assert.equal(json.data.payout, null);
});

test("input validation rejects operators, invalid dates, unknown filters and oversized pages", async () => {
  for (const query of ["status[$ne]=rejected", "search[$regex]=.*", "status=unknown", "source=unknown", "mainCategory=unknown", "category=unknown", "limit=101", "limit=0", "page=-1", "sort=__proto__", "fromDate=2026-02-30", "fromDate=2026-11-29&toDate=2026-11-28", "fields=payout.accountNumberEnc", `search=${"a".repeat(101)}`]) {
    const result = await viewer("GET", `/expenses?${query}`);
    assert.equal(result.status, 400, query);
    assert.equal(result.json.stack, null);
  }
  assert.equal((await viewer("GET", "/expenses/not-an-id")).status, 400);
});

test("empty filtered results have an honest zero summary", async () => {
  const { json } = await viewer("GET", "/expenses?search=there-is-no-such-expense");
  assert.deepEqual(json.data, []);
  assert.equal(json.total, 0);
  assert.equal(json.summary.totalAmount, 0);
  assert.equal(json.hasMore, false);
  const overview = await viewer("GET", "/expenses/summary?search=there-is-no-such-expense");
  assert.equal(overview.json.data.total, 0);
  assert.equal(overview.json.data.totalAmount, 0);
  for (const key of ["requested", "approved", "transferred", "rejected"]) assert.deepEqual(overview.json.data[key], { count: 0, amount: 0 });
});

test("server failures do not expose driver data or stacks", async () => {
  const original = Expense.aggregate;
  Expense.aggregate = () => { throw new Error("private-driver-details"); };
  try {
    for (const route of ["/expenses", "/expenses/summary"]) {
      const result = await viewer("GET", route);
      assert.equal(result.status, 500);
      assert.equal(result.json.message, "Internal Server Error");
      assert.equal(result.json.stack, null);
      assert.ok(!JSON.stringify(result.json).includes("private-driver-details"));
    }
  } finally { Expense.aggregate = original; }
});

test("disabled legacy finance checks and expense ownership cannot bypass current website permissions", async () => {
  assert.equal(process.env.EXPENSE_ROLE_CHECK, "false"); // isolated test process only
  assert.equal(owner.role, "FINANCE_EXECUTIVE");
  assert.equal(String(requested.requestedBy), String(owner._id));
  const policyQuery = { businessName: owner.businessName, role: owner.role };
  const originalPolicy = (await RolePermission.findOne(policyQuery).lean()).permissions;
  const original = (await User.findById(owner._id).lean()).permissionOverrides;
  const routes = ["/expenses", "/expenses/meta", "/expenses/summary", `/expenses/${requested._id}`];
  try {
    await RolePermission.updateOne(policyQuery, { $set: { permissions: { ...originalPolicy, "page.trackExpenses.view": false } } });
    for (const route of routes) {
      assert.equal((await viewer("GET", route)).status, 403);
      assert.equal((await viewer("HEAD", route)).status, 403);
    }
    await RolePermission.updateOne(policyQuery, { $set: { permissions: originalPolicy } });
    await User.updateOne({ _id: owner._id }, { $set: { permissionOverrides: { "page.trackExpenses.view": "deny" } } });
    for (const route of routes) assert.equal((await viewer("GET", route)).status, 403);
    assert.equal((await admin("GET", `/expenses/${requested._id}`)).status, 200);
  } finally {
    await RolePermission.updateOne(policyQuery, { $set: { permissions: originalPolicy } });
    await User.updateOne({ _id: owner._id }, original === undefined ? { $unset: { permissionOverrides: 1 } } : { $set: { permissionOverrides: original } });
  }
  for (const route of routes) assert.equal((await viewer("GET", route)).status, 200);
});

test("list, overview and detail reads share their authorized record scope", async () => {
  for (const api of [viewer, admin]) {
    const list = await api("GET", "/expenses?limit=100");
    const summary = await api("GET", "/expenses/summary");
    assert.equal(list.status, 200);
    assert.equal(summary.status, 200);
    assert.equal(list.json.data.length, list.json.total);
    assert.equal(summary.json.data.total, list.json.total);
    assert.equal(summary.json.data.totalAmount, list.json.data.reduce((total, row) => total + row.amount, 0));
    for (const row of list.json.data) assert.equal((await api("GET", `/expenses/${row._id}`)).status, 200);
  }
  for (const row of [foreign, orphan]) {
    const query = `search=${row.refNo}`;
    assert.equal((await viewer("GET", `/expenses?${query}`)).json.total, 0);
    assert.equal((await viewer("GET", `/expenses/summary?${query}`)).json.data.total, 0);
    assert.equal((await viewer("GET", `/expenses/${row._id}`)).status, 404);
    assert.equal((await admin("GET", `/expenses/${row._id}`)).status, 200);
  }
});

test("tracking rejects client-supplied scope, finance and account-reveal parameters", async () => {
  for (const query of ["revealAccount=true", "finance=true", "scope=team", "fields=+payout.accountNumberEnc", `requestedBy=${foreign.requestedBy}`, "businessName=Another%20Tenant"]) {
    for (const route of ["/expenses", "/expenses/summary", "/expenses/report", `/expenses/${requested._id}`]) {
      const result = await viewer("GET", `${route}?${query}`);
      assert.equal(result.status, 400);
      assert.equal(result.json.data, undefined);
      assert.equal(result.json.stack, null);
    }
  }
});

test("Track report limit rejects oversized results without returning a partial export", async () => {
  const original = Expense.aggregate;
  Expense.aggregate = () => ({ option: async () => [{ data: Array(5001).fill({}), summary: [] }] });
  try {
    const result = await viewer("GET", "/expenses/report");
    assert.equal(result.status, 400); assert.match(result.json.message, /5,000 records/);
    assert.equal(result.json.data, undefined);
  } finally { Expense.aggregate = original; }
});

test("tracking reads and rejected mutation attempts issue no database write commands", async () => {
  const mongo = ctx.mongoose.connection.getClient();
  const writes = [], commands = [];
  const writeCommands = new Set(["insert", "update", "delete", "findAndModify", "bulkWrite", "create", "createIndexes", "drop", "dropDatabase", "renameCollection", "collMod", "mapReduce", "commitTransaction"]);
  const listener = event => {
    commands.push(event.commandName);
    if (writeCommands.has(event.commandName) || event.commandName === "aggregate" && event.command.pipeline?.some(stage => "$out" in stage || "$merge" in stage)) writes.push(event.commandName);
  };
  mongo.on("commandStarted", listener);
  try {
    const routes = ["/expenses", "/expenses/meta", "/expenses/summary", "/expenses/report", `/expenses/${requested._id}`];
    for (const route of routes) {
      assert.equal((await viewer("GET", route)).status, 200);
      assert.equal((await viewer("HEAD", route)).status, 200);
      assert.equal((await denied("GET", route)).status, 403);
    }
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      for (const route of ["/expenses", "/expenses/meta", `/expenses/${requested._id}`, `/expenses/${requested._id}/approve`, `/expenses/${requested._id}/reject`, `/expenses/${transferred._id}/transfer`]) {
        // POST /expenses now exists for Expenses → Expense, guarded by its own
        // Create grant: a Track Expenses viewer is refused (403), still with no write.
        const expected = method === "POST" && route === "/expenses" || method === "PATCH" && /\/(approve|reject|transfer)$/.test(route) ? 403 : 404;
        assert.equal((await viewer(method, route, { amount: 1, status: "transferred", approvedAmount: 1, method: "cash", confirmed: true })).status, expected, `${method} ${route}`);
      }
    }
    assert.ok(commands.includes("find"), "The monitor must observe real database reads");
    assert.ok(commands.includes("aggregate"), "The monitor must observe the summary query");
    assert.deepEqual(writes, []);
  } finally { mongo.off("commandStarted", listener); }
  const unchanged = await Expense.findById(requested._id).lean();
  assert.equal(unchanged.amount, requested.amount);
  assert.equal(unchanged.status, "requested");
});
