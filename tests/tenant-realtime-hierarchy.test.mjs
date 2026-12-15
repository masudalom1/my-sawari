import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { io as connectSocket } from "socket.io-client";
import { startTestApp, createUserAndLogin } from "./helpers/harness.mjs";

let ctx;
let realtime;
let socketUrl;
let User;
let Vehicle;
const sockets = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (check, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await sleep(50);
  }
  return false;
};

function openSocket(token) {
  const s = connectSocket(socketUrl, {
    transports: ["websocket"],
    reconnection: false,
    auth: { token },
  });
  sockets.push(s);
  return new Promise((resolve, reject) => {
    s.once("realtime:ready", (ready) => resolve({ s, ready }));
    s.once("connect_error", reject);
  });
}

const nextChange = (s, topic, ms = 10000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${topic} event`)), ms);
    const onChange = (payload) => {
      if (!payload.topics.includes(topic)) return;
      clearTimeout(timer);
      s.off("dashboard:changed", onChange);
      resolve(payload);
    };
    s.on("dashboard:changed", onChange);
  });

before(async () => {
  ctx = await startTestApp();
  realtime = await import("../src/realtime/changeFeed.js");
  realtime.startRealtime(ctx.server);
  assert.ok(await waitFor(() => realtime.isChangeStreamActive()), "change stream did not start");
  ({ default: User } = await import("../src/models/user.model.js"));
  ({ default: Vehicle } = await import("../src/models/vehicle.model.js"));
  socketUrl = `http://127.0.0.1:${ctx.server.address().port}`;
});

after(async () => {
  for (const s of sockets) s.close();
  await realtime?.stopRealtime();
  await ctx?.stop();
});

test("multi-hop staff creator chains share their root tenant room while staying isolated from other tenants", async () => {
  const owner = await createUserAndLogin(ctx.base, { role: "SUPER_ADMIN", businessName: "Shared OpsCo" });
  const manager = await createUserAndLogin(ctx.base, { role: "ADMIN", businessName: "Shared OpsCo" });
  const staff = await createUserAndLogin(ctx.base, { role: "OPERATIONS", businessName: "Shared OpsCo" });
  const outsider = await createUserAndLogin(ctx.base, { role: "ADMIN", businessName: "Shared OpsCo" });

  await User.updateOne({ _id: manager.user.id }, { $set: { createdBy: owner.user.id } });
  await User.updateOne({ _id: staff.user.id }, { $set: { createdBy: manager.user.id } });

  const { clearTenantResolutionCache } = await import("../src/realtime/tenantResolution.js");
  clearTenantResolutionCache();

  const [ownerConn, managerConn, staffConn, outsiderConn] = await Promise.all([
    openSocket(owner.token),
    openSocket(manager.token),
    openSocket(staff.token),
    openSocket(outsider.token),
  ]);

  assert.equal(ownerConn.ready.companyId, owner.user.id);
  assert.equal(managerConn.ready.companyId, owner.user.id);
  assert.equal(staffConn.ready.companyId, owner.user.id);
  assert.equal(outsiderConn.ready.companyId, outsider.user.id);

  const ownerEvent = nextChange(ownerConn.s, "vehicles");
  const managerEvent = nextChange(managerConn.s, "vehicles");
  const staffEvent = nextChange(staffConn.s, "vehicles");
  const outsiderEvents = [];
  outsiderConn.s.on("dashboard:changed", (p) => outsiderEvents.push(p));

  await Vehicle.collection.insertOne({
    company: new Vehicle.db.base.Types.ObjectId(staff.user.id),
    vehicleName: "Multi-hop Swift",
    isDeleted: false,
  });

  const [e1, e2, e3] = await Promise.all([ownerEvent, managerEvent, staffEvent]);
  assert.equal(e1.companyId, owner.user.id);
  assert.equal(e2.companyId, owner.user.id);
  assert.equal(e3.companyId, owner.user.id);

  await sleep(400);
  assert.equal(outsiderEvents.length, 0, "unrelated root tenant must remain isolated");
});
