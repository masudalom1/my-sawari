import express from "express";
import protect from "../middlewares/auth.middleware.js";
import requirePermission from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { isHandoverTrackingRequest } from "../utils/requestLogging.js";
import { isActiveRentalRequest, rentalRecord, discardRentalUploads, quoteRental, rentalOperationStatus } from "../services/activeRental.service.js";
import { assertRentalTransactions } from "../services/rentalTransactions.js";
import { resolveRequestPermissions } from "../services/permissionResolver.js";
import asyncHandler from "../utils/asyncHandler.js";
import ApiError from "../utils/ApiError.js";
import { handoverUpload, singleImageUpload,vehicleExchangeUpload,multerErrorHandler } from "../middlewares/upload.middleware.js";
import {
  checkVehicleActiveHandover,
  completeDraftHandover,
  createDraftHandover,
  createHandover,
  deleteHandover,
  discardHandoverDraft,
  getActiveHandovers,
  getAllHandovers,
  getHandoverById,
  getHandoverImages,
  getHandoverVehicleDetails,
  getHandovers,
  getLatestDraftHandover,
  getReceiveCarList,
  getRentalDetails,
  getSingleHandover,
  lookupHandoverCustomer,
  saveHandoverDetails,
  saveHandoverImages,
  saveSingleHandoverImage,
  updateDraftHandover,
  updateDraftImages,
  updateHandover,
  updateRental,
  uploadHandoverImages,
  uploadSingleImage,
} from "../controllers/handover.controller.js";

import { handoverListCache } from "../realtime/routeCacheHelpers.js";
const router = express.Router();
const handoverReadCache = handoverListCache();

router.use(protect);
const legacyReadAccess = requirePermission(PERMISSIONS.bookings.view);
const trackingReadAccess = requirePermission(PERMISSIONS.vehicleHandovers.view);
const readAccess = (req, res, next) => {
  if (isActiveRentalRequest(req)) {
    res.set("Cache-Control", "no-store");
    return requirePermission(PERMISSIONS.activeRentals.view)(req, res, next);
  }
  if (req.method === "GET" && isHandoverTrackingRequest(req)) {
    res.set("Cache-Control", "no-store");
    return trackingReadAccess(req, res, next);
  }
  return legacyReadAccess(req, res, next);
};
router.use(readAccess);
const rentalAccess = asyncHandler(async (req, res, next) => {
  if (isActiveRentalRequest(req)) {
    const access = await resolveRequestPermissions(req);
    req.rentalPermissions = { edit: access.effectivePermissions[PERMISSIONS.activeRentals.edit] === true, collect: access.effectivePermissions[PERMISSIONS.activeRentals.collect] === true };
    if (!req.rentalPermissions.edit && !req.rentalPermissions.collect) return requirePermission([PERMISSIONS.activeRentals.edit, PERMISSIONS.activeRentals.collect])(req, res, next);
    return next();
  }
  req.rentalPermissions = { edit: true, collect: true };
  return requirePermission(req.method === "GET" ? PERMISSIONS.bookings.view : PERMISSIONS.bookings.edit)(req, res, next);
});
const rentalWriteScope = asyncHandler(async (req, res, next) => {
  await rentalRecord(req.user, req.params.id);
  await assertRentalTransactions();
  if (!req.rentalPermissions.edit && req.is("multipart/form-data")) throw new ApiError(403, "Vehicle photo uploads require rental edit permission.");
  next();
});
// The shared uploader's error handler maps errors to 400. Keep authorization
// and record-scope errors at their original status before it sees them.
const rentalUploadError = async (error, req, res, next) => {
  await discardRentalUploads(req.files);
  if (error instanceof ApiError) return next(error);
  const clientError = error.name === "MulterError" || error.statusCode === 400;
  return next(new ApiError(clientError ? 400 : 502, clientError ? "Use JPG, PNG or WebP exchange photos up to 10 MB each." : "Unable to upload vehicle exchange photos. Please retry."));
};

router.post("/customer-lookup", protect, requirePermission([PERMISSIONS.bookings.create, PERMISSIONS.bookings.edit]), lookupHandoverCustomer);
router.post("/create", requirePermission(PERMISSIONS.bookings.create), handoverUpload, createHandover);

router.put("/upload-images/:handoverId",protect,requirePermission([PERMISSIONS.bookings.create, PERMISSIONS.bookings.edit]),handoverUpload,uploadHandoverImages,);
router.post("/image",protect,requirePermission([PERMISSIONS.bookings.create, PERMISSIONS.bookings.edit]),singleImageUpload,uploadSingleImage);
router.put("/save-images/:handoverId",protect,requirePermission([PERMISSIONS.bookings.create, PERMISSIONS.bookings.edit]),saveHandoverImages);
router.put("/save-single-image/:handoverId",protect,requirePermission([PERMISSIONS.bookings.create, PERMISSIONS.bookings.edit]),saveSingleHandoverImage);
router.put("/save-details/:handoverId", protect, requirePermission([PERMISSIONS.bookings.create, PERMISSIONS.bookings.edit]), saveHandoverDetails);
router.get("/images/:handoverId",protect,requirePermission(PERMISSIONS.bookings.view),getHandoverImages);
router.get("/check-active/:vehicleId", protect, requirePermission([PERMISSIONS.bookings.view, PERMISSIONS.bookings.create, PERMISSIONS.bookings.edit]), checkVehicleActiveHandover);

router.get("/active-handovers",protect,requirePermission(PERMISSIONS.bookings.view),getActiveHandovers);
router.get("/single/:id",protect,readAccess,getSingleHandover);
router.get("/receive-list", requirePermission(PERMISSIONS.bookings.view), getReceiveCarList);

// ACTIVE RENTAL EDIT APIS
router.get("/rentals/:id", rentalAccess, getRentalDetails);
router.post("/rentals/:id/quote", rentalAccess, asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  return res.json(await quoteRental(req.user, req.params.id, req.body, req.query, req.rentalPermissions));
}));
router.get("/rentals/:id/operations/:requestId", rentalAccess, asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  return res.json(await rentalOperationStatus(req.user, req.params.id, req.params.requestId));
}));

router.put("/rentals/edit/:id", rentalAccess, rentalWriteScope, vehicleExchangeUpload, rentalUploadError, updateRental);

//handover api 
router.get("/list", protect, readAccess, handoverReadCache, getHandovers);
router.patch("/discard/:id", requirePermission(PERMISSIONS.bookings.edit), discardHandoverDraft);
// no use
router.get("/all", requirePermission(PERMISSIONS.bookings.view), getAllHandovers);
router.get("single/:id", requirePermission(PERMISSIONS.bookings.view), getSingleHandover);

router.put("/update/:id", requirePermission(PERMISSIONS.bookings.edit), updateHandover);
router.delete("/delete/:id", requirePermission(PERMISSIONS.bookings.delete), deleteHandover);

router.get("/:id/handoverKm", protect, requirePermission(PERMISSIONS.bookings.view), getHandoverVehicleDetails);
router.get("/:id",protect,getHandoverById);


// Draft route 
router.post("/draft", protect,requirePermission(PERMISSIONS.bookings.create), createDraftHandover);
router.put("/draft/:id", protect,requirePermission([PERMISSIONS.bookings.create, PERMISSIONS.bookings.edit]), updateDraftHandover);
router.put("/images/:id",protect,requirePermission([PERMISSIONS.bookings.create, PERMISSIONS.bookings.edit]),handoverUpload,updateDraftImages);
router.get("/draft/latest",protect,requirePermission(PERMISSIONS.bookings.view),getLatestDraftHandover);

router.put("/complete/:id", protect,requirePermission([PERMISSIONS.bookings.create, PERMISSIONS.bookings.edit]), completeDraftHandover);

export default router;
