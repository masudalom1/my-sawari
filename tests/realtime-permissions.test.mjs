import { test } from "node:test";
import assert from "node:assert/strict";
import {
  topicsFor,
  topicsForWriteRequest,
} from "../src/realtime/changeFeed.js";

test("Fleet lead invalidations cover webhook and management writes without refreshing booking data", () => {
  for (const path of ["/api/v1/leads/manage", "/api/v1/leads/manage/fixture/followups", "/api/v1/leads/integrations/webhooks/wati?token=fixture"]) {
    assert.deepEqual(topicsForWriteRequest(path), ["leads"]);
  }
  assert.deepEqual(topicsFor({ ns: { coll: "vercelLeads" }, operationType: "insert" }), ["leads"]);
  assert.ok(topicsForWriteRequest("/api/v1/leads/create").includes("bookings"), "legacy booking notifications keep their contract");
});

test("permission writes are signaled in request-tracking fallback mode", () => {
  assert.deepEqual(
    topicsForWriteRequest("/api/v1/auth/roles/BOOKING_EXECUTIVE/permissions"),
    ["users", "permissions"],
  );
  assert.deepEqual(
    topicsForWriteRequest("/api/v1/auth/employees/123/permissions"),
    ["users", "permissions"],
  );
  assert.deepEqual(
    topicsForWriteRequest("/api/v1/auth/login"),
    ["users"],
  );
  assert.equal(
    topicsForWriteRequest("/api/v1/dashboard/maintenance").includes("permissions"),
    false,
    "unrelated data writes do not trigger access-profile refreshes",
  );
});

test("VehicleOwner writes invalidate only their own data topic", () => {
  assert.deepEqual(topicsForWriteRequest("/api/v1/vehicle-owners"), ["vehicleOwners"]);
  assert.deepEqual(topicsForWriteRequest("/api/v1/vehicle-owners/123"), ["vehicleOwners"]);
  assert.deepEqual(topicsFor({ ns: { coll: "vehicleowners" }, operationType: "update" }), ["vehicleOwners"]);
});

test("role policy changes publish permission-profile invalidations", () => {
  for (const operationType of ["insert", "update", "replace", "delete"]) {
    assert.deepEqual(
      topicsFor({ ns: { coll: "rolepermissions" }, operationType }),
      ["permissions"],
    );
  }
});

test("user access changes publish permission invalidations without exposing update data", () => {
  assert.deepEqual(
    topicsFor({
      ns: { coll: "users" },
      operationType: "update",
      updateDescription: {
        updatedFields: ["permissionOverrides.page.revenue.view", "role"],
      },
    }),
    ["users", "permissions", "staff", "memberships"],
  );
  assert.deepEqual(
    topicsFor({
      ns: { coll: "users" },
      operationType: "update",
      updateDescription: { updatedFields: ["lastLoginAt"] },
    }),
    ["users"],
  );
  assert.deepEqual(
    topicsFor({
      ns: { coll: "users" },
      operationType: "update",
      updateDescription: { removedFields: ["businessName"] },
    }),
    ["users", "permissions"],
  );
});

test("membership and related profile changes invalidate membership reads without record contents", () => {
  for (const coll of ["memberships", "customers"]) {
    for (const operationType of ["insert", "update", "replace", "delete"]) {
      assert.deepEqual(topicsFor({ ns: { coll }, operationType }), ["memberships"]);
    }
  }
  assert.deepEqual(topicsFor({ ns: { coll: "users" }, operationType: "update",
    updateDescription: { updatedFields: { fullName: "private name" } } }), ["users", "staff", "memberships"]);
  assert.deepEqual(topicsFor({ ns: { coll: "users" }, operationType: "delete" }), ["users", "permissions", "staff", "memberships"]);
});

test("only directory changes retire report creator names; login and policy writes keep booking snapshots", () => {
  for (const path of ["/api/v1/auth/login", "/api/v1/auth/logout", "/api/v1/auth/reset-password",
    "/api/v1/auth/roles/ADMIN/permissions", "/api/v1/auth/employees/123/permissions"]) {
    assert.equal(topicsForWriteRequest(path).includes("staff"), false, path);
  }
  for (const path of ["/api/v1/auth/register", "/api/v1/auth/employees", "/api/v1/auth/employees/123",
    "/api/v1/auth/employees/123/role", "/api/v1/auth/employees/123/status"]) {
    assert.equal(topicsForWriteRequest(path).includes("staff"), true, path);
  }
});
