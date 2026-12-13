import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startTestApp, client, createUserAndLogin, dayFromToday } from "./helpers/harness.mjs";

test("Operation-App and Dashboard booking extensions increase rent, totalAmount and balanceAmount accurately", async (t) => {
  const ctx = await startTestApp();
  t.after(() => ctx.stop());
  const { default: Booking } = await import("../src/models/booking.model.js");
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");

  const owner = await createUserAndLogin(ctx.base);
  const api = client(ctx.base, owner.token);

  // 1) Operation-App booking (flexibleTime omitted, like Vishal Singh) with pickup/drop charges.
  const vishalVehicle = await Vehicle.create({
    company: owner.user.id,
    createdBy: owner.user.id,
    vehicleName: "Brezza Red",
    vehicleNumber: "AS01EXT001",
    manufacturer: "Maruti",
    model: "Brezza",
    color: "Red",
    pricePerDay: 2200,
    vehicleType: "SUV",
    fuelType: "Petrol",
    transmission: "Manual",
    seatingCapacity: 5,
    isDeleted: false,
  });

  const vishalBooking = await Booking.create({
    company: owner.user.id,
    createdBy: owner.user.id,
    bookingSource: "dashboard",
    customerName: "Vishal Singh",
    mobileNumber: "9876501111",
    vehicleId: vishalVehicle._id,
    vehicleName: vishalVehicle.vehicleName,
    vehicleNumber: vishalVehicle.vehicleNumber,
    fromDate: new Date("2026-12-15T00:00:00.000Z"),
    toDate: new Date("2026-12-19T00:00:00.000Z"),
    pickupTime: "10:00 AM",
    dropTime: "02:00 PM",
    totalDays: 4, // legacy/drifted count before fix while vehicleRent was 5 * 2200 = 11000
    pickupDropRequired: true,
    serviceType: "pickup_drop",
    pickup: { location: "Airport", charge: 600 },
    drop: { location: "Station", charge: 600 },
    quotationAmount: 12200,
    payment: {
      vehicleRent: 11000,
      pickupCharge: 600,
      dropCharge: 600,
      totalAmount: 12200,
      bookingAmountPaid: 2000,
      balanceAmount: 10200,
      totalCollected: 2000,
      paymentStatus: "partial",
    },
  });

  // Metadata-only edit preserves saved fare and does not touch totalDays or absent flexibleTime.
  const metaRes = await api("PUT", `/leads/booking-update/${vishalBooking._id}`, {
    customerName: "Vishal Singh Updated",
  });
  assert.equal(metaRes.status, 200, metaRes.json.message);
  let saved = await Booking.findById(vishalBooking._id).lean();
  assert.equal(saved.flexibleTime, undefined);
  assert.equal(saved.totalDays, 4);
  assert.equal(saved.payment.vehicleRent, 11000);
  assert.equal(saved.payment.totalAmount, 12200);
  assert.equal(saved.payment.balanceAmount, 10200);

  // Extending return date by +2 calendar days adds +2 * 2200 = +4400 and heals elapsed totalDays -> 7.
  const extendRes = await api("PUT", `/leads/booking-update/${vishalBooking._id}`, {
    toDate: "2026-12-21",
    dropTime: "02:00 PM",
  });
  assert.equal(extendRes.status, 200, extendRes.json.message);
  saved = await Booking.findById(vishalBooking._id).lean();
  assert.equal(saved.totalDays, 7);
  assert.equal(saved.payment.rentalRate, 2200);
  assert.equal(saved.payment.vehicleRent, 15400);
  assert.equal(saved.payment.totalAmount, 16600);
  assert.equal(saved.quotationAmount, 16600);
  assert.equal(saved.payment.pickupCharge, 600);
  assert.equal(saved.payment.dropCharge, 600);
  assert.equal(saved.payment.bookingAmountPaid, 2000);
  assert.equal(saved.payment.balanceAmount, 14600);
  assert.equal(saved.payment.paymentStatus, "partial");

  // Shortening return date back by 1 day subtracts 2200 cleanly.
  const shortenRes = await api("PUT", `/leads/booking-update/${vishalBooking._id}`, {
    toDate: "2026-12-20",
  });
  assert.equal(shortenRes.status, 200, shortenRes.json.message);
  saved = await Booking.findById(vishalBooking._id).lean();
  assert.equal(saved.totalDays, 6);
  assert.equal(saved.payment.vehicleRent, 13200);
  assert.equal(saved.payment.totalAmount, 14400);
  assert.equal(saved.payment.balanceAmount, 12400);

  // 2) Operation-App booking (flexibleTime omitted) extended via dropTime across 60m grace boundary.
  const dropTimeBooking = await Booking.create({
    company: owner.user.id,
    createdBy: owner.user.id,
    bookingSource: "operation_app",
    customerName: "Time Extension Customer",
    mobileNumber: "9876502222",
    vehicleId: vishalVehicle._id,
    vehicleName: vishalVehicle.vehicleName,
    vehicleNumber: vishalVehicle.vehicleNumber,
    fromDate: new Date("2026-12-23T00:00:00.000Z"),
    toDate: new Date("2026-12-27T00:00:00.000Z"),
    pickupTime: "10:00 AM",
    dropTime: "10:00 AM",
    totalDays: 4,
    payment: {
      vehicleRent: 8800,
      totalAmount: 8800,
      bookingAmountPaid: 8800,
      balanceAmount: 0,
      totalCollected: 8800,
      paymentStatus: "paid",
    },
  });

  // Within 60m grace (59 minutes): zero extra day charge.
  const graceRes = await api("PUT", `/leads/booking-update/${dropTimeBooking._id}`, {
    dropTime: "10:59 AM",
  });
  assert.equal(graceRes.status, 200, graceRes.json.message);
  saved = await Booking.findById(dropTimeBooking._id).lean();
  assert.equal(saved.totalDays, 4);
  assert.equal(saved.payment.vehicleRent, 8800);
  assert.equal(saved.payment.balanceAmount, 0);
  assert.equal(saved.payment.paymentStatus, "paid");

  // Extending dropTime to 02:00 PM (+4h >= 60m grace): adds +1 day (+2200) and moves paid -> partial.
  const lateTimeRes = await api("PUT", `/leads/booking-update/${dropTimeBooking._id}`, {
    dropTime: "02:00 PM",
  });
  assert.equal(lateTimeRes.status, 200, lateTimeRes.json.message);
  saved = await Booking.findById(dropTimeBooking._id).lean();
  assert.equal(saved.totalDays, 5);
  assert.equal(saved.payment.vehicleRent, 11000);
  assert.equal(saved.payment.totalAmount, 11000);
  assert.equal(saved.payment.balanceAmount, 2200);
  assert.equal(saved.payment.paymentStatus, "partial");

  // 3) Dashboard-created bookings (both flexibleTime: false and flexibleTime: true) increase fare on date extension
  // using agreed rentalRate even after vehicle fleet price increases.
  const createRes = await api("POST", "/leads/create", {
    customerName: "Dashboard Standard Extension",
    mobileNumber: "9876503333",
    vehicleId: String(vishalVehicle._id),
    fromDate: dayFromToday(30),
    toDate: dayFromToday(32),
    pickupTime: "08:00 AM",
    dropTime: "08:00 AM",
    flexibleTime: false,
    fastagBalance: 250,
    discountAmount: 100,
    bookingAmount: 500,
    paymentMethod: "cash",
    paymentDate: dayFromToday(-1),
    paymentTime: "11:00",
  });
  assert.equal(createRes.status, 201, createRes.json.message);
  const createdId = createRes.json.booking._id;
  assert.equal(createRes.json.booking.totalDays, 2);
  assert.equal(createRes.json.booking.payment.vehicleRent, 4400);
  assert.equal(createRes.json.booking.payment.totalAmount, 4650);
  assert.equal(createRes.json.booking.payment.balanceAmount, 4050);

  // Raise fleet price to 3500; agreed rate (2200) must still govern date extensions.
  await Vehicle.updateOne({ _id: vishalVehicle._id }, { $set: { pricePerDay: 3500 } });

  const extendDashRes = await api("PUT", `/leads/booking-update/${createdId}`, {
    toDate: dayFromToday(34),
  });
  assert.equal(extendDashRes.status, 200, extendDashRes.json.message);
  saved = await Booking.findById(createdId).lean();
  assert.equal(saved.totalDays, 4);
  assert.equal(saved.payment.vehicleRent, 8800);
  assert.equal(saved.payment.totalAmount, 9050);
  assert.equal(saved.payment.fastagAmount, 250);
  assert.equal(saved.payment.discountAmount, 100);
  assert.equal(saved.payment.bookingAmountPaid, 500);
  assert.equal(saved.payment.balanceAmount, 8450);

  // Moving pickup date earlier by 1 day adds +1 day.
  const earlierFromRes = await api("PUT", `/leads/booking-update/${createdId}`, {
    fromDate: dayFromToday(29),
  });
  assert.equal(earlierFromRes.status, 200, earlierFromRes.json.message);
  saved = await Booking.findById(createdId).lean();
  assert.equal(saved.totalDays, 5);
  assert.equal(saved.payment.vehicleRent, 11000);
  assert.equal(saved.payment.totalAmount, 11250);
  assert.equal(saved.payment.balanceAmount, 10650);

  // Rescheduling forward keeping the same 5-day duration keeps rent unchanged.
  const shiftRes = await api("PUT", `/leads/booking-update/${createdId}`, {
    fromDate: dayFromToday(32),
    toDate: dayFromToday(37),
  });
  assert.equal(shiftRes.status, 200, shiftRes.json.message);
  saved = await Booking.findById(createdId).lean();
  assert.equal(saved.totalDays, 5);
  assert.equal(saved.payment.vehicleRent, 11000);

  // Flexible Time enabled booking also increases payment when toDate is extended.
  const flexRes = await api("POST", "/leads/create", {
    customerName: "Dashboard Flexible Extension",
    mobileNumber: "9876504444",
    vehicleId: String(vishalVehicle._id),
    fromDate: dayFromToday(40),
    toDate: dayFromToday(42),
    pickupTime: "11:00 AM",
    dropTime: "05:00 PM",
    flexibleTime: true,
    bookingAmount: 0,
    paymentMethod: "cash",
    paymentDate: dayFromToday(-1),
    paymentTime: "11:00",
  });
  assert.equal(flexRes.status, 201, flexRes.json.message);
  const flexId = flexRes.json.booking._id;
  assert.equal(flexRes.json.booking.totalDays, 2);
  assert.equal(flexRes.json.booking.payment.vehicleRent, 7000);

  const flexExtendRes = await api("PUT", `/leads/booking-update/${flexId}`, {
    toDate: dayFromToday(44),
  });
  assert.equal(flexExtendRes.status, 200, flexExtendRes.json.message);
  saved = await Booking.findById(flexId).lean();
  assert.equal(saved.totalDays, 4);
  assert.equal(saved.payment.vehicleRent, 14000);
  assert.equal(saved.payment.totalAmount, 14000);
  assert.equal(saved.payment.balanceAmount, 14000);

  // Missing saved rate prevents corrupting date extensions and rejects cleanly with 409.
  const noRateId = new mongoose.Types.ObjectId();
  await Booking.collection.insertOne({
    _id: noRateId,
    company: new mongoose.Types.ObjectId(owner.user.id),
    createdBy: new mongoose.Types.ObjectId(owner.user.id),
    customerName: "Missing Rate",
    mobileNumber: "9876505555",
    vehicleId: vishalVehicle._id,
    fromDate: new Date("2027-01-10T00:00:00.000Z"),
    toDate: new Date("2027-01-12T00:00:00.000Z"),
    pickupTime: "08:00 AM",
    dropTime: "08:00 AM",
    totalDays: 2,
    status: "confirmed",
    isDeleted: false,
    payment: {},
  });
  const missingRateRes = await api("PUT", `/leads/booking-update/${noRateId}`, {
    toDate: "2027-01-14",
  });
  assert.equal(missingRateRes.status, 409);
  assert.equal((await Booking.findById(noRateId).lean()).totalDays, 2);
});
