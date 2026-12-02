import { test, before, beforeEach, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, createUserAndLogin, client } from "./helpers/harness.mjs";
let ctx, owner, foreignOwner, reader, viewer, collector, outsider, admin, Handover, Booking, Vehicle, PaymentHistory, Maintenance, Return, User, row, booking, car, spare;
const marker = "view=tracking&module=activeRentals";
const query = path => `${path}?${marker}`;
const oid = () => new ctx.mongoose.Types.ObjectId();
before(async () => {
  ctx = await startTestApp({}, { monitorCommands: true });
  ({ default: Handover } = await import("../src/models/handover.model.js")); ({ default: Booking } = await import("../src/models/booking.model.js"));
  ({ default: Vehicle } = await import("../src/models/vehicle.model.js")); ({ default: PaymentHistory } = await import("../src/models/paymentHistory.model.js"));
  ({ default: Maintenance } = await import("../src/models/maintenance.model.js")); ({ default: Return } = await import("../src/models/vehicleReturn.model.js"));
  ({ default: User } = await import("../src/models/user.model.js")); const { default: Policy } = await import("../src/models/rolePermission.model.js");
  const top = await createUserAndLogin(ctx.base); admin = client(ctx.base, top.token);
  const make = async (role, company, grants) => {
    const user = await createUserAndLogin(ctx.base, { role, businessName: company });
    const document = await User.findOne({ email: user.email });
    await Policy.create({ businessName: company, role, updatedBy: document._id, permissions: Object.fromEntries(grants.map(action => [`page.activeRentals.${action}`, true])) });
    return [client(ctx.base, user.token), document];
  };
  [reader, owner] = await make("OPERATIONS", "Rental fixture", ["view", "edit", "collect"]);
  [viewer] = await make("FLEET_MANAGER", owner.businessName, ["view"]);
  [collector] = await make("FINANCE_EXECUTIVE", owner.businessName, ["view", "collect"]);
  [outsider, foreignOwner] = await make("OPERATIONS", "Other rental fixture", ["view", "edit", "collect"]);
}, { timeout: 120000 });
beforeEach(async () => {
  const now = Date.now(), pickup = new Date(now - 86400000), drop = new Date(now + 86400000);
  car = { _id: oid(), company: owner._id, vehicleName: "Stored car", vehicleNumber: "AS01TEST", status: "rent", category: "car", isDeleted: false };
  spare = { ...car, _id: oid(), vehicleName: "Replacement", vehicleNumber: "AS02SPARE", status: "available" };
  await Vehicle.collection.insertMany([car, spare]);
  booking = { _id: oid(), company: owner._id, bookingCode: "RENT-TEST", vehicleId: car._id, status: "vehicle_handover", isDeleted: false, fromDate: pickup, toDate: drop, pickupTime: "08:00 AM", dropTime: "08:00 AM", quotationAmount: 1200, discountAmount: 100, payment: { bookingAmountPaid: 500, totalCollected: 500, rentalRate: 600 } };
  await Booking.collection.insertOne(booking);
  row = { _id: oid(), company: owner._id, createdBy: owner._id, bookingId: booking._id, customer: { fullName: "Rental customer", mobileNumber: "9876543210", destination: "Town" }, identity: { aadhaarNumber: "123456789012" },
    vehicle: { vehicleId: car._id, vehicleName: car.vehicleName, vehicleNumber: car.vehicleNumber }, trip: { pickupDateTime: pickup, dropDateTime: drop, numberOfDays: 2 }, bookingStatus: "confirmed", handoverStatus: "active", isDeleted: false, createdAt: new Date(now), updatedAt: new Date(now),
    payment: { totalFare: 1200, totalAmount: 1100, bookingAmountPaid: 500, amountReceivedNow: 100, balanceAmount: 500, paymentStatus: "partial", paymentBreakdown: { cash: 100 },
      billSummary: { totalFare: 1200, totalAmount: 1100, bookingAmountPaid: 500, amountReceivedNow: 100, totalCollected: 600, balanceAmount: 500, membershipDiscount: 50, couponDiscount: 20, sawariCashUsed: 10, manualDiscount: 20, discountAmount: 100, returnCharges: { damageCharge: 0, total: 0 } } } };
  await Handover.collection.insertOne(row);
});
afterEach(async () => { await Handover.deleteMany({}); await Booking.deleteMany({}); await Vehicle.deleteMany({}); await PaymentHistory.deleteMany({}); await Maintenance.deleteMany({}); await Return.deleteMany({}); });
after(async () => ctx?.stop());
async function editor(api = reader) { const response = await api("GET", query(`/handover/rentals/${row._id}`)); assert.equal(response.status, 200, response.json.message); return response.json.data; }
async function payload(change = {}) { return { expectedVersion: (await editor()).version, requestId: `request_${oid()}`, reasonForChange: "Customer requested change", ...change }; }
const save = (body, api = reader) => api("PUT", query(`/handover/rentals/edit/${row._id}`), body);
function exchangeBody(body) { const data = new FormData(); for (const [key, value] of Object.entries(body)) data.append(key, value); for (const key of ["vehicleFront", "vehicleRear", "vehicleLeft", "vehicleRight"]) data.append(key, new Blob(["photo"], { type: "image/jpeg" }), `${key}.jpg`); return data; }

test("active-rental grants protect reads, edit data, customer payments and unrelated routes", async () => {
  assert.equal((await client(ctx.base)("GET", query("/handover/list"))).status, 401);
  assert.equal((await viewer("GET", query("/handover/list"))).status, 200);
  assert.equal((await viewer("GET", query(`/handover/single/${row._id}`))).status, 200);
  assert.equal((await viewer("GET", query(`/handover/rentals/${row._id}`))).status, 403);
  assert.equal((await viewer("GET", `${query("/vehicles/available")}&handoverId=${row._id}`)).status, 403);
  assert.equal((await viewer("POST", query("/handover/create"), {})).status, 403);
  assert.equal((await viewer("PUT", query(`/handover/rentals/edit/${row._id}`), {})).status, 403);
  assert.equal((await collector("GET", query(`/handover/rentals/${row._id}`))).status, 200);
  assert.equal((await save(await payload({ extraCharges: "10" }), collector)).status, 403);
  const uploads = ctx.cloudinary.uploads;
  assert.equal((await save(exchangeBody(await payload({ vehicleId: String(spare._id) })), collector)).status, 403);
  assert.equal(ctx.cloudinary.uploads, uploads);
  assert.equal((await save(await payload({ amountReceivedNow: "10", paymentMethod: "cash" }), collector)).status, 200);
});
test("list, statistics, details, editor and replacement vehicles use the same company scope", async () => {
  const drafts = { ...row, _id: oid(), bookingStatus: "draft" }, cancelled = { ...row, _id: oid(), bookingStatus: "cancelled" };
  await Handover.collection.insertMany([drafts, cancelled, { ...row, _id: oid(), isDeleted: true }]);
  const list = await reader("GET", query("/handover/list"));
  assert.equal(list.json.stats.total, 1); assert.equal(list.json.data.length, 1); assert.equal(list.json.data[0].identity, undefined);
  assert.equal((await outsider("GET", query("/handover/list"))).json.stats.total, 0);
  for (const path of [`/handover/single/${row._id}`, `/handover/rentals/${row._id}`, `/vehicles/available`]) {
    const response = await outsider("GET", `${query(path)}${path.includes("vehicles") ? `&handoverId=${row._id}` : ""}`); assert.equal(response.status, 404);
  }
  assert.equal((await reader("GET", query(`/handover/single/${drafts._id}`))).status, 404);
  const before = ctx.cloudinary.uploads;
  assert.equal((await save(exchangeBody(await payload({ vehicleId: String(spare._id) })), outsider)).status, 404);
  assert.equal(ctx.cloudinary.uploads, before);
});
test("preview and commit share extension calculations and preserve recorded benefit components", async () => {
  const change = await payload({ dropDateTime: new Date(row.trip.dropDateTime.getTime() + 86400000).toISOString(), extensionPrice: "600", extraCharges: "50", manualDiscount: "30" });
  const preview = await reader("GET", `${query(`/handover/rentals/${row._id}`)}&${new URLSearchParams(change)}`);
  assert.equal(preview.status, 200, preview.json.message); assert.equal(preview.json.data.quote.bill.totalAmount, 1740);
  assert.equal((await save(change)).status, 200);
  const stored = await Handover.findById(row._id).lean();
  assert.deepEqual(stored.payment.billSummary.membershipDiscount, 50); assert.equal(stored.payment.billSummary.couponDiscount, 20); assert.equal(stored.payment.billSummary.sawariCashUsed, 10);
  assert.equal(stored.payment.totalAmount, preview.json.data.quote.bill.totalAmount); assert.equal(stored.extensionBills[0].billType, "extension");
  assert.equal(stored.payment.billSummary.returnCharges.total, 0);
  assert.equal((await Booking.findById(booking._id).lean()).totalDays, 3);
  const savedBooking = await Booking.findById(booking._id).lean(); assert.equal(savedBooking.quotationAmount, 1800); assert.equal(savedBooking.discountAmount, 110);
  assert.equal(savedBooking.payment.totalCollected, 500); assert.equal(savedBooking.payment.bookingAmountPaid, 500);
});
test("a reduction subtracts rent, records refund due, and does not fabricate a refund payment", async () => {
  const result = await save(await payload({ dropDateTime: new Date(row.trip.dropDateTime.getTime() - 86400000).toISOString(), extensionPrice: "700" }));
  assert.equal(result.status, 200, result.json.message);
  const stored = await Handover.findById(row._id).lean();
  assert.equal(stored.payment.totalFare, 500); assert.equal(stored.payment.totalAmount, 400); assert.equal(stored.payment.billSummary.refundDue, 200);
  assert.equal(stored.payment.billSummary.totalCollected, 600); assert.equal(stored.payment.balanceAmount, 0); assert.equal(stored.extensionBills[0].billType, "reduction");
  assert.equal(await PaymentHistory.countDocuments({}), 0);
});
test("GPay and split receipts keep exact channel allocations and use customer-payment history", async () => {
  assert.equal((await save(await payload({ amountReceivedNow: "100.25", paymentMethod: "gpay" }))).status, 200);
  assert.equal((await save(await payload({ amountReceivedNow: "99.75", paymentMethod: "mixed", paymentBreakdown: JSON.stringify({ cash: "49.75", phonePe: "50" }), upiLast4: JSON.stringify(["1234"]) }))).status, 200);
  const receipts = await PaymentHistory.find({}).sort({ createdAt: 1 }).lean();
  assert.equal(receipts.length, 2); assert.equal(receipts[0].paymentBreakdown.gpay, 100.25); assert.equal(receipts[1].paymentBreakdown.phonePe, 50); assert.equal(receipts[1].paymentBreakdown.cash, 49.75);
  assert.equal(receipts[0].type, "rental"); assert.equal((await Handover.findById(row._id).lean()).payment.balanceAmount, 300);
  assert.equal((await Vehicle.findById(car._id).lean()).payments.length, 2);
});
test("idempotent and concurrent retries record exactly one payment; stale versions fail", async () => {
  const body = await payload({ amountReceivedNow: "100", paymentMethod: "cash" });
  const responses = await Promise.all([save(body), save(body)]);
  assert.ok(responses.every(v => v.status === 200), JSON.stringify(responses.map(v => v.json)));
  assert.equal(await PaymentHistory.countDocuments({}), 1);
  assert.equal((await Handover.findById(row._id).lean()).payment.amountReceivedNow, 200);
  assert.equal((await save({ ...body, amountReceivedNow: "101" })).status, 409);
  assert.equal((await save({ ...body, requestId: `request_${oid()}` })).status, 409);
});
test("payment-ledger failure rolls back exchange, rental, booking and vehicle writes", async () => {
  const body = exchangeBody(await payload({ vehicleId: String(spare._id), amountReceivedNow: "100", paymentMethod: "cash" }));
  const original = PaymentHistory.create; PaymentHistory.create = async () => { throw new Error("private ledger failure"); };
  try {
    const response = await save(body); assert.equal(response.status, 500); assert.equal(response.json.message, "Internal Server Error"); assert.equal(response.json.stack, null);
    assert.equal(String((await Handover.findById(row._id).lean()).vehicle.vehicleId), String(car._id));
    assert.equal((await Handover.findById(row._id).lean()).payment.amountReceivedNow, 100);
    assert.equal((await Vehicle.findById(car._id).lean()).status, "rent"); assert.equal((await Vehicle.findById(spare._id).lean()).status, "available");
    assert.equal(String((await Booking.findById(booking._id).lean()).vehicleId), String(car._id));
    assert.equal(await PaymentHistory.countDocuments({}), 0);
  } finally { PaymentHistory.create = original; }
});
test("replacement search and commit reject overlapping bookings and overdue active rentals", async () => {
  await Booking.collection.insertOne({ ...booking, _id: oid(), vehicleId: spare._id, bookingCode: "CONFLICT" });
  const available = await reader("GET", `${query("/vehicles/available")}&handoverId=${row._id}`);
  assert.equal(available.status, 200); assert.ok(!available.json.data.some(v => v.id === String(spare._id)));
  const response = await save(exchangeBody(await payload({ vehicleId: String(spare._id) })));
  assert.equal(response.status, 409); assert.equal((await Vehicle.findById(spare._id).lean()).status, "available");
  assert.equal((await save(exchangeBody(await payload({ vehicleId: String(spare._id).toUpperCase() })))).status, 409);
  await Booking.deleteOne({ bookingCode: "CONFLICT" });
  await Handover.collection.insertOne({ ...row, _id: oid(), vehicle: { vehicleId: spare._id }, trip: { ...row.trip, dropDateTime: new Date(Date.now() - 1000) } });
  assert.equal((await save(exchangeBody(await payload({ vehicleId: String(spare._id) })))).status, 409);
});
test("exchange saves all four photos and both vehicle histories in one transaction", async () => {
  const response = await save(exchangeBody(await payload({ vehicleId: String(spare._id) })));
  assert.equal(response.status, 200, response.json.message);
  const stored = await Handover.findById(row._id).lean(); assert.equal(stored.vehicleHistory.length, 1); assert.ok(stored.vehicleHistory[0].exchangeImages.vehicleFront.startsWith("https://"));
  assert.equal((await Vehicle.findById(car._id).lean()).status, "available"); assert.equal((await Vehicle.findById(spare._id).lean()).status, "rent");
  assert.equal((await Booking.findById(booking._id).lean()).vehicleHistory.length, 1);
});
test("invalid money, payment splits, overpayments, benefit edits, date operators and missing photos are rejected", async () => {
  for (const change of [{ amountReceivedNow: "501", paymentMethod: "cash" }, { extraCharges: "-1" }, { extraCharges: "NaN" }, { extraCharges: "1.001" }, { membershipDiscount: "999" }, { amountReceivedNow: "50", paymentMethod: "phonepe", upiLast4: "12" }, { amountReceivedNow: "50", paymentMethod: "mixed", paymentBreakdown: '{"cash":49}' }, { dropDateTime: { $gt: "x" } }, { vehicleId: String(spare._id) }]) {
    const response = await save(await payload(change)); assert.equal(response.status, 400, JSON.stringify({ change, result: response.json }));
  }
  assert.equal(await PaymentHistory.countDocuments({}), 0);
  assert.equal((await reader("GET", `${query(`/handover/rentals/${row._id}`)}&extraCharges[$gt]=1`)).status, 400);
});
test("legacy mobile edit responses retain their existing shapes", async () => {
  const old = await admin("GET", `/handover/rentals/${row._id}`); assert.equal(old.status, 200); assert.equal(old.json.data.customerName, "Rental customer");
  const changed = await admin("PUT", `/handover/rentals/edit/${row._id}`, { extraCharges: "10" });
  assert.equal(changed.status, 200, changed.json.message); assert.equal(changed.json.data.handover._id, String(row._id));
  assert.equal(changed.json.data.billSummary.totalAmount, 1110); assert.equal(changed.json.data.handover.rentalRequests, undefined);
});

test("different concurrent payment requests cannot both apply a stale rental version", async () => {
  const body = await payload({ amountReceivedNow: "100", paymentMethod: "cash" });
  const results = await Promise.all([save(body), save({ ...body, requestId: `request_${oid()}` })]);
  assert.deepEqual(results.map(v => v.status).sort(), [200, 409]);
  assert.equal(await PaymentHistory.countDocuments({}), 1);
  assert.equal((await Handover.findById(row._id).lean()).payment.billSummary.totalCollected, 700);
});
test("recorded refunds and zero saved charges retain precedence over legacy fields", async () => {
  await Handover.collection.updateOne({ _id: row._id }, { $set: { "payment.fastTagPayableAmount": 999, "payment.billSummary.fastTagPayable": 0, "payment.billSummary.refundedAmount": 50, "payment.billSummary.amountReceivedNow": 150 } });
  const data = await editor(); assert.equal(data.quote.bill.fastTagPayable, 0); assert.equal(data.quote.bill.totalCollected, 600);
  const legacy = await admin("GET", `/handover/rentals/${row._id}`);
  assert.equal(legacy.status, 200); assert.equal(legacy.json.data.fastagCharges, 0);
  assert.equal(legacy.json.data.amountReceivedPreviously, 150); assert.equal(legacy.json.data.refundedAmount, 50);
  assert.equal(legacy.json.data.billSummary.totalCollected, 600);
  assert.equal((await save(await payload({ amountReceivedNow: "100", paymentMethod: "cash" }))).status, 200);
  const stored = await Handover.findById(row._id).lean();
  assert.equal(stored.payment.billSummary.refundedAmount, 50); assert.equal(stored.payment.billSummary.totalCollected, 700); assert.equal(stored.payment.amountReceivedNow, 250);
});
test("inconsistent or unavailable saved financial records fail closed", async () => {
  for (const [key, value] of [["payment.billSummary.totalAmount", 0], ["payment.billSummary.manualDiscount", 0], ["payment.billSummary.extraCharges", "invalid"]]) {
    const before = await Handover.findById(row._id).lean();
    await Handover.collection.updateOne({ _id: row._id }, { $set: { [key]: value } });
    assert.equal((await reader("GET", query(`/handover/rentals/${row._id}`))).status, 409, key);
    await Handover.collection.replaceOne({ _id: row._id }, before);
  }
  assert.equal(await PaymentHistory.countDocuments({}), 0);
});

test("photo storage failures return a sanitized error without any rental writes", async () => {
  const body = exchangeBody(await payload({ vehicleId: String(spare._id) }));
  ctx.cloudinary.fail = true;
  try {
    const response = await save(body); assert.equal(response.status, 502); assert.equal(response.json.message, "Internal Server Error"); assert.equal(response.json.stack, null);
    assert.equal(String((await Handover.findById(row._id).lean()).vehicle.vehicleId), String(car._id));
    assert.equal((await Vehicle.findById(spare._id).lean()).status, "available"); assert.equal(await PaymentHistory.countDocuments({}), 0);
  } finally { ctx.cloudinary.fail = false; }
});

test("client company IDs cannot widen rental reads, vehicle options or writes, including Super Admin exchanges", async () => {
  const foreignVehicle = { ...spare, _id: oid(), company: foreignOwner._id, vehicleName: "Other business vehicle" };
  await Vehicle.collection.insertOne(foreignVehicle);
  for (const api of [reader, admin]) {
    const options = await api("GET", `${query("/vehicles/available")}&handoverId=${row._id}`);
    assert.equal(options.status, 200); assert.ok(!options.json.data.some(v => v.id === String(foreignVehicle._id)));
    const result = await save(exchangeBody(await payload({ vehicleId: String(foreignVehicle._id) })), api);
    assert.equal(result.status, 409); assert.equal((await Vehicle.findById(foreignVehicle._id).lean()).status, "available");
  }
  assert.equal((await reader("GET", `${query("/handover/list")}&company=${foreignOwner._id}`)).status, 400);
  assert.equal((await reader("GET", `${query(`/handover/single/${row._id}`)}&company=${foreignOwner._id}`)).status, 400);
  assert.equal((await reader("GET", `${query(`/handover/rentals/${row._id}`)}&company=${foreignOwner._id}`)).status, 400);
  assert.equal((await reader("GET", `${query("/vehicles/available")}&handoverId=${row._id}&company=${foreignOwner._id}`)).status, 400);
  assert.equal((await save(await payload({ company: String(foreignOwner._id) }))).status, 400);
  assert.equal((await outsider("GET", `/handover/rentals/${row._id}`)).status, 403);
  assert.equal(await PaymentHistory.countDocuments({}), 0);
});

test("verified business scope retains vehicles owned by another employee of the same business", async () => {
  const colleague = await User.findOne({ businessName: owner.businessName, role: "FINANCE_EXECUTIVE" });
  await Vehicle.collection.updateOne({ _id: spare._id }, { $set: { company: colleague._id } });
  for (const api of [reader, admin]) {
    const options = await api("GET", `${query("/vehicles/available")}&handoverId=${row._id}`);
    assert.equal(options.status, 200); assert.ok(options.json.data.some(v => v.id === String(spare._id)));
  }
  assert.equal((await save(exchangeBody(await payload({ vehicleId: String(spare._id) })))).status, 200);
});

test("legacy rental reads, writes and handover-specific options cannot bypass the authenticated business scope", async () => {
  const { default: Policy } = await import("../src/models/rolePermission.model.js");
  const policy = await Policy.findOne({ businessName: foreignOwner.businessName, role: foreignOwner.role }).lean();
  await Policy.updateOne({ _id: policy._id }, { $set: { permissions: { ...policy.permissions, "page.bookings.view": true, "page.bookings.edit": true } } });
  try {
    assert.equal((await outsider("GET", `/handover/rentals/${row._id}`)).status, 404);
    assert.equal((await outsider("PUT", `/handover/rentals/edit/${row._id}`, { extraCharges: "10" })).status, 404);
    assert.equal((await outsider("GET", `/vehicles/available?handoverId=${row._id}`)).status, 404);
    assert.equal((await admin("GET", `/vehicles/available?handoverId=${row._id}`)).status, 200);
    assert.equal(await PaymentHistory.countDocuments({}), 0);
  } finally { await Policy.updateOne({ _id: policy._id }, { $set: { permissions: policy.permissions } }); }
});

test("linked rental records owned by different staff in the authorized business support editing and booking payments", async () => {
  const colleague = await User.findOne({ businessName: owner.businessName, role: "FINANCE_EXECUTIVE" });
  const vehicleOwner = await User.findOne({ businessName: owner.businessName, role: "FLEET_MANAGER" });
  await Booking.collection.updateOne({ _id: booking._id }, { $set: { company: colleague._id, handover: row._id } });
  await Vehicle.collection.updateMany({ _id: { $in: [car._id, spare._id] } }, { $set: { company: vehicleOwner._id } });
  await PaymentHistory.collection.insertMany([
    { _id: oid(), bookingId: booking._id, handoverId: null, company: colleague._id, type: "booking", amount: 500 },
    { _id: oid(), bookingId: booking._id, handoverId: row._id, company: owner._id, type: "handover", amount: 100 },
  ]);
  for (const api of [reader, admin]) {
    const form = await editor(api); assert.equal(form.booking.id, String(booking._id)); assert.equal(form.booking.reference, booking.bookingCode);
    const details = await api("GET", query(`/handover/single/${row._id}`));
    assert.equal(details.status, 200); assert.equal(details.json.data.booking.found, true);
    assert.deepEqual(details.json.data.payments.map(receipt => receipt.type).sort(), ["booking", "handover"]);
    const list = await api("GET", `${query("/handover/list")}&search=${booking.bookingCode}`); assert.equal(list.json.pagination.total, 1); assert.equal(list.json.data[0].booking.reference, booking.bookingCode);
    const vehicles = await api("GET", `${query("/vehicles/available")}&handoverId=${row._id}`); assert.equal(vehicles.status, 200); assert.ok(vehicles.json.data.some(vehicle => vehicle.id === String(spare._id)));
  }
  assert.equal((await admin("GET", `/handover/rentals/${row._id}`)).status, 200);
  const body = await payload({ dropDateTime: new Date(row.trip.dropDateTime.getTime() + 86400000).toISOString(), extensionPrice: "100", amountReceivedNow: "10", paymentMethod: "cash" });
  const before = await Handover.collection.findOne({ _id: row._id });
  const quote = await reader("POST", query(`/handover/rentals/${row._id}/quote`), body); assert.equal(quote.status, 200, quote.json.message);
  assert.deepEqual(await Handover.collection.findOne({ _id: row._id }), before); assert.equal(await PaymentHistory.countDocuments({}), 2);
  assert.equal((await save(body)).status, 200); assert.equal((await save(body)).json.data.replayed, true);
  const stored = await Handover.findById(row._id).lean(), linked = await Booking.findById(booking._id).lean();
  assert.equal(String(stored.company), String(owner._id)); assert.equal(String(linked.company), String(colleague._id)); assert.equal(String((await Vehicle.findById(car._id).lean()).company), String(vehicleOwner._id));
  assert.equal(linked.totalDays, 3); assert.equal(stored.payment.totalAmount, quote.json.data.quote.bill.totalAmount); assert.equal(stored.payment.balanceAmount, quote.json.data.quote.bill.balanceAmount);
  assert.equal(await PaymentHistory.countDocuments({}), 3);
});

test("vehicle exchange updates the verified booking under its own staff owner without changing record ownership", async () => {
  const colleague = await User.findOne({ businessName: owner.businessName, role: "FINANCE_EXECUTIVE" });
  await Booking.collection.updateOne({ _id: booking._id }, { $set: { company: colleague._id, handover: row._id } });
  const result = await save(exchangeBody(await payload({ vehicleId: String(spare._id) })), admin); assert.equal(result.status, 200, result.json.message);
  const stored = await Handover.findById(row._id).lean(), linked = await Booking.findById(booking._id).lean();
  assert.equal(String(linked.company), String(colleague._id)); assert.equal(String(stored.company), String(owner._id));
  assert.equal(String(linked.vehicleId), String(spare._id)); assert.equal(linked.vehicleHistory.length, 1); assert.equal(stored.vehicleHistory.length, 1);
});

test("an authorized different-staff booking that is closed is excluded from active counts and edit access", async () => {
  const colleague = await User.findOne({ businessName: owner.businessName, role: "FINANCE_EXECUTIVE" });
  await Booking.collection.updateOne({ _id: booking._id }, { $set: { company: colleague._id, status: "completed" } });
  for (const api of [reader, admin]) {
    const list = await api("GET", query("/handover/list")); assert.equal(list.json.stats.total, 0); assert.equal(list.json.pagination.total, 0);
    assert.equal((await api("GET", query(`/handover/single/${row._id}`))).status, 404); assert.equal((await api("GET", query(`/handover/rentals/${row._id}`))).status, 409);
  }
});

test("missing bookings remain a conflict while directly created handovers keep their optional booking relationship", async () => {
  await Booking.collection.deleteOne({ _id: booking._id });
  const missing = await reader("GET", query(`/handover/rentals/${row._id}`)); assert.equal(missing.status, 409); assert.equal(missing.json.message, "The associated booking is unavailable for this rental.");
  await Handover.collection.updateOne({ _id: row._id }, { $unset: { bookingId: "" } });
  const form = await editor(); assert.equal(form.booking.id, null);
  const quote = await reader("POST", query(`/handover/rentals/${row._id}/quote`), await payload({ amountReceivedNow: "10", paymentMethod: "cash" }));
  assert.equal(quote.status, 409); assert.equal(await Booking.countDocuments({}), 0); assert.equal(await PaymentHistory.countDocuments({}), 0);
});

test("a booking that is cancelled, returned, reassigned, deleted or foreign cannot be changed using a cached form", async () => {
  for (const change of [{ status: "cancelled" }, { status: "completed" }, { status: "draft" }, { isDeleted: true }, { vehicleReturn: oid() }, { handover: oid() }, { vehicleId: spare._id }, { company: foreignOwner._id }]) {
    const body = await payload({ amountReceivedNow: "10", paymentMethod: "cash" }), original = await Booking.collection.findOne({ _id: booking._id });
    await Booking.collection.updateOne({ _id: booking._id }, { $set: change });
    assert.equal((await reader("GET", query(`/handover/rentals/${row._id}`))).status, 409, JSON.stringify(change));
    assert.equal((await reader("GET", `${query("/vehicles/available")}&handoverId=${row._id}`)).status, 409);
    assert.equal((await save(body)).status, 409, JSON.stringify(change));
    if (change.company) {
      assert.equal((await admin("GET", query(`/handover/rentals/${row._id}`))).status, 409);
      assert.equal((await admin("POST", query(`/handover/rentals/${row._id}/quote`), body)).status, 409);
      assert.equal((await save(body, admin)).status, 409);
    }
    assert.equal((await Handover.findById(row._id).lean()).payment.amountReceivedNow, 100);
    assert.equal(await PaymentHistory.countDocuments({}), 0);
    await Booking.collection.replaceOne({ _id: booking._id }, original);
  }
});

test("inactive or recorded-return rentals are excluded from all active reads and rejected again at save time", async () => {
  for (const change of [{ handoverStatus: "returned" }, { handoverStatus: "cancelled" }, { bookingStatus: "draft" }, { bookingStatus: "cancelled" }, { bookingStatus: "completed" }, { isDeleted: true }, { "returnDetails.returnedAt": new Date() }]) {
    const body = await payload({ extraCharges: "10" }), original = await Handover.collection.findOne({ _id: row._id });
    await Handover.collection.updateOne({ _id: row._id }, { $set: change });
    for (const path of [`/handover/single/${row._id}`, `/handover/rentals/${row._id}`]) assert.equal((await reader("GET", query(path))).status, 404);
    assert.equal((await save(body)).status, 404, JSON.stringify(change));
    const list = await reader("GET", query("/handover/list")); assert.equal(list.json.stats.total, 0); assert.equal(list.json.pagination.total, 0);
    await Handover.collection.replaceOne({ _id: row._id }, original);
  }
  const body = await payload({ extraCharges: "10" });
  await Return.collection.insertOne({ handover: row._id, company: row.company, receivingTime: new Date() });
  assert.equal((await save(body)).status, 404);
  assert.equal((await reader("GET", query(`/handover/single/${row._id}`))).status, 404);
  assert.equal((await reader("GET", query("/handover/list"))).json.stats.total, 0);
  assert.equal(await PaymentHistory.countDocuments({}), 0);
});

test("inactive linked bookings do not contribute active summary counts, searches or details", async () => {
  for (const change of [{ status: "cancelled" }, { status: "completed" }, { isDeleted: true }, { vehicleReturn: oid() }]) {
    const original = await Booking.collection.findOne({ _id: booking._id }); await Booking.collection.updateOne({ _id: booking._id }, { $set: change });
    const list = await reader("GET", `${query("/handover/list")}&search=Rental`);
    assert.equal(list.json.stats.total, 0); assert.equal(list.json.pagination.total, 0);
    assert.equal((await reader("GET", query(`/handover/single/${row._id}`))).status, 404);
    await Booking.collection.replaceOne({ _id: booking._id }, original);
  }
});

test("permissions revoked after opening a form are enforced before uploads or payment writes", async () => {
  const body = await payload({ extraCharges: "10" }), receipts = await payload({ amountReceivedNow: "10", paymentMethod: "cash" });
  await User.updateOne({ _id: owner._id }, { $set: { permissionOverrides: { "page.activeRentals.edit": "deny", "page.activeRentals.collect": "deny" } } });
  try {
    assert.equal((await save(body)).status, 403); assert.equal((await save(receipts)).status, 403);
    assert.equal(await PaymentHistory.countDocuments({}), 0);
  } finally { await User.updateOne({ _id: owner._id }, { $set: { permissionOverrides: {} } }); }
});

test("replacement options and saves both block service flags and open maintenance periods", async () => {
  for (const patch of [{ status: "service" }, { status: "maintenance" }, { "maintenance.required": true }, { "maintenance.currentMaintenance": oid() }]) {
    await Vehicle.collection.updateOne({ _id: spare._id }, { $set: patch });
    const options = await reader("GET", `${query("/vehicles/available")}&handoverId=${row._id}`);
    assert.equal(options.status, 200); assert.ok(!options.json.data.some(v => v.id === String(spare._id)));
    assert.equal((await save(exchangeBody(await payload({ vehicleId: String(spare._id) })))).status, 409);
    await Vehicle.collection.replaceOne({ _id: spare._id }, spare);
  }
  for (const period of [{ startDate: new Date(Date.now() + 3600000), endDate: row.trip.dropDateTime, status: "Scheduled" }, { startDate: new Date(Date.now() - 7200000), endDate: new Date(Date.now() - 3600000), status: "In Progress" }]) {
    await Maintenance.collection.insertOne({ vehicle: spare._id, isDeleted: false, ...period });
    const options = await reader("GET", `${query("/vehicles/available")}&handoverId=${row._id}`);
    assert.ok(!options.json.data.some(v => v.id === String(spare._id)));
    assert.equal((await save(exchangeBody(await payload({ vehicleId: String(spare._id) })))).status, 409);
    await Maintenance.deleteMany({});
  }
  assert.equal(await PaymentHistory.countDocuments({}), 0);
});

test("terminal maintenance and exact non-overlapping scheduled periods keep replacements eligible", async () => {
  await Maintenance.collection.insertMany([
    ...["Completed", "Cancelled"].map(status => ({ vehicle: spare._id, isDeleted: false, status, startDate: row.trip.pickupDateTime, endDate: row.trip.dropDateTime })),
    { vehicle: spare._id, isDeleted: false, status: "Scheduled", startDate: row.trip.dropDateTime, endDate: new Date(row.trip.dropDateTime.getTime() + 86400000) },
    { vehicle: spare._id, isDeleted: true, status: "Scheduled", startDate: row.trip.pickupDateTime, endDate: row.trip.dropDateTime },
  ]);
  const options = await reader("GET", `${query("/vehicles/available")}&handoverId=${row._id}`);
  assert.ok(options.json.data.some(v => v.id === String(spare._id)));
  assert.equal((await save(exchangeBody(await payload({ vehicleId: String(spare._id) })))).status, 200);
});

test("save rechecks a replacement when maintenance or deactivation was added after availability was shown", async () => {
  const options = await reader("GET", `${query("/vehicles/available")}&handoverId=${row._id}`);
  assert.ok(options.json.data.some(v => v.id === String(spare._id)));
  const body = await payload({ vehicleId: String(spare._id) });
  await Maintenance.collection.insertOne({ vehicle: spare._id, isDeleted: false, status: "Scheduled", startDate: new Date(), endDate: row.trip.dropDateTime });
  assert.equal((await save(exchangeBody(body))).status, 409); await Maintenance.deleteMany({});
  await Vehicle.collection.updateOne({ _id: spare._id }, { $set: { "deactivation.date": new Date("2000-01-01T00:00:00Z") } });
  const deactivated = await save(exchangeBody(body)); assert.equal(deactivated.status, 409); assert.equal(deactivated.json.code, "VEHICLE_DEACTIVATED");
  assert.equal(String((await Handover.findById(row._id).lean()).vehicle.vehicleId), String(car._id));
});

test("extensions check newly occupied periods on the current vehicle and exclude their own booking", async () => {
  const newDrop = new Date(row.trip.dropDateTime.getTime() + 86400000), body = await payload({ dropDateTime: newDrop.toISOString(), extensionPrice: "600" });
  await Maintenance.collection.insertOne({ vehicle: car._id, isDeleted: false, status: "Scheduled", startDate: row.trip.dropDateTime, endDate: newDrop });
  assert.equal((await save(body)).status, 409); await Maintenance.deleteMany({});
  await Booking.collection.insertOne({ ...booking, _id: oid(), fromDate: row.trip.dropDateTime, toDate: newDrop, bookingCode: "NEXT-BOOKING" });
  assert.equal((await save(body)).status, 409); await Booking.deleteOne({ bookingCode: "NEXT-BOOKING" });
  assert.equal((await save(body)).status, 200);
});

test("exchanging away from a service vehicle preserves its maintenance status", async () => {
  await Vehicle.collection.updateOne({ _id: car._id }, { $set: { status: "service", "maintenance.required": true } });
  const result = await save(exchangeBody(await payload({ vehicleId: String(spare._id) })));
  assert.equal(result.status, 200); assert.equal((await Vehicle.findById(car._id).lean()).status, "service");
  assert.equal((await Vehicle.findById(spare._id).lean()).status, "rent");
});

test("two different rentals cannot concurrently reserve the same replacement vehicle", async () => {
  const secondCar = { ...car, _id: oid(), vehicleNumber: "AS03SECOND" }, secondBooking = { ...booking, _id: oid(), vehicleId: null }, second = { ...row, _id: oid() };
  secondBooking.vehicleId = secondCar._id; second.bookingId = secondBooking._id; second.vehicle = { vehicleId: secondCar._id, vehicleName: secondCar.vehicleName, vehicleNumber: secondCar.vehicleNumber };
  await Vehicle.collection.insertOne(secondCar); await Booking.collection.insertOne(secondBooking); await Handover.collection.insertOne(second);
  const first = await payload({ vehicleId: String(spare._id), amountReceivedNow: "10", paymentMethod: "cash" });
  const response = await reader("GET", query(`/handover/rentals/${second._id}`)); assert.equal(response.status, 200);
  const other = { ...first, expectedVersion: response.json.data.version, requestId: `request_${oid()}` };
  const results = await Promise.all([save(exchangeBody(first)), reader("PUT", query(`/handover/rentals/edit/${second._id}`), exchangeBody(other))]);
  assert.deepEqual(results.map(v => v.status).sort(), [200, 409]);
  assert.equal(await Handover.countDocuments({ "vehicle.vehicleId": spare._id }), 1);
  assert.equal(await Booking.countDocuments({ vehicleId: spare._id }), 1);
  assert.equal(await PaymentHistory.countDocuments({}), 1);
  assert.equal((await Vehicle.findById(spare._id).lean()).status, "rent");
  const lost = results[0].status === 409 ? row : second;
  assert.equal((await Handover.findById(lost._id).lean()).payment.amountReceivedNow, 100);
});

test("a rental extension and a new booking cannot concurrently reserve the same time on one vehicle", async () => {
  const { default: Policy } = await import("../src/models/rolePermission.model.js");
  const policy = await Policy.findOne({ businessName: owner.businessName, role: owner.role }).lean();
  await Policy.updateOne({ _id: policy._id }, { $set: { permissions: { ...policy.permissions, "page.bookings.create": true } } });
  await Vehicle.collection.updateOne({ _id: car._id }, { $set: { pricePerDay: 600 } });
  try {
    const from = new Date(row.trip.dropDateTime); from.setUTCDate(from.getUTCDate() + 1);
    const to = new Date(from); to.setUTCDate(to.getUTCDate() + 1);
    const extension = await payload({ dropDateTime: new Date(row.trip.dropDateTime.getTime() + 3 * 86400000).toISOString(), extensionPrice: "1800" });
    const body = { vehicleId: String(car._id), customerName: "Concurrent booking fixture", mobileNumber: "9876500099", tripType: "local", vehicleType: "car",
      fromDate: from.toISOString().slice(0, 10), toDate: to.toISOString().slice(0, 10), flexibleTime: true, pickupTime: "08:00 AM", dropTime: "08:00 AM", paymentMethod: "cash", paymentDate: new Date(Date.now() - 86400000).toISOString().slice(0, 10), paymentTime: "10:00" };
    const [extended, reserved] = await Promise.all([save(extension), reader("POST", "/leads/create", body)]);
    assert.ok(extended.status === 200 && reserved.status === 409 || extended.status === 409 && reserved.status === 201, JSON.stringify({ extended, reserved }));
    assert.equal(await Booking.countDocuments({ bookingCode: { $ne: booking.bookingCode } }), reserved.status === 201 ? 1 : 0);
    const current = await Handover.findById(row._id).lean();
    assert.equal(current.trip.dropDateTime.toISOString(), extended.status === 200 ? extension.dropDateTime : row.trip.dropDateTime.toISOString());
  } finally { await Policy.updateOne({ _id: policy._id }, { $set: { permissions: policy.permissions } }); }
});

test("successive manual extensions and reductions adjust the existing fare without repricing historical rent", async () => {
  await Vehicle.collection.updateOne({ _id: car._id }, { $set: { pricePerDay: 99999 } });
  const later = new Date(row.trip.dropDateTime.getTime() + 86400000).toISOString();
  assert.equal((await save(await payload({ dropDateTime: later, extensionPrice: "275.25", amountReceivedNow: "50.25", paymentMethod: "gpay" }))).status, 200);
  let stored = await Handover.findById(row._id).lean();
  assert.equal(stored.payment.totalFare, 1475.25); assert.equal(stored.payment.amountReceivedNow, 150.25);
  assert.equal(stored.extensionBills[0].extraDays, 1); assert.equal(stored.extensionBills[0].extensionAmount, 275.25);
  assert.equal((await save(await payload({ dropDateTime: row.trip.dropDateTime.toISOString(), extensionPrice: "149.75" }))).status, 200);
  stored = await Handover.findById(row._id).lean();
  assert.equal(stored.payment.totalFare, 1325.5); assert.equal(stored.payment.totalAmount, 1225.5);
  assert.equal(stored.payment.billSummary.totalCollected, 650.25); assert.equal(stored.payment.balanceAmount, 575.25);
  assert.deepEqual(stored.extensionBills.map(b => [b.billType, b.extensionAmount, b.amountCollected, b.amountRefunded]), [["extension", 275.25, 50.25, 0], ["reduction", 149.75, 0, 0]]);
  assert.equal(stored.extensionBills[1].extraDays, -1); assert.equal(stored.handoverStatus, "active");
  assert.equal(stored.payment.billSummary.membershipDiscount, 50); assert.equal(stored.payment.billSummary.couponDiscount, 20); assert.equal(stored.payment.billSummary.sawariCashUsed, 10);
  const linked = await Booking.findById(booking._id).lean();
  assert.equal(linked.totalDays, 2); assert.equal(linked.payment.vehicleRent, 1325.5); assert.equal(linked.payment.rentalRate, 600);
  assert.equal(linked.payment.bookingAmountPaid, 500); assert.equal(linked.payment.totalCollected, 500);
  const legacy = await admin("GET", `/handover/rentals/${row._id}`);
  assert.equal(legacy.status, 200); assert.equal(legacy.json.data.billSummary.originalBill.baseFare, 1200);
  assert.equal(legacy.json.data.billSummary.charges.totalExtensionAmount, 125.5);
  assert.equal(await PaymentHistory.countDocuments({}), 1);
});

test("shortening the trip never invents a proportional reduction or changes it into a returned rental", async () => {
  const change = await payload({ dropDateTime: new Date(row.trip.dropDateTime.getTime() - 86400000).toISOString() });
  const preview = await reader("GET", `${query(`/handover/rentals/${row._id}`)}&${new URLSearchParams(change)}`);
  assert.equal(preview.status, 200); assert.equal(preview.json.data.quote.type, "reduction");
  assert.equal(preview.json.data.quote.suggestedAdjustment, null); assert.equal(preview.json.data.quote.bill.totalFare, 1200);
  assert.equal((await save(change)).status, 200);
  const stored = await Handover.findById(row._id).lean();
  assert.equal(stored.trip.numberOfDays, 1); assert.equal(stored.payment.totalFare, 1200);
  assert.equal(stored.extensionBills[0].extensionAmount, 0); assert.equal(stored.extensionBills[0].billType, "reduction");
  assert.equal(stored.handoverStatus, "active"); assert.equal(stored.returnDetails?.returnedAt, undefined);
  assert.equal(await Return.countDocuments({}), 0);
});

test("unchanged submissions preserve the rental version, notes, booking and adjustment history", async () => {
  const before = await Handover.collection.findOne({ _id: row._id }), originalBooking = await Booking.collection.findOne({ _id: booking._id });
  const body = await payload({ vehicleId: String(car._id), dropDateTime: row.trip.dropDateTime.toISOString(), extensionPrice: "0", fastagCharges: "0", securityDeposit: "0", extraCharges: "0", manualDiscount: "20", amountReceivedNow: "0", paymentMethod: "" });
  const response = await save(body);
  assert.equal(response.status, 200); assert.equal(response.json.data.unchanged, true);
  assert.equal(response.json.data.version, body.expectedVersion);
  assert.deepEqual(await Handover.collection.findOne({ _id: row._id }), before);
  assert.deepEqual(await Booking.collection.findOne({ _id: booking._id }), originalBooking);
  assert.equal(await PaymentHistory.countDocuments({}), 0);
  assert.equal((await save(await payload({ extensionPrice: "1" }))).status, 400);
});

test("collecting payment without a date change preserves booking billing and creates no adjustment bill", async () => {
  const originalBooking = await Booking.collection.findOne({ _id: booking._id });
  const response = await save(await payload({ amountReceivedNow: "75.01", paymentMethod: "phonepe", upiLast4: '["1234"]' }));
  assert.equal(response.status, 200);
  const stored = await Handover.findById(row._id).lean();
  assert.equal(stored.payment.amountReceivedNow, 175.01); assert.equal(stored.payment.billSummary.amountReceivedNow, 175.01);
  assert.equal(stored.payment.billSummary.totalCollected, 675.01); assert.equal(stored.payment.balanceAmount, 424.99);
  assert.equal(stored.extensionBills?.length || 0, 0);
  assert.deepEqual(await Booking.collection.findOne({ _id: booking._id }), originalBooking);
  const receipt = await PaymentHistory.findOne({ handoverId: row._id }).lean();
  assert.equal(receipt.amount, 75.01); assert.equal(receipt.type, "rental"); assert.deepEqual(receipt.upiLast4, ["1234"]);
});

test("supported charge and staff-discount corrections preserve recorded pickup, drop, driver and benefit components", async () => {
  await Handover.collection.updateOne({ _id: row._id }, { $set: { "payment.billSummary.pickupCharge": 25, "payment.billSummary.dropCharge": 15, "payment.billSummary.driverCharge": 80, "payment.totalAmount": 1220, "payment.billSummary.totalAmount": 1220 } });
  assert.equal((await save(await payload({ fastagCharges: "50", securityDeposit: "200", extraCharges: "10", manualDiscount: "25" }))).status, 200);
  const stored = await Handover.findById(row._id).lean(), b = stored.payment.billSummary;
  assert.equal(stored.payment.totalFare, 1200); assert.equal(b.totalAmount, 1475); assert.equal(b.balanceAmount, 875);
  assert.deepEqual([b.pickupCharge, b.dropCharge, b.driverCharge, b.membershipDiscount, b.couponDiscount, b.sawariCashUsed], [25, 15, 80, 50, 20, 10]);
  assert.equal(b.discountAmount, 105); assert.equal(b.manualDiscount, 25); assert.equal(stored.extensionBills?.length || 0, 0);
  for (const field of ["pickupCharge", "dropCharge", "driverCharge", "refundedAmount", "refundDue", "refundBreakdown"]) assert.equal((await save(await payload({ [field]: "0" }))).status, 400, field);
  assert.equal(await PaymentHistory.countDocuments({}), 0);
});

test("issued refunds, new receipts, the legacy summary and a later model save retain the same net-payment relationship", async () => {
  await Handover.collection.updateOne({ _id: row._id }, { $set: { "payment.refundedAmount": 125, "payment.refundBreakdown": { cash: 25, phonePe: 100 }, "payment.billSummary.refundedAmount": 125, "payment.billSummary.totalCollected": 475 } });
  const refund = { _id: oid(), company: owner._id, handoverId: row._id, bookingId: booking._id, type: "refund", amount: 125, paymentMethod: "mixed", paymentBreakdown: { cash: 25, phonePe: 100 } };
  await PaymentHistory.collection.insertOne(refund);
  assert.equal((await save(await payload({ amountReceivedNow: "100.75", paymentMethod: "gpay" }))).status, 200);
  let stored = await Handover.findById(row._id).lean();
  assert.equal(stored.payment.amountReceivedNow, 200.75); assert.equal(stored.payment.refundedAmount, 125);
  assert.equal(stored.payment.billSummary.totalCollected, 575.75); assert.equal(stored.payment.balanceAmount, 524.25);
  assert.deepEqual(stored.payment.refundBreakdown, { cash: 25, phonePe: 100 });
  const legacy = await admin("GET", `/handover/rentals/${row._id}`);
  assert.equal(legacy.status, 200); assert.equal(legacy.json.data.billSummary.totalCollected, 575.75);
  assert.equal(legacy.json.data.refundedAmount, 125); assert.equal(legacy.json.data.amountReceivedPreviously, 200.75);
  const doc = await Handover.findById(row._id); doc.identity.drivingLicenseNumber = "TEST12345678"; doc.notes = "Verify existing model hook"; await doc.save();
  stored = await Handover.findById(row._id).lean();
  assert.equal(stored.payment.billSummary.totalCollected, 575.75); assert.equal(stored.payment.balanceAmount, 524.25); assert.equal(stored.payment.refundDue, 0);
  assert.deepEqual(await PaymentHistory.collection.findOne({ _id: refund._id }), refund);
  assert.equal(await PaymentHistory.countDocuments({}), 2);
});

test("a reduction distinguishes refund due from previous refunds and never completes or executes a refund", async () => {
  await Handover.collection.updateOne({ _id: row._id }, { $set: { "payment.refundedAmount": 100, "payment.refundBreakdown": { cash: 100, phonePe: 0 }, "payment.billSummary.refundedAmount": 100, "payment.billSummary.totalCollected": 500 } });
  const refund = { _id: oid(), company: owner._id, handoverId: row._id, bookingId: booking._id, type: "refund", amount: 100 };
  await PaymentHistory.collection.insertOne(refund);
  assert.equal((await save(await payload({ dropDateTime: new Date(row.trip.dropDateTime.getTime() - 86400000).toISOString(), extensionPrice: "800" }))).status, 200);
  const stored = await Handover.findById(row._id).lean();
  assert.equal(stored.payment.totalFare, 400); assert.equal(stored.payment.totalAmount, 300); assert.equal(stored.payment.billSummary.totalCollected, 500);
  assert.equal(stored.payment.refundedAmount, 100); assert.equal(stored.payment.billSummary.refundedAmount, 100);
  assert.equal(stored.payment.refundDue, 200); assert.equal(stored.payment.billSummary.refundDue, 200);
  assert.equal(stored.extensionBills[0].amountRefunded, 0); assert.equal(stored.extensionBills[0].extensionAmount, 800);
  assert.equal(stored.handoverStatus, "active"); assert.deepEqual(await PaymentHistory.collection.findOne({ _id: refund._id }), refund);
  assert.equal(await PaymentHistory.countDocuments({}), 1);
  const legacy = await admin("GET", `/handover/rentals/${row._id}`);
  assert.equal(legacy.json.data.refundDue, 200); assert.equal(legacy.json.data.refundedAmount, 100);
});

test("four-channel mixed payments are counted once and preserve the exact per-bill allocations", async () => {
  const split = { cash: "1.11", phonePe: "2.22", gpay: "3.33", razorpay: "5.68" };
  assert.equal((await save(await payload({ dropDateTime: new Date(row.trip.dropDateTime.getTime() + 86400000).toISOString(), extensionPrice: "100", amountReceivedNow: "12.34", paymentMethod: "mixed", paymentBreakdown: JSON.stringify(split), upiLast4: '["1234"]' }))).status, 200);
  const stored = await Handover.findById(row._id).lean(), receipt = await PaymentHistory.findOne({ handoverId: row._id }).lean();
  assert.equal(stored.payment.amountReceivedNow, 112.34); assert.equal(stored.payment.billSummary.totalCollected, 612.34);
  assert.equal(stored.payment.balanceAmount, 587.66); assert.equal(receipt.amount, 12.34);
  const amounts = { cash: 1.11, phonePe: 2.22, gpay: 3.33, razorpay: 5.68 };
  assert.deepEqual(receipt.paymentBreakdown, amounts); assert.deepEqual(stored.extensionBills[0].paymentBreakdown, amounts);
  assert.equal(stored.extensionBills[0].amountCollected, 12.34); assert.equal(stored.extensionBills[0].amountRefunded, 0);
  assert.equal(stored.payment.paymentBreakdown.cash, 101.11); assert.equal(await PaymentHistory.countDocuments({}), 1);
});

test("Not Paid Yet and zero mixed collections retain the stored method and never produce a successful payment", async () => {
  await Handover.collection.updateOne({ _id: row._id }, { $set: { "payment.paymentMethod": "gpay" } });
  assert.equal((await save(await payload({ extraCharges: "20", amountReceivedNow: "0", paymentMethod: "" }))).status, 200);
  assert.equal((await save(await payload({ extraCharges: "30", amountReceivedNow: "0", paymentMethod: "mixed", paymentBreakdown: '{"cash":0,"phonePe":0,"gpay":0,"razorpay":0}' }))).status, 200);
  const stored = await Handover.findById(row._id).lean();
  assert.equal(stored.payment.paymentMethod, "gpay"); assert.equal(stored.payment.amountReceivedNow, 100);
  assert.equal(stored.payment.billSummary.totalCollected, 600); assert.equal(await PaymentHistory.countDocuments({}), 0);
  for (const change of [{ amountReceivedNow: "10", paymentMethod: "" }, { amountReceivedNow: "0", paymentMethod: "Not Paid Yet" }, { amountReceivedNow: "0", paymentMethod: "mixed", paymentBreakdown: '{"gpay":1}' }, { amountReceivedNow: "10", paymentMethod: "cash", paymentBreakdown: '{"gpay":10}' }, { amountReceivedNow: "10", paymentMethod: "mixed", paymentBreakdown: '{"gpay":9.99}' }]) {
    const body = await payload(change);
    assert.equal((await reader("GET", `${query(`/handover/rentals/${row._id}`)}&${new URLSearchParams(body)}`)).status, 400, JSON.stringify(change));
    assert.equal((await save(body)).status, 400, JSON.stringify(change));
  }
  assert.equal(await PaymentHistory.countDocuments({}), 0);
});

test("inconsistent net receipts or refund snapshots fail closed before any new payment is applied", async () => {
  const changes = [{ "payment.billSummary.totalCollected": 601 }, { "payment.refundedAmount": 0, "payment.billSummary.refundedAmount": 20 }];
  for (const change of changes) {
    const body = await payload({ amountReceivedNow: "10", paymentMethod: "cash" }), original = await Handover.collection.findOne({ _id: row._id });
    await Handover.collection.updateOne({ _id: row._id }, { $set: change });
    assert.equal((await reader("GET", query(`/handover/rentals/${row._id}`))).status, 409);
    assert.equal((await save(body)).status, 409); assert.equal(await PaymentHistory.countDocuments({}), 0);
    await Handover.collection.replaceOne({ _id: row._id }, original);
  }
  const body = await payload({ extraCharges: "10" });
  await Handover.collection.updateOne({ _id: row._id }, { $unset: { "payment.amountReceivedNow": "", "payment.billSummary.amountReceivedNow": "" } });
  assert.equal((await save(body)).status, 409); assert.equal(await PaymentHistory.countDocuments({}), 0);
});

test("missing saved net totals use verified cumulative receipts and issued refunds", async () => {
  await Handover.collection.updateOne({ _id: row._id }, { $unset: { "payment.billSummary.totalCollected": "" }, $set: { "payment.refundedAmount": 100, "payment.billSummary.refundedAmount": 100 } });
  const data = await editor(); assert.equal(data.quote.bill.totalCollected, 500); assert.equal(data.quote.bill.balanceAmount, 600);
  assert.equal((await save(await payload({ extraCharges: "10" }))).status, 200);
  const stored = await Handover.findById(row._id).lean();
  assert.equal(stored.payment.refundedAmount, 100); assert.equal(stored.payment.billSummary.totalCollected, 500); assert.equal(stored.payment.balanceAmount, 610);
});

test("legacy total-discount inputs can correct staff discounts without changing protected benefits", async () => {
  assert.equal((await save(await payload({ discountAmount: "90" }))).status, 200);
  const stored = await Handover.findById(row._id).lean();
  assert.equal(stored.payment.billSummary.manualDiscount, 10); assert.equal(stored.payment.discountAmount, 90); assert.equal(stored.payment.totalAmount, 1110);
  assert.deepEqual([stored.payment.billSummary.membershipDiscount, stored.payment.billSummary.couponDiscount, stored.payment.billSummary.sawariCashUsed], [50, 20, 10]);
  assert.equal((await save(await payload({ manualDiscount: "0", discountAmount: "100" }))).status, 400);
  assert.equal((await save(await payload({ discountAmount: "79" }))).status, 400);
});

test("POST quote is authenticated, company scoped, versioned and strictly read-only", async () => {
  const body = await payload({ dropDateTime: new Date(row.trip.dropDateTime.getTime() - 86400000).toISOString(), extensionPrice: "700" });
  const path = query(`/handover/rentals/${row._id}/quote`);
  assert.equal((await client(ctx.base)("POST", path, body)).status, 401);
  assert.equal((await viewer("POST", path, body)).status, 403);
  assert.equal((await outsider("POST", path, body)).status, 404);
  assert.equal((await collector("POST", path, body)).status, 403);
  const commands = [], clientDriver = ctx.mongoose.connection.getClient();
  const observe = event => commands.push(event.commandName);
  const snapshots = [await Handover.findById(row._id).lean(), await Booking.findById(booking._id).lean(), await Vehicle.findById(car._id).lean()];
  const messages = ctx.watiCalls.length, uploads = ctx.cloudinary.uploads;
  const { onInvalidate } = await import("../src/realtime/changeFeed.js");
  let invalidations = 0; const stopInvalidations = onInvalidate(() => { invalidations++; });
  clientDriver.on("commandStarted", observe);
  let response;
  try { response = await reader("POST", path, body); } finally { clientDriver.off("commandStarted", observe); stopInvalidations(); }
  assert.equal(response.status, 200, response.json.message); assert.equal(response.json.data.transactions.available, true);
  const quote = response.json.data.quote;
  assert.deepEqual([quote.previousTotalBill, quote.updatedTotalBill, quote.previousDuration, quote.updatedDuration, quote.extensionAmount, quote.reductionAmount, quote.totalPreviouslyReceived, quote.amountReceivedNow, quote.projectedBalance, quote.projectedRefundDue], [1100, 400, 2, 1, 0, 700, 600, 0, 0, 200]);
  assert.ok(quote.warnings.some(text => /manual/.test(text)));
  assert.equal(commands.some(name => ["insert", "update", "delete", "findAndModify", "create", "createIndexes", "drop", "commitTransaction"].includes(name)), false, commands.join(","));
  assert.deepEqual([await Handover.findById(row._id).lean(), await Booking.findById(booking._id).lean(), await Vehicle.findById(car._id).lean()], snapshots);
  assert.equal(await PaymentHistory.countDocuments({}), 0); assert.equal(ctx.watiCalls.length, messages); assert.equal(ctx.cloudinary.uploads, uploads);
  assert.equal(invalidations, 0, "A read-only quote must not announce a rental change.");
  assert.equal((await reader("POST", path, { ...body, company: String(foreignOwner._id) })).status, 400);
  assert.equal((await reader("POST", path, { ...body, expectedVersion: "stale" })).status, 409);
  assert.equal((await reader("POST", path, { ...body, updatedTotalBill: "1" })).status, 400);
});

test("POST quote and save agree for extension, manual reduction, charge correction and each payment channel", async () => {
  const proposals = [
    { dropDateTime: new Date(row.trip.dropDateTime.getTime() + 86400000).toISOString(), extensionPrice: "123.45", amountReceivedNow: "10.01", paymentMethod: "cash" },
    { dropDateTime: row.trip.dropDateTime.toISOString(), extensionPrice: "100", amountReceivedNow: "11.02", paymentMethod: "phonepe", upiLast4: '["1234"]' },
    { extraCharges: "12.34", amountReceivedNow: "12.03", paymentMethod: "gpay" },
    { amountReceivedNow: "13.04", paymentMethod: "razorpay" },
    { amountReceivedNow: "10", paymentMethod: "mixed", paymentBreakdown: '{"cash":1,"phonePe":2,"gpay":3,"razorpay":4}', upiLast4: '["5678"]' },
  ];
  for (const proposal of proposals) {
    const body = await payload(proposal);
    const result = await reader("POST", query(`/handover/rentals/${row._id}/quote`), body);
    assert.equal(result.status, 200, result.json.message);
    assert.equal((await save(body)).status, 200);
    const stored = await Handover.findById(row._id).lean();
    for (const [field, amount] of Object.entries(result.json.data.quote.bill)) assert.equal(stored.payment.billSummary[field], amount, field);
  }
});

test("quote validates replacements but leaves availability advisory until the locked save", async () => {
  const body = await payload({ vehicleId: String(spare._id) });
  const path = query(`/handover/rentals/${row._id}/quote`);
  assert.equal((await reader("POST", path, body)).status, 200);
  assert.equal((await Vehicle.findById(spare._id).lean()).bookingAvailabilityVersion, undefined);
  await Booking.collection.insertOne({ ...booking, _id: oid(), vehicleId: spare._id, bookingCode: "QUOTE-CONFLICT" });
  assert.equal((await reader("POST", path, body)).status, 409);
  assert.equal((await save(exchangeBody(body))).status, 409);
  assert.equal(await PaymentHistory.countDocuments({}), 0);
});

test("runtime standalone or unverifiable transaction capability disables writes before uploads while reads and quotes remain safe", async () => {
  const body = await payload({ vehicleId: String(spare._id), amountReceivedNow: "10", paymentMethod: "cash" });
  const original = ctx.mongoose.connection.db.admin;
  try {
    for (const command of [async () => ({ logicalSessionTimeoutMinutes: 30, maxWireVersion: 25 }), async () => { throw new Error("private topology error"); }]) {
      ctx.mongoose.connection.db.admin = () => ({ command });
      const data = await editor(); assert.equal(data.transactions.available, false);
      assert.equal((await reader("GET", query("/handover/list"))).status, 200);
      assert.equal((await reader("GET", query(`/handover/single/${row._id}`))).status, 200);
      const preview = await reader("POST", query(`/handover/rentals/${row._id}/quote`), body);
      assert.equal(preview.status, 200); assert.equal(preview.json.data.transactions.available, false);
      const uploads = ctx.cloudinary.uploads;
      assert.equal((await save(exchangeBody(body))).status, 503); assert.equal(ctx.cloudinary.uploads, uploads);
      assert.equal(await PaymentHistory.countDocuments({}), 0);
    }
  } finally { ctx.mongoose.connection.db.admin = original; }
  assert.equal((await editor()).transactions.available, true);
});

test("operation status recovers a committed receipt after return and never treats an unknown operation as failed", async () => {
  const body = await payload({ amountReceivedNow: "100", paymentMethod: "gpay" });
  const path = query(`/handover/rentals/${row._id}/operations/${body.requestId}`);
  assert.equal((await reader("GET", path)).json.data.state, "not_confirmed");
  assert.equal((await viewer("GET", path)).status, 403); assert.equal((await outsider("GET", path)).status, 404);
  assert.equal((await save(body)).status, 200);
  await Handover.updateOne({ _id: row._id }, { $set: { handoverStatus: "completed", "returnDetails.returnedAt": new Date() } });
  const result = await reader("GET", path);
  assert.equal(result.status, 200); assert.equal(result.json.data.state, "applied");
  assert.equal(result.json.data.requestId, body.requestId); assert.equal(result.json.data.customer, undefined);
  assert.equal(result.json.data.rentalRequests, undefined); assert.match(result.headers.get("cache-control"), /no-store/);
  assert.equal(await PaymentHistory.countDocuments({}), 1);
});

test("legacy positive collections also require stable operation IDs and rental versions", async () => {
  const response = await admin("PUT", `/handover/rentals/edit/${row._id}`, { amountReceivedNow: "100", paymentMethod: "cash" });
  assert.equal(response.status, 400); assert.match(response.json.message, /stable request ID/);
  assert.equal(await PaymentHistory.countDocuments({}), 0);
});

for (const stage of ["original vehicle", "replacement vehicle", "booking history", "payment link", "booking financial", "handover"]) test(`required ${stage} write failure aborts the complete exchange, receipt and extension`, async () => {
  const body = exchangeBody(await payload({ vehicleId: String(spare._id), dropDateTime: new Date(row.trip.dropDateTime.getTime() + 86400000).toISOString(), extensionPrice: "100", amountReceivedNow: "50", paymentMethod: "cash" }));
  const models = [Vehicle, Booking, Handover], originals = models.map(model => model.updateOne);
  const before = [await Handover.findById(row._id).lean(), await Booking.findById(booking._id).lean(), await Vehicle.findById(car._id).lean(), await Vehicle.findById(spare._id).lean()];
  let intercepted = false;
  try {
    models.forEach((model, index) => { model.updateOne = function(filter, update, options) {
      const selected = stage === "original vehicle" && model === Vehicle && String(filter._id) === String(car._id) && update.$set?.status ||
        stage === "replacement vehicle" && model === Vehicle && String(filter._id) === String(spare._id) && update.$set?.status ||
        stage === "booking history" && model === Booking && update.$push?.vehicleHistory ||
        stage === "payment link" && model === Vehicle && update.$addToSet?.payments ||
        stage === "booking financial" && model === Booking && update.$set || stage === "handover" && model === Handover;
      if (selected) { intercepted = true; assert.ok(options.session?.inTransaction()); return Promise.resolve({ matchedCount: 0 }); }
      return originals[index].call(this, filter, update, options);
    }; });
    const result = await save(body); assert.equal(result.status, 409, result.json.message); assert.equal(intercepted, true);
  } finally { models.forEach((model, index) => { model.updateOne = originals[index]; }); }
  assert.deepEqual([await Handover.findById(row._id).lean(), await Booking.findById(booking._id).lean(), await Vehicle.findById(car._id).lean(), await Vehicle.findById(spare._id).lean()], before);
  assert.equal(await PaymentHistory.countDocuments({}), 0);
});

test("all required rental mutations use one session and one majority-committed transaction", async () => {
  const body = exchangeBody(await payload({ vehicleId: String(spare._id), dropDateTime: new Date(row.trip.dropDateTime.getTime() + 86400000).toISOString(), extensionPrice: "100", amountReceivedNow: "50", paymentMethod: "cash" }));
  const commands = [], driver = ctx.mongoose.connection.getClient(), observe = event => { if (["insert", "update", "findAndModify", "commitTransaction"].includes(event.commandName)) commands.push(event.command); };
  driver.on("commandStarted", observe);
  try { assert.equal((await save(body)).status, 200); } finally { driver.off("commandStarted", observe); }
  assert.ok(commands.some(command => command.insert === "paymenthistories"));
  assert.ok(commands.some(command => command.update === "bookings")); assert.ok(commands.some(command => command.update === "handovers"));
  assert.ok(commands.some(command => command.update === "vehicles"));
  const session = JSON.stringify(commands[0].lsid), transaction = String(commands[0].txnNumber);
  for (const command of commands) { assert.equal(JSON.stringify(command.lsid), session); assert.equal(String(command.txnNumber), transaction); assert.equal(command.autocommit, false); }
  assert.equal(commands.at(-1).commitTransaction, 1); assert.equal(commands.at(-1).writeConcern.w, "majority");
});

test("a lost commit result retains referenced exchange images and resolves through operation status before a deduplicated retry", async () => {
  const body = await payload({ vehicleId: String(spare._id), amountReceivedNow: "100", paymentMethod: "gpay" });
  const original = Handover.db.transaction, destroyed = ctx.cloudinary.destroyed.length;
  Handover.db.transaction = async function(work, options) {
    await original.call(this, work, options);
    const error = new Error("Commit acknowledgement lost"); error.hasErrorLabel = label => label === "UnknownTransactionCommitResult"; throw error;
  };
  try { assert.equal((await save(exchangeBody(body))).status, 500); } finally { Handover.db.transaction = original; }
  assert.equal(await PaymentHistory.countDocuments({}), 1); assert.equal(ctx.cloudinary.destroyed.length, destroyed);
  assert.equal((await reader("GET", query(`/handover/rentals/${row._id}/operations/${body.requestId}`))).json.data.state, "applied");
  const replay = await save(exchangeBody(body)); assert.equal(replay.status, 200); assert.equal(replay.json.data.replayed, true);
  assert.equal(await PaymentHistory.countDocuments({}), 1); assert.equal((await Handover.findById(row._id).lean()).vehicleHistory.length, 1);
  assert.equal(ctx.cloudinary.destroyed.length, destroyed + 4);
});

test("save independently checks transaction support again after exchange uploads", async () => {
  const body = exchangeBody(await payload({ vehicleId: String(spare._id), amountReceivedNow: "100", paymentMethod: "cash" }));
  const original = ctx.mongoose.connection.db.admin, destroyed = ctx.cloudinary.destroyed.length;
  let probes = 0;
  ctx.mongoose.connection.db.admin = function() {
    const adminDb = original.call(this), command = adminDb.command;
    adminDb.command = function(...args) { if (++probes > 1) throw new Error("Topology unavailable"); return command.apply(this, args); }; return adminDb;
  };
  try { assert.equal((await save(body)).status, 503); } finally { ctx.mongoose.connection.db.admin = original; }
  assert.equal(await PaymentHistory.countDocuments({}), 0); assert.equal(ctx.cloudinary.destroyed.length, destroyed + 4);
  assert.equal((await Handover.findById(row._id).lean()).payment.amountReceivedNow, 100);
});

test("payment deduplication and status survive eviction from the recent Handover operation window", async () => {
  const body = await payload({ amountReceivedNow: "100", paymentMethod: "cash" });
  assert.equal((await save(body)).status, 200);
  const receipt = await PaymentHistory.findOne({ handoverId: row._id }).lean();
  assert.equal(receipt.rentalOperation.key, body.requestId); assert.match(receipt.rentalOperation.hash, /^[a-f\d]{64}$/);
  await Handover.updateOne({ _id: row._id }, { $unset: { rentalRequests: 1 } });
  assert.equal((await reader("GET", query(`/handover/rentals/${row._id}/operations/${body.requestId}`))).json.data.state, "applied");
  const replay = await save({ ...body, expectedVersion: (await editor()).version });
  assert.equal(replay.status, 200); assert.equal(replay.json.data.replayed, true);
  assert.equal((await save({ ...body, amountReceivedNow: "101" })).status, 409);
  assert.equal(await PaymentHistory.countDocuments({}), 1); assert.equal((await Handover.findById(row._id).lean()).payment.amountReceivedNow, 200);
});

test("rental overview and schedule filters share exact IST boundaries and one server timestamp", async () => {
  const { getHandoverTrackingList } = await import("../src/services/handoverRead.service.js");
  const now = new Date("2026-12-02T06:30:00Z"), start = new Date("2026-12-01T18:30:00Z"), tomorrow = new Date(start.getTime() + 86400000);
  const make = (createdAt, dropDateTime, extra = {}) => ({ ...row, _id: oid(), bookingId: null, createdAt, trip: { ...row.trip, dropDateTime }, ...extra });
  await Handover.deleteMany({});
  const records = [
    make(new Date(start.getTime() + 7200000), new Date(start.getTime() + 3600000)),
    make(new Date(start.getTime() - 1), new Date(tomorrow.getTime() - 1)),
    make(new Date(start.getTime() - 86400000), start),
    make(new Date(start.getTime() - 86400001), new Date(start.getTime() - 1)),
    make(tomorrow, tomorrow), make(new Date(tomorrow.getTime() - 1), now), make(start, null),
  ];
  await Handover.collection.insertMany([...records,
    make(start, start, { bookingStatus: "draft" }), make(start, start, { handoverStatus: "returned" }),
    make(start, start, { isDeleted: true }), make(start, start, { company: foreignOwner._id }),
  ]);
  const fetch = extra => getHandoverTrackingList(owner, { view: "tracking", module: "activeRentals", tab: "active", ...extra }, now);
  const global = await fetch({});
  assert.deepEqual(global.stats, { total: 7, today: 3, yesterday: 2, drafts: 0, active: 7, pendingPayment: 7, returnsDueToday: 4, overdueRentals: 3 });
  assert.equal(global.meta.asOf, now.toISOString()); assert.equal(global.meta.timeZone, "Asia/Kolkata");
  assert.equal(global.data.find(v => v.id === String(records[0]._id)).rentalStatus, "overdue");
  assert.equal(global.data.find(v => v.id === String(records[1]._id)).rentalStatus, "dueToday");
  assert.equal(global.data.find(v => v.id === String(records[4]._id)).rentalStatus, "active");
  assert.equal(global.data.find(v => v.id === String(records[5]._id)).rentalStatus, "dueToday");
  assert.equal(global.data.find(v => v.id === String(records[6]._id)).rentalStatus, "unknown");
  for (const [filter, count] of [[{ returnStatus: "dueToday" }, 4], [{ overdue: "yes" }, 3], [{ overdue: "no" }, 3], [{ returnStatus: "dueToday", overdue: "no" }, 2], [{ returnStatus: "upcoming" }, 1], [{ returnStatus: "unknown" }, 1], [{ tab: "today" }, 3], [{ tab: "yesterday" }, 2]]) {
    const result = await fetch(filter); assert.equal(result.pagination.total, count, JSON.stringify(filter)); assert.deepEqual(result.stats, global.stats);
  }
});

test("independent pickup and return ranges combine before count and pagination and include the full IST To Date", async () => {
  const stamp = value => new Date(value), day = 86400000;
  await Handover.deleteMany({});
  const basePickup = stamp("2026-11-30T18:30:00Z"), baseDrop = stamp("2026-12-02T18:29:59.999Z");
  const make = (index, pickup, drop) => ({ ...row, _id: oid(), bookingId: null, customer: { ...row.customer, fullName: `Range ${index}` }, trip: { ...row.trip, pickupDateTime: pickup, dropDateTime: drop }, createdAt: new Date(Date.now() + index) });
  const valid = Array.from({ length: 24 }, (_, index) => make(index, basePickup, baseDrop));
  await Handover.collection.insertMany([...valid,
    make(25, new Date(basePickup.getTime() - 1), baseDrop), make(26, new Date(basePickup.getTime() + day), baseDrop), make(27, basePickup, new Date(baseDrop.getTime() + 1)),
  ]);
  const range = "&pickupFrom=2026-12-01&pickupTo=2026-12-01&returnFrom=2026-12-02&returnTo=2026-12-02&sort=oldest";
  const first = await reader("GET", `${query("/handover/list")}&tab=active${range}`), next = await reader("GET", `${query("/handover/list")}&tab=active${range}&page=2`);
  assert.equal(first.status, 200, first.json.message); assert.equal(first.json.pagination.total, 24); assert.equal(first.json.data.length, 20); assert.equal(next.json.data.length, 4);
  assert.equal(new Set([...first.json.data, ...next.json.data].map(v => v.id)).size, 24); assert.equal(first.json.stats.total, 27); assert.deepEqual(first.json.stats, next.json.stats);
  const combined = await reader("GET", `${query("/handover/list")}${range}&dateField=pickup&fromDate=2026-12-02`);
  assert.equal(combined.status, 200); assert.equal(combined.json.pagination.total, 0); assert.equal(combined.json.stats.total, 27);
  assert.equal((await outsider("GET", `${query("/handover/list")}${range}`)).json.stats.total, 0);
});

test("rental list returns one catalog thumbnail, customer-facing booking reference and saved refund due without identity data", async () => {
  await Vehicle.collection.updateOne({ _id: car._id }, { $set: { images: [{ url: "https://example.test/first.jpg", publicId: "private-one" }, { url: "https://example.test/second.jpg" }] } });
  await Handover.collection.updateOne({ _id: row._id }, { $set: { "payment.refundDue": 999, "payment.billSummary.refundDue": 25, "payment.billSummary.balanceAmount": 0,
    "images.idCardFront": "https://example.test/private-id.jpg", "identity.drivingLicenseNumber": "PRIVATE-LICENCE" } });
  const response = await reader("GET", `${query("/handover/list")}&tab=active`);
  assert.equal(response.status, 200); const result = response.json.data[0];
  assert.equal(result.vehicle.thumbnail, "https://example.test/first.jpg"); assert.equal(result.booking.reference, booking.bookingCode);
  assert.equal(result.bill.refundDue, 25); assert.equal(result.bill.balanceAmount, 0); assert.equal(response.json.stats.pendingPayment, 0);
  for (const privateValue of ["private-id.jpg", "PRIVATE-LICENCE", "private-one", "second.jpg", "aadhaarNumber"]) assert.equal(JSON.stringify(response.json).includes(privateValue), false);
  await Handover.collection.updateOne({ _id: row._id }, { $set: { "payment.billSummary.refundDue": 0 } });
  assert.equal((await reader("GET", query("/handover/list"))).json.data[0].bill.refundDue, 0);
});

test("rental search and combined filters resolve related records across all pages without changing global counts", async () => {
  await Vehicle.collection.updateOne({ _id: car._id }, { $set: { vehicleNumber: "AS-01 TEST" } });
  const history = Array.from({ length: 24 }, (_, index) => ({ ...row, _id: oid(), bookingId: null, customer: { fullName: `Other customer ${index}`, mobileNumber: "1234567890" }, vehicle: { vehicleId: spare._id, vehicleName: "Other bike", vehicleNumber: "AS02SPARE" }, createdAt: new Date(Date.now() + index + 1000) }));
  await Handover.collection.insertMany(history);
  for (const search of ["rental CUSTOMER", "9876543210", car.vehicleName, "as01-test", booking.bookingCode]) {
    const response = await reader("GET", `${query("/handover/list")}&search=${encodeURIComponent(search)}&vehicleCategory=car&paymentStatus=partial&createdBy=${owner._id}`);
    assert.equal(response.status, 200); assert.equal(response.json.pagination.total, 1, search); assert.equal(response.json.data[0].id, String(row._id)); assert.equal(response.json.stats.total, 25);
  }
  await Handover.collection.updateOne({ _id: row._id }, { $set: { "trip.dropDateTime": new Date(Date.now() - 1000) } });
  const filtered = await reader("GET", `${query("/handover/list")}&search=${booking.bookingCode}&overdue=yes&sort=balanceAsc`);
  assert.equal(filtered.json.pagination.total, 1); assert.equal(filtered.json.data[0].rentalStatus, "overdue");
  assert.equal((await outsider("GET", `${query("/handover/list")}&search=${booking.bookingCode}&overdue=yes`)).json.pagination.total, 0);
});

test("new rental filters reject invalid enums, dates and operators without widening Handover contracts", async () => {
  for (const filter of ["returnStatus=returned", "overdue=true", "pickupFrom=2026-02-30", "pickupFrom=2026-12-03&pickupTo=2026-12-01", "returnFrom=2026-12-03&returnTo=2026-12-01", "returnTo[$gt]=2026-12-01", "company=" + foreignOwner._id, "sort=payment.totalAmount"]) {
    assert.equal((await reader("GET", `${query("/handover/list")}&${filter}`)).status, 400, filter);
  }
  assert.equal((await admin("GET", "/handover/list?view=tracking&returnStatus=dueToday")).status, 400);
});

test("rental details expose verified vehicle specifications and masked snapshots without any writes", async () => {
  await Vehicle.collection.updateOne({ _id: car._id }, { $set: { manufacturer: "Maruti Suzuki", model: "Alto", variant: "LXI", color: "Live red", fuelType: "Petrol", seatingCapacity: 5, transmission: "Manual", images: [{ url: "https://example.test/catalog.jpg", publicId: "private-catalog-id" }] } });
  await Handover.collection.updateOne({ _id: row._id }, { $set: {
    "customer.alternateMobileNumber": "9123456789", "customer.occupation": "Engineer", "vehicle.vehicleColor": "Snapshot white", "vehicle.handoverKm": 0, "vehicle.spareAvailable": false, "vehicle.toolkitAvailable": true,
    "identity.drivingLicenseNumber": "KA0920110001626", otpStatus: "VERIFIED", otpVerifiedAt: new Date("2026-12-01T04:44:00Z"), otpVerifiedBy: owner._id,
    "payment.fuelLevel": 0, "payment.fastTagBalance": 0, "images.vehicleFront": "https://example.test/handover-front.jpg", "images.idCardFront": "https://example.test/own-id.jpg", notes: "Recorded rental note",
  } });
  const before = await Handover.collection.findOne({ _id: row._id }), writes = [];
  const watch = event => { if (["insert", "update", "delete", "findAndModify"].includes(event.commandName)) writes.push(event); };
  const connection = ctx.mongoose.connection.getClient(), uploads = ctx.cloudinary.uploads;
  connection.on("commandStarted", watch);
  try {
    const response = await viewer("GET", query(`/handover/single/${row._id}`)); assert.equal(response.status, 200, response.json.message);
    const data = response.json.data;
    assert.equal(data.booking.reference, booking.bookingCode); assert.equal(data.customer.alternateMobileNumber, "9123456789"); assert.equal(data.customer.occupation, "Engineer");
    assert.equal(data.vehicle.name, car.vehicleName); assert.equal(data.vehicle.color, "Snapshot white");
    assert.deepEqual([data.vehicle.manufacturer, data.vehicle.model, data.vehicle.variant, data.vehicle.fuelType, data.vehicle.seatingCapacity, data.vehicle.transmission], ["Maruti Suzuki", "Alto", "LXI", "Petrol", 5, "Manual"]);
    assert.equal(data.vehicle.thumbnail, "https://example.test/handover-front.jpg"); assert.equal(data.vehicle.handoverKm, 0); assert.equal(data.vehicle.spareAvailable, false); assert.equal(data.vehicle.toolkitAvailable, true);
    assert.equal(data.payment.fuelLevel, 0); assert.equal(data.payment.fastTagBalance, 0); assert.equal(data.notes, "Recorded rental note");
    assert.deepEqual(data.identity, { aadhaar: "•••• 9012", drivingLicence: "•••• 1626" }); assert.equal(data.verification.status, "VERIFIED"); assert.equal(data.verification.by.id, String(owner._id));
    assert.equal(data.photos.identity[0].url, "https://example.test/own-id.jpg"); assert.equal(response.json.meta.timeZone, "Asia/Kolkata"); assert.equal(response.json.meta.returnDateBasis, "trip.dropDateTime");
    for (const secret of ["123456789012", "KA0920110001626", "private-catalog-id"]) assert.equal(JSON.stringify(response.json).includes(secret), false);
    assert.deepEqual(await Handover.collection.findOne({ _id: row._id }), before); assert.equal(writes.length, 0); assert.equal(ctx.cloudinary.uploads, uploads);
  } finally { connection.off("commandStarted", watch); }
});

test("rental detail and list statuses use the same server clock and IST date boundaries", async () => {
  const { getHandoverTrackingList, getHandoverTrackingDetails } = await import("../src/services/handoverRead.service.js");
  const now = new Date("2026-12-02T18:35:00Z"), scopeQuery = { view: "tracking", module: "activeRentals" };
  for (const [drop, expected] of [[new Date("2026-12-03T18:20:00Z"), "dueToday"], [new Date("2026-12-02T18:34:59Z"), "overdue"], [new Date("2026-12-03T18:30:00Z"), "active"], [null, "unknown"]]) {
    await Handover.collection.updateOne({ _id: row._id }, { $set: { "trip.dropDateTime": drop } });
    const list = await getHandoverTrackingList(owner, scopeQuery, now), detail = await getHandoverTrackingDetails(owner, String(row._id), scopeQuery, now);
    assert.equal(detail.data.rentalStatus, expected); assert.equal(detail.data.rentalStatus, list.data[0].rentalStatus); assert.equal(detail.meta.asOf, now.toISOString());
  }
});

test("missing or unauthorized related vehicles retain historical snapshots without leaking specifications or photos", async () => {
  await Vehicle.collection.updateOne({ _id: car._id }, { $set: { company: foreignOwner._id, fuelType: "Diesel", transmission: "Automatic", seatingCapacity: 7, images: [{ url: "https://example.test/foreign-vehicle.jpg" }] } });
  let response = await viewer("GET", query(`/handover/single/${row._id}`));
  assert.equal(response.status, 200); assert.equal(response.json.data.vehicle.name, car.vehicleName); assert.equal(response.json.data.vehicle.number, car.vehicleNumber);
  assert.equal(response.json.data.vehicle.found, false); assert.equal(response.json.data.vehicle.thumbnail, null);
  for (const field of ["fuelType", "seatingCapacity", "transmission"]) assert.equal(response.json.data.vehicle[field], null);
  assert.equal(JSON.stringify(response.json).includes("foreign-vehicle.jpg"), false);
  await Vehicle.collection.deleteOne({ _id: car._id }); response = await viewer("GET", query(`/handover/single/${row._id}`));
  assert.equal(response.status, 200); assert.equal(response.json.data.vehicle.name, car.vehicleName);
  assert.equal((await outsider("GET", query(`/handover/single/${row._id}`))).status, 404);
});

test("rental histories preserve adjustment signs, saved net totals and paginated customer receipts and refunds", async () => {
  const at = new Date("2026-12-01T04:45:00Z"), receipt = { company: owner._id, createdBy: owner._id, bookingId: booking._id, handoverId: row._id, type: "rental", amount: 10, paymentMethod: "gpay", paymentBreakdown: { gpay: 10 }, paymentDate: at, createdAt: at };
  const receipts = [{ ...receipt, _id: oid(), handoverId: null, type: "booking", amount: 500 }, { ...receipt, _id: oid(), type: "handover", amount: 100 }, ...Array.from({ length: 20 }, () => ({ ...receipt, _id: oid() })), { ...receipt, _id: oid(), type: "refund", amount: 50, transactionId: "REFUND-RECORDED" }];
  await PaymentHistory.collection.insertMany([...receipts,
    { ...receipt, _id: oid(), company: foreignOwner._id, transactionId: "FOREIGN-RECEIPT" },
    { ...receipt, _id: oid(), bookingId: oid(), transactionId: "UNRELATED-BOOKING" },
    { ...receipt, _id: oid(), handoverId: oid(), transactionId: "UNRELATED-HANDOVER" },
  ]);
  await Handover.collection.updateOne({ _id: row._id }, { $set: {
    "payment.billSummary.refundedAmount": 50, "payment.billSummary.totalCollected": 650, "payment.billSummary.balanceAmount": 0, "payment.billSummary.refundDue": 25,
    extensionBills: [{ _id: oid(), billNumber: 1, billType: "extension", extensionAmount: 300, amountCollected: 100, totalFareAfterThisBill: 1500, createdAt: at, createdBy: owner._id }, { _id: oid(), billNumber: 2, billType: "reduction", extensionAmount: 100, amountRefunded: 50, totalFareAfterThisBill: 1400, createdAt: at, createdBy: owner._id }],
    vehicleHistory: [{ _id: oid(), oldVehicle: { vehicleId: spare._id, vehicleName: "Recorded old vehicle", vehicleNumber: "AS02OLD" }, newVehicle: { vehicleId: car._id, vehicleName: "Recorded replacement", vehicleNumber: car.vehicleNumber }, changedBy: owner._id, changedAt: at, reason: "Recorded exchange" }],
  } });
  const first = (await viewer("GET", query(`/handover/single/${row._id}`))).json.data;
  const second = (await viewer("GET", `${query(`/handover/single/${row._id}`)}&paymentsPage=2`)).json.data;
  assert.equal(first.paymentsPagination.total, 23); assert.equal(first.payments.length, 20); assert.equal(second.payments.length, 3);
  const ledger = [...first.payments, ...second.payments]; assert.equal(new Set(ledger.map(v => v.id)).size, 23);
  assert.equal(ledger.filter(v => v.type === "booking").length, 1); assert.equal(ledger.find(v => v.type === "refund").reference, "REFUND-RECORDED"); assert.equal(ledger.find(v => v.type === "refund").amount, 50);
  assert.equal(ledger[0].paidAt, at.toISOString()); assert.equal(ledger[0].createdBy.name, owner.fullName);
  assert.deepEqual(first.extensions.map(v => [v.type, v.extensionAmount]), [["extension", 300], ["reduction", 100]]);
  assert.equal(first.exchanges[0].newVehicle.name, "Recorded replacement"); assert.equal(first.exchanges[0].at, at.toISOString());
  assert.equal(first.bill.totalAmount, 1100); assert.equal(first.bill.totalCollected, 650); assert.equal(first.bill.balanceAmount, 0); assert.equal(first.bill.refundDue, 25); assert.equal(first.bill.refundedAmount, 50);
  assert.deepEqual(first.bill, second.bill); assert.equal(JSON.stringify([first, second]).includes("FOREIGN-RECEIPT"), false); assert.equal(JSON.stringify([first, second]).includes("UNRELATED-"), false);
});

test("Modify Rental data exposes the verified booking reference and read-only handover odometer", async () => {
  await Handover.collection.updateOne({ _id: row._id }, { $set: { "vehicle.handoverKm": 0 } });
  const data = await editor(); assert.equal(data.booking.id, String(booking._id)); assert.equal(data.booking.reference, booking.bookingCode); assert.equal(data.vehicle.handoverKm, 0); assert.equal(data.vehicle.category, "car");
  assert.equal(data.identity, undefined); assert.equal(data.images, undefined);
  await Vehicle.collection.updateOne({ _id: spare._id }, { $set: { manufacturer: "Maruti Suzuki", model: "Alto", variant: "LXI", fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5, images: [{ url: "https://example.test/not-needed.jpg" }] } });
  const options = await reader("GET", `${query("/vehicles/available")}&handoverId=${row._id}`); assert.equal(options.status, 200);
  const replacement = options.json.data.find(vehicle => vehicle.id === String(spare._id));
  assert.deepEqual([replacement.manufacturer, replacement.model, replacement.variant, replacement.fuelType, replacement.transmission, replacement.seatingCapacity], ["Maruti Suzuki", "Alto", "LXI", "Petrol", "Manual", 5]);
  assert.equal(JSON.stringify(options.json).includes("not-needed.jpg"), false);
  const unsupported = await save(await payload({ handoverKm: "42" })); assert.equal(unsupported.status, 400); assert.equal((await Handover.findById(row._id).lean()).vehicle.handoverKm, 0);
});

test("rental reasons are recorded once with the operation while preserving all original handover notes", async () => {
  const notes = "Original handover note. ".repeat(30).slice(0, 500), reason = "Customer requested the FASTag correction.";
  await Handover.collection.updateOne({ _id: row._id }, { $set: { notes } });
  const body = await payload({ fastagCharges: "25", reasonForChange: reason });
  assert.equal((await save(body)).status, 200); const replay = await save(body); assert.equal(replay.status, 200); assert.equal(replay.json.data.replayed, true);
  const stored = await Handover.findById(row._id).lean(); assert.equal(stored.notes, notes); assert.equal(stored.rentalRequests.length, 1); assert.equal(stored.rentalRequests[0].reason, reason); assert.equal(String(stored.rentalRequests[0].createdBy), String(owner._id));
  assert.equal((stored.extensionBills || []).length, 0); assert.equal(await PaymentHistory.countDocuments({}), 0);
  const details = (await viewer("GET", query(`/handover/single/${row._id}`))).json.data;
  assert.equal(details.notes, notes); assert.equal(details.rentalChanges.length, 1); assert.equal(details.rentalChanges[0].reason, reason); assert.equal(details.rentalChanges[0].createdBy.name, owner.fullName); assert.ok(details.rentalChanges[0].at);
  assert.equal(details.rentalRequests, undefined); assert.equal(JSON.stringify(details).includes(body.requestId), false); assert.equal(JSON.stringify(details).includes(stored.rentalRequests[0].hash), false);
  assert.equal((await outsider("GET", query(`/handover/single/${row._id}`))).status, 404);
});
