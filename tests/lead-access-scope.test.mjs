import { test } from "node:test";
import assert from "node:assert/strict";
import { io as connectSocket } from "socket.io-client";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { PERMISSIONS, RBAC_ASSIGNABLE_ROLES } from "../src/config/rbacPermissions.js";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { const value = await check(); if (value) return value; await sleep(40); } assert.fail(message); }
const P = PERMISSIONS.leads, root = "/leads/manage", businessName = "Scope Fleet";

test("an Admin's Lead Management permissions decide who sees which leads", async t => {
  const ctx = await startTestApp(), sockets = [], db = ctx.mongoose.connection.db;
  const realtime = await import("../src/realtime/changeFeed.js");
  const { default: Lead } = await import("../src/models/vercelLead.model.js"), { default: User } = await import("../src/models/user.model.js");
  realtime.startRealtime(ctx.server);
  t.after(async () => { sockets.forEach(socket => socket.close()); await realtime.stopRealtime(); await ctx.stop(); });
  const admin = await createUserAndLogin(ctx.base, { businessName }), foreign = await createUserAndLogin(ctx.base, { businessName: "Foreign Fleet" });
  const people = {};
  for (const [name, role] of Object.entries({ manager: "SALES_MANAGER", sales: "SALES_EXECUTIVE", colleague: "SALES_EXECUTIVE", support: "CUSTOMER_SUPPORT", branch: "BRANCH_MANAGER" })) people[name] = await createUserAndLogin(ctx.base, { businessName, role });
  const api = client(ctx.base, admin.token), as = Object.fromEntries(Object.entries(people).map(([name, user]) => [name, client(ctx.base, user.token)]));
  await until(() => realtime.isChangeStreamActive(), "change stream"); await sleep(300);
  const grant = async (role, actions) => { const { status, json } = await api("PUT", `/auth/roles/${role}/permissions`, { permissions: Object.fromEntries(Object.entries(actions).map(([action, on]) => [P[action], on])) }); assert.equal(status, 200, JSON.stringify(json)); };
  const add = async (leadOwner, extra = {}) => String((await Lead.create({ company: admin.user.id, createdBy: admin.user.id, updatedBy: admin.user.id, customerName: "Scope Customer", mobileNumber: `+9198${String(70000000 + (add.n = (add.n || 0) + 1))}`,
    source: "Manual", leadDate: new Date(), leadOwner: leadOwner || null, ...extra }))._id);
  const mine = await add(people.sales.user.id, { missedCall: true }), theirs = await add(people.colleague.user.id, { status: "Booking confirmed" });
  const free = await add(null, { nextFollowupDate: new Date(Date.now() - 3 * 86400000) });
  await Lead.create({ company: foreign.user.id, createdBy: foreign.user.id, updatedBy: foreign.user.id, mobileNumber: "+919111111111", source: "Manual", leadDate: new Date() });
  const list = async (who, query = "") => { const { status, json } = await who("GET", `${root}?limit=100${query}`); assert.equal(status, 200, JSON.stringify(json)); assert.equal(json.pagination.total, json.data.length); return json.data.map(lead => lead._id).sort(); };
  const stats = async who => { const { status, json } = await who("GET", `${root}/stats`); assert.equal(status, 200); return json.data; };
  const all = [mine, theirs, free].sort();

  await t.test("without View nothing is readable, whatever else is granted", async () => {
    await grant("SALES_MANAGER", { view: false, viewAll: true, create: true, edit: true, delete: true, export: true, sync: true });
    for (const [method, path, body] of [["GET", root], ["GET", `${root}/stats`], ["GET", `${root}/${mine}`], ["GET", `${root}/export`], ["GET", `${root}/notifications`], ["PUT", `${root}/${mine}`, { version: 0, status: "Contacted" }],
      ["DELETE", `${root}/${mine}`, { version: 0 }], ["GET", "/leads/integrations/status"], ["POST", "/leads/integrations/sync/new", {}]]) assert.equal((await as.manager(method, path, body)).status, 403, `${method} ${path}`);
  });

  await t.test("every role that can be assigned sees real leads as soon as View is granted", async () => {
    for (const role of RBAC_ASSIGNABLE_ROLES) {
      await User.updateOne({ _id: people.support.user.id }, { $set: { role } }); await sleep(250); // seen by the change stream
      await grant(role, { view: true });
      const expected = role === "SALES_EXECUTIVE" ? [] : all;
      await until(async () => { const { status, json } = await as.support("GET", `${root}?limit=100`); return status === 200 && json.pagination.total === expected.length; }, `${role} sees ${expected.length} leads`);
      assert.deepEqual(await list(as.support), expected, role);
    }
    await User.updateOne({ _id: people.support.user.id }, { $set: { role: "CUSTOMER_SUPPORT" } }); await sleep(300);
  });

  await t.test("Manager: list, counts, search, filters, tabs and details match the Admin's", async () => {
    assert.deepEqual(await list(as.manager), all); assert.deepEqual(await list(api), all);
    const counts = await stats(as.manager); assert.deepEqual(counts, await stats(api));
    assert.deepEqual([counts.totalLeads, counts.todaysLeads, counts.bookingConfirmed, counts.pendingFollowUps, counts.overdueFollowUps, counts.missedCalls], [3, 3, 1, 1, 1, 1]);
    for (const [query, ids] of [["&view=unassigned", [free]], ["&view=overdue", [free]], ["&view=missed", [mine]], ["&view=booked", [theirs]], ["&q=Scope", all], [`&leadOwner=${people.sales.user.id}`, [mine]]]) assert.deepEqual(await list(as.manager, query), ids, query);
    assert.equal((await as.manager("GET", `${root}?limit=2&page=2`)).json.data.length, 1);
    assert.equal((await as.manager("GET", `${root}/${free}`)).status, 200);
  });

  await t.test("Sales Executive: assigned leads only, on every endpoint and in every count", async () => {
    await grant("SALES_EXECUTIVE", { view: true, create: true, edit: true });
    assert.deepEqual(await list(as.sales), [mine]);
    const counts = await stats(as.sales); assert.deepEqual([counts.totalLeads, counts.missedCalls, counts.bookingConfirmed, counts.overdueFollowUps], [1, 1, 0, 0]);
    for (const query of ["&view=unassigned", "&leadOwner=unassigned", `&leadOwner=${people.colleague.user.id}`]) assert.deepEqual(await list(as.sales, query), [], query);
    for (const id of [theirs, free]) {
      assert.equal((await as.sales("GET", `${root}/${id}`)).status, 404);
      assert.equal((await as.sales("PUT", `${root}/${id}`, { version: 0, status: "Contacted" })).status, 404);
      assert.equal((await as.sales("POST", `${root}/${id}/contacted`, { version: 0 })).status, 404);
      assert.equal((await as.sales("POST", `${root}/notifications/read`, { lead: id })).status, 404);
    }
    assert.equal((await as.sales("PUT", `${root}/${mine}`, { version: 0, leadOwner: people.colleague.user.id })).status, 403, "Assign is separate");
    assert.equal((await as.sales("PUT", `${root}/${mine}`, { version: 0, leadOwner: people.sales.user.id, status: "Contacted" })).status, 200);
  });

  await t.test("View unassigned adds free leads, which can be taken but not given away", async () => {
    await grant("SALES_EXECUTIVE", { viewUnassigned: true });
    assert.deepEqual(await list(as.sales), [mine, free].sort()); assert.equal((await stats(as.sales)).totalLeads, 2);
    assert.equal((await as.sales("PUT", `${root}/${free}`, { version: 0, leadOwner: people.colleague.user.id })).status, 403);
    assert.equal((await as.sales("PUT", `${root}/${free}`, { version: 0, leadOwner: people.sales.user.id })).status, 200);
    assert.equal((await as.colleague("GET", `${root}/${free}`)).status, 404, "taken");
    assert.equal((await as.sales("PUT", `${root}/${free}`, { version: 1, leadOwner: null })).status, 403);
    assert.equal((await api("PUT", `${root}/${free}`, { version: 1, leadOwner: null })).status, 200);
    await grant("SALES_EXECUTIVE", { viewUnassigned: false }); assert.deepEqual(await list(as.sales), [mine]);
  });

  await t.test("View team follows Reporting manager, also through another manager, within the business", async () => {
    const id = () => new ctx.mongoose.Types.ObjectId(), oid = value => new ctx.mongoose.Types.ObjectId(value), [boss, middle] = [id(), id()];
    await db.collection("employees").insertMany([{ _id: boss, employeeCode: "B1", userId: oid(people.branch.user.id), reportingManager: null }, { _id: middle, employeeCode: "B2", userId: null, reportingManager: boss },
      { _id: id(), employeeCode: "B3", userId: oid(people.sales.user.id), reportingManager: middle }, { _id: id(), employeeCode: "B4", userId: oid(foreign.user.id), reportingManager: boss }]);
    await grant("BRANCH_MANAGER", { view: true, viewAll: false, viewTeam: true });
    assert.deepEqual(await list(as.branch), [mine]); assert.equal((await stats(as.branch)).totalLeads, 1); assert.equal((await as.branch("GET", `${root}/${theirs}`)).status, 404);
    await grant("BRANCH_MANAGER", { viewUnassigned: true }); assert.deepEqual(await list(as.branch), [mine, free].sort());
  });

  await t.test("one user can get more or less than their role", async () => {
    const override = overrides => api("PUT", `/auth/employees/${people.colleague.user.id}/permissions`, { overrides });
    assert.equal((await override({ [P.viewAll]: "allow" })).status, 200);
    assert.deepEqual(await list(as.colleague), all); assert.deepEqual(await list(as.sales), [mine], "others in the role are unchanged");
    assert.equal((await override({ [P.view]: "deny" })).status, 200); assert.equal((await as.colleague("GET", root)).status, 403);
    assert.equal((await override({ [P.view]: "inherit", [P.viewAll]: "inherit" })).status, 200); assert.deepEqual(await list(as.colleague), [theirs]);
  });

  await t.test("Create, Edit, Assign, Delete, Export and Sync are independent", async () => {
    const body = { phoneNumber: "9876501234", source: "Manual" };
    await grant("CUSTOMER_SUPPORT", { view: true, viewAll: true, create: false, edit: false, assign: false, delete: false, export: false, sync: false });
    assert.equal((await as.support("POST", root, body)).status, 403); assert.equal((await as.support("PUT", `${root}/${theirs}`, { version: 0, status: "Contacted" })).status, 403);
    assert.equal((await as.support("DELETE", `${root}/${theirs}`, { version: 0 })).status, 403); assert.equal((await as.support("GET", `${root}/export`)).status, 403);
    await grant("CUSTOMER_SUPPORT", { create: true, edit: true, sync: true, export: true });
    const created = await as.support("POST", root, { ...body, customerName: "=HYPERLINK(1)" }); assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal((await as.support("PUT", `${root}/${created.json.data.id}`, { version: 0, leadOwner: people.sales.user.id })).status, 403);
    await grant("CUSTOMER_SUPPORT", { assign: true });
    assert.equal((await as.support("PUT", `${root}/${created.json.data.id}`, { version: 0, leadOwner: people.sales.user.id })).status, 200);
    assert.equal((await as.support("GET", "/leads/integrations/status")).status, 200);
    const file = async user => { const response = await fetch(`${ctx.base}${root}/export?sort=created`, { headers: { Authorization: `Bearer ${user.token}` } }); assert.equal(response.status, 200); assert.match(response.headers.get("content-type"), /text\/csv/); return (await response.text()).trim().split("\r\n"); };
    const rows = await file(people.support); assert.equal(rows.length, 5); assert.ok(rows.some(row => row.includes("'=HYPERLINK(1)"))); assert.ok(rows.some(row => row.includes("+919876501234")));
    await grant("SALES_EXECUTIVE", { export: true }); assert.equal((await file(people.sales)).length, 3, "an export holds the user's own scope");
    await grant("SALES_EXECUTIVE", { delete: true }); assert.equal((await as.sales("DELETE", `${root}/${theirs}`, { version: 0 })).status, 404);
    assert.equal((await as.sales("DELETE", `${root}/${created.json.data.id}`, { version: 0 })).status, 409, "stale version");
    assert.equal((await as.sales("DELETE", `${root}/${created.json.data.id}`, { version: 1 })).status, 200);
    assert.deepEqual(await list(api), all); assert.equal((await Lead.findById(created.json.data.id).lean()).isDeleted, true, "kept in the database");
  });

  await t.test("live leads reach exactly the users whose scope covers them; revoking View stops everything at once", async () => {
    const listen = async user => { const socket = connectSocket(`http://127.0.0.1:${ctx.server.address().port}`, { transports: ["websocket"], auth: { token: user.token }, reconnection: false }), seen = { leads: [], topics: [] }; sockets.push(socket);
      for (const event of ["NEW_LEAD_RECEIVED", "LEAD_CREATED"]) socket.on(event, payload => seen.leads.push(payload.lead._id)); socket.on("dashboard:changed", payload => seen.topics.push(...payload.topics));
      await new Promise((resolve, reject) => { socket.once("realtime:ready", resolve); socket.once("connect_error", reject); }); return seen; };
    await sleep(400);
    const seen = Object.fromEntries(await Promise.all(["manager", "sales", "colleague", "support", "branch"].map(async name => [name, await listen(people[name])])));
    const forSales = await add(people.sales.user.id), nobody = await add(null);
    await until(() => seen.manager.leads.length === 2 && seen.support.leads.length === 2 && seen.branch.leads.length === 2 && seen.sales.leads.length === 1, "live leads"); await sleep(300);
    assert.deepEqual(seen.sales.leads, [forSales]); assert.deepEqual(seen.colleague.leads, []); assert.deepEqual([...seen.manager.leads].sort(), [forSales, nobody].sort());
    seen.manager.topics.length = seen.support.topics.length = 0;
    await grant("SALES_MANAGER", { view: false });
    for (const path of [root, `${root}/stats`, `${root}/${mine}`, `${root}/notifications`]) assert.equal((await as.manager("GET", path)).status, 403, `same session, ${path}`);
    await until(() => seen.manager.topics.includes("permissions"), "the open dashboard is told that access changed");
    await sleep(500); assert.ok(!seen.support.topics.includes("permissions"), "other roles are left alone"); const before = seen.manager.leads.length; await add(null); await sleep(800); assert.equal(seen.manager.leads.length, before, "no live data after revocation");
    await grant("SALES_MANAGER", { view: true }); assert.equal((await list(as.manager)).length, 6);
    assert.deepEqual(await list(api), await list(as.manager), "Super Admin access is unchanged");
  });
});
