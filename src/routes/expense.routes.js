import express from "express";
import protect from "../middlewares/auth.middleware.js";
import requirePermission from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { expenseUpload } from "../middlewares/upload.middleware.js";
import { trackWriteRequests } from "../realtime/changeFeed.js";
import {
  getExpenses, getExpenseById, getExpenseAttachment, getMeta, getExpenseSummary, getExpenseReport,
  getMyExpenses, getMyLastPayout, createExpense, createExpenseCategory, getMyWallet, getMyWalletTransactions, getExpenseVehicles,
  getTeamExpenseMeta, getTeamExpenses, getTeamWallets, getUserWalletTransactions, getTeamWalletOperation, approveExpense, authorizeTeamApprovalUpload, rejectExpense, transferExpense, topUpWallet, deductWallet,
} from "../controllers/expenseController.js";

import { READ_POLICIES } from "../realtime/readPolicies.js";
import { cacheResponsePreservingNoStore } from "../realtime/routeCacheHelpers.js";
const router = express.Router();
const expenseReadCache = cacheResponsePreservingNoStore(READ_POLICIES.expenses);
router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
router.use(protect);

// Track Expenses (Payments): read-only monitoring of every authorized record.
const tracking = requirePermission(PERMISSIONS.trackExpenses.view);
// Expenses → Expense: the signed-in employee's own requests and wallet.
const ownView = requirePermission(PERMISSIONS.expense.view);
const ownCreate = requirePermission(PERMISSIONS.expense.create);
// Preserve tracking/own read contracts first. Team-only clients can also reuse
// the supplied /meta and /:id routes with the same scoped finance safeguards.
const trackingOrOwn = requirePermission([PERMISSIONS.trackExpenses.view, PERMISSIONS.expense.view, PERMISSIONS.teamExpense.view]);
const team = requirePermission(PERMISSIONS.teamExpense.view);
const teamAction = action => requirePermission(PERMISSIONS.teamExpense[action]);

router.get("/team/meta", team, expenseReadCache, getTeamExpenseMeta);
router.get("/team", team, expenseReadCache, getTeamExpenses);
router.get("/team/:id", team, (req, _res, next) => { req.expenseTeam = true; next(); }, getExpenseById);
router.get("/wallet/team", team, getTeamWallets);
router.get("/wallet/users/:userId/transactions", team, getUserWalletTransactions);
router.get("/wallet/operations/:operationId", team, teamAction("manageWallet"), getTeamWalletOperation);
router.post("/wallet/topup", team, teamAction("manageWallet"), trackWriteRequests, topUpWallet);
router.post("/wallet/deduct", team, teamAction("manageWallet"), trackWriteRequests, deductWallet);
router.patch("/:id/approve", team, teamAction("approve"), authorizeTeamApprovalUpload, trackWriteRequests, expenseUpload, approveExpense);
router.patch("/:id/reject", team, teamAction("reject"), trackWriteRequests, rejectExpense);
router.patch("/:id/transfer", team, teamAction("transfer"), trackWriteRequests, transferExpense);

// Static paths first so /:id never captures them.
router.get("/meta", trackingOrOwn, expenseReadCache, getMeta);
router.get("/summary", tracking, expenseReadCache, getExpenseSummary);
router.get("/report", tracking, getExpenseReport);
router.get("/my", ownView, expenseReadCache, getMyExpenses);
router.get("/my/payout", ownView, getMyLastPayout);
router.get("/wallet/me", ownView, getMyWallet);
router.get("/wallet/me/transactions", ownView, getMyWalletTransactions);
router.get("/vehicles", ownCreate, getExpenseVehicles); // Maintenance picker on the request form
router.get("/:id/attachments/:kind", requirePermission([PERMISSIONS.teamExpense.view, PERMISSIONS.trackExpenses.view, PERMISSIONS.expense.view]), getExpenseAttachment);
// Permission is checked before multer, so files are never uploaded for a refused request.
// Mounted before the global write tracker in app.js, so writes add it here.
router.post("/", ownCreate, trackWriteRequests, expenseUpload, createExpense);
router.post("/categories", ownCreate, trackWriteRequests, createExpenseCategory);
router.get("/", tracking, expenseReadCache, getExpenses);
router.get("/:id", trackingOrOwn, getExpenseById);
// Personal expense and monitoring contracts stay separate from team finance.
export default router;
