import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";

test("optimized read paths preserve legacy customers, expense totals, projection and query cancellation", async t => {
  const ctx = await startTestApp({}, { monitorCommands: true }); t.after(() => ctx.stop());
  const admin = await createUserAndLogin(ctx.base), api = client(ctx.base, admin.token);
  const mongoose = ctx.mongoose, oid = () => new mongoose.Types.ObjectId();
  const Handover = mongoose.model("Handover"), Expense = mongoose.model("Expense"), Vehicle = mongoose.model("Vehicle");
  const commands = [], listener = event => commands.push(event);
  mongoose.connection.getClient().on("commandStarted", listener);
  t.after(() => mongoose.connection.getClient().off("commandStarted", listener));

  await t.test("legacy customer projection retains latest-phone ordering, defaults, fallbacks, stats and compression", async () => {
    const now = new Date(), first = oid(), second = oid(), inactive = oid();
    await Handover.collection.insertMany([
      { _id: first, isDeleted: false, createdAt: now, customer: { fullName: "Latest", mobileNumber: "9000000001", email: "latest@fixture.invalid", occupation: "Staff" }, identity: { aadhaarNumber: "fixture-id" }, images: { customerPhoto: "https://fixture.invalid/photo", vehicleFront: "x".repeat(100000) } },
      { _id: oid(), isDeleted: false, createdAt: new Date(+now - 1000), handoverStatus: "returned", customer: { fullName: "Old", mobileNumber: "9000000001" } },
      { _id: second, isDeleted: false, createdAt: new Date(+now - 2000), handoverStatus: "active", customer: { fullName: "Another", mobileNumber: "9000000002" }, identity: { drivingLicenseNumber: "fixture-license" } },
      { _id: inactive, isDeleted: false, createdAt: new Date(+now - 3000), handoverStatus: null, customer: { mobileNumber: "9000000003" } },
      { _id: oid(), isDeleted: false, createdAt: now, customer: { fullName: "No phone" } },
      { _id: oid(), isDeleted: true, createdAt: now, customer: { fullName: "Deleted", mobileNumber: "9000000004" } },
    ]);
    commands.length = 0;
    const result = await api("GET", "/customers/all");
    assert.equal(result.status, 200);
    assert.deepEqual(result.json.data.map(row => row.id), [first, second, inactive].map(String));
    assert.deepEqual(result.json.stats, { total: 3, active: 2, inactive: 1, newThisMonth: 3 });
    // The legacy embedded customer schema has no email path. Hydration keeps
    // that stored unknown field out of the response, as before this change.
    assert.deepEqual(result.json.data[0], { id: String(first), name: "Latest", phone: "9000000001", email: "-", idNo: "fixture-id", profession: "Staff", status: "Active", avatar: "https://fixture.invalid/photo", createdAt: now.toISOString() });
    assert.equal(result.json.data[1].idNo, "fixture-license"); assert.equal(result.json.data[2].name, "-");
    const read = commands.find(event => event.commandName === "find" && event.command.find === Handover.collection.name);
    assert.ok(read.command.projection["customer.mobileNumber"]);
    assert.equal(read.command.projection["images.vehicleFront"], undefined);
    assert.equal(read.command.maxTimeMS, 30000);
    assert.equal((await client(ctx.base)("GET", "/customers/all")).status, 401);
    // Private headers and payload are retained on subsequent authorized reads.
    const compressed = await fetch(`${ctx.base}/customers/all`, { headers: { Authorization: `Bearer ${admin.token}`, "Accept-Encoding": "gzip" } });
    assert.deepEqual((await compressed.json()).data, result.json.data);
    assert.equal(compressed.headers.get("cache-control"), "private, no-store");
    assert.match(compressed.headers.get("vary"), /Accept-Encoding/);
  });

  await t.test("default personal expense counts reuse exact period groups; additional filters retain a separate complete aggregate", async () => {
    const owner = new mongoose.Types.ObjectId(admin.user.id), outsider = oid(), now = new Date();
    await Expense.collection.insertMany([
      ["self", "requested", 100, null, null, "ordinary"], ["self", "approved", 200, 150, null, "special"],
      ["other", "transferred", 300, 250, 240, "ordinary"], ["self", "rejected", 400, null, null, "ordinary"],
    ].map(([payTo, status, amount, approvedAmount, transferredAmount, note], index) => ({ _id: oid(), requestedBy: owner, refNo: `EXP-READ-${index}`, payTo, status, amount, approvedAmount, transferredAmount, note, createdAt: now })));
    await Expense.collection.insertOne({ _id: oid(), requestedBy: outsider, refNo: "EXP-OTHER", payTo: "self", status: "requested", amount: 99999, createdAt: now });
    const count = () => commands.filter(event => event.commandName === "aggregate" && event.command.aggregate === Expense.collection.name).length;
    commands.length = 0;
    const result = await api("GET", "/expenses/my?period=all&payTo=self");
    assert.equal(result.status, 200, result.json.message);
    assert.equal(count(), 2, "period totals also supply the default status counts, avoiding a third aggregate");
    assert.deepEqual(result.json.counts, { all: 3, requested: 1, approved: 1, rejected: 1, transferred: 0 });
    assert.equal(result.json.summary.requested.amount, 700);
    assert.equal(result.json.summary.approved.amount, 150);
    assert.equal(result.json.viewTotals.other.transferred.amount, 240);
    commands.length = 0;
    const status = await api("GET", "/expenses/my?period=all&payTo=self&status=approved");
    assert.equal(status.json.total, 1); assert.deepEqual(status.json.counts, result.json.counts); assert.equal(count(), 2);
    commands.length = 0;
    const filtered = await api("GET", "/expenses/my?period=all&payTo=self&search=special");
    assert.equal(filtered.status, 200, filtered.json.message); assert.equal(count(), 3);
    assert.equal(filtered.json.total, 1); assert.equal(filtered.json.counts.approved, 1);
    assert.deepEqual(filtered.json.summary, result.json.summary, "row filters must not change period-wide financial totals");
  });

  await t.test("partitioned and packed reads propagate budgets to every DB command and reject cancellation before querying", async () => {
    const { parallelFind, parallelFindIn } = await import("../src/utils/parallelFind.js");
    const { packedFind } = await import("../src/utils/packedRead.js");
    const ids = Array.from({ length: 130 }, oid);
    await Vehicle.collection.insertMany(ids.map((_id, index) => ({ _id, vehicleName: `Fixture ${index}`, isDeleted: false })));
    const options = { select: "_id vehicleName", sort: { _id: 1 }, maxTimeMS: 1234, signal: new AbortController().signal };
    const expected = await Vehicle.find({}).select(options.select).sort(options.sort).lean();
    for (const packed of [false, true]) {
      commands.length = 0;
      assert.deepEqual(await parallelFind(Vehicle, {}, { ...options, packed }), expected);
      const reads = commands.filter(event => ["find", "aggregate"].includes(event.commandName) && event.command[event.commandName] === Vehicle.collection.name);
      assert.ok(reads.length >= 2); assert.ok(reads.every(event => event.command.maxTimeMS === 1234));
    }
    assert.deepEqual(await parallelFindIn(Vehicle, "_id", ids, {}, options), expected);
    assert.deepEqual(await packedFind(Vehicle, {}, options), expected);
    const stopped = new AbortController(); stopped.abort(); commands.length = 0;
    for (const execute of [() => parallelFind(Vehicle, {}, { ...options, signal: stopped.signal }),
      () => parallelFindIn(Vehicle, "_id", ids, {}, { ...options, signal: stopped.signal }),
      () => packedFind(Vehicle, {}, { ...options, signal: stopped.signal })]) await assert.rejects(execute(), error => error === stopped.signal.reason);
    assert.equal(commands.filter(event => ["find", "aggregate"].includes(event.commandName)).length, 0);
  });
  await t.test("the existing compression middleware compresses full authorized JSON without changing the envelope", async () => {
    const response = await fetch(`${ctx.base}/dashboard/import`, { headers: { Authorization: `Bearer ${admin.token}`, "Accept-Encoding": "gzip" } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-encoding"), "gzip");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const body = await response.json(); assert.equal(body.success, true); assert.equal(body.count, 130);
  });
  await t.test("dashboard failures retain the legacy message/error fields with safe details and no retry loop", async sub => {
    let calls = 0;
    sub.mock.method(Vehicle, "find", () => { calls++; throw new Error("private driver detail"); });
    const logs = []; sub.mock.method(console, "error", (...args) => logs.push(args));
    const result = await api("GET", "/dashboard/stats");
    assert.equal(result.status, 500); assert.equal(result.json.success, false);
    assert.equal(result.json.message, "Failed to fetch dashboard stats");
    assert.equal(result.json.error, "Internal Server Error");
    assert.ok(!JSON.stringify(result.json).includes("private driver detail"));
    assert.equal(calls, 1);
    assert.ok(logs.length > 0); assert.ok(!JSON.stringify(logs).includes("private driver detail"));
    assert.equal(result.headers.get("cache-control"), "private, no-store");
  });
});
