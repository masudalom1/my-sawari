import express from "express";
import protect from "../middlewares/auth.middleware.js";
import requirePermission, { requireAllPermissions } from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { expenseUpload } from "../middlewares/upload.middleware.js";
import { authorizeOwnerExpense, createOwnerExpense, listOwnerExpenses, getOwnerExpenseReceipt, getOwnerMaintenanceAttachment, getOwnerFinancialHistory, applyOwnerExpenseAdjustment } from "../controllers/vehicleOwnerExpense.controller.js";
import { recordOwnerRentPayment, getOwnerPaymentReceipt } from "../controllers/vehicleOwnerPayment.controller.js";
import { listVehicleOwners, getVehicleOwnerSummary, getVehicleOwner, createVehicleOwner, updateVehicleOwner,
  getVehicleOwnerOptions, getOwnerProfileOptions, generateVehicleOwnerRent, previewVehicleOwnerRent, vehicleOwnerErrorHandler, authorizeOwnerProfileWrite, getOwnerDocument } from "../controllers/vehicleOwner.controller.js";
import ownerDocumentUpload from "../middlewares/vehicleOwnerDocumentUpload.js";
import { discardRemovedOwnerFields } from "../utils/vehicleOwnerRemovedFields.js";

const router = express.Router();
router.use((_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });
const discardOwnerInput = (req, _res, next) => { discardRemovedOwnerFields(req.body); next(); };
router.use(protect, discardOwnerInput);

// Static routes must precede /:id. No Redis dependency or financial side effects.
router.get("/summary", requirePermission(PERMISSIONS.vehicleOwners.view), getVehicleOwnerSummary);
router.get("/vehicle-options", requirePermission(PERMISSIONS.vehicleOwners.view), getVehicleOwnerOptions);
router.get("/owner-options", requirePermission(PERMISSIONS.vehicleOwners.view), getOwnerProfileOptions);
router.get("/rent-preview", requireAllPermissions(PERMISSIONS.vehicleOwners.view, PERMISSIONS.vehicleOwners.create), previewVehicleOwnerRent);
router.post("/generate-monthly-rent", requireAllPermissions(PERMISSIONS.vehicleOwners.view, PERMISSIONS.vehicleOwners.create), generateVehicleOwnerRent);
router.get("/", requirePermission(PERMISSIONS.vehicleOwners.view), listVehicleOwners);
router.get("/:id/expenses", requirePermission(PERMISSIONS.vehicleOwners.view), listOwnerExpenses);
router.get("/:id/financial-history", requirePermission(PERMISSIONS.vehicleOwners.view), getOwnerFinancialHistory);
router.get("/:id/maintenance/:maintenanceId/attachments/:kind", requirePermission(PERMISSIONS.vehicleOwners.view), getOwnerMaintenanceAttachment);
router.get("/:id/payments/:paymentId/receipt", requirePermission(PERMISSIONS.vehicleOwners.view), getOwnerPaymentReceipt);
router.post("/:id/payments", requireAllPermissions(PERMISSIONS.vehicleOwners.view, PERMISSIONS.vehicleOwners.edit), authorizeOwnerExpense,
  (req, res, next) => expenseUpload(req, res, error => error
    ? res.status(400).json({ success: false, message: "Payment receipt upload failed. Use a JPG, PNG or WebP image up to 10 MB.", fieldErrors: { receipt: "Check the receipt format and size." } }) : next()), discardOwnerInput, recordOwnerRentPayment);
router.post("/:id/expenses/:expenseId/apply", requireAllPermissions(PERMISSIONS.vehicleOwners.view, PERMISSIONS.vehicleOwners.edit), applyOwnerExpenseAdjustment);
router.get("/:id/expenses/:expenseId/receipt", requirePermission(PERMISSIONS.vehicleOwners.view), getOwnerExpenseReceipt);
router.post("/:id/expenses", requireAllPermissions(PERMISSIONS.vehicleOwners.view, PERMISSIONS.expense.create), authorizeOwnerExpense,
  (req, res, next) => expenseUpload(req, res, error => error
    ? res.status(400).json({ success: false, message: "Bill/receipt upload failed. Use a JPG, PNG or WebP image up to 10 MB and retry.", fieldErrors: { receipt: "Check the receipt format and size, then retry." } }) : next()), discardOwnerInput, createOwnerExpense);
router.get("/:id", requirePermission(PERMISSIONS.vehicleOwners.view), getVehicleOwner);
router.get("/:id/documents/:documentId", requirePermission(PERMISSIONS.vehicleOwners.view), getOwnerDocument);
router.post("/", requireAllPermissions(PERMISSIONS.vehicleOwners.view, PERMISSIONS.vehicleOwners.create), ownerDocumentUpload, createVehicleOwner);
router.patch("/:id", requireAllPermissions(PERMISSIONS.vehicleOwners.view, PERMISSIONS.vehicleOwners.edit), authorizeOwnerProfileWrite, ownerDocumentUpload, updateVehicleOwner);
router.use(vehicleOwnerErrorHandler);

export default router;
