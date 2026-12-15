import express from "express";
import protect from "../middlewares/auth.middleware.js";
import requirePermission from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { READ_POLICIES } from "../realtime/readPolicies.js";
import { cacheResponse } from "../realtime/responseCache.js";
import { getAllCustomers } from "../controllers/customer.controller.js";


const router = express.Router();

router.use(protect);

router.get("/all", requirePermission(PERMISSIONS.bookings.view), cacheResponse(READ_POLICIES.customers), getAllCustomers);

export default router;