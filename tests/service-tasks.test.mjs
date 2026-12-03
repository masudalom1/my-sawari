import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, createUserAndLogin, client } from "./helpers/harness.mjs";
import { currentIndiaDate, parseIndiaDate } from "../src/utils/indiaDateRange.js";
import { io as connectSocket } from "socket.io-client";
let ctx, Task, Booking, User, Policy, manager, reader, member, foreign, admin, noAccess, task, booking;
const oid = () => new ctx.mongoose.Types.ObjectId();
before(async () => {
  ctx = await startTestApp();
  ({ default: Task } = await import("../src/models/ServiceTask.js"));
  ({ default: Booking } = await import("../src/models/booking.model.js"));
  ({ default: User } = await import("../src/models/user.model.js"));
  ({ default: Policy } = await import("../src/models/rolePermission.model.js"));
  await Task.createIndexes();
  async function account(role, businessName, edit = true, view = true) {
    const login = await createUserAndLogin(ctx.base, { role, businessName });
    const user = await User.findOne({ email: login.email });
    if (role !== "SUPER_ADMIN") await Policy.create({ businessName, role, updatedBy: user._id, permissions: { "page.pickupDrop.view": view, "page.pickupDrop.edit": edit } });
    return { user, token: login.token, call: client(ctx.base, login.token) };
  }
  manager = await account("FLEET_MANAGER", "Task business");
  reader = await account("OPERATIONS", "Task business", false);
  member = await account("OPERATIONS_EXECUTIVE", "Task business");
  foreign = await account("FLEET_MANAGER", "Other task business");
  noAccess = await account("SALES_EXECUTIVE", "Task business", true, false);
  admin = await account("SUPER_ADMIN", "Admin task business");
});
after(async () => { await ctx?.stop(); });
beforeEach(async () => {
  await Task.deleteMany({}); await Booking.deleteMany({}); ctx.watiCalls.length = 0;
  booking = { _id: oid(), company: reader.user._id, createdBy: reader.user._id, customerName: "Snapshot Customer", mobileNumber: "9876543210", vehicleId: oid(), fromDate: new Date("2026-12-03T00:00:00Z"), toDate: new Date("2026-12-04T00:00:00Z"), pickupTime: "08:00 AM", dropTime: "08:00 AM", status: "confirmed", bookingCode: "MS-TASK-1", payment: { totalAmount: 1000, bookingAmountPaid: 500 }, aadhaarNumber: "123456789012" };
  task = { _id: oid(), company: manager.user._id, booking: booking._id, bookingCode: booking.bookingCode, type: "pickup", status: "pending", customerName: "Historical Customer", mobileNumber: "9876543210", vehicleName: "Historical Activa", vehicleNumber: "AS 01-MM1234", address: "Airport", landmark: "Gate 2", pickupCharge: 0, scheduledAt: parseIndiaDate(currentIndiaDate(), "Today"), updatedAt: new Date("2026-12-01T02:00:00Z"), createdAt: new Date("2026-12-01T01:00:00Z") };
  await Booking.collection.insertOne(booking); await Task.collection.insertOne(task);
});
const detail = (actor = manager) => actor.call("GET", `/service/${task._id}`);
const assign = (actor = manager, extra = {}) => actor.call("PATCH", `/service/${task._id}/assign`, { assignedTo: String(member.user._id), expectedUpdatedAt: task.updatedAt.toISOString(), ...extra });
test("reuses the supplied ServiceTask schema and actual existing collections", async () => {
  assert.equal(Task.collection.name, "servicetasks");
  assert.equal(User.collection.name, "users"); assert.equal(Booking.collection.name, "bookings");
  assert.equal((await import("../src/models/handover.model.js")).default.collection.name, "handovers");
  assert.equal((await import("../src/models/vehicle.model.js")).default.collection.name, "vehicles");
  for (const field of ["_id", "company", "booking", "bookingCode", "type", "customerName", "mobileNumber", "vehicleName", "vehicleNumber", "address", "landmark", "pickupCharge", "dropCharge", "scheduledAt", "status", "assignedTo", "assignedBy", "assignedAt", "startedAt", "startLocation", "reachedAt", "reachLocation", "completedAt", "completeLocation", "cancelledAt", "cancelledBy", "cancelReason", "createdAt", "updatedAt"]) assert.ok(Task.schema.path(field), field);
  assert.deepEqual(Task.schema.path("type").enumValues, ["pickup", "drop"]);
  assert.deepEqual(Task.schema.path("status").enumValues, ["pending", "assigned", "on_the_way", "reached", "completed", "cancelled"]);
  assert.ok(Task.schema.indexes().some(([fields, options]) => fields.booking === 1 && fields.type === 1 && options.unique));
});
test("mobile list defaults, type counts, maximum limit and response fields remain compatible", async () => {
  await Task.collection.updateOne({ _id: task._id }, { $set: { assignedTo: manager.user._id, status: "assigned" } });
  const drop = { ...task, _id: oid(), type: "drop", status: "completed", completedAt: new Date(), assignedTo: manager.user._id };
  await Task.collection.insertOne(drop);
  const result = await manager.call("GET", "/service");
  assert.equal(result.status, 200); assert.equal(result.json.scope, "mine"); assert.equal(result.json.pagination.page, 1); assert.equal(result.json.pagination.limit, 100);
  assert.equal(result.json.data.length, 1); assert.equal(result.json.data[0].status, "assigned");
  for (const key of ["active", "unassigned", "completed", "cancelled", "total"]) assert.equal(typeof result.json.counts[key], "number");
  for (const key of ["page", "limit", "total", "totalPages", "hasMore"]) assert.ok(Object.hasOwn(result.json.pagination, key));
  assert.equal((await manager.call("GET", "/service?scope=all&limit=20")).json.pagination.limit, 20);
  assert.equal((await manager.call("GET", "/service?scope=all&limit=1000")).json.pagination.limit, 200);
  const mobile = await manager.call("GET", "/service?scope=all&type=pickup&status=all");
  assert.equal(mobile.json.counts.total, 1); assert.equal(mobile.json.counts.completed, 0);
  const website = await manager.call("GET", "/service?view=tracking&scope=all&type=pickup&status=all&limit=20");
  assert.equal(website.json.pagination.total, 1); assert.equal(website.json.counts.total, 2); assert.equal(website.json.counts.completed, 1);
});
test("mobile default sorting follows stored completion, cancellation and schedule timestamps", async () => {
  const rows = [
    { ...task, _id: oid(), booking: oid(), status: "completed", completedAt: new Date("2026-12-05T00:00:00Z"), scheduledAt: new Date("2026-12-01T00:00:00Z") },
    { ...task, _id: oid(), booking: oid(), status: "completed", completedAt: new Date("2026-12-04T00:00:00Z"), scheduledAt: new Date("2026-12-03T00:00:00Z") },
    { ...task, _id: oid(), booking: oid(), status: "cancelled", cancelledAt: new Date("2026-12-05T00:00:00Z"), scheduledAt: new Date("2026-12-01T00:00:00Z") },
    { ...task, _id: oid(), booking: oid(), status: "cancelled", cancelledAt: new Date("2026-12-04T00:00:00Z"), scheduledAt: new Date("2026-12-03T00:00:00Z") },
  ]; await Task.collection.insertMany(rows);
  const completed = await manager.call("GET", "/service?scope=all&status=completed"); assert.deepEqual(completed.json.data.map(row => row.id), rows.slice(0, 2).map(row => String(row._id)));
  const cancelled = await manager.call("GET", "/service?scope=all&status=cancelled"); assert.deepEqual(cancelled.json.data.map(row => row.id), rows.slice(2).map(row => String(row._id)));
  const all = await manager.call("GET", "/service?scope=all&status=all"); assert.ok(all.json.data.every((row, index, data) => !index || +new Date(data[index - 1].scheduledAt) >= +new Date(row.scheduledAt)));
});
test("by-bookings preserves the supplied default drop lookup, response keys and distinct IDs", async () => {
  const drop = { ...task, _id: oid(), type: "drop" }; await Task.collection.insertOne(drop);
  const result = await manager.call("GET", `/service/by-bookings?bookingIds=${booking._id}`);
  assert.equal(result.status, 200, result.json.message); assert.equal(result.json.data[String(booking._id)].id, String(drop._id)); assert.equal(result.json.data[String(booking._id)].type, "drop");
  const pickup = await manager.call("GET", `/service/by-bookings?bookingIds=${booking._id},${booking._id}&type=pickup`);
  assert.deepEqual(Object.keys(pickup.json.data), [String(booking._id)]); assert.equal(pickup.json.data[String(booking._id)].id, String(task._id));
  assert.equal((await manager.call("GET", `/service/by-bookings?bookingIds=${task._id}`)).json.data[String(task._id)], undefined);
  assert.deepEqual((await manager.call("GET", "/service/by-bookings?bookingIds=invalid")).json, { success: true, data: {} });
  assert.deepEqual((await manager.call("GET", "/service/by-bookings")).json, { success: true, data: {} });
  assert.equal((await manager.call("GET", "/service/by-bookings?bookingIds[x]=value")).status, 400);
});
test("by-bookings enforces view grants, business ownership and assignee visibility without writes", async () => {
  const before = await Task.collection.find({}).toArray();
  assert.equal((await noAccess.call("GET", `/service/by-bookings?bookingIds=${booking._id}&type=pickup`)).status, 403);
  assert.deepEqual((await foreign.call("GET", `/service/by-bookings?bookingIds=${booking._id}&type=pickup`)).json.data, {});
  assert.deepEqual((await member.call("GET", `/service/by-bookings?bookingIds=${booking._id}&type=pickup`)).json.data, {});
  const visible = await reader.call("GET", `/service/by-bookings?bookingIds=${booking._id}&type=pickup`); assert.equal(visible.status, 200); assert.equal(visible.json.data[String(booking._id)].id, String(task._id));
  assert.deepEqual(await Task.collection.find({}).toArray(), before); assert.equal(ctx.watiCalls.length, 0);
  await Task.collection.updateOne({ _id: task._id }, { $set: { assignedTo: member.user._id } });
  assert.equal((await member.call("GET", `/service/by-bookings?bookingIds=${booking._id}&type=pickup`)).json.data[String(booking._id)].id, String(task._id));
  await Task.collection.updateOne({ _id: task._id }, { $set: { company: foreign.user._id } });
  assert.deepEqual((await member.call("GET", `/service/by-bookings?bookingIds=${booking._id}&type=pickup`)).json.data, {});
});
test("by-bookings is bounded to the first 100 valid booking IDs", async () => {
  const rows = Array.from({ length: 102 }, () => ({ ...task, _id: oid(), booking: oid(), type: "drop" })); await Task.collection.insertMany(rows);
  const result = await manager.call("GET", `/service/by-bookings?bookingIds=${rows.map(row => row.booking).join(",")}`);
  assert.equal(result.status, 200); assert.equal(Object.keys(result.json.data).length, 100); assert.equal(result.json.data[String(rows[100].booking)], undefined);
});
test("anonymous and unrelated module grants cannot view or mutate tasks", async () => {
  assert.equal((await client(ctx.base)("GET", "/service")).status, 401);
  assert.equal((await noAccess.call("GET", "/service")).status, 403);
  assert.equal((await reader.call("PATCH", `/service/${task._id}/assign`, { assignedTo: member.user._id })).status, 403);
});
test("global statistics, search and pagination remain inside authorized business scope", async () => {
  const foreignBooking = { ...booking, _id: oid(), company: foreign.user._id, bookingCode: "FOREIGN" }; await Booking.collection.insertOne(foreignBooking);
  const extraBookings = Array.from({ length: 22 }, (_, i) => ({ ...booking, _id: oid(), bookingCode: `MS-TASK-1-${i}` })); await Booking.collection.insertMany(extraBookings);
  await Task.collection.insertMany([{ ...task, _id: oid(), company: foreign.user._id, booking: foreignBooking._id, vehicleName: "Private foreign" }, ...extraBookings.map((b, i) => ({ ...task, _id: oid(), booking: b._id, type: "drop", customerName: `Another ${i}`, scheduledAt: new Date(+task.scheduledAt + 86400000) }))]);
  const result = await manager.call("GET", "/service?scope=all&status=all&limit=20");
  assert.equal(result.status, 200, result.json.message); assert.equal(result.json.counts.total, 23); assert.equal(result.json.counts.today, 1); assert.equal(result.json.counts.tomorrow, 22);
  assert.equal(result.json.data.length, 20); assert.equal(result.json.pagination.hasMore, true);
  const page = await manager.call("GET", "/service?scope=all&status=all&limit=20&page=2"); assert.equal(page.json.data.length, 3);
  const search = await manager.call("GET", "/service?scope=all&status=all&search=historical"); assert.equal(search.json.pagination.total, 23); assert.equal(search.json.counts.total, 23);
  assert.equal((await manager.call("GET", "/service?scope=all&search=as01mm1234")).json.pagination.total, 23);
  assert.equal((await manager.call("GET", "/service?scope=all&search=MS-TASK-1&type=pickup")).json.pagination.total, 1);
  assert.equal((await manager.call("GET", "/service?scope=all&search=%5B")).json.pagination.total, 0);
  assert.equal((await foreign.call("GET", `/service/${task._id}`)).status, 404);
});
test("My Tasks and nonleader details cannot escape the business boundary", async () => {
  assert.equal((await member.call("GET", "/service?scope=all")).json.counts.total, 0);
  assert.equal((await detail(member)).status, 404);
  await Task.collection.updateOne({ _id: task._id }, { $set: { assignedTo: member.user._id, status: "assigned" } });
  assert.equal((await member.call("GET", "/service?scope=all")).json.counts.total, 1);
  await Task.collection.updateOne({ _id: task._id }, { $set: { company: foreign.user._id } });
  assert.equal((await detail(member)).status, 404);
  assert.equal((await member.call("PATCH", `/service/${task._id}/start`, {})).status, 404);
});
test("assignee and unassigned filters intersect rather than overriding each other", async () => {
  await assign();
  const assigned = await manager.call("GET", `/service?scope=all&assignedTo=${member.user._id}`);
  assert.equal(assigned.json.pagination.total, 1); assert.equal(assigned.json.assignees[0].id, String(member.user._id));
  const unassigned = await manager.call("GET", `/service?scope=all&status=unassigned&assignedTo=${member.user._id}`);
  assert.equal(unassigned.json.pagination.total, 0); assert.equal(unassigned.json.counts.total, 1);
});
test("IST day boundaries and inclusive to-date are independent of server timezone", async () => {
  await Task.collection.insertMany([1, 2, 3].map((n, i) => ({ ...task, _id: oid(), booking: oid(), scheduledAt: new Date(+task.scheduledAt + [-1, 86400000 - 1, 86400000][i]) })));
  const today = currentIndiaDate();
  assert.equal((await manager.call("GET", "/service?scope=all&date=today")).json.pagination.total, 2);
  assert.equal((await manager.call("GET", "/service?scope=all&date=tomorrow")).json.pagination.total, 1);
  assert.equal((await manager.call("GET", `/service?scope=all&fromDate=${today}&toDate=${today}`)).json.pagination.total, 2);
  assert.equal((await manager.call("GET", "/service?fromDate=2026-02-30")).status, 400);
  assert.equal((await manager.call("GET", "/service?fromDate=2026-12-05&toDate=2026-12-04")).status, 400);
});
test("historic task snapshots survive deleted related records without exposing private data", async () => {
  const result = await detail(); assert.equal(result.status, 200); assert.equal(result.json.data.customerName, "Historical Customer");
  assert.equal(result.headers.get("cache-control"), "private, no-store"); assert.ok(!JSON.stringify(result.json).includes("123456789012"));
  await Booking.deleteMany({}); const missing = await detail(); assert.equal(missing.status, 200); assert.equal(missing.json.data.booking, null); assert.equal(missing.json.data.allowedActions.assign, false);
  assert.equal((await assign()).status, 409);
});
test("team selection is active, scoped and paginated; Super Admin uses the selected task business", async () => {
  const result = await manager.call("GET", `/service/team-members?taskId=${task._id}`);
  assert.equal(result.status, 200); assert.ok(result.json.data.some(row => row._id === String(member.user._id))); assert.ok(!result.json.data.some(row => row._id === String(foreign.user._id)));
  const superList = await admin.call("GET", `/service/team-members?taskId=${task._id}`); assert.deepEqual(superList.json.data, result.json.data);
  assert.equal((await admin.call("GET", "/service/team-members")).status, 400);
  assert.equal((await reader.call("GET", `/service/team-members?taskId=${task._id}`)).status, 403);
  assert.equal((await member.call("GET", `/service/team-members?taskId=${task._id}`)).status, 403);
});
test("assignment and reassignment preserve bills, send the supplied notification and refuse foreign users", async () => {
  assert.equal((await assign(manager, { assignedTo: String(foreign.user._id) })).status, 404);
  const before = await Booking.collection.findOne({ _id: booking._id });
  const result = await assign(manager, { scheduledAt: "2026-12-03T02:15:00Z" });
  assert.equal(result.status, 200, result.json.message); assert.equal(result.json.data.status, "assigned"); assert.equal(result.json.data.scheduledAt, "2026-12-03T02:15:00.000Z");
  assert.equal(result.json.notification.sent, true); assert.equal(ctx.watiCalls.length, 1); assert.equal(ctx.watiCalls[0].payload.template_name, "driver_task_assigned");
  assert.ok(ctx.watiCalls[0].url.includes(member.user.mobileNumber));
  assert.deepEqual(await Booking.collection.findOne({ _id: booking._id }), before);
  const repeat = await manager.call("PATCH", `/service/${task._id}/assign`, { assignedTo: member.user._id, scheduledAt: result.json.data.scheduledAt });
  assert.equal(repeat.status, 200); assert.equal(ctx.watiCalls.length, 1);
  const reassigned = await manager.call("PATCH", `/service/${task._id}/assign`, { assignedTo: reader.user._id, expectedUpdatedAt: result.json.data.updatedAt });
  assert.equal(reassigned.status, 200); assert.equal(ctx.watiCalls.length, 2);
});
test("stale and simultaneous assignments cannot overwrite each other or duplicate notifications", async () => {
  const results = await Promise.all([assign(), assign()]); assert.deepEqual(results.map(r => r.status).sort(), [200, 409]); assert.equal(ctx.watiCalls.length, 1);
  assert.equal((await assign()).status, 409);
});
test("only the assignee can start, reach and complete, in sequence, without modifying financial records", async () => {
  await assign();
  assert.equal((await manager.call("PATCH", `/service/${task._id}/start`, {})).status, 403);
  assert.equal((await member.call("PATCH", `/service/${task._id}/complete`, {})).status, 409);
  for (const [operation, status, timestamp] of [["start", "on_the_way", "startedAt"], ["reach", "reached", "reachedAt"], ["complete", "completed", "completedAt"]]) {
    const result = await member.call("PATCH", `/service/${task._id}/${operation}`, { locationName: "Recorded place" });
    assert.equal(result.status, 200, result.json.message); assert.equal(result.json.data.status, status); assert.ok(result.json.data[timestamp]);
    assert.equal((await assign(manager, { expectedUpdatedAt: result.json.data.updatedAt })).status, 409);
    assert.equal((await member.call("PATCH", `/service/${task._id}/${operation}`, {})).status, 409);
  }
  assert.equal((await Task.findById(task._id).lean()).completeLocation, "Recorded place");
  assert.deepEqual((await Booking.collection.findOne({ _id: booking._id })).payment, booking.payment);
});
test("invalid IDs, unknown changes, local timestamps and injection-shaped filters are rejected", async () => {
  for (const query of ["sort=unknown", "status=unknown", "limit=0", "search[x]=abc", "page=-1", "company=abcdef"]) assert.equal((await manager.call("GET", `/service?${query}`)).status, 400, query);
  assert.equal((await manager.call("GET", "/service/short")).status, 400);
  assert.equal((await assign(manager, { scheduledAt: "2026-12-03T08:00" })).status, 400);
  assert.equal((await assign(manager, { scheduledAt: "2026-02-30T08:00:00+05:30" })).status, 400);
  assert.equal((await assign(manager, { dropCharge: 10 })).status, 400);
});
test("legacy tasks with missing or null update timestamps can still be assigned safely", async () => {
  for (const change of [{ $unset: { updatedAt: "" } }, { $set: { updatedAt: null } }]) {
    await Task.collection.updateOne({ _id: task._id }, { ...change, $set: { ...change.$set, assignedTo: null, status: "pending" } });
    const result = await manager.call("PATCH", `/service/${task._id}/assign`, { assignedTo: member.user._id });
    assert.equal(result.status, 200, result.json.message); assert.ok(result.json.data.updatedAt);
  }
});
test("cancelled, deleted and cross-business bookings disable changes without hiding historical tasks", async () => {
  for (const change of [{ status: "cancelled" }, { isDeleted: true }, { company: foreign.user._id }]) {
    await Booking.collection.updateOne({ _id: booking._id }, { $set: change });
    assert.equal((await detail()).json.data.allowedActions.assign, false); assert.equal((await assign()).status, 409);
    await Booking.collection.replaceOne({ _id: booking._id }, booking);
  }
});
test("task list and details never synchronize or repair data during GET", async () => {
  const before = await Task.collection.find({}).toArray();
  await Booking.collection.insertOne({ ...booking, _id: oid(), bookingCode: "UNSYNCED", pickupDropRequired: true, pickup: { location: "Airport" } });
  await manager.call("GET", "/service?scope=all"); await detail();
  await new Promise(resolve => setTimeout(resolve, 30)); assert.deepEqual(await Task.collection.find({}).toArray(), before);
});
test("new service bookings create compatible tasks in the booking transaction; abort leaves neither", async () => {
  const session = await ctx.mongoose.startSession();
  try {
    session.startTransaction();
    const created = await Booking.create([{ ...booking, _id: oid(), bookingCode: "NEW-TASK", pickupDropRequired: true, serviceType: "pickup_drop", pickup: { location: "Airport", charge: 250 }, drop: { location: "Hub", charge: 0 } }], { session });
    const tasks = await Task.find({ booking: created[0]._id }).session(session).lean();
    assert.equal(tasks.length, 1); assert.equal(tasks[0].pickupCharge, 250); assert.equal(tasks[0].scheduledAt.toISOString(), "2026-12-03T02:30:00.000Z"); assert.ok(tasks[0].createdAt);
    await session.abortTransaction(); assert.equal(await Task.countDocuments({ booking: created[0]._id }), 0); assert.equal(await Booking.countDocuments({ _id: created[0]._id }), 0);
  } finally { await session.endSession(); }
});
test("booking task creation never resets existing assignment or progress and unrelated saves do not backfill", async () => {
  await assign(); const before = await Task.collection.findOne({ _id: task._id });
  const doc = await Booking.findById(booking._id); doc.pickupDropRequired = true; doc.pickup = { location: "Airport", charge: 200 }; doc.vehicleName = "Current vehicle"; await doc.save();
  assert.deepEqual(await Task.collection.findOne({ _id: task._id }), before);
  const fresh = await Booking.findById(booking._id); fresh.remarks = "Unrelated note"; await fresh.save(); assert.equal(await Task.countDocuments({ booking: booking._id }), 1);
});
test("notification rejection does not undo assignment or claim delivery", async () => {
  const { default: axios } = await import("axios"), original = axios.post;
  axios.post = async () => ({ data: { result: false, info: "Private provider response" } });
  try { const result = await assign(); assert.equal(result.status, 200); assert.equal(result.json.notification.sent, false); assert.ok(!JSON.stringify(result.json).includes("Private provider response")); assert.equal((await Task.findById(task._id)).status, "assigned"); }
  finally { axios.post = original; }
});
test("financial and charge-changing handlers are not registered by the new module", async () => {
  for (const path of ["cancel", "drop-charge", "payment", "refund"]) assert.equal((await manager.call("PATCH", `/service/${task._id}/${path}`, {})).status, 404);
});
test("external mobile task updates invalidate other staff dashboards without exposing task contents", async () => {
  const realtime = await import("../src/realtime/changeFeed.js");
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(check) { for (let i = 0; i < 100; i++) { if (check()) return; await sleep(100); } throw new Error("Timed out waiting for task change stream."); }
  realtime.startRealtime(ctx.server);
  let socket;
  try {
    await until(() => realtime.isChangeStreamActive());
    socket = connectSocket(`http://127.0.0.1:${ctx.server.address().port}`, { transports: ["websocket"], reconnection: false, auth: { token: member.token } });
    await new Promise((resolve, reject) => { socket.once("realtime:ready", resolve); socket.once("connect_error", reject); setTimeout(() => reject(new Error("Task socket timeout")), 10000).unref(); });
    await sleep(1800); const events = []; socket.on("dashboard:changed", message => events.push(message));
    await Task.collection.updateOne({ _id: task._id }, { $set: { status: "assigned", assignedTo: member.user._id } });
    await until(() => events.some(event => event.topics.includes("serviceTasks")));
    const event = events.find(value => value.topics.includes("serviceTasks"));
    assert.ok(!JSON.stringify(event).includes("Historical Customer")); assert.ok(!JSON.stringify(event).includes(String(task._id)));
  } finally { socket?.close(); await realtime.stopRealtime(); }
});
