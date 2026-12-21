import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin, jpegBlob } from "./helpers/harness.mjs";
import { applyVehicleOwnerIndexes } from "../scripts/migrate-vehicle-owner-indexes.mjs";
import { PERMISSIONS } from "../shared/rbacPermissionRegistry.mjs";

test("Add Vehicle personal details and existing-owner selection use the real owner collection", async t => {
  const ctx = await startTestApp({ EXPENSE_ENC_KEY: "owner-information-test-only-key-1234567890" });
  t.after(() => ctx.stop());
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");
  const { default: Owner } = await import("../src/models/vehicleOwner.model.js");
  const { generateMonthlyOwnerRent } = await import("../src/services/vehicleOwnerRent.service.js");
  await applyVehicleOwnerIndexes(ctx.mongoose.connection.db);
  const admin = await createUserAndLogin(ctx.base, { businessName: "Owner Selection Rentals" });
  const staff = await createUserAndLogin(ctx.base, { businessName: admin.user.businessName, role: "OPERATIONS" });
  const foreignAdmin = await createUserAndLogin(ctx.base, { businessName: "Other Owner Selection Rentals" });
  const foreign = await createUserAndLogin(ctx.base, { businessName: foreignAdmin.user.businessName, role: "OPERATIONS" });
  const api = client(ctx.base, admin.token), staffApi = client(ctx.base, staff.token), foreignApi = client(ctx.base, foreign.token);
  const grants = { [PERMISSIONS.vehicleOwners.view]: true, [PERMISSIONS.vehicleOwners.create]: true, [PERMISSIONS.dashboard.create]: true };
  let sequence = 0, root, sourceSnapshot, reused;
  const info = extra => ({ ownerSelection: "new", ownerName: "Existing Test Owner", ownerContactNumber: "+91 9876543210",
    alternateContactNumber: "09876543211", ownerEmail: "OWNER@example.com", ownerAddress: "Complete address, Guwahati, Assam",
    ownerPinCode: "781001", month: 11, year: 2026, rate: "12000.25", automaticMonthlyRent: false, ...extra });
  const create = async (body, who = api) => {
    const form = new FormData(), number = `OWNERINFO${++sequence}`;
    for (const [key, value] of Object.entries({ vehicleName: "Owner information test", vehicleNumber: number,
      manufacturer: "Honda", category: "bike", fuelType: "Petrol", transmission: "Automatic", seatingCapacity: "2", pricePerDay: "500" })) form.append(key, value);
    form.append("ownerInformation", JSON.stringify(body)); form.append("images", jpegBlob(), "vehicle.jpg");
    return { ...(await who("POST", "/vehicles/create", form)), number };
  };
  const options = async (suffix = "", who = api) => {
    const result = await who("GET", `/vehicle-owners/owner-options${suffix}`);
    assert.equal(result.status, 200, JSON.stringify(result.json)); return result.json;
  };

  await t.test("owner lookup requires authentication and the existing owner view permission", async () => {
    assert.equal((await client(ctx.base)("GET", "/vehicle-owners/owner-options")).status, 401);
    assert.equal((await staffApi("GET", "/vehicle-owners/owner-options")).status, 403);
    assert.equal((await api("PUT", "/auth/roles/OPERATIONS/permissions", { permissions: grants })).status, 200);
    assert.equal((await client(ctx.base, foreignAdmin.token)("PUT", "/auth/roles/OPERATIONS/permissions", { permissions: grants })).status, 200);
  });

  await t.test("new personal details persist with normalized Indian phones and an identity reference", async () => {
    const created = await create(info({ accountNumber: "001234567890", bankName: "Test Bank" }));
    assert.equal(created.status, 201, JSON.stringify(created.json));
    root = await Owner.findOne({ vehicleId: created.json.data._id });
    assert.equal(root.ownerName, "Existing Test Owner"); assert.equal(root.ownerContactNumber, "9876543210");
    assert.equal(root.alternateContactNumber, "9876543211"); assert.equal(root.ownerEmail, "owner@example.com");
    assert.equal(root.ownerPinCode, "781001"); assert.equal(root.ownerProfileId.toString(), root._id.toString());
    assert.equal(created.json.data.status, "available"); assert.equal(created.json.data.images.length, 1);
    sourceSnapshot = await Owner.collection.findOne({ _id: root._id });
  });

  await t.test("search returns personal fields only and remains within the existing business scope", async () => {
    for (const search of ["Existing Test", "9876543210", "owner@example.com"]) {
      const result = await options(`?search=${encodeURIComponent(search)}`, staffApi);
      assert.equal(result.data.length, 1); assert.equal(result.data[0]._id, root._id.toString());
      for (const field of ["accountNumber", "accountNumberEnc", "accountLast4", "bankName", "rate", "carRent", "company", "vehicleId", "actualAmountPaid"]) assert.equal(result.data[0][field], undefined);
    }
    assert.equal((await options("?search=Existing", foreignApi)).data.length, 0);
    assert.equal((await options("?search=%5B.*")).data.length, 0, "search is literal");
    assert.match((await staffApi("GET", "/vehicle-owners/owner-options")).headers.get("cache-control"), /private, no-store/);
  });

  await t.test("existing owner reuse creates only vehicle settlements and preserves the selected owner", async () => {
    const selected = { ownerSelection: "existing", existingOwnerId: root._id.toString() };
    for (const rate of ["15000", "17000"]) {
      const created = await create(info({ ...selected, rate, automaticMonthlyRent: true }), staffApi);
      assert.equal(created.status, 201, JSON.stringify(created.json));
      reused = await Owner.findOne({ vehicleId: created.json.data._id });
      assert.equal(reused.ownerProfileId.toString(), root._id.toString()); assert.equal(reused.rate, Number(rate));
      assert.equal(reused.actualAmountPaid, 0); assert.equal(reused.accountNumberEnc, undefined);
    }
    assert.deepEqual(await Owner.collection.findOne({ _id: root._id }), sourceSnapshot);
    const choices = await options("?search=Existing Test"); assert.equal(choices.data.length, 1);
    assert.equal(choices.data[0].ownerProfileId, root._id.toString());
    assert.equal(await Owner.countDocuments({ ownerProfileId: root._id }), 3);
    assert.equal(await Owner.countDocuments({ $expr: { $eq: ["$_id", "$ownerProfileId"] } }), 1, "one owner identity is reused by three settlements");
    assert.equal((await ctx.mongoose.connection.db.listCollections({ name: "ownerprofiles" }).toArray()).length, 0);
  });

  await t.test("Indian mobile, optional email, PIN and complete address rules are enforced on the backend", async () => {
    for (const changes of [{ ownerContactNumber: "5123456789" }, { ownerContactNumber: "987654321" },
      { ownerContactNumber: "9876543210123" }, { ownerContactNumber: "abc9876543210" }, { ownerContactNumber: 9876543210 },
      { alternateContactNumber: "1234567890" }, { ownerEmail: "invalid@" }, { ownerEmail: "a..b@example.com" },
      { ownerPinCode: "12345" }, { ownerPinCode: "078100" }, { ownerPinCode: "78100A" }, { ownerPinCode: 781001 },
      { ownerAddress: "   " }]) {
      const destroyed = ctx.cloudinary.destroyed.length;
      const result = await create(info(changes));
      assert.equal(result.status, 400, JSON.stringify({ changes, response: result.json }));
      assert.equal(await Vehicle.countDocuments({ vehicleNumber: result.number }), 0);
      assert.equal(ctx.cloudinary.destroyed.length, destroyed + 1);
    }
    const optional = await create(info({ ownerEmail: "", ownerPinCode: "", alternateContactNumber: "", ownerName: "Optional Details" }));
    assert.equal(optional.status, 201, JSON.stringify(optional.json));
  });

  await t.test("unavailable or forged owner references cannot leave a vehicle or alter existing records", async () => {
    for (const [changes, who, status] of [
      [{ ownerSelection: "existing", existingOwnerId: "bad" }, api, 400],
      [{ ownerSelection: "existing", existingOwnerId: "000000000000000000000001" }, api, 404],
      [{ ownerSelection: "existing", existingOwnerId: root._id.toString() }, foreignApi, 404],
      [{ ownerProfileId: root._id.toString() }, api, 400],
    ]) {
      const result = await create(info(changes), who);
      assert.equal(result.status, status, JSON.stringify(result.json));
      assert.equal(await Vehicle.countDocuments({ vehicleNumber: result.number }), 0);
      if (changes.ownerSelection === "existing") assert.ok(result.json.fieldErrors["ownerInformation.existingOwnerId"]);
    }
    assert.deepEqual(await Owner.collection.findOne({ _id: root._id }), sourceSnapshot);
  });

  await t.test("monthly generation carries personal details and identity without duplicating picker options", async () => {
    const result = await generateMonthlyOwnerRent({ vehicleId: reused.vehicleId, now: new Date("2026-12-01T00:00:00Z") });
    assert.equal(result.created, 1);
    const generated = await Owner.findOne({ vehicleId: reused.vehicleId, month: 12, year: 2026 });
    assert.equal(generated.ownerEmail, "owner@example.com"); assert.equal(generated.ownerPinCode, "781001");
    assert.equal(generated.ownerProfileId.toString(), root._id.toString());
    assert.equal((await options("?search=Existing Test")).data.length, 1);
  });

  await t.test("owner search is bounded, paginated and rejects unsupported filters", async () => {
    for (const ownerName of ["Alpha Owner", "Beta Owner", "Gamma Owner"]) assert.equal((await create(info({ ownerName }))).status, 201);
    const first = await options("?limit=2"), next = await options("?limit=2&page=2");
    assert.equal(first.data.length, 2); assert.equal(first.hasMore, true);
    assert.ok(first.data.every(row => !next.data.some(other => other.ownerProfileId === row.ownerProfileId)));
    for (const suffix of ["?limit=51", "?search=" + "a".repeat(101), "?company=forged"]) assert.equal((await api("GET", "/vehicle-owners/owner-options" + suffix)).status, 400);
  });
});
