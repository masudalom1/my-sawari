import multer from "multer";
import ApiError from "../utils/ApiError.js";
import { OWNER_DOCUMENT_LIMIT } from "../services/vehicleOwnerDocuments.service.js";

let active = 0;
const parse = multer({ storage: multer.memoryStorage(), limits: { fileSize: OWNER_DOCUMENT_LIMIT, files: 10, fields: 1, fieldSize: 40000, parts: 11 },
  fileFilter: (_req, file, done) => done(["image/jpeg", "image/png", "image/webp", "application/pdf"].includes(file.mimetype) ? null : new ApiError(400, "Use JPG, PNG, WEBP or PDF documents."), true),
}).array("documents", 10);
export default function ownerDocumentUpload(req, res, next) {
  if (!req.is("multipart/form-data")) return next();
  if (active >= 2) return next(new ApiError(503, "Document uploads are busy. Retry shortly."));
  active++; let released = false;
  const release = () => { if (!released) { released = true; active--; } };
  res.once("close", release); res.once("finish", release);
  parse(req, res, error => {
    if (error) return next(new ApiError(400, error.code === "LIMIT_FILE_SIZE" ? "Each owner document must be 5 MB or smaller." : "Document upload failed. Check file type, size and the 10-document limit."));
    try {
      if (typeof req.body.payload !== "string" || Object.keys(req.body).length !== 1) throw new Error();
      req.body = JSON.parse(req.body.payload);
      if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) throw new Error();
      next();
    } catch { next(new ApiError(400, "Invalid owner form data.")); }
  });
}
