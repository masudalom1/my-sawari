import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test("a pre-write booking stats read cannot replace the newer session-scoped snapshot", { timeout: 90_000 }, async t => {
  const ctx = await startTestApp({ DASHBOARD_CACHE: "on" });
  const live = await import("../src/realtime/changeFeed.js");
  const { default: Booking } = await import("../src/models/booking.model.js");
  const originalAggregate = Booking.aggregate;
  const entered = deferred(), release = deferred();
  t.after(async () => { release.resolve(); Booking.aggregate = originalAggregate; await live.stopRealtime(); await ctx.stop(); });
  live.startRealtime(ctx.server);
  for (let i = 0; i < 200 && !live.isChangeStreamActive(); i++) await wait(25);
  assert.equal(live.isChangeStreamActive(), true);
  const { token, user } = await createUserAndLogin(ctx.base);
  const api = client(ctx.base, token);
  const owner = new ctx.mongoose.Types.ObjectId(user.id);
  const addBooking = () => Booking.collection.insertOne({
    _id: new ctx.mongoose.Types.ObjectId(), company: owner, createdBy: owner,
    isDeleted: false, status: "confirmed", fromDate: new Date("2027-01-20T06:00:00Z"),
    toDate: new Date("2027-01-22T06:00:00Z"), totalDays: 2, createdAt: new Date(),
    customerName: "Cache fixture", mobileNumber: "9876543210", payment: {},
  });
  await addBooking();
  await wait(400); // Drain the fixture's stream event before delaying a read.
  live.markChanged(["bookings"]);

  let statsReads = 0;
  Booking.aggregate = function (pipeline, ...rest) {
    if (!pipeline.some(stage => stage.$group?._id === "$bucket")) return originalAggregate.call(this, pipeline, ...rest);
    const read = originalAggregate.call(this, pipeline, ...rest);
    statsReads++;
    if (statsReads !== 1) return read;
    return read.exec().then(async rows => { entered.resolve(); await release.promise; return rows; });
  };
  const oldRead = api("GET", "/leads/booking?limit=1");
  await Promise.race([entered.promise, wait(15_000).then(() => { throw new Error("delayed stats read never started"); })]);
  await addBooking();
  await wait(400);
  await live.markChanged(["bookings"]);
  const fresh = await api("GET", "/leads/booking?limit=1");
  assert.equal(fresh.status, 200);
  assert.equal(fresh.json.stats.totalBookings, 2);
  release.resolve();
  assert.equal((await oldRead).status, 200);

  // Different pagination bypasses the outer response entry, but reuses the
  // controller's statistics for this identity/search. The old read finished last.
  const revisited = await api("GET", "/leads/booking?page=2&limit=1");
  assert.equal(revisited.status, 200);
  assert.equal(revisited.json.stats.totalBookings, 2);
  assert.equal(statsReads, 2, "the newer internal stats snapshot should be reused");
});
