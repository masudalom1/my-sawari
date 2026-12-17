import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  startTestApp,
  createUserAndLogin,
  client,
  dayFromToday,
  jpegBlob,
} from "./helpers/harness.mjs";

let ctx;
let admin;
let creatorOnly;
let readerOnly;
let models;
let companyOwner;
const state = {};

before(async () => {
  ctx = await startTestApp();
  const supervisor = await createUserAndLogin(ctx.base, {
    role: "SUPER_ADMIN",
    businessName: "Handover Flow Agency",
  });
  admin = client(ctx.base, supervisor.token);

  models = {
    User: (await import("../src/models/user.model.js")).default,
    Vehicle: (await import("../src/models/vehicle.model.js")).default,
    Booking: (await import("../src/models/booking.model.js")).default,
    Handover: (await import("../src/models/handover.model.js")).default,
    PaymentHistory: (await import("../src/models/paymentHistory.model.js")).default,
    Customer: (await import("../src/models/customer.model.js")).default,
    Membership: (await import("../src/models/membership.model.js")).default,
    RolePermission: (await import("../src/models/rolePermission.model.js")).default,
  };

  companyOwner = await models.User.findOne({ email: supervisor.email }).lean();

  const staffCreate = await createUserAndLogin(ctx.base, {
    role: "OPERATIONS",
    businessName: companyOwner.businessName,
  });
  const creatorUser = await models.User.findOne({ email: staffCreate.email }).lean();
  await models.RolePermission.create({
    businessName: companyOwner.businessName,
    role: "OPERATIONS",
    updatedBy: companyOwner._id,
    permissions: {
      "page.bookings.view": true,
      "page.bookings.create": true,
    },
  });
  creatorOnly = client(ctx.base, staffCreate.token);

  const staffRead = await createUserAndLogin(ctx.base, {
    role: "FLEET_MANAGER",
    businessName: companyOwner.businessName,
  });
  await models.RolePermission.create({
    businessName: companyOwner.businessName,
    role: "FLEET_MANAGER",
    updatedBy: creatorUser._id,
    permissions: {
      "page.vehicleHandovers.view": true,
    },
  });
  readerOnly = client(ctx.base, staffRead.token);

  // Create a car, a bike, and a second car
  const carRes = await admin("POST", "/vehicles/create", {
    vehicleName: "Hyundai Creta",
    vehicleNumber: "AS01HC1001",
    manufacturer: "Hyundai",
    category: "car",
    vehicleType: "SUV",
    fuelType: "Petrol",
    transmission: "Automatic",
    seatingCapacity: 5,
    pricePerDay: 2500,
  });
  assert.equal(carRes.status, 201, carRes.json.message);
  state.carId = carRes.json.data._id;

  const swapCarRes = await admin("POST", "/vehicles/create", {
    vehicleName: "Maruti Swift",
    vehicleNumber: "AS01MS2002",
    manufacturer: "Maruti",
    category: "car",
    vehicleType: "Hatchback",
    fuelType: "Petrol",
    transmission: "Manual",
    seatingCapacity: 5,
    pricePerDay: 1800,
  });
  assert.equal(swapCarRes.status, 201, swapCarRes.json.message);
  state.swapCarId = swapCarRes.json.data._id;

  const bikeRes = await admin("POST", "/vehicles/create", {
    vehicleName: "Royal Enfield Hunter",
    vehicleNumber: "AS01RE3003",
    manufacturer: "Royal Enfield",
    category: "bike",
    fuelType: "Petrol",
    transmission: "Manual",
    seatingCapacity: 2,
    pricePerDay: 900,
  });
  assert.equal(bikeRes.status, 201, bikeRes.json.message);
  state.bikeId = bikeRes.json.data._id;

  // Booking 1 (car booking with OTP = 4821)
  const b1 = await admin("POST", "/leads/create", {
    customerName: "Vikram Verma",
    mobileNumber: "9876540001",
    vehicleId: state.carId,
    vehicleType: "car",
    fromDate: dayFromToday(0),
    toDate: dayFromToday(2),
    pickupTime: "10:00 AM",
    dropTime: "10:00 AM",
    bookingAmount: 1000,
    paymentMethod: "cash",
    paymentDate: dayFromToday(0),
    paymentTime: "10:00",
  });
  assert.equal(b1.status, 201, b1.json.message);
  state.bookingId1 = b1.json.booking._id;
  await models.Booking.updateOne(
    { _id: state.bookingId1 },
    {
      $set: {
        "handoverOtp.otp": "4821",
        "handoverOtp.status": "PENDING",
      },
    },
  );

  // Booking 2 (lockout & bypass test)
  const b2 = await admin("POST", "/leads/create", {
    customerName: "Priya Das",
    mobileNumber: "9876540002",
    vehicleId: state.bikeId,
    vehicleType: "bike",
    fromDate: dayFromToday(0),
    toDate: dayFromToday(1),
    pickupTime: "09:00 AM",
    dropTime: "09:00 AM",
    bookingAmount: 300,
    paymentMethod: "cash",
    paymentDate: dayFromToday(0),
    paymentTime: "09:00",
  });
  assert.equal(b2.status, 201, b2.json.message);
  state.bookingId2 = b2.json.booking._id;
  await models.Booking.updateOne(
    { _id: state.bookingId2 },
    {
      $set: {
        "handoverOtp.otp": "7799",
        "handoverOtp.status": "PENDING",
      },
    },
  );
});

after(async () => {
  await ctx?.stop();
});

test("RBAC rejects vehicleHandovers.view-only user from OTP, lookup, toll, and handover mutations", async () => {
  const checks = [
    ["GET", `/bookings/${state.bookingId1}/handover-otp-status`],
    ["POST", `/bookings/${state.bookingId1}/verify-handover-otp`, { otp: "4821" }],
    ["POST", `/bookings/${state.bookingId1}/bypass-handover-otp`, {}],
    ["POST", "/handover/customer-lookup", { mobileNumber: "9876540001" }],
    ["GET", `/handover/check-active/${state.carId}`],
    ["POST", "/toll/calculate", { destination: "Shillong", vehicleType: "car" }],
  ];
  for (const [method, path, body] of checks) {
    const res = await readerOnly(method, path, body);
    assert.equal(res.status, 403, `${method} ${path} should return 403 for readerOnly`);
  }
});

test("booking OTP verification enforces attempt lockout and never leaks stored OTP", async () => {
  const detailsRes = await admin("GET", `/bookings/${state.bookingId1}/details`);
  assert.equal(detailsRes.status, 200);
  const serialized = JSON.stringify(detailsRes.json);
  assert.ok(!serialized.includes("4821"), "raw handoverOtp.otp must never leak in details response");

  const statusRes = await admin("GET", `/bookings/${state.bookingId1}/handover-otp-status`);
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.json.handoverOtp.status, "PENDING");

  // Wrong OTP on booking 1
  const bad1 = await creatorOnly("POST", `/bookings/${state.bookingId1}/verify-handover-otp`, { otp: "1111" });
  assert.equal(bad1.status, 400);
  assert.equal(bad1.json.remainingAttempts, 4);

  // Correct OTP on booking 1 (allowed for bookings.create-only staff too)
  const good1 = await creatorOnly("POST", `/bookings/${state.bookingId1}/verify-handover-otp`, { otp: "4821" });
  assert.equal(good1.status, 200, good1.json.message);
  assert.equal(good1.json.handoverOtp.status, "VERIFIED");

  // Brute force lockout on booking 2 after 5 bad attempts
  for (let i = 0; i < 5; i += 1) {
    const res = await admin("POST", `/bookings/${state.bookingId2}/verify-handover-otp`, { otp: "0000" });
    assert.equal(res.status, 400);
  }
  const locked = await admin("POST", `/bookings/${state.bookingId2}/verify-handover-otp`, { otp: "7799" });
  assert.equal(locked.status, 429);

  // Bypass works cleanly as documented fallback
  const bypassed = await creatorOnly("POST", `/bookings/${state.bookingId2}/bypass-handover-otp`, {});
  assert.equal(bypassed.status, 200, bypassed.json.message);
  assert.equal(bypassed.json.handoverOtp.status, "BYPASSED");

  // Bookings list for Fleet Operations picker projects handoverOtpStatus without leaking OTP
  const listRes = await creatorOnly("GET", "/leads/booking?tab=All&limit=20");
  assert.equal(listRes.status, 200, listRes.json.message);
  assert.ok(!JSON.stringify(listRes.json).includes("4821"));
  assert.ok(!JSON.stringify(listRes.json).includes("7799"));
  const b1Row = listRes.json.bookings.find((b) => String(b._id) === String(state.bookingId1));
  const b2Row = listRes.json.bookings.find((b) => String(b._id) === String(state.bookingId2));
  assert.equal(b1Row.handoverOtpStatus, "VERIFIED");
  assert.equal(b2Row.handoverOtpStatus, "BYPASSED");
  assert.equal(b1Row.handoverCompleted, false);
});

test("toll calculation returns 0 for bikes and resolves plazas for cars", async () => {
  const bikeToll = await creatorOnly("POST", "/toll/calculate", {
    destination: "Shillong",
    vehicleType: "bike",
  });
  assert.equal(bikeToll.status, 200);
  assert.equal(bikeToll.json.roundTripToll, 0);
  assert.equal(bikeToll.json.oneWayToll, 0);
  assert.equal(bikeToll.json.isBike, true);

  const carToll = await creatorOnly("POST", "/toll/calculate", {
    destination: "Shillong, Meghalaya",
    destinationCoords: { lat: 25.5759931, lon: 91.8827872 },
    vehicleType: "car",
  });
  assert.equal(carToll.status, 200);
  assert.equal(typeof carToll.json.roundTripToll, "number");
  assert.equal(typeof carToll.json.oneWayToll, "number");
});

test("createHandover supports vehicle swap, driverCharge, mixed payments with upiLast4 array, non-billable challan, and blocks duplicate active rentals", async () => {
  const freeCheck = await creatorOnly("GET", `/handover/check-active/${state.swapCarId}?bookingId=${state.bookingId1}`);
  assert.equal(freeCheck.status, 200);
  assert.equal(freeCheck.json.isActive, false);

  const pickup = new Date();
  const drop = new Date(pickup.getTime() + 2 * 24 * 60 * 60 * 1000);

  // Missing upiLast4 for mixed phonePe should return 400
  const missingUpi = await creatorOnly("POST", "/handover/create", {
    bookingId: state.bookingId1,
    customer: {
      fullName: "Vikram Verma",
      mobileNumber: "9876540001",
      alternateMobileNumber: "9876549999",
      occupation: "Architect",
      origin: "local",
      destination: "Kaziranga",
    },
    identity: { aadhaarNumber: "123456789012", drivingLicenseNumber: "AS0120200001234" },
    vehicle: { vehicleId: state.swapCarId, handoverKm: 4120 },
    trip: { tripType: "outstation", pickupDateTime: pickup, dropDateTime: drop, numberOfDays: 2 },
    payment: {
      totalFare: 3600,
      driverCharge: 2800,
      fastTagBalance: 500,
      securityDeposit: 3000,
      bookingAmountPaid: 1000,
      amountReceivedNow: 1500,
      paymentMethod: "mixed",
      paymentBreakdown: { cash: 500, phonePe: 1000, gpay: 0, razorpay: 0 },
    },
  });
  assert.equal(missingUpi.status, 400);

  // Create valid handover on swapCarId (triggers vehicleHistory push on booking1)
  // Gross charges = 3600 fare + 2800 driver + 500 fastag + 3000 deposit = 9900 (challan 750 is NOT added!)
  // Paid = 1000 advance + 1500 now = 2500 -> Balance = 7400
  const createRes = await creatorOnly("POST", "/handover/create", {
    bookingId: state.bookingId1,
    driverMode: "with_driver",
    customer: {
      fullName: "Vikram Verma",
      mobileNumber: "9876540001",
      alternateMobileNumber: "9876549999",
      occupation: "Architect",
      origin: "local",
      destination: "Kaziranga",
    },
    identity: { aadhaarNumber: "123456789012", drivingLicenseNumber: "AS0120200001234" },
    vehicle: { vehicleId: state.swapCarId, handoverKm: 4120 },
    trip: { tripType: "outstation", pickupDateTime: pickup, dropDateTime: drop, numberOfDays: 2 },
    payment: {
      fuelLevel: 1,
      totalFare: 3600,
      driverCharge: 2800,
      driverMode: "with_driver",
      fastTagBalance: 500,
      securityDeposit: 3000,
      challanAmount: 750,
      bookingAmountPaid: 1000,
      amountReceivedNow: 1500,
      paymentMethod: "mixed",
      paymentBreakdown: { cash: 500, phonePe: 1000, gpay: 0, razorpay: 0 },
      upiLast4: ["4321", "8765"],
      paymentDate: dayFromToday(0),
      paymentTime: "11:15 AM",
    },
  });
  assert.equal(createRes.status, 201, createRes.json.message);
  state.carHandoverId = createRes.json.data._id;
  assert.equal(createRes.json.data.payment.totalAmount, 9900);
  assert.equal(createRes.json.data.payment.balanceAmount, 7400);
  assert.equal(createRes.json.data.payment.driverCharge, 2800);
  assert.equal(createRes.json.data.payment.challanAmount, 750);
  assert.deepEqual(createRes.json.data.payment.upiLast4, ["4321", "8765"]);

  const booking = await models.Booking.findById(state.bookingId1).lean();
  assert.equal(booking.status, "vehicle_handover");
  assert.equal(String(booking.vehicleId), state.swapCarId);
  assert.equal(booking.vehicleHistory.length, 1);
  assert.equal(String(booking.vehicleHistory[0].toVehicle.vehicleId), state.swapCarId);

  const ph = await models.PaymentHistory.findOne({ handoverId: state.carHandoverId }).lean();
  assert.equal(ph.amount, 1500);
  assert.deepEqual(ph.upiLast4, ["4321", "8765"]);

  // Active check now detects rental
  const activeCheck = await creatorOnly("GET", `/handover/check-active/${state.swapCarId}`);
  assert.equal(activeCheck.status, 200);
  assert.equal(activeCheck.json.isActive, true);
  assert.equal(activeCheck.json.sameBooking, false);

  // Second handover attempt on same rented vehicle is blocked with 409 VEHICLE_ALREADY_ACTIVE
  const conflict = await creatorOnly("POST", "/handover/create", {
    customer: {
      fullName: "Walkin Person",
      mobileNumber: "9876540088",
      alternateMobileNumber: "9876540089",
      destination: "Shillong",
    },
    identity: { aadhaarNumber: "222233334444", drivingLicenseNumber: "AS0120200099999" },
    vehicle: { vehicleId: state.swapCarId },
    trip: { tripType: "local", pickupDateTime: pickup, dropDateTime: drop, numberOfDays: 2 },
    payment: { totalFare: 3600, amountReceivedNow: 0, paymentMethod: "cash" },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.code, "VEHICLE_ALREADY_ACTIVE");
});

test("customer lookup returns historical customer profile & membership after handover", async () => {
  const customer = await models.Customer.create({
    customerName: "Vikram Verma",
    mobileNumber: "9876540001",
    status: "active",
    walletBalance: 450,
  });

  await models.Membership.create({
    membershipId: "MEM-1001",
    customerId: customer._id,
    customerName: "Vikram Verma",
    createdBy: "operation_web",
    createdByUser: companyOwner._id,
    plan: "pro",
    activatedAt: new Date(Date.now() - 86400000),
    expiresAt: new Date(Date.now() + 30 * 86400000),
    payment: { status: "completed", amount: 999 },
  });

  const lookup = await creatorOnly("POST", "/handover/customer-lookup", {
    mobileNumber: "+91 98765 40001",
  });
  assert.equal(lookup.status, 200, lookup.json.message);
  assert.equal(lookup.json.hasPreviousData, true);
  assert.equal(lookup.json.profile.customerName, "Vikram Verma");
  assert.equal(lookup.json.profile.alternateMobileNumber, "9876549999");
  assert.equal(lookup.json.profile.occupation, "Architect");
  assert.equal(lookup.json.profile.aadhaarNumber, "123456789012");
  assert.equal(lookup.json.profile.drivingLicenseNumber, "AS0120200001234");
  assert.equal(lookup.json.membershipStatus, "active");
  assert.equal(lookup.json.membership.plan, "pro");
  assert.equal(lookup.json.sawariCashBalance, 450);
});

test("Step 2 upload-image, save-details, save-single-image and save-images confirm Car handover and enforce bike requirements", async () => {
  // Single upload via multipart FormData
  const fd = new FormData();
  fd.append("image", jpegBlob(), "test.jpg");
  const up = await creatorOnly("POST", "/handover/image", fd);
  assert.equal(up.status, 200, up.json.message);
  assert.ok(up.json.data.url.startsWith("https://"));

  // Save Step 2 odometer/fuel/toolkit details
  const detailsSave = await creatorOnly("PUT", `/handover/save-details/${state.carHandoverId}`, {
    handoverKm: 4135,
    fuelLevel: 5,
    spareAvailable: true,
    toolkitAvailable: true,
  });
  assert.equal(detailsSave.status, 200, detailsSave.json.message);
  assert.equal(detailsSave.json.data.handoverKm, 4135);
  assert.equal(detailsSave.json.data.fuelLevel, 5);

  const carDoc = await models.Vehicle.findById(state.swapCarId).lean();
  assert.equal(carDoc.currentKm, 4135);

  // Save single image incrementally
  const singleImg = await creatorOnly("PUT", `/handover/save-single-image/${state.carHandoverId}`, {
    key: "customerPhoto",
    url: up.json.data.url,
  });
  assert.equal(singleImg.status, 200, singleImg.json.message);
  assert.equal(singleImg.json.data.bookingStatus, "draft");

  // Save all required car images + optional tyre/spare/toolkit -> flips confirmed
  const url = up.json.data.url;
  const finishCar = await creatorOnly("PUT", `/handover/save-images/${state.carHandoverId}`, {
    customerPhoto: url,
    customerProfileImage: url,
    customerWithVehicle: url,
    idCardFront: url,
    idCardBack: url,
    vehicleFront: url,
    vehicleRear: url,
    vehicleLeft: url,
    vehicleRight: url,
    tyreFront: url,
    tyreRear: url,
    tyreLeft: url,
    tyreRight: url,
    spareTyre: url,
    toolkit: url,
  });
  assert.equal(finishCar.status, 200, finishCar.json.message);
  assert.equal(finishCar.json.data.bookingStatus, "confirmed");
  assert.equal(finishCar.json.data.hasUploadedImages, true);

  // Now create Bike handover and ensure it stays draft until bikeHandle & indicator are provided
  const pickup = new Date();
  const drop = new Date(pickup.getTime() + 24 * 60 * 60 * 1000);
  const bikeHandoverRes = await creatorOnly("POST", "/handover/create", {
    bookingId: state.bookingId2,
    customer: {
      fullName: "Priya Das",
      mobileNumber: "9876540002",
      alternateMobileNumber: "9876540092",
      destination: "Cherrapunji",
    },
    identity: { aadhaarNumber: "333344445555", drivingLicenseNumber: "AS0120200055555" },
    vehicle: { vehicleId: state.bikeId, handoverKm: 800 },
    trip: { tripType: "outstation", pickupDateTime: pickup, dropDateTime: drop, numberOfDays: 1 },
    payment: {
      fuelLevel: 1,
      totalFare: 900,
      bookingAmountPaid: 300,
      amountReceivedNow: 600,
      paymentMethod: "cash",
      paymentBreakdown: { cash: 600 },
    },
  });
  assert.equal(bikeHandoverRes.status, 201, bikeHandoverRes.json.message);
  const bikeHandoverId = bikeHandoverRes.json.data._id;

  const partialBike = await creatorOnly("PUT", `/handover/save-images/${bikeHandoverId}`, {
    customerPhoto: url,
    customerProfileImage: url,
    customerWithVehicle: url,
    idCardFront: url,
    idCardBack: url,
    vehicleFront: url,
    vehicleRear: url,
    vehicleLeft: url,
    vehicleRight: url,
  });
  assert.equal(partialBike.status, 200);
  assert.equal(partialBike.json.data.bookingStatus, "draft");
  assert.deepEqual(partialBike.json.data.remainingImages.sort(), ["bikeHandle", "indicator"]);

  const finishBike = await creatorOnly("PUT", `/handover/save-images/${bikeHandoverId}`, {
    bikeHandle: url,
    indicator: url,
  });
  assert.equal(finishBike.status, 200, finishBike.json.message);
  assert.equal(finishBike.json.data.bookingStatus, "confirmed");
  assert.equal(finishBike.json.data.hasUploadedImages, true);
});

test("OPERATIONS_EXECUTIVE default role enables Handover workflow and honors role permission edits", async () => {
  const opExecSession = await createUserAndLogin(ctx.base, {
    role: "OPERATIONS_EXECUTIVE",
    businessName: companyOwner.businessName,
  });
  const opExec = client(ctx.base, opExecSession.token);

  const meRes = await opExec("GET", "/auth/permissions/me");
  assert.equal(meRes.status, 200);
  assert.equal(meRes.json.data.effectivePermissions["page.vehicleHandovers.view"], true);
  assert.equal(meRes.json.data.effectivePermissions["page.vehicleHandovers.create"], true);
  assert.equal(meRes.json.data.effectivePermissions["page.vehicleHandovers.edit"], true);
  assert.equal(meRes.json.data.effectivePermissions["page.vehicleReturns.view"], true);
  assert.equal(meRes.json.data.effectivePermissions["page.vehicleReturns.create"], true);

  assert.equal((await opExec("GET", "/leads/booking")).status, 403, "bookings list remains denied without bookings.view");
  assert.equal((await opExec("GET", "/handover/ready-bookings?tab=All&limit=10")).status, 200);

  const vehRes = await admin("POST", "/vehicles/create", {
    vehicleName: "Hyundai i20",
    vehicleNumber: "AS01OE3003",
    manufacturer: "Hyundai",
    category: "car",
    vehicleType: "Hatchback",
    fuelType: "Petrol",
    transmission: "Manual",
    seatingCapacity: 5,
    pricePerDay: 1900,
  });
  assert.equal(vehRes.status, 201, vehRes.json.message);
  const vehId = vehRes.json.data._id;

  const availRes = await opExec(
    "GET",
    `/vehicles/available?fromDate=${dayFromToday(0)}&toDate=${dayFromToday(1)}&pickupTime=10:00%20AM&dropTime=10:00%20AM`,
  );
  assert.equal(availRes.status, 200);

  const pickup = new Date();
  const drop = new Date(pickup.getTime() + 24 * 60 * 60 * 1000);
  const draftRes = await opExec("POST", "/handover/create", {
    customer: {
      fullName: "Op Exec Customer",
      mobileNumber: "9876541111",
      alternateMobileNumber: "9876542222",
      destination: "Kaziranga",
    },
    identity: { aadhaarNumber: "444455556666", drivingLicenseNumber: "AS0120200099999" },
    vehicle: { vehicleId: vehId, handoverKm: 2500 },
    trip: { tripType: "local", pickupDateTime: pickup, dropDateTime: drop, numberOfDays: 1 },
    payment: {
      fuelLevel: 4,
      totalFare: 1900,
      bookingAmountPaid: 0,
      amountReceivedNow: 1900,
      paymentMethod: "cash",
      paymentBreakdown: { cash: 1900 },
    },
  });
  assert.equal(draftRes.status, 201, draftRes.json.message);

  const discardRes = await opExec("PATCH", `/handover/discard/${draftRes.json.data._id}`);
  assert.equal(discardRes.status, 200, discardRes.json.message);

  const revokeRes = await admin("PUT", "/auth/roles/OPERATIONS_EXECUTIVE/permissions", {
    permissions: {
      "page.vehicleHandovers.view": false,
      "page.vehicleHandovers.create": false,
      "page.vehicleHandovers.edit": false,
    },
  });
  assert.equal(revokeRes.status, 200, revokeRes.json.message);
  assert.equal((await opExec("GET", "/handover/ready-bookings")).status, 403);
  assert.equal((await opExec("POST", "/handover/create", {})).status, 403);
});
