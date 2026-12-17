import multer from "multer";
import { CloudinaryStorage } from "multer-storage-cloudinary";
import cloudinary from "../config/cloudinary.js";
import { randomUUID } from "crypto";

/* ==================================
   IMAGE FILE FILTER
================================== */

const imageFileFilter = (req, file, cb) => {
  const allowedTypes = ["image/jpeg", "image/jpg", "image/png", "image/webp"];

  if (allowedTypes.includes(file.mimetype)) {
    return cb(null, true);
  }

  // statusCode: a rejected file is a client error, not a 500.
  return cb(
    Object.assign(new Error("Only JPG, JPEG, PNG and WEBP image files are allowed"), {
      statusCode: 400,
    }),
    false,
  );
};

/* ==================================
   CLOUDINARY STORAGE
================================== */

const imageStorage = new CloudinaryStorage({
  cloudinary,
  params: async (req, file) => ({
    folder: "my-sawari/handover",
    allowed_formats: ["jpg", "jpeg", "png", "webp"],
    public_id: `${randomUUID()}`,
    overwrite: false,
    resource_type: "image",
  }),
});

/* ==================================
   MULTER INSTANCE
================================== */

const upload = multer({
  storage: imageStorage,
  fileFilter: imageFileFilter,
  limits: {
    fileSize: 10 * 1024 * 1024, // 10 MB
  },
});

// Decode refund files before sending any bytes to the existing Cloudinary service.
// Keep this memory buffer bounded by the same 10 MB upload limit.
export const refundAttachmentUpload = multer({
  storage: multer.memoryStorage(), fileFilter: imageFileFilter,
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
});

/* ==================================
   HANDOVER UPLOAD
================================== */

export const handoverUpload = upload.fields([
  {
    name: "customerPhoto",
    maxCount: 1,
  },
  { name: "customerProfileImage", maxCount: 1 },
  {
    name: "customerWithVehicle",
    maxCount: 1,
  },

  {
    name: "idCardFront",
    maxCount: 1,
  },
  {
    name: "idCardBack",
    maxCount: 1,
  },

  {
    name: "vehicleFront",
    maxCount: 1,
  },
  {
    name: "vehicleRear",
    maxCount: 1,
  },
  {
    name: "vehicleLeft",
    maxCount: 1,
  },
  {
    name: "vehicleRight",
    maxCount: 1,
  },
  { name: "drivingLicenseFront", maxCount: 1 },
  { name: "drivingLicenseBack", maxCount: 1 },
  { name: "toolkit", maxCount: 1 },
  { name: "spareTyre", maxCount: 1 },
  { name: "tyreFront", maxCount: 1 },
  { name: "tyreRear", maxCount: 1 },
  { name: "tyreLeft", maxCount: 1 },
  { name: "tyreRight", maxCount: 1 },
  { name: "bikeHandle", maxCount: 1 },
  { name: "indicator", maxCount: 1 },
]);

/* ==================================
   VEHICLE RETURN UPLOAD
================================== */

export const returnImageFolder = (handoverId) =>
  `my-sawari/vehicle-return/${handoverId}`;

const returnImageStorage = new CloudinaryStorage({
  cloudinary,
  params: async (req) => ({
    folder: returnImageFolder(req.params.handoverId),
    allowed_formats: ["jpg", "jpeg", "png", "webp"],
    public_id: `${req.params.field}_${randomUUID()}`,
    overwrite: false,
    resource_type: "image",
    transformation: [
      { width: 1600, height: 1600, crop: "limit", quality: "auto" },
    ],
  }),
});

const returnImageUploader = multer({
  storage: returnImageStorage,
  fileFilter: imageFileFilter,
  limits: {
    fileSize: 10 * 1024 * 1024, // 10 MB
    files: 1,
  },
}).single("image");

export const returnImageUpload = (req, res, next) => {
  returnImageUploader(req, res, (err) => {
    if (err) {
      return res.status(400).json({
        success: false,
        message:
          err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE"
            ? "Photo is too large (max 10 MB)"
            : err.message || "Photo upload failed",
      });
    }
    next();
  });
};

export const vehicleReturnUpload = upload.fields([
  {
    name: "vehicleFront",
    maxCount: 1,
  },
  {
    name: "vehicleRear",
    maxCount: 1,
  },
  {
    name: "vehicleLeft",
    maxCount: 1,
  },
  {
    name: "vehicleRight",
    maxCount: 1,
  },

  // Car tyres, bike accessories, and toolkit photos
  {
    name: "tyreFront",
    maxCount: 1,
  },
  {
    name: "tyreRear",
    maxCount: 1,
  },
  {
    name: "tyreLeft",
    maxCount: 1,
  },
  {
    name: "tyreRight",
    maxCount: 1,
  },
  {
    name: "tyreFrontLeft",
    maxCount: 1,
  },
  {
    name: "tyreFrontRight",
    maxCount: 1,
  },
  {
    name: "tyreRearLeft",
    maxCount: 1,
  },
  {
    name: "tyreRearRight",
    maxCount: 1,
  },
  {
    name: "spareTyre",
    maxCount: 1,
  },
  {
    name: "toolkit",
    maxCount: 1,
  },
  {
    name: "helmet",
    maxCount: 1,
  },
  {
    name: "bikeHandle",
    maxCount: 1,
  },
  {
    name: "indicator",
    maxCount: 1,
  },

  {
    name: "damageImages",
    maxCount: 20,
  },
  {
    name: "additionalImages",
    maxCount: 20,
  },
]);

export const vehicleExchangeUpload = upload.fields([
  {
    name: "vehicleFront",
    maxCount: 1,
  },
  {
    name: "vehicleRear",
    maxCount: 1,
  },
  {
    name: "vehicleLeft",
    maxCount: 1,
  },
  {
    name: "vehicleRight",
    maxCount: 1,
  },
  { name: "additional", maxCount: 1 },
]);

/* ==================================
   MULTER ERROR HANDLER
================================== */

export const multerErrorHandler = (err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({
      success: false,
      message: err.message,
    });
  }

  if (err) {
    return res.status(400).json({
      success: false,
      message: err.message,
    });
  }

  next();
};

export const singleImageUpload = upload.single("image");

/* ==================================
   EXPENSE UPLOAD (Expenses → Expense)
   Optional UPI QR and bill/receipt photos for a payment request. Stored
   as authenticated assets. Authorized clients use the expense
   attachment operation; storage URLs are not returned in expense responses.
================================== */

const expenseStorage = new CloudinaryStorage({
  cloudinary,
  params: async req => ({
    folder: `my-sawari/expenses/${req.user._id}`,
    type: "authenticated",
    allowed_formats: ["jpg", "jpeg", "png", "webp"],
    public_id: randomUUID(),
    overwrite: false,
    resource_type: "image",
  }),
});
// The adapter defaults removal to public uploads. Failed authenticated uploads
// must be removed with the matching delivery type, including multer failures.
expenseStorage._removeFile = (_req, file, callback) => cloudinary.uploader.destroy(file.filename, { resource_type: "image", type: "authenticated", invalidate: true }, callback);

export const expenseUpload = multer({
  storage: expenseStorage,
  fileFilter: imageFileFilter,
  limits: { fileSize: 10 * 1024 * 1024, files: 2 },
}).fields([
  { name: "qr", maxCount: 1 },
  { name: "receipt", maxCount: 1 },
]);
