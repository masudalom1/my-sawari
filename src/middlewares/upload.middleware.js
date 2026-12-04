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

// Refund QR images and payout proofs must not be public Cloudinary assets.
export const refundAttachmentUpload = multer({
  storage: new CloudinaryStorage({
    cloudinary,
    params: async (req) => ({
      folder: `my-sawari/refunds/${req.user.company || req.user.createdBy || req.user._id}`,
      type: "authenticated",
      public_id: randomUUID(),
      resource_type: "image",
      allowed_formats: ["jpg", "jpeg", "png", "webp"],
      overwrite: false,
    }),
  }),
  fileFilter: imageFileFilter,
  limits: { fileSize: 10 * 1024 * 1024 },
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
]);

/* ==================================
   VEHICLE RETURN UPLOAD
================================== */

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

  // Optional tyre & toolkit photos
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
   as ordinary (public) images, like the mobile app's uploads: finance in
   the app and Track Expenses open these URLs directly.
================================== */

export const expenseUpload = multer({
  storage: new CloudinaryStorage({
    cloudinary,
    params: async () => ({
      folder: "my-sawari/expenses",
      allowed_formats: ["jpg", "jpeg", "png", "webp"],
      public_id: randomUUID(),
      overwrite: false,
      resource_type: "image",
    }),
  }),
  fileFilter: imageFileFilter,
  limits: { fileSize: 10 * 1024 * 1024, files: 2 },
}).fields([
  { name: "qr", maxCount: 1 },
  { name: "receipt", maxCount: 1 },
]);
