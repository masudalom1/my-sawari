import express from "express";
import protect from "../middlewares/auth.middleware.js";
import requirePermission from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { getExpenses, getExpenseById, getMeta, getExpenseSummary } from "../controllers/expenseController.js";

const router = express.Router();
router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
router.use(protect, requirePermission(PERMISSIONS.trackExpenses.view));
router.get("/meta", getMeta);
router.get("/summary", getExpenseSummary);
router.get("/", getExpenses);
router.get("/:id", getExpenseById);
// Tracking is read-only. The supplied mobile approval, transfer, category and
// wallet mutations are deliberately not registered on the website backend.
export default router;
