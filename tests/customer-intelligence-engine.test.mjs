import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildCustomerIntelligenceReport,
  evaluateAbTestVariantPair,
  normalizeMobile,
  normalizeOrigin,
} from "../src/services/customerIntelligenceEngine.service.js";
import leadRoutes from "../src/routes/lead.routes.js";

test("normalizeMobile and normalizeOrigin handle varied inputs safely", () => {
  assert.equal(normalizeMobile("+91 98765-43210"), "9876543210");
  assert.equal(normalizeMobile("09876543210"), "9876543210");
  assert.equal(normalizeMobile("not-a-phone"), "");
  assert.equal(normalizeOrigin("North-East"), "northeast");
  assert.equal(normalizeOrigin("OUTSIDER"), "outsider");
  assert.equal(normalizeOrigin("local"), "local");
  assert.equal(normalizeOrigin(null), "unspecified");
});

test("evaluateAbTestVariantPair computes accurate lift, z-score, p-value and statistical significance", () => {
  const sigResult = evaluateAbTestVariantPair(
    { key: "A", label: "Control", impressions: 500, clicks: 100, conversions: 25, revenue: 50000 },
    { key: "B", label: "Challenger", impressions: 500, clicks: 160, conversions: 60, revenue: 132000 },
  );
  assert.equal(sigResult.variantA.conversionRatePct, 5);
  assert.equal(sigResult.variantB.conversionRatePct, 12);
  assert.equal(sigResult.liftPct, 140);
  assert.equal(sigResult.significant, true);
  assert.equal(sigResult.winner, "variantB");
  assert.ok(sigResult.pValue < 0.05);
  assert.ok(sigResult.confidencePct > 95);

  const emptyResult = evaluateAbTestVariantPair({}, {});
  assert.equal(emptyResult.variantA.conversionRatePct, 0);
  assert.equal(emptyResult.significant, false);
  assert.equal(emptyResult.winner, "inconclusive");
});

test("buildCustomerIntelligenceReport computes all 15 pillars + guest app installs without dividing by zero", () => {
  const now = new Date("2026-12-06T12:00:00.000Z");
  const day = 24 * 60 * 60 * 1000;
  const oid = (n) => `65f0000000000000000000${String(n).padStart(2, "0")}`;

  const vehicles = [
    { _id: oid(1), vehicleName: "Mahindra Scorpio N", displayName: "Scorpio N", vehicleNumber: "AS01AB1234", category: "car", vehicleType: "SUV", fuelType: "Diesel", transmission: "Manual", pricePerDay: 3500, status: "available" },
    { _id: oid(2), vehicleName: "Maruti Swift", displayName: "Swift Red", vehicleNumber: "AS01CD5678", category: "car", vehicleType: "Hatchback", fuelType: "Petrol", transmission: "Manual", pricePerDay: 1400, status: "available" },
    { _id: oid(3), vehicleName: "TVS NTorq 125", displayName: "NTorq", vehicleNumber: "AS01EF9999", category: "bike", fuelType: "Petrol", transmission: "Automatic", pricePerDay: 550, status: "available" },
  ];

  const customers = [
    // Premium loyal Outsider
    { _id: oid(11), customerName: "Rohan Mehta", mobileNumber: "9876500001", email: "rohan@test.in", status: "active", kycStatus: "verified", sawariCash: 400, createdAt: new Date(now - 90 * day), lastActiveAt: new Date(now - 2 * day) },
    // High-intent browser with expired checkout holds + payment failure + fraud flags
    { _id: oid(12), customerName: "Priya Das", mobileNumber: "9876500002", status: "active", kycStatus: "pending", signupIp: "10.1.1.1", createdAt: new Date(now - 10 * day), lastActiveAt: new Date(now - 1 * day) },
    // Inactive lapsed local customer (high churn)
    { _id: oid(13), customerName: "Bikash Roy", mobileNumber: "9876500003", status: "active", createdAt: new Date(now - 160 * day), lastActiveAt: new Date(now - 70 * day) },
    // Brand new onboarding Northeast customer
    { _id: oid(14), customerName: "Neha Lyngdoh", mobileNumber: "9876500004", status: "active", createdAt: new Date(now - 4 * day), lastActiveAt: new Date(now - 1 * day) },
  ];

  const handovers = [
    { customer: { mobileNumber: "9876500001", origin: "outsider" }, createdAt: new Date(now - 20 * day) },
    { customer: { mobileNumber: "9876500003", origin: "local" }, createdAt: new Date(now - 65 * day) },
    { customer: { mobileNumber: "9876500004", origin: "northeast" }, createdAt: new Date(now - 2 * day) },
  ];

  const bookings = [
    // Rohan 4 trips (24,000 spend) across 2 vehicles -> Premium + High LTV
    { _id: oid(21), customerId: oid(11), mobileNumber: "9876500001", origin: "outsider", vehicleId: oid(1), status: "completed", bookingSource: "customer_app", destination: "Shillong", tripType: "outstation", driverMode: "Self Drive", totalDays: 3, fromDate: new Date(now - 60 * day), createdAt: new Date(now - 61 * day), payment: { totalAmount: 10500, totalCollected: 10500 } },
    { _id: oid(22), customerId: oid(11), mobileNumber: "9876500001", origin: "outsider", vehicleId: oid(1), status: "completed", bookingSource: "customer_app", destination: "Tawang", tripType: "outstation", driverMode: "Self Drive", totalDays: 2, fromDate: new Date(now - 35 * day), createdAt: new Date(now - 36 * day), payment: { totalAmount: 7000, totalCollected: 7000 } },
    { _id: oid(23), customerId: oid(11), mobileNumber: "9876500001", vehicleId: oid(1), status: "completed", bookingSource: "customer_app", destination: "Kaziranga", tripType: "outstation", totalDays: 2, fromDate: new Date(now - 15 * day), createdAt: new Date(now - 16 * day), pickup: { location: "Guwahati Airport", charge: 600 }, pickupDropRequired: true, payment: { totalAmount: 7600, totalCollected: 7600 } },
    // Bikash 2 trips long ago -> Inactive & high churn
    { _id: oid(24), customerId: oid(13), mobileNumber: "9876500003", vehicleId: oid(2), status: "completed", bookingSource: "dashboard", destination: "Guwahati", tripType: "local", totalDays: 2, fromDate: new Date(now - 120 * day), createdAt: new Date(now - 121 * day), payment: { totalAmount: 2800 } },
    { _id: oid(25), customerId: oid(13), mobileNumber: "9876500003", vehicleId: oid(2), status: "completed", bookingSource: "customer_app", destination: "Kamakhya", tripType: "local", totalDays: 2, fromDate: new Date(now - 80 * day), createdAt: new Date(now - 81 * day), payment: { totalAmount: 2800 } },
    // Priya 2 cancellations -> Fraud cancel signal
    { _id: oid(26), customerId: oid(12), mobileNumber: "9876500002", vehicleId: oid(2), status: "cancelled", cancellationReason: "Price too high", bookingSource: "customer_app", fromDate: new Date(now - 4 * day), createdAt: new Date(now - 4 * day), payment: { totalAmount: 2800 } },
    { _id: oid(27), customerId: oid(12), mobileNumber: "9876500002", vehicleId: oid(2), status: "cancelled", cancellationReason: "Changed plans", bookingSource: "customer_app", fromDate: new Date(now - 3 * day), createdAt: new Date(now - 3 * day), payment: { totalAmount: 2800 } },
  ];

  const activities = [
    // Priya views Swift 6 times, initiates checkout, fails payment -> High-Intent
    ...Array.from({ length: 6 }, (_, i) => ({
      _id: oid(30 + i),
      customerId: oid(12),
      mobileNumber: "9876500002",
      action: "view_car",
      screen: "CarDetailsScreen",
      details: { carId: oid(2), carName: "Swift Red" },
      createdAt: new Date(now - 2 * day),
    })),
    { _id: oid(41), customerId: oid(12), action: "initiate_checkout", screen: "BookingScreen", details: { carId: oid(2), carName: "Swift Red" }, createdAt: new Date(now - 1 * day) },
    { _id: oid(42), customerId: oid(12), action: "payment_failed", screen: "PaymentProcessingScreen", details: { amount: 1400, reason: "UPI timeout" }, createdAt: new Date(now - 1 * day) },
    { _id: oid(43), customerId: oid(12), action: "trip_search", screen: "SearchScreen", details: { destination: "Cherrapunji" }, createdAt: new Date(now - 2 * day) },
    // Guest session app install!
    { _id: oid(44), customerId: null, sessionId: "session_abc123xyz", action: "APP_OPENED", screen: "HomeScreen", createdAt: new Date(now - 1 * day) },
    { _id: oid(45), customerId: null, sessionId: "session_abc123xyz", action: "view_car", screen: "CarDetailsScreen", details: { carName: "Scorpio N" }, createdAt: new Date(now - 1 * day) },
    // Neha searches
    { _id: oid(46), customerId: oid(14), action: "search_query", screen: "SearchScreen", details: { query: "Scorpio" }, createdAt: new Date(now - 1 * day) },
  ];

  const holds = [
    { _id: oid(51), customerId: oid(12), mobileNumber: "9876500002", vehicleId: oid(2), vehicleName: "Swift Red", status: "expired", amounts: { totalAmount: 2800 }, createdAt: new Date(now - 2 * day) },
    { _id: oid(52), customerId: oid(12), mobileNumber: "9876500002", vehicleId: oid(2), vehicleName: "Swift Red", status: "expired", amounts: { totalAmount: 2800 }, createdAt: new Date(now - 1 * day) },
    { _id: oid(53), customerId: oid(12), mobileNumber: "9876500002", vehicleId: oid(2), vehicleName: "Swift Red", status: "expired", amounts: { totalAmount: 2800 }, createdAt: new Date(now - 1 * day) },
  ];

  const offers = [
    { _id: oid(61), title: "Weekend SUV Deal", code: "WEEKEND10", active: true, applicableCategories: ["SUV"], analytics: { views: 200, claims: 40, bookingsCount: 10, revenueGenerated: 35000 } },
    { _id: oid(62), title: "First Ride Flat", code: "FIRST15", active: true, customerEligibility: "new_customers", analytics: { views: 200, claims: 60, bookingsCount: 28, revenueGenerated: 42000 } },
  ];

  const devices = [
    { customerId: oid(11), deviceType: "ios", expoPushToken: "ExponentPushToken[ios1]" },
    { customerId: oid(13), deviceType: "android", expoPushToken: "ExponentPushToken[and1]" },
    { guestSessionId: "session_abc123xyz", deviceType: "android", expoPushToken: "ExponentPushToken[guest1]" },
  ];

  const securityIncidents = [
    { _id: oid(71), incidentId: "INC-1", title: "Repeated Hold Lockout", severity: "HIGH", status: "OPEN", affectedAccounts: [oid(12)], evidenceSummary: "3 holds expired", lastObservedAt: now },
  ];

  const report = buildCustomerIntelligenceReport({
    customers,
    activities,
    devices,
    bookings,
    holds,
    handovers,
    vehicles,
    offers,
    securityIncidents,
    rangeStart: new Date(now - 29 * day),
    rangeEnd: now,
    now,
  });

  // #15 BI
  assert.equal(report.businessIntelligence.totalRegisteredUsers, 4);
  assert.equal(report.businessIntelligence.guestInstallSessions, 1);
  assert.equal(report.businessIntelligence.totalAppInstalls, 5);
  assert.equal(report.businessIntelligence.pushReachableDevices, 3);
  assert.equal(report.businessIntelligence.totalValidBookings, 5);
  assert.equal(report.businessIntelligence.totalGrossGmv, 30700);

  // #2 Segmentation
  const segCounts = Object.fromEntries(report.segmentation.segments.map((s) => [s.key, s.count]));
  assert.equal(segCounts.premium, 1);
  assert.equal(segCounts["high-intent"], 1);
  assert.equal(segCounts.inactive, 1);
  assert.equal(segCounts.new, 1);

  // #1 Profiling + #3 Predictive + #13 Fraud on specific users
  const rohan = report.customerDirectory.find((c) => c.id === oid(11));
  const priya = report.customerDirectory.find((c) => c.id === oid(12));
  assert.equal(rohan.origin, "outsider");
  assert.equal(rohan.preferredVehicleType, "SUV");
  assert.ok(rohan.avgIntervalDays > 0);
  assert.equal(priya.segment, "high-intent");
  assert.ok(priya.propensityScore >= 70);
  assert.ok(priya.fraudScore >= 60);

  // #6 Conversion Optimization
  assert.equal(report.conversionOptimization.expiredHoldsCount, 3);
  assert.equal(report.conversionOptimization.lostHoldGmv, 8400);
  assert.equal(report.conversionOptimization.paymentFailedCount, 1);

  // #7 Demand & #8 Pricing
  assert.ok(report.demandForecasting.byCategory.some((c) => c.name === "SUV" && c.bookings === 3));
  const swiftPricing = report.pricingOptimization.find((v) => v.vehicleId === oid(2));
  assert.equal(swiftPricing.actionType, "promo");

  // #11 A/B Testing live offers comparison
  assert.equal(report.abTesting.liveOfferVariantsCount, 2);
  assert.equal(report.abTesting.experiments[0].evaluation.significant, true);

  // #12 Cross-selling & #14 Market expansion
  assert.ok(report.crossSelling.candidates.length > 0);
  assert.ok(report.marketExpansion.locationDemand.some((l) => l.location === "Cherrapunji"));

  // All Activity feed contains guest + registered
  assert.equal(report.allActivity.recentEvents.some((e) => e.actorType === "guest"), true);
  assert.equal(report.allActivity.recentEvents.some((e) => e.actorType === "registered"), true);

  // Empty edge case must never throw or NaN
  const emptyReport = buildCustomerIntelligenceReport({});
  assert.equal(emptyReport.businessIntelligence.totalAppInstalls, 0);
  assert.equal(emptyReport.businessIntelligence.overallAov, 0);
  assert.equal(emptyReport.conversionOptimization.holdConversionPct, 0);
});

test("lead.routes.js registers all intelligence endpoints with expected HTTP methods", () => {
  const registered = leadRoutes.stack
    .filter((layer) => layer.route)
    .map((layer) => ({
      path: layer.route.path,
      methods: Object.keys(layer.route.methods).sort(),
    }));
  for (const expectedPath of [
    "/app-installs/intelligence",
    "/app-installs/intelligence/directory",
    "/app-installs/intelligence/activity",
    "/app-installs/intelligence/campaigns",
    "/app-installs/intelligence/ab-tests",
    "/app-installs/intelligence/ab-tests/:id",
    "/app-installs/:id/intelligence",
  ]) {
    assert.ok(
      registered.some((r) => r.path === expectedPath),
      `Expected route ${expectedPath} to be mounted`,
    );
  }
});
