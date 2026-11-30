// Payments -> Memberships page: list, KPIs, detail, export, sell/renew, revoke.
// Real app + in-memory MongoDB; every figure is checked against seeded documents.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";

const DAY = 24 * 60 * 60 * 1000;
let ctx;
let anon;
let admin;
let adminUser;
let viewer;
let seller;
let Customer, Membership, RolePermission, User, Booking;
let service;
const seeded = {};

const PAID = (amount, extra = {}) => ({
  status: "completed",
  amount,
  paymentMethod: "razorpay",
  paymentBreakdown: { cash: 0, phonePe: 0, razorpay: amount },
  paymentId: "pay_ref",
  transactionId: "order_ref",
  ...extra,
});

async function customer(mobileNumber, name, extra = {}) {
  return Customer.create({ customerName: name, mobileNumber, email: `${mobileNumber}@example.test`, ...extra });
}

async function membership(owner, fields) {
  const doc = await Membership.create({
    customerId: owner._id,
    customerName: owner.customerName,
    createdBy: "customer_app",
    totalSaved: 0,
    ...fields,
  });
  return doc;
}

async function staff(role, permissions) {
  const account = await createUserAndLogin(ctx.base, { role });
  const user = await User.findOne({ email: account.email });
  await RolePermission.findOneAndUpdate(
    { businessName: user.businessName, role },
    { $set: { permissions, updatedBy: user._id } },
    { upsert: true },
  );
  return { api: client(ctx.base, account.token), user };
}

before(async () => {
  ctx = await startTestApp();
  anon = client(ctx.base);
  ({ default: Customer } = await import("../src/models/customer.model.js"));
  ({ default: Membership } = await import("../src/models/membership.model.js"));
  ({ default: RolePermission } = await import("../src/models/rolePermission.model.js"));
  ({ default: User } = await import("../src/models/user.model.js"));
  ({ default: Booking } = await import("../src/models/booking.model.js"));
  service = await import("../src/services/membershipManagement.service.js");
  // The shared collection's unique indexes exist in production; build them here.
  await Membership.createIndexes();

  const superAdmin = await createUserAndLogin(ctx.base);
  admin = client(ctx.base, superAdmin.token);
  adminUser = await User.findOne({ email: superAdmin.email });
  ({ api: viewer } = await staff("FINANCE_EXECUTIVE", { "page.memberships.view": true }));
  ({ api: seller } = await staff("OPERATIONS", {
    "page.memberships.view": true,
    "page.memberships.create": true,
  }));

  const now = Date.now();
  const amit = await customer("7091132080", "Amit Raj");
  seeded.active = await membership(amit, {
    membershipId: "MEM-ACTIVE",
    plan: "plus",
    createdBy: "operation_app",
    createdByUser: adminUser._id,
    createdByName: adminUser.fullName,
    activatedAt: new Date(now - 10 * DAY),
    expiresAt: new Date(now + 355 * DAY),
    totalSaved: 720,
    payment: PAID(1999, { paymentMethod: "cash", paymentBreakdown: { cash: 1999, phonePe: 0, gpay: 0, razorpay: 0 }, paidAt: new Date(now - 10 * DAY) }),
  });
  const soon = await customer("8753897812", "Tafazul Ahmed");
  seeded.expiring = await membership(soon, {
    membershipId: "MEM-SOON",
    plan: "starter",
    activatedAt: new Date(now - 350 * DAY),
    expiresAt: new Date(now + 15 * DAY),
    totalSaved: 100,
    payment: PAID(999, { paidAt: new Date(now - 350 * DAY) }),
  });
  const lapsed = await customer("8638026032", "Anupam Bhattacharyya");
  seeded.expired = await membership(lapsed, {
    membershipId: "MEM-EXPIRED",
    plan: "pro",
    activatedAt: new Date(now - 400 * DAY),
    expiresAt: new Date(now - 35 * DAY),
    totalSaved: 2500,
    payment: PAID(2999, { paidAt: new Date(now - 400 * DAY) }),
  });
  const revokedOwner = await customer("9000000011", "Revoked Rider");
  seeded.revoked = await membership(revokedOwner, {
    membershipId: "MEM-REVOKED",
    plan: "plus",
    activatedAt: new Date(now - 20 * DAY),
    expiresAt: new Date(now - 2 * DAY),
    revokedAt: new Date(now - 2 * DAY),
    revokedByName: "Earlier Admin",
    revokeReason: "Duplicate purchase",
    payment: PAID(1999, { paidAt: new Date(now - 20 * DAY) }),
  });
  const pendingOwner = await customer("9000000012", "Pending Payer");
  seeded.pending = await membership(pendingOwner, {
    membershipId: "MEM-PENDING",
    plan: "pro",
    activatedAt: new Date(now - DAY),
    expiresAt: new Date(now + 364 * DAY),
    payment: { status: "pending", amount: 2999 },
  });
  const failedOwner = await customer("9000000013", "Failed Payer");
  seeded.failed = await membership(failedOwner, {
    membershipId: "MEM-FAILED",
    plan: "starter",
    activatedAt: new Date(now - DAY),
    expiresAt: new Date(now + 364 * DAY),
    payment: { status: "failed", amount: 999 },
  });
  const futureOwner = await customer("9000000014", "Future Starter");
  seeded.scheduled = await membership(futureOwner, {
    membershipId: "MEM-FUTURE",
    plan: "pro",
    activatedAt: new Date(now + 5 * DAY),
    expiresAt: new Date(now + 370 * DAY),
    payment: PAID(2999, { paidAt: new Date(now) }),
  });
  seeded.noMembership = await customer("9000000015", "Walk In");
  await customer("9000000016", "Twin One");
  await customer("9000000016", "Twin Two");

  // Customer bookings with recorded discounts, but no saved membership/term
  // relationship. Neither the phone match nor a discount verifies attribution.
  await Booking.collection.insertMany([
    {
      company: adminUser._id, createdBy: adminUser._id, bookingCode: "BK-MEM-1", customerName: "Amit Raj",
      mobileNumber: "7091132080", vehicleName: "Swift", vehicleNumber: "AS01AA0001", status: "completed",
      bookingSource: "dashboard", fromDate: new Date(now - 8 * DAY), toDate: new Date(now - 6 * DAY),
      payment: { totalAmount: 4000, membershipDiscount: 400 }, isDeleted: false, createdAt: new Date(now - 9 * DAY),
    },
    {
      company: adminUser._id, createdBy: adminUser._id, bookingCode: "BK-MEM-2", customerName: "Amit Raj",
      mobileNumber: "+917091132080", vehicleName: "Creta", status: "confirmed", bookingSource: "customer_app",
      fromDate: new Date(now + 2 * DAY), toDate: new Date(now + 4 * DAY),
      membershipDiscount: 320, payment: { membershipDiscount: 320, totalAmount: 3200 }, createdAt: new Date(now - DAY),
    },
    {
      company: adminUser._id, createdBy: adminUser._id, bookingCode: "BK-NO-DISCOUNT", customerName: "Amit Raj",
      mobileNumber: "7091132080", status: "completed", payment: { totalAmount: 1000, membershipDiscount: 0 },
      createdAt: new Date(now - 3 * DAY),
    },
    {
      company: adminUser._id, createdBy: adminUser._id, bookingCode: "BK-DELETED", customerName: "Amit Raj",
      mobileNumber: "7091132080", status: "cancelled", payment: { membershipDiscount: 999 }, isDeleted: true,
      createdAt: new Date(now - 2 * DAY),
    },
  ]);
});

after(async () => {
  await ctx?.stop();
});

const list = (api, params = {}) => api("GET", `/memberships?${new URLSearchParams(params)}`);

test("membership pages require authentication and their own permissions", async () => {
  assert.equal((await anon("GET", "/memberships")).status, 401);
  assert.equal((await anon("GET", `/memberships/${seeded.active._id}/bookings`)).status, 401);
  const { api: outsider } = await staff("SALES_EXECUTIVE", { "page.bookings.create": true });
  for (const [method, path, body] of [
    ["GET", "/memberships"],
    ["GET", "/memberships/summary"],
    ["GET", `/memberships/${seeded.active._id}`],
    ["GET", `/memberships/${seeded.active._id}/bookings`],
    ["POST", "/memberships", { mobileNumber: "9000000015", plan: "plus", amount: 1999, paymentMethod: "cash" }],
    ["POST", `/memberships/${seeded.active._id}/revoke`, { reason: "Not allowed here" }],
  ]) {
    assert.equal((await outsider(method, path, body)).status, 403, `${method} ${path}`);
  }

  assert.equal((await list(viewer)).status, 200);
  assert.equal((await viewer("GET", "/memberships/export")).status, 403);
  assert.equal((await viewer("POST", "/memberships/customer-lookup", { mobileNumber: "9000000015" })).status, 403);
  assert.equal((await viewer("POST", `/memberships/${seeded.active._id}/revoke`, { reason: "Viewer cannot" })).status, 403);
  assert.equal((await seller("POST", `/memberships/${seeded.active._id}/revoke`, { reason: "Seller cannot" })).status, 403);
  const res = await list(viewer);
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("list statuses match the shared lifecycle rule and the booking-eligibility rule", async () => {
  const res = await list(admin, { limit: "100" });
  assert.equal(res.status, 200);
  const byId = new Map(res.json.data.map((row) => [row.membershipId, row]));
  assert.equal(byId.get("MEM-ACTIVE").status, "active");
  assert.equal(byId.get("MEM-SOON").status, "active");
  assert.equal(byId.get("MEM-SOON").expiringSoon, true);
  assert.equal(byId.get("MEM-EXPIRED").status, "expired");
  assert.equal(byId.get("MEM-REVOKED").status, "revoked");
  assert.deepEqual(
    { ...byId.get("MEM-REVOKED").revocation, revokedAt: undefined },
    { revokedAt: undefined, revokedByName: "Earlier Admin", reason: "Duplicate purchase" },
  );
  assert.equal(byId.get("MEM-PENDING").status, "inactive");
  assert.equal(byId.get("MEM-PENDING").statusReason, "payment_pending");
  assert.equal(byId.get("MEM-FAILED").statusReason, "payment_failed");
  assert.equal(byId.get("MEM-FUTURE").status, "scheduled");

  const { membershipStatus } = await import("../src/services/membershipLookup.js");
  const now = new Date();
  for (const doc of await Membership.find().lean()) {
    const row = byId.get(doc.membershipId);
    assert.equal(row.status, service.membershipLifecycleStatus(doc, now), doc.membershipId);
    assert.equal(row.status === "active", membershipStatus(doc, now) === "active", doc.membershipId);
  }

  const amit = byId.get("MEM-ACTIVE");
  assert.deepEqual(amit.customer, {
    id: String(seeded.active.customerId), name: "Amit Raj", mobileNumber: "7091132080",
    email: "7091132080@example.test", found: true,
  });
  assert.deepEqual(amit.createdByUser, { id: String(adminUser._id), name: adminUser.fullName, role: "SUPER_ADMIN" });
  assert.equal(amit.totalSaved, 720);
  assert.equal(amit.annualCap, 15000);
  assert.equal(amit.remainingAnnualCap, 14280);
  assert.equal(amit.payment.amount, 1999);
  assert.equal(amit.payment.method, "cash");
  assert.equal(JSON.stringify(res.json).includes("password"), false);
});

test("filters, search, sorting and pagination run in the database", async () => {
  const ids = async (params) => {
    const res = await list(admin, { limit: "100", ...params });
    assert.equal(res.status, 200, JSON.stringify(params));
    return res.json.data.map((row) => row.membershipId).sort();
  };
  assert.deepEqual(await ids({ status: "active" }), ["MEM-ACTIVE", "MEM-SOON"]);
  assert.deepEqual(await ids({ status: "expiring" }), ["MEM-SOON"]);
  assert.deepEqual(await ids({ status: "revoked" }), ["MEM-REVOKED"]);
  assert.deepEqual(await ids({ status: "expired" }), ["MEM-EXPIRED"]);
  assert.deepEqual(await ids({ status: "inactive" }), ["MEM-FAILED", "MEM-PENDING"]);
  assert.deepEqual(await ids({ status: "scheduled" }), ["MEM-FUTURE"]);
  assert.deepEqual(await ids({ plan: "pro" }), ["MEM-EXPIRED", "MEM-FUTURE", "MEM-PENDING"]);
  assert.deepEqual(await ids({ source: "operation_app" }), ["MEM-ACTIVE"]);
  assert.deepEqual(await ids({ q: "70911" }), ["MEM-ACTIVE"]);
  assert.deepEqual(await ids({ q: "+91 70911 32080" }), ["MEM-ACTIVE"]);
  assert.deepEqual(await ids({ q: "tafazul" }), ["MEM-SOON"]);
  assert.deepEqual(await ids({ q: "mem-exp" }), ["MEM-EXPIRED"]);
  assert.deepEqual(await ids({ q: "(.*)" }), []);
  assert.deepEqual(await ids({ q: "7091132080@example.test" }), ["MEM-ACTIVE"]);
  assert.deepEqual(await ids({ paymentStatus: "pending" }), ["MEM-PENDING"]);
  assert.deepEqual(await ids({ paymentStatus: "failed" }), ["MEM-FAILED"]);
  assert.deepEqual(await ids({ paymentMethod: "cash" }), ["MEM-ACTIVE"]);

  const sorted = await list(admin, { sort: "expiresAt:asc", limit: "3" });
  assert.deepEqual(sorted.json.data.map((row) => row.membershipId), ["MEM-EXPIRED", "MEM-REVOKED", "MEM-SOON"]);
  assert.deepEqual(sorted.json.pagination, { page: 1, limit: 3, total: 7, pages: 3 });
  const page3 = await list(admin, { sort: "expiresAt:asc", limit: "3", page: "3" });
  assert.equal(page3.json.data.length, 1);

  for (const params of [
    { status: "lapsed" }, { plan: "gold" }, { source: "website" }, { sort: "password:asc" },
    { paymentStatus: "refunded" }, { paymentMethod: "bitcoin" },
    { limit: "500" }, { page: "0" }, { from: "2026-01-01" }, { from: "2026-02-10", to: "2026-02-01" },
    { dateField: "updatedAt", from: "2026-01-01", to: "2026-01-02" },
  ]) {
    assert.equal((await list(admin, params)).status, 400, JSON.stringify(params));
  }
});

test("date range filters use IST calendar days on the chosen field", async () => {
  const istDay = (date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(date);
  const day = istDay(seeded.expiring.expiresAt);
  const res = await list(admin, { dateField: "expiresAt", from: day, to: day });
  assert.deepEqual(res.json.data.map((row) => row.membershipId), ["MEM-SOON"]);
  const paid = istDay(seeded.active.payment.paidAt);
  const byPaid = await list(admin, { dateField: "paidAt", from: paid, to: paid });
  assert.ok(byPaid.json.data.some((row) => row.membershipId === "MEM-ACTIVE"));
});

test("summary KPIs are aggregated from the collection", async () => {
  const res = await viewer("GET", "/memberships/summary");
  assert.equal(res.status, 200);
  const summary = res.json.data;
  assert.deepEqual(summary.totals, {
    all: 7, active: 2, scheduled: 1, inactive: 2, expired: 1, revoked: 1, expiringSoon: 1,
  });
  // Completed payments only: 1999 + 999 + 2999 + 1999 + 2999.
  assert.equal(summary.revenue.total, 10995);
  assert.equal(summary.revenue.count, 5);
  assert.equal(summary.totalMembershipBookingRevenue, summary.bookings.revenue.total);
  assert.equal(summary.totalMembershipBookings, summary.bookings.count);
  assert.equal(summary.savings.total, 3320);
  assert.equal(summary.savings.active, 820);
  const plus = summary.plans.find((plan) => plan.key === "plus");
  assert.deepEqual(
    { total: plus.total, active: plus.active, revenue: plus.revenue, price: plus.price, annualCap: plus.annualCap },
    { total: 2, active: 1, revenue: 3998, price: 1999, annualCap: 15000 },
  );
  assert.deepEqual(summary.sources.operation_app, { total: 1, active: 1 });
  assert.deepEqual(summary.sources.customer_app, { total: 6, active: 1 });
  assert.equal(summary.monthly.length, 12);
  assert.equal(summary.monthly.at(-1).month, summary.month);
  assert.ok(summary.monthly.reduce((sum, row) => sum + row.amount, 0) >= 1999 + 2999 + 1999);
  assert.deepEqual(summary.paymentMethods.find((row) => row.method === "cash"), { method: "cash", count: 1, amount: 1999 });
});

test("detail shows recorded facts and reports that membership booking attribution is unavailable", async () => {
  const res = await viewer("GET", `/memberships/${seeded.active._id}`);
  assert.equal(res.status, 200);
  const detail = res.json.data;
  assert.equal(detail.membershipId, "MEM-ACTIVE");
  assert.equal(detail.customer.name, "Amit Raj");
  assert.equal(detail.customer.email, "7091132080@example.test");
  assert.deepEqual(detail.payment.breakdown, { cash: 1999, phonePe: 0, gpay: 0, razorpay: 0 });
  assert.deepEqual(detail.terms, { price: 1999, discountRate: 0.1, tripCap: 799, annualCap: 15000 });
  assert.deepEqual(detail.bookings, []);
  assert.equal(detail.bookingsDiscountTotal, null);
  assert.deepEqual(detail.bookingsAssociation, { status: "unavailable", reason: "membership_link_not_recorded" });
  assert.equal(detail.totalSaved, 720);
  assert.equal(JSON.stringify(detail).includes("password"), false);

  assert.equal((await viewer("GET", "/memberships/not-an-id")).status, 400);
  assert.equal((await viewer("GET", "/memberships/0123456789abcdef01234567")).status, 404);
});

test("membership details reject phone-only discount bookings and query only verified ID relationships", async (t) => {
  // Discounted, undiscounted and deleted same-phone bookings were seeded above.
  // Even the genuine benefit amounts cannot identify this membership's term.
  const aggregate = Booking.aggregate;
  t.mock.method(Booking, "aggregate", function (pipeline) {
    assert.doesNotMatch(JSON.stringify(pipeline), /mobileNumber|customerName|email/);
    return aggregate.call(this, pipeline);
  });
  for (const doc of [seeded.active, seeded.expired, seeded.pending, seeded.scheduled]) {
    const response = await viewer("GET", `/memberships/${doc._id}`);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.data.bookingsAssociation, { status: "unavailable", reason: "membership_link_not_recorded" });
    assert.deepEqual(response.json.data.bookings, []);
    assert.equal(response.json.data.bookingsDiscountTotal, null);
    assert.equal(response.json.data.bookingsLimited, false);
    assert.equal(JSON.stringify(response.json).includes("BK-MEM-"), false);
  }
  assert.ok(Booking.aggregate.mock.callCount() > 0);
});

test("customer lookup explains whether a membership can be sold", async () => {
  const { api: lookupSeller } = await staff("BRANCH_MANAGER", {
    "page.memberships.view": true,
    "page.memberships.create": true,
  });
  const lookup = (mobileNumber) => lookupSeller("POST", "/memberships/customer-lookup", { mobileNumber });
  assert.equal((await lookup("12345")).status, 400);
  assert.equal((await lookup("9000000016")).status, 409);
  const missing = await lookup("9111111111");
  assert.deepEqual([missing.status, missing.json.data.reason, missing.json.data.eligible], [200, "customer_not_found", false]);
  const fresh = await lookup("+91 90000 00015");
  assert.deepEqual([fresh.json.data.customer.name, fresh.json.data.reason, fresh.json.data.eligible], ["Walk In", "new", true]);
  const active = await lookup("7091132080");
  assert.equal(active.json.data.eligible, false);
  assert.match(active.json.data.message, /already has an active Plus membership/);
  const pending = await lookup("9000000012");
  assert.equal(pending.json.data.eligible, false);
  assert.match(pending.json.data.message, /awaiting confirmation/);
  const expired = await lookup("8638026032");
  assert.deepEqual([expired.json.data.reason, expired.json.data.eligible], ["renewal", true]);
});

test("selling validates the payment and never creates customers", async () => {
  const sale = (body) => seller("POST", "/memberships", body);
  const base = { mobileNumber: "9000000015", plan: "plus", amount: 1999, paymentMethod: "cash" };
  for (const body of [
    { ...base, plan: "gold" },
    { ...base, amount: 2000 },
    { ...base, amount: 0 },
    { ...base, amount: "1999" },
    { ...base, amount: 10.555 },
    { ...base, paymentMethod: "razorpay" },
    { ...base, paymentMethod: "gpay" },
    { ...base, paymentMethod: "gpay", upiLastFour: "12a4" },
    { ...base, paymentMethod: "phonepe", upiLastFour: "1234", transactionId: "bad id!" },
    { ...base, mobileNumber: "123" },
  ]) {
    assert.equal((await sale(body)).status, 400, JSON.stringify(body));
  }
  const before = await Customer.countDocuments();
  const unknown = await sale({ ...base, mobileNumber: "9222222222" });
  assert.equal(unknown.status, 404);
  assert.equal(await Customer.countDocuments(), before);
  assert.equal((await sale({ ...base, mobileNumber: "9000000016" })).status, 409);
});

test("a new sale records the staff member, payment and a one-year term", async () => {
  const { api: gpaySeller, user } = await staff("OPERATIONS_EXECUTIVE", {
    "page.memberships.view": true,
    "page.memberships.create": true,
  });
  const before = Date.now();
  const res = await gpaySeller("POST", "/memberships", {
    mobileNumber: "9000000015", plan: "pro", amount: 2499, paymentMethod: "gpay",
    upiLastFour: "4321", transactionId: "UTR-778899",
  });
  assert.equal(res.status, 201, res.json.message);
  assert.equal(res.json.renewed, false);
  assert.equal(res.json.data.status, "active");
  assert.match(res.json.data.membershipId, /^MEM\d{16}$/);

  const stored = await Membership.findOne({ customerId: seeded.noMembership._id }).lean();
  assert.equal(stored.createdBy, "operation_app");
  assert.equal(String(stored.createdByUser), String(user._id));
  assert.equal(stored.createdByName, user.fullName);
  assert.equal(stored.customerName, "Walk In");
  assert.equal(stored.plan, "pro");
  assert.equal(stored.totalSaved, 0);
  assert.deepEqual(stored.payment.paymentBreakdown, { cash: 0, phonePe: 0, gpay: 2499, razorpay: 0 });
  assert.equal(stored.payment.amount, 2499);
  assert.equal(stored.payment.paymentMethod, "gpay");
  assert.equal(stored.payment.upiLastFour, "4321");
  assert.equal(stored.payment.transactionId, "UTR-778899");
  assert.equal(stored.payment.status, "completed");
  assert.ok(stored.activatedAt.getTime() >= before);
  const expected = new Date(stored.activatedAt);
  expected.setFullYear(expected.getFullYear() + 1);
  assert.equal(stored.expiresAt.getTime(), expected.getTime());

  // The booking form now sees the membership through the existing lookup.
  const { lookupMembershipByMobile } = await import("../src/services/membershipLookup.js");
  assert.equal((await lookupMembershipByMobile("9000000015")).status, "active");

  const again = await gpaySeller("POST", "/memberships", {
    mobileNumber: "9000000015", plan: "plus", amount: 1999, paymentMethod: "cash",
  });
  assert.equal(again.status, 409);
});

test("concurrent sales for one customer create exactly one membership", async () => {
  const owner = await customer("9000000017", "Double Click");
  const body = { mobileNumber: "9000000017", plan: "starter", amount: 999, paymentMethod: "cash" };
  const results = await Promise.all([admin("POST", "/memberships", body), admin("POST", "/memberships", body)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [201, 409]);
  assert.equal(await Membership.countDocuments({ customerId: owner._id }), 1);
});

test("renewing an ended membership keeps its ID, resets savings and clears the revocation", async () => {
  const res = await seller("POST", "/memberships", {
    mobileNumber: "9000000011", plan: "starter", amount: 999, paymentMethod: "phonepe", upiLastFour: "9876",
  });
  assert.equal(res.status, 200, res.json.message);
  assert.equal(res.json.renewed, true);
  assert.equal(res.json.data.membershipId, "MEM-REVOKED");
  assert.equal(res.json.data.status, "active");
  const stored = await Membership.findById(seeded.revoked._id).lean();
  assert.equal(stored.plan, "starter");
  assert.equal(stored.totalSaved, 0);
  assert.equal(stored.revokedAt, undefined);
  assert.equal(stored.revokeReason, undefined);
  assert.deepEqual(stored.payment.paymentBreakdown, { cash: 0, phonePe: 999, gpay: 0, razorpay: 0 });
  assert.equal(await Membership.countDocuments({ customerId: seeded.revoked.customerId }), 1);

  const pending = await seller("POST", "/memberships", {
    mobileNumber: "9000000012", plan: "plus", amount: 1999, paymentMethod: "cash",
  });
  assert.equal(pending.status, 409);
  assert.equal((await Membership.findById(seeded.pending._id).lean()).payment.status, "pending");
});

test("revoking ends benefits immediately and is recorded", async () => {
  const { api: revoker, user } = await staff("ACCOUNTS_MANAGER", {
    "page.memberships.view": true,
    "page.memberships.revoke": true,
  });
  const path = `/memberships/${seeded.expiring._id}/revoke`;
  assert.equal((await revoker("POST", path, {})).status, 400);
  assert.equal((await revoker("POST", path, { reason: "no" })).status, 400);
  assert.equal((await revoker("POST", "/memberships/0123456789abcdef01234567/revoke", { reason: "Missing record" })).status, 404);

  const res = await revoker("POST", path, { reason: "Refunded at the counter" });
  assert.equal(res.status, 200, res.json.message);
  assert.equal(res.json.data.status, "revoked");
  assert.equal(res.json.data.revocation.revokedByName, user.fullName);
  assert.equal(res.json.data.revocation.reason, "Refunded at the counter");
  const stored = await Membership.findById(seeded.expiring._id).lean();
  assert.equal(String(stored.revokedBy), String(user._id));
  assert.ok(stored.expiresAt <= new Date());
  assert.equal(stored.expiresAt.getTime(), stored.revokedAt.getTime());

  const { lookupMembershipByMobile } = await import("../src/services/membershipLookup.js");
  assert.equal((await lookupMembershipByMobile("8753897812")).status, "expired");
  assert.equal((await revoker("POST", path, { reason: "Second attempt" })).status, 409);
  assert.equal((await revoker("POST", `/memberships/${seeded.expired._id}/revoke`, { reason: "Already over" })).status, 409);

  const detail = await revoker("GET", `/memberships/${seeded.expiring._id}`);
  assert.deepEqual(detail.json.data.revocation.revokedBy, { id: String(user._id), name: user.fullName, role: "ACCOUNTS_MANAGER" });
});

test("export returns every matching row and needs the export permission", async () => {
  const { api: exporter } = await staff("ADMIN", {
    "page.memberships.view": true,
    "page.memberships.export": true,
  });
  const all = await exporter("GET", "/memberships/export");
  assert.equal(all.status, 200);
  assert.equal(all.json.total, await Membership.countDocuments());
  assert.equal(all.json.data.length, all.json.total);
  const pro = await exporter("GET", "/memberships/export?plan=pro&sort=customerName:asc");
  assert.ok(pro.json.data.length > 0);
  assert.ok(pro.json.data.every((row) => row.plan === "pro"));
  assert.equal((await exporter("GET", "/memberships/export?status=nope")).status, 400);
});

test("reads resolve Customer and User references and preserve stored payment and creator facts", async () => {
  const owner = await customer("9000000081", "Current customer name", { walletBalance: 555 });
  const now = new Date();
  const doc = await membership(owner, {
    membershipId: "MEM-READ-FACTS", customerName: "Stored customer name",
    createdBy: "operation_app", createdByUser: adminUser._id, createdByName: "Creator at sale time",
    plan: "plus", activatedAt: now, expiresAt: new Date(now.getTime() + DAY),
    payment: PAID(1999, { paymentMethod: "PhonePe", paymentBreakdown: { cash: 0, phonePe: 1999, gpay: 0, razorpay: 0 },
      upiLastFour: "0042", paymentId: "pay_actual", transactionId: "txn_actual", paidAt: now }),
  });
  try {
    const res = await viewer("GET", `/memberships/${doc._id}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const record = res.json.data;
    assert.equal(record.customer.name, "Current customer name");
    assert.equal(record.customer.mobileNumber, "9000000081");
    assert.equal(record.customer.email, "9000000081@example.test");
    assert.equal(record.createdByName, "Creator at sale time");
    assert.deepEqual(record.createdByUser, { id: String(adminUser._id), name: adminUser.fullName, role: adminUser.role });
    assert.deepEqual(record.payment, { amount: 1999, method: "phonepe", status: "completed", paidAt: now.toISOString(),
      recordedPaidAt: now.toISOString(), breakdown: { cash: 0, phonePe: 1999, gpay: 0, razorpay: 0 },
      upiLastFour: "0042", paymentId: "pay_actual", transactionId: "txn_actual" });
    assert.equal("walletBalance" in record.customer, false);
    assert.equal("email" in record.createdByUser, false);
    assert.equal("password" in record.createdByUser, false);
    // Reads are fresh; a profile update is visible on the next request.
    await Customer.updateOne({ _id: owner._id }, { $set: { email: "updated@example.test" } });
    const refreshed = await viewer("GET", `/memberships/${doc._id}`);
    assert.equal(refreshed.json.data.customer.email, "updated@example.test");
    await Customer.deleteOne({ _id: owner._id });
    const deleted = await viewer("GET", `/memberships/${doc._id}`);
    assert.deepEqual(deleted.json.data.customer, { id: String(owner._id), name: "Stored customer name", mobileNumber: null,
      email: null, found: false, status: null, since: null });
  } finally {
    await Membership.deleteOne({ _id: doc._id });
    await Customer.deleteOne({ _id: owner._id });
  }
});

test("historical and deleted references remain readable without inventing dates or purchase history", async () => {
  const ObjectId = ctx.mongoose.Types.ObjectId;
  const orphanId = new ObjectId();
  const legacyId = new ObjectId();
  const creatorId = new ObjectId();
  const owner = await customer("9000000082", "Legacy customer");
  const now = new Date();
  await Membership.collection.insertMany([
    { _id: orphanId, membershipId: "MEM-ORPHAN", customerId: new ObjectId(), customerName: "Deleted customer",
      createdBy: "operation_app", createdByUser: creatorId, createdByName: "Former staff", payment: null },
    { _id: legacyId, membershipId: "MEM-LEGACY-READ", customerId: String(owner._id), createdByUser: String(adminUser._id),
      plan: "starter", activatedAt: now, expiresAt: new Date(now.getTime() + DAY),
      payment: { status: "completed", amount: 999, paymentMethod: { legacy: true }, paymentBreakdown: { cash: 999, unexpected: 100, gpay: "bad" } } },
  ]);
  try {
    const deleted = await viewer("GET", `/memberships/${orphanId}`);
    assert.equal(deleted.status, 200);
    const record = deleted.json.data;
    assert.equal(record.customer.name, "Deleted customer");
    assert.equal(record.customer.found, false);
    assert.equal(record.customer.mobileNumber, null);
    assert.equal(record.createdByName, "Former staff");
    assert.deepEqual(record.createdByUser, { id: String(creatorId), name: null, role: null });
    assert.equal(record.plan, null);
    assert.equal(record.payment.amount, null);
    assert.equal(record.payment.status, null);
    assert.equal(record.payment.paidAt, null);
    assert.deepEqual(record.bookings, []);

    const legacy = await viewer("GET", `/memberships/${legacyId}`);
    assert.equal(legacy.status, 200);
    assert.equal(legacy.json.data.customer.found, true);
    assert.equal(legacy.json.data.createdByUser.role, adminUser.role);
    assert.equal(legacy.json.data.payment.method, "cash");
    assert.equal(legacy.json.data.payment.paidAt, null);
    assert.deepEqual(legacy.json.data.payment.breakdown, { cash: 999 });
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);
    const dated = await list(viewer, { dateField: "paidAt", from: day, to: day });
    assert.equal(dated.status, 200);
    assert.equal(dated.json.data.some((row) => row.id === String(legacyId)), false);
    const summary = await viewer("GET", "/memberships/summary");
    assert.equal(summary.status, 200);
    assert.equal(summary.json.data.recordScope, "current_membership_documents");
    assert.ok(summary.json.data.paymentMethods.some(({ method }) => method === "unknown"));
    const all = await list(viewer, { limit: "100" });
    assert.equal(all.status, 200);
    assert.ok(all.json.data.some((row) => row.id === String(orphanId)));
  } finally {
    await Membership.deleteMany({ _id: { $in: [orphanId, legacyId] } });
    await Customer.deleteOne({ _id: owner._id });
  }
});

test("payment filters match actual split components and compose with search, dates, sorting and pagination", async () => {
  const ObjectId = ctx.mongoose.Types.ObjectId;
  const now = new Date();
  const owners = await Customer.insertMany(Array.from({ length: 4 }, (_, index) => ({
    customerName: `Phase5 customer ${index}`, mobileNumber: `900000009${index}`, email: `phase5-${index}@example.test`,
  })));
  const payments = [
    { status: "completed", paymentMethod: "cash", amount: 1111, paymentBreakdown: { cash: 100, phonePe: 400, gpay: 611, razorpay: 0 } },
    { status: "pending", paymentMethod: "GPay", amount: 2222 },
    { status: "failed", paymentMethod: "split", amount: 999, paymentBreakdown: { cash: 0, gpay: 0, razorpay: 999 } },
    { status: "completed", paymentMethod: "split", amount: 3333, paymentBreakdown: { cash: 0, phonePe: "bad", gpay: -1, razorpay: 0 } },
  ];
  const records = owners.map((owner, index) => ({
    _id: new ObjectId(), customerId: owner._id, customerName: "Stored name", membershipId: `MEM-PHASE5-${index}`,
    createdBy: "operation_app", plan: "plus", activatedAt: now, expiresAt: new Date(now.getTime() + (4 - index) * DAY),
    createdAt: new Date(now.getTime() - index * 1000), totalSaved: index * 17,
    payment: { ...payments[index], paidAt: now, paymentId: `pay_phase5_${index}`, transactionId: `txn_phase5_${index}` },
  }));
  await Membership.collection.insertMany(records);
  try {
    const read = async (params = {}) => {
      const res = await list(viewer, { q: "MEM-PHASE5-", limit: "100", ...params });
      assert.equal(res.status, 200, JSON.stringify(params));
      return res.json;
    };
    const ids = async (params) => (await read(params)).data.map(({ membershipId }) => membershipId);
    assert.deepEqual(await ids({ paymentMethod: "cash" }), ["MEM-PHASE5-0"]);
    assert.deepEqual(await ids({ paymentMethod: "phonepe" }), ["MEM-PHASE5-0"]);
    assert.deepEqual(await ids({ paymentMethod: "gpay" }), ["MEM-PHASE5-0", "MEM-PHASE5-1"]);
    assert.deepEqual(await ids({ paymentMethod: "razorpay" }), ["MEM-PHASE5-2"]);
    assert.deepEqual(await ids({ paymentMethod: "mixed" }), ["MEM-PHASE5-0", "MEM-PHASE5-3"]);
    assert.deepEqual(await ids({ paymentStatus: "pending", paymentMethod: "gpay" }), ["MEM-PHASE5-1"]);
    assert.deepEqual(await ids({ paymentStatus: "failed", paymentMethod: "mixed" }), []);
    assert.equal((await read({ paymentMethod: "mixed" })).data[0].payment.method, "mixed");
    for (const q of ["pay_phase5_2", "TXN_PHASE5_2", "phase5-2@example.test", "Phase5 customer 2", "+91 90000 00092"]) {
      assert.deepEqual(await ids({ q }), ["MEM-PHASE5-2"], q);
    }
    const normal = records.map(({ membershipId }) => membershipId);
    assert.deepEqual(await ids({}), normal);
    assert.deepEqual(await ids({ sort: "createdAt:asc" }), [...normal].reverse());
    assert.deepEqual(await ids({ sort: "expiresAt:asc" }), [...normal].reverse());
    assert.deepEqual(await ids({ sort: "totalSaved:desc" }), [...normal].reverse());
    assert.deepEqual(await ids({ sort: "amount:asc" }), ["MEM-PHASE5-2", "MEM-PHASE5-0", "MEM-PHASE5-1", "MEM-PHASE5-3"]);
    const page = await read({ paymentMethod: "gpay", limit: "1", page: "2" });
    assert.deepEqual(page.pagination, { total: 2, pages: 2, page: 2, limit: 1 });
    assert.deepEqual(page.data.map(({ membershipId }) => membershipId), ["MEM-PHASE5-1"]);
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);
    assert.deepEqual(await ids({ paymentStatus: "completed", plan: "plus", source: "operation_app", paymentMethod: "phonepe",
      dateField: "paidAt", from: day, to: day }), ["MEM-PHASE5-0"]);
    const exported = await admin("GET", "/memberships/export?paymentMethod=phonepe&paymentStatus=completed&q=MEM-PHASE5-");
    assert.equal(exported.status, 200);
    assert.deepEqual(exported.json.data.map(({ membershipId }) => membershipId), ["MEM-PHASE5-0"]);
    assert.equal((await anon("GET", "/memberships?q=pay_phase5_0")).status, 401);
    assert.deepEqual(await ids({ sort: "membershipId:desc" }), [...normal].reverse());
    assert.deepEqual(await ids({ sort: "paymentStatus:asc" }), ["MEM-PHASE5-0", "MEM-PHASE5-3", "MEM-PHASE5-2", "MEM-PHASE5-1"]);
    assert.deepEqual(await ids({ sort: "status:asc" }), ["MEM-PHASE5-0", "MEM-PHASE5-3", "MEM-PHASE5-1", "MEM-PHASE5-2"]);
    await Customer.updateOne({ _id: owners[2]._id }, { $set: { customerName: "A current customer name" } });
    assert.deepEqual(await ids({ sort: "customerName:asc" }), ["MEM-PHASE5-2", "MEM-PHASE5-0", "MEM-PHASE5-1", "MEM-PHASE5-3"]);
    for (const limit of [10, 25, 50, 100]) {
      const page = await read({ limit: String(limit) });
      assert.equal(page.pagination.limit, limit);
      assert.ok(page.data.length <= limit);
    }
  } finally {
    await Membership.deleteMany({ _id: { $in: records.map(({ _id }) => _id) } });
    await Customer.deleteMany({ _id: { $in: owners.map(({ _id }) => _id) } });
  }
});

test("customer search reaches matching memberships beyond 2000 customers", async () => {
  const owners = await Customer.insertMany(Array.from({ length: 2001 }, (_, index) => ({
    customerName: "Search cap fixture", mobileNumber: `91000${String(index).padStart(5, "0")}`,
  })));
  const doc = await membership(owners.at(-1), { membershipId: "MEM-SEARCH-CAP", plan: "starter" });
  try {
    const res = await list(viewer, { q: "Search cap fixture", limit: "1" });
    assert.equal(res.status, 200);
    assert.equal(res.json.pagination.total, 1);
    assert.equal(res.json.data[0].membershipId, "MEM-SEARCH-CAP");
  } finally {
    await Membership.deleteOne({ _id: doc._id });
    await Customer.deleteMany({ _id: { $in: owners.map(({ _id }) => _id) } });
  }
});

test("membership savings use each verified plan cap without clamping actual savings", () => {
  for (const [plan, cap] of [["starter", 10000], ["plus", 15000], ["pro", 20000]]) {
    for (const totalSaved of [0, 720, cap, cap + 500.125]) {
      const record = service.serializeMembership({ _id: seeded.active._id, plan, totalSaved, annualCap: 999999 });
      assert.equal(record.totalSaved, totalSaved);
      assert.equal(record.annualCap, cap);
      assert.equal(record.remainingAnnualCap, Math.max(0, cap - totalSaved));
    }
  }
  assert.deepEqual(service.membershipSavings(720, 0), { totalSaved: 720, annualCap: 0, remainingAnnualCap: 0 });
  for (const cap of [undefined, null, -1, NaN, Infinity, "15000"]) {
    assert.deepEqual(service.membershipSavings(720, cap), { totalSaved: 720, annualCap: null, remainingAnnualCap: null });
  }
  for (const saved of [undefined, null, NaN, Infinity, "720"]) {
    assert.deepEqual(service.membershipSavings(saved, 15000), { totalSaved: null, annualCap: 15000, remainingAnnualCap: null });
  }
  const unknown = service.serializeMembership({ _id: seeded.active._id, plan: "unknown", totalSaved: 720, annualCap: 15000 });
  assert.deepEqual([unknown.totalSaved, unknown.annualCap, unknown.remainingAnnualCap], [720, null, null]);
});

test("list and detail agree on plan caps, remaining amounts and savings above the cap", async () => {
  const ObjectId = ctx.mongoose.Types.ObjectId;
  const fixtures = [
    { plan: "starter", totalSaved: 720, annualCap: 10000, remaining: 9280 },
    { plan: "plus", totalSaved: 720, annualCap: 15000, remaining: 14280 },
    { plan: "pro", totalSaved: 20720, annualCap: 20000, remaining: 0 },
    { plan: "historical-plan", totalSaved: 720, annualCap: null, remaining: null },
    { plan: "plus", annualCap: 15000, remaining: null },
  ];
  const docs = fixtures.map(({ plan, totalSaved }, index) => ({ _id: new ObjectId(), customerId: new ObjectId(),
    membershipId: `MEM-SAVINGS-CAP-${index}`, plan, ...(totalSaved !== undefined ? { totalSaved } : {}),
  }));
  await Membership.collection.insertMany(docs);
  try {
    const response = await list(viewer, { q: "MEM-SAVINGS-CAP-", limit: "10" });
    assert.equal(response.status, 200);
    assert.equal(response.json.pagination.total, docs.length);
    for (const [index, doc] of docs.entries()) {
      const row = response.json.data.find(({ id }) => id === String(doc._id));
      const detail = await viewer("GET", `/memberships/${doc._id}`);
      assert.equal(detail.status, 200);
      for (const value of [row, detail.json.data]) {
        assert.equal(value.totalSaved, fixtures[index].totalSaved ?? null);
        assert.equal(value.annualCap, fixtures[index].annualCap);
        assert.equal(value.remainingAnnualCap, fixtures[index].remaining);
      }
    }
    // The read path does not rewrite over-cap or historical stored values.
    assert.equal((await Membership.collection.findOne({ _id: docs[2]._id })).totalSaved, 20720);
    assert.equal((await Membership.collection.findOne({ _id: docs[4]._id })).totalSaved, undefined);
  } finally {
    await Membership.deleteMany({ _id: { $in: docs.map(({ _id }) => _id) } });
  }
});


test("query parameters are whitelisted and reject duplicates, operators and invalid field selections", async () => {
  for (const query of [
    "unknown=value", "q=one&q=two", "q[$ne]=x", "$where=true", "__proto__=value",
    "fields=payment.password", "fields=-customer", "fields=*", "fields=id,id", "fields=", "fields=customer,",
    "fields=customer&fields=payment", "customerId=not-an-id", "membershipId=a&membershipId=b",
    "limit=0", "page=1.5", "sort=createdAt:desc:extra", "from=2026-02-30&to=2026-03-01",
  ]) {
    const response = await viewer("GET", `/memberships?${query}`);
    assert.equal(response.status, 400, query);
    assert.equal(response.json.success, false, query);
    assert.equal(typeof response.json.message, "string");
  }
  for (const query of ["q=x", "page=1", "fields=id", "plan=starter"]) assert.equal((await viewer("GET", `/memberships/summary?${query}`)).status, 400);
  assert.equal((await viewer("GET", `/memberships/${seeded.active._id}?page=1`)).status, 400);
  assert.equal((await admin("GET", "/memberships/export?limit=1")).status, 400);
});

test("safe field projection and exact indexed filters preserve relationship and privacy boundaries", async () => {
  const id = String(seeded.active._id);
  const response = await list(viewer, { membershipId: "MEM-ACTIVE", fields: "membershipId,customer,createdByUser,payment" });
  assert.equal(response.status, 200);
  assert.equal(response.json.pagination.total, 1);
  const row = response.json.data[0];
  assert.deepEqual(Object.keys(row).sort(), ["id", "membershipId", "customer", "createdByUser", "payment"].sort());
  assert.equal(row.id, id);
  assert.equal(row.customer.id, String(seeded.active.customerId));
  assert.equal(row.createdByUser.id, String(adminUser._id));
  assert.equal("password" in row.createdByUser, false);
  assert.equal("paymentId" in row.payment, false, "list projection cannot expand detail-only payment fields");
  const byCustomer = await list(viewer, { customerId: String(seeded.active.customerId), fields: "membershipId" });
  assert.deepEqual(byCustomer.json.data, [{ id, membershipId: "MEM-ACTIVE" }]);
  const detail = await viewer("GET", `/memberships/${id}?fields=membershipId,payment,bookingsAssociation`);
  assert.equal(detail.status, 200);
  assert.deepEqual(Object.keys(detail.json.data).sort(), ["id", "membershipId", "payment", "bookingsAssociation"].sort());
  assert.equal(detail.json.data.payment.amount, 1999);
  assert.equal(detail.json.data.bookingsAssociation.status, "unavailable");
  const missing = await list(viewer, { membershipId: "MEM-NOT-STORED" });
  assert.equal(missing.json.pagination.total, 0);
  assert.deepEqual(missing.json.data, []);
});

test("global summary scope remains independent of filtered pages and static routes precede record routes", async () => {
  const filtered = await list(viewer, { membershipId: "MEM-ACTIVE", limit: "1" });
  assert.equal(filtered.json.pagination.total, 1);
  assert.deepEqual(filtered.json.meta, { scope: "filtered" });
  const summary = await viewer("GET", "/memberships/summary");
  assert.equal(summary.status, 200);
  assert.deepEqual(summary.json.meta, { scope: "global" });
  assert.equal(summary.json.data.totals.all, await Membership.countDocuments());
  assert.ok(summary.json.data.totals.all > filtered.json.data.length);
  const detail = await viewer("GET", `/memberships/${seeded.active._id}`);
  assert.deepEqual(detail.json.meta, { scope: "record" });
});

test("bookings endpoint reports the verified limitation with standard errors and validates request scope", async (t) => {
  const aggregate = Booking.aggregate;
  t.mock.method(Booking, "aggregate", function (pipeline) {
    assert.doesNotMatch(JSON.stringify(pipeline), /mobileNumber|customerName|email/);
    return aggregate.call(this, pipeline);
  });
  const response = await viewer("GET", `/memberships/${seeded.active._id}/bookings?page=2&limit=10`);
  assert.equal(response.status, 409);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.json.success, false);
  assert.equal(response.json.code, "MEMBERSHIP_BOOKINGS_UNAVAILABLE");
  assert.deepEqual(response.json.details, { status: "unavailable", reason: "membership_link_not_recorded" });
  assert.equal("pagination" in response.json, false, "unknown booking counts are not zero");
  assert.equal(Booking.aggregate.mock.callCount(), 1);
  assert.equal((await viewer("GET", "/memberships/not-an-id/bookings")).status, 400);
  assert.equal((await viewer("GET", "/memberships/0123456789abcdef01234567/bookings")).status, 404);
  for (const query of ["page=0", "limit=101", "page=1&page=2", "q=customer", "fields=payment"]) assert.equal((await viewer("GET", `/memberships/${seeded.active._id}/bookings?${query}`)).status, 400, query);
});
