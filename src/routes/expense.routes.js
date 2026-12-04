import express from "express";
import protect from "../middlewares/auth.middleware.js";
import requirePermission from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { expenseUpload } from "../middlewares/upload.middleware.js";
import { trackWriteRequests } from "../realtime/changeFeed.js";
import {
  getExpenses, getExpenseById, getMeta, getExpenseSummary,
  getMyExpenses, getMyLastPayout, createExpense, createExpenseCategory, getMyWallet, getMyWalletTransactions, getExpenseVehicles,
} from "../controllers/expenseController.js";

const router = express.Router();
router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
router.use(protect);

// Track Expenses (Payments): read-only monitoring of every authorized record.
const tracking = requirePermission(PERMISSIONS.trackExpenses.view);
// Expenses → Expense: the signed-in employee's own requests and wallet.
const ownView = requirePermission(PERMISSIONS.expense.view);
const ownCreate = requirePermission(PERMISSIONS.expense.create);
// Shared by both pages. Listed tracking-first so req.permission tells the
// handler which scope applies (tenant-wide for tracking, own records otherwise).
const trackingOrOwn = requirePermission([PERMISSIONS.trackExpenses.view, PERMISSIONS.expense.view]);

// Static paths first so /:id never captures them.
router.get("/meta", trackingOrOwn, getMeta);
router.get("/summary", tracking, getExpenseSummary);
router.get("/my", ownView, getMyExpenses);
router.get("/my/payout", ownView, getMyLastPayout);
router.get("/wallet/me", ownView, getMyWallet);
router.get("/wallet/me/transactions", ownView, getMyWalletTransactions);
router.get("/vehicles", ownCreate, getExpenseVehicles); // Maintenance picker on the request form
// Permission is checked before multer, so files are never uploaded for a refused request.
// Mounted before the global write tracker in app.js, so writes add it here.
router.post("/", ownCreate, trackWriteRequests, expenseUpload, createExpense);
router.post("/categories", ownCreate, trackWriteRequests, createExpenseCategory);
router.get("/", tracking, getExpenses);
router.get("/:id", trackingOrOwn, getExpenseById);
// Approval, rejection, transfer and wallet top-up / deduction are finance
// actions in the mobile backend and are deliberately not registered here.
export default router;
