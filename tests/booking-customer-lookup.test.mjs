import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, createUserAndLogin, client, dayFromToday } from "./helpers/harness.mjs";
import { applyBookingCustomerIndexes } from "../scripts/migrate-booking-customer-indexes.mjs";

// The allowance includes starting a Windows MongoDB replica set and loading the
// complete Express app; each production lookup still has its 1.5 s DB deadline.
test("booking customer search and selection are bounded, scoped, read-only and identity-safe", { timeout: 300000 }, async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  const [{default: Customer}, {default: Booking}, {default: Lead}, {default: User}, {PERMISSIONS}, {bookingCustomerDigits}] = await Promise.all([
    import("../src/models/customer.model.js"), import("../src/models/booking.model.js"), import("../src/models/lead.model.js"), import("../src/models/user.model.js"), import("../src/config/rbacPermissions.js"), import("../src/services/bookingCustomerLookup.service.js"),
  ]);
  const admin = await createUserAndLogin(ctx.base), staff = await createUserAndLogin(ctx.base, { role: "SALES_EXECUTIVE", businessName: "Lookup isolated fleet" });
  const noAccess = await createUserAndLogin(ctx.base, { role: "SALES_EXECUTIVE", businessName: "Lookup isolated fleet" });
  const { default: RolePermission } = await import("../src/models/rolePermission.model.js");
  await RolePermission.create({businessName: "Lookup isolated fleet", role: "SALES_EXECUTIVE", updatedBy: admin.user.id,
    permissions: { [PERMISSIONS.bookings.create]: true, [PERMISSIONS.bookings.view]: false, [PERMISSIONS.appUsers.view]: false }});
  await User.updateOne({_id: staff.user.id}, {$set: {permissionOverrides: { [PERMISSIONS.bookings.create]: "allow", [PERMISSIONS.bookings.view]: "deny", [PERMISSIONS.appUsers.view]: "deny" }}});
  await User.updateOne({_id: noAccess.user.id}, {$set: {permissionOverrides: { [PERMISSIONS.bookings.create]: "deny" }}});
  const { invalidateAuthCache } = await import("../src/realtime/authCache.js");
  invalidateAuthCache();
  const api = client(ctx.base, admin.token), restricted = client(ctx.base, staff.token), denied = client(ctx.base, noAccess.token);
  const objectId = () => new ctx.mongoose.Types.ObjectId(), staffId = new ctx.mongoose.Types.ObjectId(staff.user.id), foreignId = new ctx.mongoose.Types.ObjectId(admin.user.id);
  const master = await Customer.create({customerName: "Verified customer", mobileNumber: "9876543210", email: "private@example.test"});
  const shared = await Customer.create([{customerName: "Shared first", mobileNumber: "9765400100"}, {customerName: "Shared second", mobileNumber: "9765400100"}]);
  const leadId = objectId(), separateLead = objectId(), linkedId = objectId();
  await Lead.collection.insertMany([
    {_id: leadId, company: staffId, customerId: master._id}, {_id: separateLead, company: staffId}, {_id: linkedId, company: staffId, customerId: shared[0]._id},
  ]);
  const historical = (extra = {}) => ({_id: objectId(), company: staffId, createdBy: staffId, customerName: "Rental snapshot", mobileNumber: "+91 98765-43210", lead: leadId, createdAt: new Date("2026-11-01"), isDeleted: false, alternateMobileNumber: "9876500200", occupation: "Engineer", aadhaarNumber: "123412341234", drivingLicenseNumber: "AS01TEST001", ...extra});
  const old = historical(), latest = historical({createdAt: new Date("2026-12-01"), occupation: "Designer", alternateMobileNumber: "", aadhaarNumber: "", drivingLicenseNumber: ""});
  const separate = historical({lead: separateLead, customerName: "Different customer", createdAt: new Date("2026-12-02")});
  const foreign = historical({company: foreignId, lead: objectId(), customerName: "Other company private", mobileNumber: "9333300000"});
  await Booking.collection.insertMany([old, latest, separate, foreign,
    historical({lead: linkedId, customerName: "Shared historical", mobileNumber: "9765400100"}),
    historical({lead: objectId(), customerName: "Deleted private", mobileNumber: "9444400000", isDeleted: true}),
    historical({lead: objectId(), customerName: "Partial match", mobileNumber: "9876512345"}),
    historical({lead: objectId(), customerName: "Prefix match", mobileNumber: "1234567890"}),
  ]);
  const originalCustomers = await Customer.find().sort({_id: 1}).lean(), originalBookings = await Booking.find().sort({_id: 1}).lean();
  const search = (value, request = api) => request("GET", `/bookings/customers/search?mobile=${encodeURIComponent(value)}`);

  await t.test("normalizes partial, complete and formatted Indian numbers", async () => {
    for (const [raw, expected] of [["987", "987"], ["+91 987", "987"], ["+91 98765-43210", "9876543210"], ["919876543210", "9876543210"], ["09876543210", "9876543210"]]) assert.equal(bookingCustomerDigits(raw), expected);
    const result = await search("+91 98765-43210"); assert.equal(result.status, 200);
    assert.equal(result.json.customers[0].id, String(master._id));
    assert.equal(result.json.customers[0].mobileNumber, "9876543210");
    assert.deepEqual(Object.keys(result.json.customers[0]).sort(), ["id", "mobileNumber", "name", "source"]);
    assert.match(result.headers.get("cache-control"), /no-store/);
    const ranked = await search("123"); assert.equal(ranked.status, 200); assert.equal(ranked.json.customers[0].name, "Prefix match");
  });
  await t.test("deduplicates verified IDs and retains different customers sharing a phone", async () => {
    const same = await search("9876543210"); assert.equal(same.json.customers.length, 2);
    assert.equal(same.json.customers.filter(row => row.id === String(master._id)).length, 1);
    const sharedResult = await search("9765400100"); assert.equal(sharedResult.json.customers.length, 2);
    assert.deepEqual(new Set(sharedResult.json.customers.map(row => row.id)), new Set(shared.map(row => String(row._id))));
  });
  await t.test("selection uses the verified master and latest applicable snapshot without reviving old blanks", async () => {
    const result = await api("GET", `/bookings/customers/customer/${master._id}`); assert.equal(result.status, 200);
    assert.equal(result.json.customer.customerName, "Verified customer"); assert.equal(result.json.customer.customerId, String(master._id));
    assert.equal(result.json.customer.occupation, "Designer");
    for (const field of ["alternateMobileNumber", "aadhaarNumber", "drivingLicenseNumber"]) assert.equal(result.json.customer[field], "");
    assert.equal(result.json.customer.email, undefined);
    const incomplete = await api("GET", `/bookings/customers/customer/${shared[1]._id}`); assert.equal(incomplete.status, 200); assert.equal(incomplete.json.customer.occupation, "");
  });
  await t.test("restricted creators use scoped bookings and cannot enumerate global profiles or identity documents", async () => {
    const result = await search("987", restricted); assert.equal(result.status, 200, result.json.message);
    assert.ok(result.json.customers.some(row => row.id === String(master._id)));
    assert.equal((await search("933", restricted)).json.customers.length, 0);
    assert.equal((await search("944", restricted)).json.customers.length, 0);
    assert.equal((await restricted("GET", `/bookings/customers/booking/${foreign._id}`)).status, 404);
    assert.equal((await restricted("GET", `/bookings/customers/customer/${shared[1]._id}`)).status, 404);
    const detail = await restricted("GET", `/bookings/customers/booking/${separate._id}`); assert.equal(detail.status, 200);
    assert.equal(Object.hasOwn(detail.json.customer, "aadhaarNumber"), false); assert.equal(Object.hasOwn(detail.json.customer, "drivingLicenseNumber"), false);
  });
  await t.test("rejects unauthenticated, denied, invalid IDs and unsafe or unbounded queries", async () => {
    assert.equal((await search("987", client(ctx.base))).status, 401); assert.equal((await search("987", denied)).status, 403);
    for (const value of ["", "12", "987.*", "123456789012345", "abcdef"]) assert.equal((await search(value)).status, 400);
    for (const suffix of ["?mobile=987&mobile=654", "?mobile[$ne]=987", "?mobile=987&limit=1000"]) assert.equal((await api("GET", `/bookings/customers/search${suffix}`)).status, 400);
    assert.equal((await api("GET", "/bookings/customers/customer/not-an-id")).status, 400);
    assert.equal((await api("GET", `/bookings/customers/customer/${objectId()}`)).status, 404);
    assert.equal((await search("9222211111")).json.customers.length, 0);
  });
  await t.test("returns at most ten suggestions and adds/reuses a nonunique index without changing records", async () => {
    await Customer.insertMany(Array.from({length: 14}, (_, index) => ({customerName: `Bounded ${index}`, mobileNumber: `9555500${String(index).padStart(3, "0")}`})));
    assert.equal((await search("955")).json.customers.length, 10);
    const first = await applyBookingCustomerIndexes(ctx.mongoose.connection.db), second = await applyBookingCustomerIndexes(ctx.mongoose.connection.db);
    assert.equal(second.reused, true); assert.equal(first.index, second.index);
    const indexes = await Customer.collection.indexes(); assert.ok(indexes.some(index => index.key.mobileNumber === 1 && !index.unique));
    assert.deepEqual(await Customer.find({_id: {$in: originalCustomers.map(row => row._id)}}).sort({_id: 1}).lean(), originalCustomers);
    assert.deepEqual(await Booking.find().sort({_id: 1}).lean(), originalBookings);
    assert.equal(ctx.watiCalls.length, 0, "lookups never send notifications");
  });
  await t.test("a selected customer still books through the unchanged create/payment/confirmation contract", async () => {
    const vehicle = await api("POST", "/vehicles/create", {vehicleName: "Lookup booking fixture", vehicleNumber: "KA01LK0001", manufacturer: "Test", fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5});
    assert.equal(vehicle.status, 201); const vehicleId = vehicle.json.data._id;
    await api("PUT", `/vehicles/update/${vehicleId}`, {pricePerDay: 1000});
    const detail = await api("GET", `/bookings/customers/booking/${separate._id}`);
    const result = await api("POST", "/leads/create", {...detail.json.customer, customerId: undefined, vehicleId, fromDate: dayFromToday(60), toDate: dayFromToday(62), bookingAmount: 500, paymentMethod: "cash", securityDeposit: 1000, paymentDate: dayFromToday(-1), paymentTime: "14:30"});
    assert.equal(result.status, 201, result.json.message); assert.equal(result.json.booking.customerName, detail.json.customer.customerName);
    assert.equal(result.json.booking.payment.vehicleRent, 2000); assert.equal(result.json.booking.payment.securityDeposit, 1000);
    assert.ok(ctx.watiCalls.some(call => call.payload.template_name === "booking_confirmation_message_v1"));
  });
  await t.test("rate limits repeated authenticated lookup attempts", async () => {
    let status;
    for (let index = 0; index < 61 && status !== 429; index++) status = (await search("900", restricted)).status;
    assert.equal(status, 429);
  });
  await t.test("an explicit Customer ID is validated and cannot attach to another customer's open enquiry", async () => {
    const vehicle = await api("POST", "/vehicles/create", {vehicleName: "Selected ID fixture", vehicleNumber: "KA01LK0002", manufacturer: "Test", fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5});
    const vehicleId = vehicle.json.data._id; await api("PUT", `/vehicles/update/${vehicleId}`, {pricePerDay: 1000});
    const wrongLead = {_id: objectId(), leadId: "LD-LOOKUP-OTHER", company: foreignId, createdBy: foreignId, mobileNumber: "9876543210", customerName: "Separate enquiry", customerId: shared[0]._id, status: "Enquiry", isDeleted: false};
    await Lead.collection.insertOne(wrongLead);
    const input = {customerName: "Edited booking name", mobileNumber: master.mobileNumber, customerId: String(master._id), vehicleId, fromDate: dayFromToday(70), toDate: dayFromToday(72), bookingAmount: 500, paymentMethod: "cash", paymentDate: dayFromToday(-1), paymentTime: "14:30"};
    const result = await api("POST", "/leads/create", input); assert.equal(result.status, 201, result.json.message);
    const savedLead = await Lead.findById(result.json.booking.lead?._id || result.json.booking.lead).lean(); assert.equal(String(savedLead.customerId), String(master._id)); assert.notEqual(String(savedLead._id), String(wrongLead._id));
    assert.equal(String((await Lead.findById(wrongLead._id)).customerId), String(shared[0]._id));
    assert.equal((await Customer.findById(master._id)).customerName, "Verified customer", "booking edits never update the shared master");
    const count = await Booking.countDocuments();
    for (const [extra, expected] of [[{customerId: {$ne: null}}, 400], [{customerId: String(objectId())}, 404], [{mobileNumber: "9000011111"}, 409], [{customerId: String(shared[1]._id), mobileNumber: shared[1].mobileNumber}, 409]]) {
      const failure = await api("POST", "/leads/create", {...input, fromDate: dayFromToday(75), toDate: dayFromToday(77), ...extra}); assert.equal(failure.status, expected, failure.json.message);
    }
    const unauthorized = await restricted("POST", "/leads/create", {...input, customerId: String(shared[1]._id), mobileNumber: shared[1].mobileNumber, fromDate: dayFromToday(75), toDate: dayFromToday(77)}); assert.equal(unauthorized.status, 404);
    assert.equal(await Booking.countDocuments(), count);
  });
  await t.test("database failures return a sanitized retryable response", async () => {
    const aggregate = Customer.aggregate;
    try {
      Customer.aggregate = () => {throw new Error("Driver query contains identity 123412341234");};
      const response = await search("987"); assert.equal(response.status, 503); assert.match(response.json.message, /temporarily unavailable/); assert.doesNotMatch(JSON.stringify(response.json), /123412341234|Driver query/);
    } finally { Customer.aggregate = aggregate; }
  });
});
