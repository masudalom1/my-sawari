import { test } from "node:test";
import assert from "node:assert/strict";
import { io as connectSocket } from "socket.io-client";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("UPI ledger and payment/revenue route caches serve repeat reads cleanly and invalidate immediately on verify", async (t) => {
  const ctx = await startTestApp();
  const live = await import("../src/realtime/changeFeed.js");
  t.after(async () => {
    await live.stopRealtime();
    await ctx.stop();
  });

  live.startRealtime(ctx.server);
  for (let i = 0; i < 200 && !live.isChangeStreamActive(); i++) await wait(25);
  assert.equal(live.isChangeStreamActive(), true);

  const { token, user } = await createUserAndLogin(ctx.base);
  const api = client(ctx.base, token);
  const { default: Payment } = await import("../src/models/paymentHistory.model.js");
  const owner = new ctx.mongoose.Types.ObjectId(user.id);
  const oid = () => new ctx.mongoose.Types.ObjectId();
  const now = new Date();

  const [p1, p2] = await Payment.insertMany([
    {
      _id: oid(),
      company: owner,
      bookingId: oid(),
      createdBy: owner,
      type: "booking",
      amount: 1200,
      paymentMethod: "mixed",
      paymentBreakdown: { cash: 200, phonePe: 400, gpay: 600, razorpay: 0 },
      customer: { fullName: "Cache Parity One", mobileNumber: "9000000011" },
      vehicle: { vehicleName: "Swift", vehicleNumber: "AS01UP1111" },
      createdAt: now,
      paymentDate: now,
      customPaymentDate: now,
    },
    {
      _id: oid(),
      company: owner,
      bookingId: oid(),
      createdBy: owner,
      type: "handover",
      amount: 500,
      paymentMethod: "gpay",
      paymentBreakdown: { gpay: 500 },
      customer: { fullName: "Cache Parity Two", mobileNumber: "9000000022" },
      vehicle: { vehicleName: "Nexon", vehicleNumber: "AS01UP2222" },
      createdAt: now,
      paymentDate: now,
      customPaymentDate: now,
    },
  ]);

  // 1. Concurrent cold requests coalesce and cache HTTP response
  const [coldPage, coldSummary] = await Promise.all([
    api("GET", "/dashboard/payments-history/upi?tab=all&dateType=payment&section=page"),
    api("GET", "/dashboard/payments-history/upi?tab=all&dateType=payment&section=summary"),
  ]);
  assert.equal(coldPage.status, 200);
  assert.equal(coldSummary.status, 200);
  assert.equal(coldPage.headers.get("x-dashboard-cache"), "miss");
  assert.equal(coldSummary.headers.get("x-dashboard-cache"), "miss");
  assert.equal(coldPage.headers.get("cache-control"), "private, no-store");

  // 2. Subsequent identical HTTP call hits L3 responseCache
  const hitPage = await api("GET", "/dashboard/payments-history/upi?tab=all&dateType=payment&section=page");
  assert.equal(hitPage.status, 200);
  assert.equal(hitPage.headers.get("x-dashboard-cache"), "hit");
  assert.deepEqual(hitPage.json, coldPage.json);

  // 3. Verify deep-equality parity between cached ledger and DASHBOARD_CACHE=off across filters
  const filterUrls = [
    "/dashboard/payments-history/upi?tab=pending&method=all&dateType=payment&section=page",
    "/dashboard/payments-history/upi?tab=pending&method=phonepe&dateType=payment&section=summary",
    "/dashboard/payments-history/upi?tab=today&method=gpay&dateType=collected&section=page",
    "/dashboard/payments-history/upi?tab=all&method=mixed&dateType=payment&search=One&section=all",
    "/dashboard/payments-history/upi?tab=all&dateType=created&page=99&section=page",
  ];
  for (const url of filterUrls) {
    const cachedRes = await api("GET", url);
    assert.equal(cachedRes.status, 200);
    process.env.DASHBOARD_CACHE = "off";
    const directRes = await api("GET", url);
    delete process.env.DASHBOARD_CACHE;
    assert.equal(directRes.status, 200);
    assert.deepEqual(cachedRes.json, directRes.json, `Parity failed for ${url}`);
  }

  // 4. Verify cash, history, revenue/vehicles and bookingrevenue participate in HTTP caching
  for (const url of [
    "/dashboard/payments-history",
    "/dashboard/payments-history/cash?section=summary&dateType=payment",
    "/dashboard/revenue/vehicles",
    "/dashboard/bookingrevenue",
  ]) {
    const first = await api("GET", url);
    const second = await api("GET", url);
    assert.equal(first.status, 200, url);
    assert.equal(first.headers.get("x-dashboard-cache"), "miss", url);
    assert.equal(second.headers.get("x-dashboard-cache"), "hit", url);
  }

  // 5. Verifying one UPI receipt invalidates cached reads immediately
  const verifyRes = await api("POST", `/dashboard/payments-history/upi/${p2._id}/verify`, {
    channel: "gpay",
    amount: 500,
    expectedVerifiedAmount: 0,
    expectedMethod: "gpay",
    confirmed: true,
  });
  assert.equal(verifyRes.status, 200);

  const afterVerify = await api("GET", "/dashboard/payments-history/upi?tab=pending&dateType=payment&section=page");
  assert.equal(afterVerify.status, 200);
  assert.equal(afterVerify.headers.get("x-dashboard-cache"), "miss");
  assert.equal(afterVerify.json.data.some((row) => row._id === String(p2._id)), false);
  assert.equal(afterVerify.json.data.some((row) => row._id === String(p1._id)), true);
});

test("external driver writes update UPI ledger incrementally without full scan, keep completed/yesterday parity, and broadcast payments globally when unscoped", async (t) => {
  const previousScope = process.env.PAYMENTS_SCOPE_BY_COMPANY;
  delete process.env.PAYMENTS_SCOPE_BY_COMPANY;
  const ctx = await startTestApp();
  const live = await import("../src/realtime/changeFeed.js");
  let socket = null;
  t.after(async () => {
    socket?.disconnect();
    await live.stopRealtime();
    await ctx.stop();
    if (previousScope === undefined) delete process.env.PAYMENTS_SCOPE_BY_COMPANY;
    else process.env.PAYMENTS_SCOPE_BY_COMPANY = previousScope;
  });

  live.startRealtime(ctx.server);
  for (let i = 0; i < 200 && !live.isChangeStreamActive(); i++) await wait(25);
  assert.equal(live.isChangeStreamActive(), true);

  const { token, user } = await createUserAndLogin(ctx.base);
  const api = client(ctx.base, token);
  const { default: Payment } = await import("../src/models/paymentHistory.model.js");
  const owner = new ctx.mongoose.Types.ObjectId(user.id);
  const otherCompany = new ctx.mongoose.Types.ObjectId();
  const oid = () => new ctx.mongoose.Types.ObjectId();
  const now = new Date();
  const yesterdayDt = new Date(now.getTime() - 24 * 60 * 60 * 1000);

  await Payment.insertMany([
    {
      _id: oid(),
      company: owner,
      bookingId: oid(),
      createdBy: owner,
      type: "booking",
      amount: 400,
      paymentMethod: "phonepe",
      paymentBreakdown: { phonePe: 400 },
      customer: { fullName: "Yesterday Completed", mobileNumber: "9000000031" },
      vehicle: { vehicleName: "Creta", vehicleNumber: "AS01UP3333" },
      createdAt: yesterdayDt,
      paymentDate: yesterdayDt,
      customPaymentDate: yesterdayDt,
      verificationStatus: "verified",
      isPhonePeCollected: true,
      collectedPhonePe: 400,
    },
  ]);

  // Warm the ledger via HTTP
  const warmRes = await api("GET", "/dashboard/payments-history/upi?tab=all&dateType=payment&section=page");
  assert.equal(warmRes.status, 200);

  // Verify pre-warmed completed and yesterday parity vs DASHBOARD_CACHE=off
  for (const url of [
    "/dashboard/payments-history/upi?tab=completed&dateType=payment&section=page",
    "/dashboard/payments-history/upi?tab=completed&dateType=payment&section=summary",
    "/dashboard/payments-history/upi?tab=yesterday&dateType=payment&section=page",
    "/dashboard/payments-history/upi?tab=yesterday&dateType=payment&section=summary",
  ]) {
    const cachedRes = await api("GET", url);
    assert.equal(cachedRes.status, 200);
    process.env.DASHBOARD_CACHE = "off";
    const directRes = await api("GET", url);
    delete process.env.DASHBOARD_CACHE;
    assert.equal(directRes.status, 200);
    assert.deepEqual(cachedRes.json, directRes.json, `Prewarmed parity failed for ${url}`);
  }

  // Connect dashboard socket for owner company
  const socketUrl = ctx.base.replace(/\/api\/v1$/, "");
  socket = connectSocket(socketUrl, {
    transports: ["websocket"],
    reconnection: false,
    auth: { token },
  });
  await new Promise((resolve, reject) => {
    socket.once("realtime:ready", resolve);
    socket.once("connect_error", reject);
  });

  const paymentEvents = [];
  socket.on("dashboard:changed", (evt) => {
    if (Array.isArray(evt?.topics) && evt.topics.includes("payments")) paymentEvents.push(evt);
  });

  // Spy on Payment.find to ensure external writes do NOT trigger full collection rebuilds
  const origFind = Payment.find;
  const findFilters = [];
  Payment.find = function (filter, ...rest) {
    findFilters.push(filter);
    return origFind.call(this, filter, ...rest);
  };
  t.after(() => {
    Payment.find = origFind;
  });

  // External driver insert from another company (simulates Customer App / Operation App write)
  const extId = oid();
  await Payment.collection.insertOne({
    _id: extId,
    company: otherCompany,
    bookingId: oid(),
    createdBy: otherCompany,
    type: "booking",
    amount: 750,
    paymentMethod: "gpay",
    paymentBreakdown: { gpay: 750 },
    customer: { fullName: "Cross Company Customer", mobileNumber: "9000000099" },
    vehicle: { vehicleName: "Innova", vehicleNumber: "AS01UP9999" },
    createdAt: now,
    paymentDate: now,
    customPaymentDate: now,
    verificationStatus: "pending",
  });

  // Wait for global socket broadcast and 15ms incremental delta flush
  for (let i = 0; i < 60 && paymentEvents.length === 0; i++) await wait(50);
  assert.ok(paymentEvents.length >= 1, "Unscoped cross-company payment insert must broadcast 'payments' globally");
  await wait(80);

  const afterExtInsert = await api("GET", "/dashboard/payments-history/upi?tab=all&dateType=payment&section=page");
  assert.equal(afterExtInsert.status, 200);
  assert.equal(afterExtInsert.headers.get("x-dashboard-cache"), "miss");
  assert.equal(afterExtInsert.json.data.some((row) => row._id === String(extId)), true);

  // External update marks the payment verified
  await Payment.collection.updateOne(
    { _id: extId },
    { $set: { collectedPhonePe: 750, isPhonePeCollected: true, verificationStatus: "verified" } },
  );
  await wait(120);

  const completedAfter = await api("GET", "/dashboard/payments-history/upi?tab=completed&dateType=payment&section=page");
  assert.equal(completedAfter.status, 200);
  assert.equal(completedAfter.json.data.some((row) => row._id === String(extId) && row.verified === true), true);

  const hitCompleted = await api("GET", "/dashboard/payments-history/upi?tab=completed&dateType=payment&section=page");
  assert.equal(hitCompleted.headers.get("x-dashboard-cache"), "hit");

  // Confirm every Payment.find after warm used targeted _id:$in or bounded createdAt delta, never a full scan
  const fullScans = findFilters.filter((f) => !f?._id?.$in && !f?.createdAt?.$gte);
  assert.equal(fullScans.length, 0, `Unexpected full-ledger scans: ${JSON.stringify(fullScans)}`);
});
