import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  startTestApp,
  client,
  createUserAndLogin,
  mockCloudinary,
  jpegBlob,
} from "./helpers/harness.mjs";

let ctx;
let cloudState;
let ownerSession;
let otherBizSession;
let financeSession;
let apiOwner;
let apiOther;
let apiFinance;
let Handover;
let Vehicle;
let Booking;
let VehicleReturn;
let PaymentHistory;

before(async () => {
  ctx = await startTestApp();
  cloudState = await mockCloudinary();

  ownerSession = await createUserAndLogin(ctx.base, {
    role: "SUPER_ADMIN",
    businessName: "Return Flow Co",
  });
  otherBizSession = await createUserAndLogin(ctx.base, {
    role: "SUPER_ADMIN",
    businessName: "Foreign Rentals",
  });
  financeSession = await createUserAndLogin(ctx.base, {
    role: "FINANCE_EXECUTIVE",
    businessName: "Return Flow Co",
  });

  apiOwner = client(ctx.base, ownerSession.token);
  apiOther = client(ctx.base, otherBizSession.token);
  apiFinance = client(ctx.base, financeSession.token);

  Handover = (await import("../src/models/handover.model.js")).default;
  Vehicle = (await import("../src/models/vehicle.model.js")).default;
  Booking = (await import("../src/models/booking.model.js")).default;
  VehicleReturn = (await import("../src/models/vehicleReturn.model.js")).default;
  PaymentHistory = (await import("../src/models/paymentHistory.model.js")).default;
}, { timeout: 120000 });

after(async () => ctx?.stop());

async function createActiveRentalFixture({
  vehicleName = "Swift Dzire",
  vehicleNumber = "AS01RET100",
  category = "car",
  seatingCapacity = 5,
  pricePerDay = 2000,
  dropDateTime = new Date(Date.now() + 2 * 60 * 60 * 1000),
  handoverKm = 12000,
  fuelLevel = 4,
  pendingBalance = 500,
  existingChallan = 0,
  ownerId = ownerSession.user.id,
  ownerApi = apiOwner,
}) {
  const createPayload = {
    vehicleName,
    vehicleNumber,
    category,
    manufacturer: category === "bike" ? "Honda" : "Maruti",
    fuelType: "Petrol",
    transmission: "Manual",
    seatingCapacity,
    pricePerDay,
    ...(category === "car" ? { vehicleType: "Sedan" } : {}),
  };
  const vehRes = await ownerApi("POST", "/vehicles/create", createPayload);
  assert.equal(vehRes.status, 201, JSON.stringify(vehRes.json));
  const vehicleId = vehRes.json.data._id;

  await Vehicle.updateOne(
    { _id: vehicleId },
    { $set: { status: "rent" } },
  );

  const booking = await Booking.create({
    company: ownerId,
    createdBy: ownerId,
    customerName: "Return Test Customer",
    mobileNumber: "9876543210",
    fromDate: new Date(Date.now() - 86400000),
    toDate: dropDateTime,
    status: "confirmed",
    vehicle: vehicleName,
    vehicleNumber,
    vehicleId,
    amount: pricePerDay,
  });

  const handover = await Handover.create({
    company: ownerId,
    createdBy: ownerId,
    bookingId: booking._id,
    customer: {
      fullName: "Return Test Customer",
      mobileNumber: "9876543210",
      destination: "Shillong",
    },
    identity: {
      aadhaarNumber: "123456789012",
      drivingLicenseNumber: "AS0120220001234",
    },
    vehicle: {
      vehicleId,
      vehicleName,
      vehicleNumber,
      handoverKm,
    },
    trip: {
      pickupDateTime: new Date(Date.now() - 86400000),
      dropDateTime,
      numberOfDays: 1,
    },
    payment: {
      fuelLevel,
      totalFare: pricePerDay,
      challanAmount: existingChallan,
      totalAmount: pricePerDay,
      bookingAmountPaid: 500,
      amountReceivedNow: pricePerDay - 500 - pendingBalance,
      billSummary: {
        totalFare: pricePerDay,
        challanAmount: existingChallan,
        totalAmount: pricePerDay,
        bookingAmountPaid: 500,
        amountReceivedNow: pricePerDay - 500 - pendingBalance,
        balanceAmount: pendingBalance,
      },
    },
    images: {
      vehicleFront: "https://res.cloudinary.com/test-cloud/image/upload/my-sawari/handover/front.jpg",
      tyreFrontLeft: "https://res.cloudinary.com/test-cloud/image/upload/my-sawari/handover/fl.jpg",
    },
  });

  return { vehicleId, bookingId: String(booking._id), handoverId: String(handover._id) };
}

async function uploadReturnField(apiClient, handoverId, field) {
  const form = new FormData();
  form.append("image", jpegBlob(), `${field}.jpg`);
  const res = await apiClient("POST", `/vehicle-return/images/${handoverId}/${field}`, form);
  return res;
}

test("pending list, prepare context, and tenant isolation", async () => {
  const roleRes = await apiOwner("PUT", "/auth/roles/ADMIN/permissions", {
    permissions: {
      "page.bookings.view": true,
      "page.bookings.edit": true,
      "page.activeRentals.view": true,
      "page.activeRentals.edit": true,
    },
  });
  assert.equal(roleRes.status, 200);

  const bizAdmin = await createUserAndLogin(ctx.base, {
    role: "ADMIN",
    businessName: "Return Flow Co",
  });
  const apiBizAdmin = client(ctx.base, bizAdmin.token);

  const carFix = await createActiveRentalFixture({
    vehicleNumber: "AS01PND01",
    dropDateTime: new Date(Date.now() - 3 * 60 * 60 * 1000), // overdue
    handoverKm: 15000,
    fuelLevel: 5,
    existingChallan: 100,
  });

  const foreignFix = await createActiveRentalFixture({
    vehicleNumber: "AS02FOR01",
    ownerId: otherBizSession.user.id,
    ownerApi: apiOther,
  });

  // View-only finance user cannot access return edit/flow endpoints
  assert.equal((await apiFinance("GET", "/vehicle-return/pending")).status, 403);
  assert.equal((await apiFinance("GET", `/vehicle-return/prepare/${carFix.handoverId}`)).status, 403);

  const pendingRes = await apiBizAdmin("GET", "/vehicle-return/pending?tab=overdue");
  assert.equal(pendingRes.status, 200);
  assert.ok(pendingRes.json.counts.overdue >= 1);
  assert.ok(pendingRes.json.data.some((row) => row.handoverId === carFix.handoverId));
  assert.ok(!pendingRes.json.data.some((row) => row.handoverId === foreignFix.handoverId));

  // Foreign prepare returns 404 for company-scoped admin
  const foreignPrep = await apiBizAdmin("GET", `/vehicle-return/prepare/${foreignFix.handoverId}`);
  assert.equal(foreignPrep.status, 404);

  const prepRes = await apiBizAdmin("GET", `/vehicle-return/prepare/${carFix.handoverId}`);
  assert.equal(prepRes.status, 200);
  assert.equal(prepRes.json.data.vehicle.handoverKm, 15000);
  assert.equal(prepRes.json.data.payment.fuelLevel, 5);
  assert.equal(prepRes.json.data.payment.existingChallanAmount, 100);
  assert.equal(prepRes.json.data.payment.pendingAmount, 500);
  assert.ok(prepRes.json.data.handoverImages.vehicleFront);
});

test("car return: incremental photos, 15-60m discounted late fine, challan diff, GPay UPI, and maintenance status", async () => {
  const drop30mAgo = new Date(Date.now() - 30 * 60 * 1000);
  const carFix = await createActiveRentalFixture({
    vehicleNumber: "AS01CAR77",
    category: "car",
    pricePerDay: 2200,
    dropDateTime: drop30mAgo,
    handoverKm: 20000,
    fuelLevel: 4,
    pendingBalance: 300,
    existingChallan: 100,
  });

  // Wrong bike field rejected for car
  const wrongFieldRes = await uploadReturnField(apiOwner, carFix.handoverId, "bikeHandle");
  assert.equal(wrongFieldRes.status, 400);

  // Deleting foreign publicId rejected
  const delForeign = await apiOwner(
    "DELETE",
    `/vehicle-return/images/${carFix.handoverId}/vehicleFront?publicId=other/folder/img.jpg`,
  );
  assert.equal(delForeign.status, 403);

  const requiredCarShots = [
    "vehicleFront",
    "vehicleRear",
    "vehicleLeft",
    "vehicleRight",
    "tyreFront",
    "tyreRear",
    "tyreLeft",
    "tyreRight",
    "spareTyre",
    "toolkit",
  ];
  const images = {};
  for (const field of requiredCarShots) {
    const up = await uploadReturnField(apiOwner, carFix.handoverId, field);
    assert.equal(up.status, 201, `${field}: ${up.json?.message}`);
    images[field] = { url: up.json.data.url, publicId: up.json.data.publicId };
  }

  // Test upload + remove cycle on additionalImages
  const addUp = await uploadReturnField(apiOwner, carFix.handoverId, "additionalImages");
  assert.equal(addUp.status, 201);
  const delOwn = await apiOwner(
    "DELETE",
    `/vehicle-return/images/${carFix.handoverId}/additionalImages?publicId=${encodeURIComponent(addUp.json.data.publicId)}`,
  );
  assert.equal(delOwn.status, 200);
  assert.ok(cloudState.destroyed.includes(addUp.json.data.publicId));

  // Upload 1 damage image
  const dmgUp = await uploadReturnField(apiOwner, carFix.handoverId, "damageImages");
  assert.equal(dmgUp.status, 201);

  const basePayload = {
    fuelLevel: 2,
    kilometersAtReturn: 20450,
    hasDamage: true,
    damageNotes: "Rear bumper scuff",
    repairEstimate: 1000,
    repairDays: 2,
    inspection: [{ itemName: "Exterior Body", condition: "minor", note: "Rear scuff" }],
    lateFineMode: "discount",
    lateFineDiscount: 20,
    lateFineDiscountType: "percent",
    lateFineCalculatedAt: new Date().toISOString(),
    extraKmFine: 100,
    fuelUsageAmount: 150,
    returnChallanAmount: 350, // handover had 100 => additional = 250; wait returnChallan uses delta!
    amountCollected: 1200,
    paymentMode: "GPay",
    paymentBreakdown: { cash: 0, phonePe: 0, gpay: 1200, razorpay: 0 },
    upiLast4: ["9876"],
    paymentDate: "2026-12-17",
    paymentTime: "04:15 PM",
    balanceReason: "Will pay remaining later",
    needsMaintenance: true,
    maintenanceReason: "Bumper paint touchup",
    maintenanceDays: 2,
    images,
    damageImages: [{ url: dmgUp.json.data.url, publicId: dmgUp.json.data.publicId }],
    additionalImages: [],
  };

  // Discounted late fine without reason -> 400
  const missingReasonRes = await apiOwner(
    "POST",
    `/vehicle-return/receive/${carFix.handoverId}`,
    { ...basePayload, lateFineReason: "" },
  );
  assert.equal(missingReasonRes.status, 400);

  // Valid completion
  const completeRes = await apiOwner(
    "POST",
    `/vehicle-return/receive/${carFix.handoverId}`,
    { ...basePayload, lateFineReason: "Loyal customer 20% discount" },
  );
  assert.equal(completeRes.status, 201, completeRes.json?.message);

  // Late fine: car 15-60m = 500 base - 20% (100) = 400
  // pending (300) + late (400) + extraKm (100) + fuel (150) + damage (1000) + addChallan (250) = 2200
  const ret = completeRes.json.data;
  assert.equal(ret.settlementDetails.lateReturnFine, 400);
  assert.equal(ret.settlementDetails.returnChallanAmount, 250);
  assert.equal(ret.settlementDetails.totalBalanceAmount, 2200);
  assert.equal(ret.settlementDetails.finalBalance, 1000);
  assert.equal(ret.settlementDetails.paymentMode, "GPay");
  assert.deepEqual(ret.settlementDetails.upiLast4, ["9876"]);

  const veh = await Vehicle.findById(carFix.vehicleId).lean();
  assert.equal(veh.status, "service");
  assert.equal(veh.currentKm, 20450);

  const bk = await Booking.findById(carFix.bookingId).lean();
  assert.equal(bk.status, "completed");

  const payHist = await PaymentHistory.findOne({ handoverId: carFix.handoverId, type: "receive" }).lean();
  assert.ok(payHist);
  assert.equal(payHist.paymentMethod, "gpay");
  assert.equal(payHist.amount, 1200);

  // Prepare after return is rejected with 400
  assert.equal((await apiOwner("GET", `/vehicle-return/prepare/${carFix.handoverId}`)).status, 400);
});

test("bike return: bikeHandle/indicator photos, >60m hourly cheaper requires reason, Mixed settlement", async () => {
  const drop3hAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const bikeFix = await createActiveRentalFixture({
    vehicleName: "NTorq 125",
    vehicleNumber: "AS01BK22",
    category: "bike",
    seatingCapacity: 2,
    pricePerDay: 900, // dailyAmount = 900; 3h hourly = 3 * 200 = 600 (cheaper => needsReason)
    dropDateTime: drop3hAgo,
    handoverKm: 4200,
    fuelLevel: 2,
    pendingBalance: 200,
  });

  // Upload car-only field for bike -> 400
  assert.equal((await uploadReturnField(apiOwner, bikeFix.handoverId, "spareTyre")).status, 400);

  const requiredBikeShots = [
    "vehicleFront",
    "vehicleRear",
    "vehicleLeft",
    "vehicleRight",
    "tyreFront",
    "tyreRear",
    "bikeHandle",
    "indicator",
  ];
  const images = {};
  for (const field of requiredBikeShots) {
    const up = await uploadReturnField(apiOwner, bikeFix.handoverId, field);
    assert.equal(up.status, 201);
    images[field] = { url: up.json.data.url, publicId: up.json.data.publicId };
  }

  // Long zone hourly cheaper than daily: total = pending(200) + hourly(600) = 800
  // Configure FINANCE_EXECUTIVE role with activeRentals.view + edit to verify non-booking role access works
  const finRoleRes = await apiOwner("PUT", "/auth/roles/FINANCE_EXECUTIVE/permissions", {
    permissions: {
      "page.activeRentals.view": true,
      "page.activeRentals.edit": true,
    },
  });
  assert.equal(finRoleRes.status, 200);

  // Also test missing lateFineReason rejection when hourly rate is cheaper than daily rate
  const missingHourlyReason = await apiFinance(
    "POST",
    `/vehicle-return/receive/${bikeFix.handoverId}`,
    {
      fuelLevel: 4,
      kilometersAtReturn: 4325,
      hasDamage: false,
      inspection: [{ itemName: "Body & Panels", condition: "good", note: "" }],
      lateFineMode: "hourly",
      lateFineReason: "",
      lateFineCalculatedAt: new Date().toISOString(),
      amountCollected: 800,
      paymentMode: "Mixed",
      paymentBreakdown: { cash: 500, phonePe: 200, gpay: 100, razorpay: 0 },
      upiLast4: ["1111", "2222"],
      paymentDate: "2026-12-17",
      paymentTime: "05:00 PM",
      needsMaintenance: false,
      images,
      damageImages: [],
      additionalImages: [],
    },
  );
  assert.equal(missingHourlyReason.status, 400);

  const mixedPayload = {
    fuelLevel: 4,
    kilometersAtReturn: 4325,
    hasDamage: false,
    inspection: [{ itemName: "Body & Panels", condition: "good", note: "" }],
    lateFineMode: "hourly",
    lateFineReason: "Approved 3-hour rate",
    lateFineCalculatedAt: new Date().toISOString(),
    amountCollected: 800,
    paymentMode: "Mixed",
    paymentBreakdown: { cash: 500, phonePe: 200, gpay: 100, razorpay: 0 },
    upiLast4: ["1111", "2222"],
    paymentDate: "2026-12-17",
    paymentTime: "05:00 PM",
    needsMaintenance: false,
    images,
    damageImages: [],
    additionalImages: [],
  };

  const bikeComplete = await apiFinance(
    "POST",
    `/vehicle-return/receive/${bikeFix.handoverId}`,
    mixedPayload,
  );
  assert.equal(bikeComplete.status, 201, bikeComplete.json?.message);

  const ret = await VehicleReturn.findOne({ handover: bikeFix.handoverId }).lean();
  assert.equal(ret.vehicleCategory, "bike");
  assert.equal(ret.settlementDetails.lateReturnFine, 600);
  assert.equal(ret.settlementDetails.finalBalance, 0);
  assert.deepEqual(ret.settlementDetails.paymentBreakdown, {
    cash: 500,
    phonePe: 200,
    gpay: 100,
    razorpay: 0,
  });

  const veh = await Vehicle.findById(bikeFix.vehicleId).lean();
  assert.equal(veh.status, "available");
  assert.equal(veh.currentKm, 4325);
});

test("OPERATIONS_EXECUTIVE default role enables Vehicle Receiving and responds to role edits", async () => {
  const opSession = await createUserAndLogin(ctx.base, {
    role: "OPERATIONS_EXECUTIVE",
    businessName: "Return Flow Co",
  });
  const apiOpExec = client(ctx.base, opSession.token);

  const fix = await createActiveRentalFixture({
    vehicleNumber: "AS01RET909",
    category: "bike",
    seatingCapacity: 2,
    pricePerDay: 900,
    handoverKm: 1500,
    pendingBalance: 300,
  });

  const pendingRes = await apiOpExec("GET", "/vehicle-return/pending");
  assert.equal(pendingRes.status, 200, pendingRes.json?.message);

  const prepareRes = await apiOpExec("GET", `/vehicle-return/prepare/${fix.handoverId}`);
  assert.equal(prepareRes.status, 200, prepareRes.json?.message);

  const images = {};
  for (const field of [
    "vehicleFront",
    "vehicleRear",
    "vehicleLeft",
    "vehicleRight",
    "tyreFront",
    "tyreRear",
    "bikeHandle",
    "indicator",
  ]) {
    const up = await uploadReturnField(apiOpExec, fix.handoverId, field);
    assert.equal(up.status, 201, up.json?.message);
    images[field] = { url: up.json.data.url, publicId: up.json.data.publicId };
  }

  const completeRes = await apiOpExec("POST", `/vehicle-return/receive/${fix.handoverId}`, {
    fuelLevel: 4,
    kilometersAtReturn: 1580,
    hasDamage: false,
    inspection: [{ itemName: "Body & Panels", condition: "good", note: "" }],
    amountCollected: 300,
    paymentMode: "Cash",
    paymentBreakdown: { cash: 300, phonePe: 0, gpay: 0, razorpay: 0 },
    paymentDate: "2026-12-17",
    paymentTime: "06:00 PM",
    needsMaintenance: false,
    images,
    damageImages: [],
    additionalImages: [],
  });
  assert.equal(completeRes.status, 201, completeRes.json?.message);

  const revokeRole = await apiOwner("PUT", "/auth/roles/OPERATIONS_EXECUTIVE/permissions", {
    permissions: {
      "page.vehicleReturns.create": false,
    },
  });
  assert.equal(revokeRole.status, 200);
  assert.equal((await apiOpExec("GET", "/vehicle-return/pending")).status, 403);
});
