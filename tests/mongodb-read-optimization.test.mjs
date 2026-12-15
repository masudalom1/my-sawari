import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { readLeadDashboardStats, leadDashboardPipeline } from "../src/services/leadDashboardRead.service.js";
import { explainSummary } from "../scripts/lib/explainSummary.mjs";

test("lead count optimization preserves legacy counts and authorization", async t => {
  const ctx = await startTestApp({}, { monitorCommands: true });
  t.after(() => ctx.stop());
  const { default: Lead } = await import("../src/models/lead.model.js");
  const oid = () => new ctx.mongoose.Types.ObjectId();

  await t.test("one lead aggregation matches the ten original counts, including legacy values", async () => {
    const now = new Date(), today = new Date(now); today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today); tomorrow.setDate(today.getDate() + 1);
    const after = new Date(today); after.setDate(today.getDate() + 2);
    const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
    const statuses = ["Enquiry", "Booking confirmed", "Deal lost", "Followup", null, ["Enquiry", "Other"], ["Deal lost", "Other"]];
    const dates = [yesterday, today, new Date(+tomorrow - 1), tomorrow, after, null, [yesterday, after]];
    const rows = Array.from({ length: 420 }, (_, i) => ({ _id: oid(), company: oid(), isDeleted: i % 13 === 0,
      ...(i % 11 && { nextFollowupDate: dates[i % dates.length] }), ...(i % 17 && { status: statuses[i % statuses.length] }),
      quotationSent: [true, false, [true], "true"][i % 4], whatsappSent: i % 3 === 0, priority: i % 2 ? "high" : "low" }));
    await Lead.collection.insertMany([...rows, { _id: oid(), isDeleted: [false], nextFollowupDate: yesterday }, { _id: oid(), nextFollowupDate: today }]);
    // Install existing declarations only in the fixture, as on a provisioned DB.
    await Lead.collection.createIndex({ isDeleted: 1 });
    await Lead.collection.createIndex({ status: 1 });
    const filters = {
      totalLeads: {}, newLeads: { status: "Enquiry" }, todayFollowups: { nextFollowupDate: { $gte: today, $lt: tomorrow } },
      tomorrowFollowups: { nextFollowupDate: { $gte: tomorrow, $lt: after } },
      missedFollowups: { nextFollowupDate: { $lt: today }, status: { $nin: ["Booking confirmed", "Deal lost"] } },
      quotationSent: { quotationSent: true }, bookingConfirmed: { status: "Booking confirmed" }, dealLost: { status: "Deal lost" },
      highPriority: { priority: "high" }, whatsappSent: { whatsappSent: true },
    };
    const legacy = async () => Object.fromEntries(await Promise.all(Object.entries(filters).map(async ([name, filter]) => [name, await Lead.countDocuments({ isDeleted: false, ...filter })])));
    const expected = await legacy();
    const commands = [], listener = event => { if (event.commandName === "aggregate" && event.command.aggregate === Lead.collection.name) commands.push(event.command); };
    ctx.mongoose.connection.getClient().on("commandStarted", listener);
    try {
      await legacy(); assert.equal(commands.length, 10); commands.length = 0;
      assert.deepEqual(await readLeadDashboardStats(Lead, { now }), expected);
      assert.equal(commands.length, 1); assert.equal(commands[0].maxTimeMS, 30000);
    } finally { ctx.mongoose.connection.getClient().off("commandStarted", listener); }
    // Bounded diagnostics: no workload/load generator or external database.
    const samples = { before: [], after: [] };
    for (let i = 0; i < 3; i++) for (const key of i % 2 ? ["after", "before"] : ["before", "after"]) {
      const start = performance.now();
      assert.deepEqual(await (key === "before" ? legacy() : readLeadDashboardStats(Lead, { now })), expected);
      samples[key].push(performance.now() - start);
    }
    const beforePlans = await Promise.all(Object.values(filters).map(filter => Lead.collection.aggregate([{ $match: { isDeleted: false, ...filter } }, { $count: "count" }]).explain("executionStats")));
    const afterPlan = explainSummary(await Lead.aggregate(leadDashboardPipeline(now)).explain("executionStats"));
    const beforeDocs = beforePlans.reduce((sum, plan) => sum + (explainSummary(plan).documentsExamined || 0), 0);
    assert.ok(afterPlan.documentsExamined < beforeDocs);
    const median = values => [...values].sort((a, b) => a - b)[1];
    t.diagnostic(JSON.stringify({ leadCountCommands: [10, 1], documentsExamined: [beforeDocs, afterPlan.documentsExamined], isolatedMedianMs: { before: median(samples.before), after: median(samples.after) } }));
    const aborted = new AbortController(); aborted.abort(new Error("fixture cancellation"));
    await assert.rejects(readLeadDashboardStats(Lead, { now, signal: aborted.signal }));
    await Lead.collection.deleteMany({});
    assert.ok(Object.values(await readLeadDashboardStats(Lead, { now })).every(value => value === 0));
  });

  await t.test("protected lead dashboard keeps the existing API shape and permission checks", async () => {
    const admin = await createUserAndLogin(ctx.base), api = client(ctx.base, admin.token);
    const staff = await createUserAndLogin(ctx.base, { role: "FIELD_EXECUTIVE" });
    assert.equal((await client(ctx.base)("GET", "/leads/dashboard")).status, 401);
    assert.equal((await client(ctx.base, staff.token)("GET", "/leads/dashboard")).status, 403);
    const response = await api("GET", "/leads/dashboard");
    assert.equal(response.status, 200); assert.equal(response.json.success, true);
    assert.deepEqual(response.json.data, await readLeadDashboardStats(Lead));
    const mock = t.mock.method(Lead, "aggregate", () => { throw Object.assign(new Error("private fixture diagnostic"), { code: 50 }); });
    try {
      const timeout = await api("GET", "/leads/dashboard");
      assert.equal(timeout.status, 504); assert.equal(timeout.json.success, false);
      assert.equal(JSON.stringify(timeout.json).includes("private fixture"), false);
    } finally { mock.mock.restore(); }
  });

});
