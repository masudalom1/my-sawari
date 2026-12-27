import { test } from "node:test";
import assert from "node:assert/strict";
import { authorizedTopics } from "../src/realtime/topicAccess.js";
import { PERMISSIONS as P, RBAC_PERMISSION_KEYS } from "../shared/rbacPermissionRegistry.mjs";

test("socket topics follow allowed read dependencies without inferring view access from actions", () => {
  assert.deepEqual([...authorizedTopics({})], []);
  assert.deepEqual([...authorizedTopics({ [P.bookings.cancel]: true })], []);
  assert.deepEqual([...authorizedTopics({ [P.leads.view]: true })], ["leads"]);
  assert.equal(authorizedTopics({ [P.bookings.view]: true }).has("leads"), false);
  const member = authorizedTopics({ [P.memberships.view]: true });
  assert.ok(member.has("memberships") && member.has("staff"));
  assert.equal(member.has("payments"), false); assert.equal(member.has("vehicles"), false);
  const revenue = authorizedTopics({ [P.revenue.view]: true });
  for (const topic of ["payments", "vehicles", "bookings", "refunds"]) assert.ok(revenue.has(topic));
  const fleet = authorizedTopics({ [P.vehicleManager.view]: true });
  assert.ok(fleet.has("vehicles")); assert.equal(fleet.has("payments"), false);
  const all = authorizedTopics(Object.fromEntries(RBAC_PERMISSION_KEYS.map(key => [key, true])));
  for (const topic of ["bookings", "handovers", "vehicles", "maintenances", "payments", "returns", "memberships", "extensions", "serviceTasks", "expenses", "staff", "refunds", "qrTemplates", "qrCodes"]) assert.ok(all.has(topic), topic);
  assert.equal(all.has("users"), false); assert.equal(all.has("permissions"), false);
});
