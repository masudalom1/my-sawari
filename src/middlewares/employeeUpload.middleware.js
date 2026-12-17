import multer from "multer";
import ApiError from "../utils/ApiError.js";

let active = 0;
export function employeeUploadWithLimits(limits = {}) {
const parse = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 3, fieldSize: 500, parts: 5, ...limits },
  fileFilter: (_req, file, callback) => callback(["image/jpeg", "image/png", "image/webp", "application/pdf"].includes(file.mimetype) ? null : new ApiError(400, "Unsupported employee file type"), true),
}).single("file");
return function employeeUpload(req, res, next) {
  if (active >= 4) return next(new ApiError(503, "Employee uploads are busy; retry shortly"));
  active++; let released = false, processing = false;
  const release = () => { if (!released) { released = true; active--; } };
  req.releaseEmployeeUpload = release;
  res.once("close", () => { if (!processing) release(); });
  parse(req, res, error => {
    if (error || req.aborted || res.destroyed) { release(); return error ? next(error) : undefined; }
    processing = true; next();
  });
};
}
export default employeeUploadWithLimits();
