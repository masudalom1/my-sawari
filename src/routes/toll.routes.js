import express from "express";
import protect from "../middlewares/auth.middleware.js";
import requirePermission from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { calculateToll } from "../controllers/toll.controller.js";

const router = express.Router();

router.post(
  "/calculate",
  protect,
  requirePermission([
    PERMISSIONS.bookings.create,
    PERMISSIONS.bookings.edit,
    PERMISSIONS.vehicleHandovers.create,
    PERMISSIONS.vehicleHandovers.edit,
  ]),
  calculateToll,
);

export default router;
