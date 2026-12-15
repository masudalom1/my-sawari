import express from "express";

import { cacheResponse } from "../realtime/responseCache.js";
import authMiddleware from "../middlewares/auth.middleware.js";
import restrictTo from "../middlewares/restrictTo.middleware.js";
import {
  createEmployee,
  getAllEmployees,
  getCurrentUser,
  loginUser,
  logoutUser,
  refreshAccessToken,
  resetPassword,
  updateEmployeeRole,
} from "../controllers/auth.controller.js";
import {
  getEmployeeDetails,
  getRbacAuditHistory,
  getEmployeePermissionOverrides,
  getCurrentEffectivePermissions,
  getRolePermissionConfiguration,
  deleteEmployee,
  updateEmployeeDetails,
  updateEmployeePermissionOverrides,
  updateEmployeeStatus,
  updateRolePermissionConfiguration,
} from "../controllers/rbac.controller.js";

const router = express.Router();

router.post("/register", authMiddleware, restrictTo("SUPER_ADMIN"), createEmployee);
router.post("/employees", authMiddleware, restrictTo("SUPER_ADMIN"), createEmployee);
router.post("/login", loginUser);
router.post("/logout", logoutUser);
router.post("/refresh-token", refreshAccessToken);
router.get("/me", authMiddleware, getCurrentUser);
router.get("/permissions/me", authMiddleware, getCurrentEffectivePermissions);

router.post("/reset-password", authMiddleware, resetPassword);
const adminDirectoryCache = cacheResponse({
  maxAgeMs: 60_000,
  cacheKey: (req) => JSON.stringify([req.user?.businessName || "", req.user?.role || "", req.originalUrl]),
  topics: ["staff", "users", "permissions"],
});
router.get("/employees",authMiddleware,restrictTo("SUPER_ADMIN"),adminDirectoryCache,getAllEmployees);
router.patch("/employees/:id/role",authMiddleware,restrictTo("SUPER_ADMIN"),updateEmployeeRole);
router.get("/roles/permissions",authMiddleware,restrictTo("SUPER_ADMIN"),adminDirectoryCache,getRolePermissionConfiguration);
router.put("/roles/:role/permissions",authMiddleware,restrictTo("SUPER_ADMIN"),updateRolePermissionConfiguration);
router.get("/employees/:id/permissions",authMiddleware,restrictTo("SUPER_ADMIN"),getEmployeePermissionOverrides);
router.put("/employees/:id/permissions",authMiddleware,restrictTo("SUPER_ADMIN"),updateEmployeePermissionOverrides);
router.get("/employees/:id",authMiddleware,restrictTo("SUPER_ADMIN"),getEmployeeDetails);
router.delete("/employees/:id",authMiddleware,restrictTo("SUPER_ADMIN"),deleteEmployee);
router.patch("/employees/:id/status",authMiddleware,restrictTo("SUPER_ADMIN"),updateEmployeeStatus);
router.patch("/employees/:id",authMiddleware,restrictTo("SUPER_ADMIN"),updateEmployeeDetails);
router.get("/audit-history",authMiddleware,restrictTo("SUPER_ADMIN"),getRbacAuditHistory);

export default router;
