import { HR_MODULE_DEFINITIONS, HR_ACTION_DEFINITIONS } from "./hrPermissions.mjs";
import { USER_ROLES } from "./userRoles.mjs";

export const PERMISSION_MODULES = Object.freeze([
  {
    key: "leads",
    label: "Lead Management",
    href: "/lead-management",
    group: "Fleet Dashboard",
    navigation: true,
    // viewAll, viewTeam and viewUnassigned widen View; without them a user
    // sees only the leads assigned to them.
    actions: ["view", "viewAll", "viewTeam", "viewUnassigned", "create", "edit", "assign", "delete", "export", "sync"],
  },
  {
    key: "dashboard",
    label: "Fleet Dashboard",
    href: "/",
    group: "Overview",
    navigation: true,
    // Also guards vehicle records: Add Vehicle (create), Fleet Manager
    // Edit (edit) and Fleet Manager Deactivate / Reactivate (deactivate).
    actions: ["view", "create", "edit", "deactivate", "delete"],
  },
  {
    key: "revenue",
    label: "Revenue",
    href: "/revenue",
    group: "Revenue",
    navigation: true,
    actions: ["view"],
  },
  {
    key: "vehicleRevenue",
    label: "Vehicle Revenue",
    href: "/features/revenue/vehicles",
    group: "Revenue",
    navigation: false,
    actions: ["view"],
  },
  {
    key: "bookings",
    label: "All Bookings",
    href: "/AllBookings",
    group: "Bookings",
    navigation: true,
    actions: ["view", "create", "edit", "cancel", "delete"],
  },
  {
    key: "paymentsHistory",
    label: "Payments History",
    href: "/paymentshistory",
    group: "Payments",
    navigation: true,
    actions: ["view", "export"],
  },
  {
    key: "pendingToCollect",
    label: "Cash Collections",
    href: "/pending-to-collect",
    group: "Payments",
    navigation: true,
    actions: ["view", "collect"],
  },
  {
    key: "verifyUpiCollections",
    label: "UPI Collections",
    href: "/verify-upi-collections",
    group: "Payments",
    navigation: true,
    actions: ["view", "verify"],
  },
  {
    key: "memberships",
    label: "Memberships",
    href: "/memberships",
    group: "Payments",
    navigation: true,
    // Sell (create) and revoke memberships, and export the filtered list.
    actions: ["view", "create", "revoke", "export"],
  },
  {
    key: "trackExpenses",
    label: "Track Expenses",
    href: "/track-expenses",
    group: "Payments",
    navigation: true,
    actions: ["view"],
  },
  {
    // The signed-in employee's own payment requests, wallet and collected
    // cash. Separate from Track Expenses (monitoring) and finance approvals.
    key: "expense",
    label: "Expense",
    href: "/expense",
    group: "Expenses",
    navigation: true,
    // Create = send a payment request / record a wallet or cash expense,
    // and add a missing category while doing so.
    actions: ["view", "create"],
  },
  {
    key: "teamExpense",
    label: "Team Expense",
    href: "/team-expense",
    group: "Expenses",
    navigation: true,
    actions: ["view", "approve", "reject", "transfer", "manageWallet"],
  },
  {
    key: "customers",
    label: "Customers",
    href: null,
    group: "Fleet operations",
    navigation: true,
    actions: [],
    status: "coming-soon",
  },
  {
    key: "appUsers",
    label: "App Users",
    href: "/app-users",
    group: "Fleet operations",
    navigation: true,
    actions: ["view"],
  },
  {
    key: "vehicleManager",
    label: "Fleet Manager",
    href: "/vehicles",
    group: "Fleet Operations",
    navigation: true,
    actions: ["view"],
  },
  {
    key: "maintenance",
    label: "Maintenance & Service",
    href: null,
    group: "Fleet operations",
    navigation: true,
    actions: [],
    status: "coming-soon",
  },
  {
    key: "vehicleReturns",
    label: "Vehicle Returns",
    href: "/vehicle-returns",
    group: "Fleet Operations",
    navigation: true,
    actions: ["view", "create"],
  },
  {
    key: "vehicleHandovers",
    label: "Vehicle Handovers",
    href: "/vehicle-handovers",
    group: "Fleet Operations",
    navigation: true,
    actions: ["view", "create", "edit"],
  },
  {
    key: "activeRentals",
    label: "Active Rentals",
    href: "/active-rentals",
    group: "Fleet Operations",
    navigation: true,
    actions: ["view", "edit", "collect"],
  },
  {
    key: "extensionRequests",
    label: "Extension Requests",
    href: "/extension-requests",
    group: "Fleet Operations",
    navigation: true,
    actions: ["view", "edit"],
  },
  {
    key: "pickupDrop",
    label: "Pickup & Drop",
    href: "/pickup-drop",
    group: "Fleet Operations",
    navigation: true,
    actions: ["view", "edit"],
  },
  {
    key: "invoices",
    label: "Invoices",
    href: null,
    group: "Operations",
    navigation: true,
    actions: [],
    status: "coming-soon",
  },
  {
    key: "notifications",
    label: "Notifications",
    href: null,
    group: "Operations",
    navigation: true,
    actions: [],
    status: "coming-soon",
  },
  {
    key: "settings",
    label: "Settings",
    href: "/settings",
    group: "Administration",
    navigation: true,
    actions: ["view", "create", "edit", "manageAccess"],
    actionAvailability: { manageAccess: "preview" },
    sections: [
      { key: "users", label: "User Management" },
      { key: "roles", label: "Roles & Permissions" },
      { key: "overview", label: "Access Overview" },
      { key: "lead-integrations", label: "Lead Integrations" },
    ],
  },
  {
    key: "qrCodes",
    label: "QR Codes",
    href: "/admin/qr-codes",
    group: "Administration",
    navigation: true,
    actions: ["view", "create"],
  },
  {
    key: "vehicleOwners",
    label: "Vehicles Owner",
    href: "/administration/vehicles-owner",
    group: "Administration",
    navigation: true,
    actions: ["view", "create", "edit", "viewBank", "editBank"],
  },
  ...HR_MODULE_DEFINITIONS,
]);

export const PERMISSION_ACTIONS = Object.freeze({
  ...HR_ACTION_DEFINITIONS,
  view: { key: "view", label: "View", description: "Page and sidebar visibility" },
  viewAll: { key: "viewAll", label: "View all", description: "See every lead of the business, not only assigned leads", scope: true },
  viewTeam: { key: "viewTeam", label: "View team", description: "See leads assigned to people who report to this user (Reporting manager in Employees)", scope: true },
  viewUnassigned: { key: "viewUnassigned", label: "View unassigned", description: "See leads that have no owner yet", scope: true },
  assign: { key: "assign", label: "Assign", description: "Give a lead to any Sales Executive or remove its owner. Needs Edit" },
  sync: { key: "sync", label: "Sync", description: "Fetch and import leads from connected providers. Needs Create" },
  create: { key: "create", label: "Create", description: "Create records or users" },
  edit: { key: "edit", label: "Edit", description: "Edit existing records" },
  viewBank: { key: "viewBank", label: "View bank details", description: "View authorized payment account information" },
  editBank: { key: "editBank", label: "Edit bank details", description: "Change vehicle owner payment account information" },
  deactivate: {
    key: "deactivate",
    label: "Deactivate",
    description: "Deactivate a vehicle from a date, or reactivate it",
  },
  cancel: {
    key: "cancel",
    label: "Cancel booking",
    description: "Cancel a booking before handover",
  },
  delete: { key: "delete", label: "Delete", description: "Delete records" },
  export: { key: "export", label: "Export", description: "Download records as a file" },
  collect: { key: "collect", label: "Collect", description: "Record a cash collection" },
  verify: { key: "verify", label: "Verify", description: "Verify a UPI payment" },
  revoke: {
    key: "revoke",
    label: "Revoke",
    description: "End an active membership early",
  },
  approve: { key: "approve", label: "Approve expenses", description: "Approve full or partial team expense amounts" },
  reject: { key: "reject", label: "Reject expenses", description: "Reject team expense requests" },
  transfer: { key: "transfer", label: "Record transfers", description: "View payout details and record completed expense transfers" },
  manageWallet: { key: "manageWallet", label: "Manage staff wallets", description: "Record money added to or taken back from staff wallets" },
  manageAccess: {
    key: "manageAccess",
    label: "Manage access",
    description: "Configure access in the frontend preview",
  },
});

export function permissionKey(moduleKey, action) {
  if (moduleKey === "refundRequests" && action === "view") {
    return "page.paymentsHistory.view";
  }
  return `page.${moduleKey}.${action}`;
}

export const PERMISSIONS = Object.freeze({
  ...Object.fromEntries(
    PERMISSION_MODULES.map(({ key, actions }) => [
      key,
      Object.freeze(
        Object.fromEntries(
          actions.map((action) => [action, permissionKey(key, action)]),
        ),
      ),
    ]),
  ),
  refundRequests: Object.freeze({
    view: permissionKey("refundRequests", "view"),
  }),
});

export const RBAC_PERMISSION_KEYS = Object.freeze(
  PERMISSION_MODULES.flatMap(({ key, actions }) =>
    actions.map((action) => permissionKey(key, action)),
  ),
);

export const DEFAULT_ROLE_PERMISSION_VALUES = Object.freeze({
  [PERMISSIONS.bookings.cancel]: true,
});

// Which leads a role sees once it has Lead Management View. Every key is explicit,
// so the editor shows it and one user can be given more than their role.
// Only Sales Executives can own a lead: "assigned only" is empty for other roles.
const LEAD_MANAGERS = ["ADMIN", "BRANCH_MANAGER", "SALES_MANAGER", "FLEET_MANAGER"];
const leadDefaults = role => ({
  [PERMISSIONS.leads.viewAll]: role !== "SALES_EXECUTIVE",
  [PERMISSIONS.leads.viewTeam]: false,
  [PERMISSIONS.leads.viewUnassigned]: false,
  [PERMISSIONS.leads.assign]: LEAD_MANAGERS.includes(role),
  [PERMISSIONS.leads.sync]: LEAD_MANAGERS.includes(role),
  [PERMISSIONS.leads.export]: role === "ADMIN",
  [PERMISSIONS.leads.delete]: role === "ADMIN",
});

export const DEFAULT_ROLE_PERMISSION_OVERRIDES = Object.freeze(Object.fromEntries(
  USER_ROLES.filter(role => role !== "SUPER_ADMIN").map(role => [role, Object.freeze({
    ...leadDefaults(role),
    ...(role === "OPERATIONS_EXECUTIVE" ? {
      [PERMISSIONS.vehicleHandovers.view]: true,
      [PERMISSIONS.vehicleHandovers.create]: true,
      [PERMISSIONS.vehicleHandovers.edit]: true,
      [PERMISSIONS.vehicleReturns.view]: true,
      [PERMISSIONS.vehicleReturns.create]: true,
    } : {}),
  })]),
));

// Lead actions and scopes do nothing without Lead Management View, so on their
// own they are not counted as access.
export function countAllowedPermissions(permissions) {
  const lead = new Set(Object.values(PERMISSIONS.leads)), leads = permissions?.[PERMISSIONS.leads.view] === true;
  return Object.entries(permissions || {}).filter(([key, allowed]) => allowed === true && (leads || !lead.has(key))).length;
}

export function defaultPermissionsForRole(role) {
  return {
    ...DEFAULT_ROLE_PERMISSION_VALUES,
    ...(DEFAULT_ROLE_PERMISSION_OVERRIDES[role] || {}),
  };
}

const RBAC_PERMISSION_KEY_SET = new Set(RBAC_PERMISSION_KEYS);
export const PROTECTED_USER_OVERRIDE_KEYS = Object.freeze(
  Object.values(PERMISSIONS.settings),
);
export const PROTECTED_USER_OVERRIDE_KEY_SET = new Set(
  PROTECTED_USER_OVERRIDE_KEYS,
);

export function isRegisteredPermissionMap(value, allowedValues = [true, false]) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const entries = value instanceof Map ? [...value.entries()] : Object.entries(value);
  return entries.every(
    ([key, permission]) =>
      RBAC_PERMISSION_KEY_SET.has(key) && allowedValues.includes(permission),
  );
}

export function isRegisteredUserOverrideMap(value, allowedValues = ["allow", "deny"]) {
  if (!isRegisteredPermissionMap(value, allowedValues)) return false;
  const entries = value instanceof Map ? [...value.keys()] : Object.keys(value);
  return entries.every((key) => !PROTECTED_USER_OVERRIDE_KEY_SET.has(key));
}
