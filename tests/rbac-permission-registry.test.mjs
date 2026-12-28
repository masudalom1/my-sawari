import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PERMISSION_MODULES,
  PERMISSIONS,
  RBAC_PERMISSION_KEYS,
  permissionKey,
} from "../shared/rbacPermissionRegistry.mjs";
import { HR_PERMISSION_KEYS } from "../shared/hrPermissions.mjs";

const routeDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/routes",
);

test("central registry defines unique stable permission keys", () => {
  assert.deepEqual(RBAC_PERMISSION_KEYS, [
    "page.leads.view",
    "page.leads.viewAll",
    "page.leads.viewTeam",
    "page.leads.viewUnassigned",
    "page.leads.create",
    "page.leads.edit",
    "page.leads.assign",
    "page.leads.delete",
    "page.leads.export",
    "page.leads.sync",
    "page.dashboard.view",
    "page.dashboard.create",
    "page.dashboard.edit",
    "page.dashboard.deactivate",
    "page.dashboard.delete",
    "page.revenue.view",
    "page.vehicleRevenue.view",
    "page.bookings.view",
    "page.bookings.create",
    "page.bookings.edit",
    "page.bookings.cancel",
    "page.bookings.delete",
    "page.paymentsHistory.view",
    "page.paymentsHistory.export",
    "page.pendingToCollect.view",
    "page.pendingToCollect.collect",
    "page.verifyUpiCollections.view",
    "page.verifyUpiCollections.verify",
    "page.memberships.view",
    "page.memberships.create",
    "page.memberships.revoke",
    "page.memberships.export",
    "page.trackExpenses.view",
    "page.expense.view",
    "page.expense.create",
    "page.teamExpense.view",
    "page.teamExpense.approve",
    "page.teamExpense.reject",
    "page.teamExpense.transfer",
    "page.teamExpense.manageWallet",
    "page.appUsers.view",
    "page.vehicleManager.view",
    "page.vehicleReturns.view",
    "page.vehicleReturns.create",
    "page.vehicleHandovers.view",
    "page.vehicleHandovers.create",
    "page.vehicleHandovers.edit",
    "page.activeRentals.view",
    "page.activeRentals.edit",
    "page.activeRentals.collect",
    "page.extensionRequests.view",
    "page.extensionRequests.edit",
    "page.pickupDrop.view",
    "page.pickupDrop.edit",
    "page.settings.view",
    "page.settings.create",
    "page.settings.edit",
    "page.settings.manageAccess",
    "page.qrCodes.view",
    "page.qrCodes.create",
    "page.vehicleOwners.view",
    "page.vehicleOwners.create",
    "page.vehicleOwners.edit",
    "page.vehicleOwners.viewBank",
    "page.vehicleOwners.editBank",
    ...HR_PERMISSION_KEYS,
  ]);
  assert.equal(new Set(RBAC_PERMISSION_KEYS).size, RBAC_PERMISSION_KEYS.length);
  assert.deepEqual(
    RBAC_PERMISSION_KEYS,
    PERMISSION_MODULES.flatMap(({ key, actions }) =>
      actions.map((action) => permissionKey(key, action)),
    ),
  );

  for (const { key, actions } of PERMISSION_MODULES) {
    for (const action of actions) {
      assert.equal(PERMISSIONS[key][action], permissionKey(key, action));
    }
  }
  assert.equal(PERMISSIONS.bookings.cancel, "page.bookings.cancel");
  assert.equal(
    permissionKey("refundRequests", "view"),
    PERMISSIONS.paymentsHistory.view,
  );
  assert.equal(PERMISSIONS.refundRequests.view, PERMISSIONS.paymentsHistory.view);
  assert.ok(RBAC_PERMISSION_KEYS.includes(PERMISSIONS.refundRequests.view));
});

test("Vehicles Owner exposes five independently assignable backend permissions", async () => {
  const module = PERMISSION_MODULES.find(item => item.key === "vehicleOwners");
  assert.deepEqual(module.actions, ["view", "create", "edit", "viewBank", "editBank"]);
  assert.equal(module.href, "/administration/vehicles-owner"); assert.equal(module.navigation, true);
  const frontend = await import("../../dashboard-my-sawari/app/shared/rbacPermissionRegistry.mjs");
  assert.deepEqual(frontend.PERMISSIONS.vehicleOwners, PERMISSIONS.vehicleOwners);
  assert.deepEqual(frontend.RBAC_PERMISSION_KEYS, RBAC_PERMISSION_KEYS);
});

test("backend route guards reference only keys from the central registry", async () => {
  const routeFiles = (await readdir(routeDirectory))
    .filter((name) => name.endsWith(".js"));
  const knownKeys = new Set(RBAC_PERMISSION_KEYS);
  let guardedOperations = 0;

  for (const filename of routeFiles) {
    const source = await readFile(path.join(routeDirectory, filename), "utf8");
    const permissionRefs = [
      ...source.matchAll(/\b(?:PERMISSIONS|P)\.([A-Za-z0-9]+)\.([A-Za-z0-9]+)/g),
    ];
    if (/\bP\.[A-Za-z0-9]+\./.test(source)) assert.match(source, /PERMISSIONS\s+as\s+P\b/);
    const guardCalls = [...source.matchAll(/requirePermission\(/g)].length;
    guardedOperations += permissionRefs.length;
    for (const [, moduleKey, action] of permissionRefs) {
      assert.ok(
        knownKeys.has(permissionKey(moduleKey, action)),
        `${filename} references unregistered permission ${moduleKey}.${action}`,
      );
    }
    assert.doesNotMatch(
      source,
      /requirePermission\(\s*["'`]page\./,
      `${filename} should not hardcode a permission key`,
    );
    assert.ok(
      permissionRefs.length + [...source.matchAll(/requirePermission\(HR_PERMISSION_KEYS\)/g)].length >= guardCalls,
      `${filename} has permission guards that do not reference the central registry`,
    );
  }

  assert.ok(guardedOperations > 0);
});

test("Coming Soon modules have no route or configurable permissions", () => {
  const comingSoon = PERMISSION_MODULES.filter(
    ({ status }) => status === "coming-soon",
  );
  assert.deepEqual(
    comingSoon.map(({ key }) => key),
    ["customers", "maintenance", "invoices", "notifications"],
  );
  assert.ok(
    comingSoon.every(({ href, actions }) => href === null && actions.length === 0),
  );
});

test("App Users exposes only a grantable view permission without adding navigation", () => {
  const appUsers = PERMISSION_MODULES.find(({ key }) => key === "appUsers");
  assert.deepEqual(
    {
      label: appUsers.label,
      href: appUsers.href,
      navigation: appUsers.navigation,
      actions: appUsers.actions,
      permission: PERMISSIONS.appUsers.view,
    },
    {
      label: "App Users",
      href: "/app-users",
      navigation: true,
      actions: ["view"],
      permission: "page.appUsers.view",
    },
  );
});

test("vehicle Deactivate is a registered, separately assignable action", () => {
  const dashboard = PERMISSION_MODULES.find(({ key }) => key === "dashboard");
  assert.deepEqual(dashboard.actions, ["view", "create", "edit", "deactivate", "delete"]);
  assert.equal(PERMISSIONS.dashboard.deactivate, "page.dashboard.deactivate");
  assert.notEqual(PERMISSIONS.dashboard.deactivate, PERMISSIONS.dashboard.edit);
});

test("Fleet Manager exposes only its independently grantable view permission", () => {
  const fleetManager = PERMISSION_MODULES.find(({ key }) => key === "vehicleManager");
  assert.deepEqual(
    {
      label: fleetManager.label,
      href: fleetManager.href,
      navigation: fleetManager.navigation,
      actions: fleetManager.actions,
      permission: PERMISSIONS.vehicleManager.view,
    },
    {
      label: "Fleet Manager",
      href: "/vehicles",
      navigation: true,
      actions: ["view"],
      permission: "page.vehicleManager.view",
    },
  );
});

test("Expense is a separate Expenses module with its own view permission", () => {
  const expense = PERMISSION_MODULES.find(({ key }) => key === "expense");
  assert.deepEqual(
    { label: expense.label, href: expense.href, group: expense.group, navigation: expense.navigation, actions: expense.actions, permission: PERMISSIONS.expense.view },
    { label: "Expense", href: "/expense", group: "Expenses", navigation: true, actions: ["view", "create"], permission: "page.expense.view" },
  );
  // Monitoring stays where it was; the employee page does not reuse its grant.
  const tracking = PERMISSION_MODULES.find(({ key }) => key === "trackExpenses");
  assert.equal(tracking.group, "Payments");
  assert.notEqual(PERMISSIONS.expense.view, PERMISSIONS.trackExpenses.view);
});
