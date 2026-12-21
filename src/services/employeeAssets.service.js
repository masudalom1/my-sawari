import { createHash, randomUUID } from "node:crypto";
import sharp from "sharp";
import axios from "axios";
import cloudinary from "../config/cloudinary.js";
import ApiError from "../utils/ApiError.js";

export const fileDigest = bytes => createHash("sha256").update(bytes).digest("hex");
export function fileType(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (/^%PDF-(1\.[0-9]|2\.0)/.test(bytes.toString("ascii", 0, 8)) && /%%EOF\s*$/.test(bytes.subarray(-1024).toString("ascii"))) return "application/pdf";
  return null;
}
export async function prepareEmployeeFile(file, { profile = false } = {}) {
  if (!file?.buffer?.length) throw new ApiError(400, "An employee file is required");
  const actual = fileType(file.buffer);
  if (!actual || actual !== file.mimetype || profile && actual === "application/pdf") throw new ApiError(400, "File content does not match an allowed employee file type");
  const originalDigest = fileDigest(file.buffer);
  if (actual === "application/pdf") return { bytes: file.buffer, mimeType: actual, extension: "pdf", originalDigest };
  try {
    const image = sharp(file.buffer, { limitInputPixels: 8_000_000, failOn: "warning", animated: false });
    const metadata = await image.metadata();
    if (metadata.pages > 1) throw new Error("Animated file");
    const bytes = await image.rotate().resize({ width: profile ? 512 : 2048, height: profile ? 512 : 2048, fit: "inside", withoutEnlargement: true }).webp({ quality: 85 }).toBuffer();
    if (bytes.length > 5 * 1024 * 1024) throw new Error("Encoded file exceeds the limit");
    return { bytes, mimeType: "image/webp", extension: "webp", originalDigest };
  } catch { throw new ApiError(400, "Employee image could not be safely decoded"); }
}
export function employeeAssetKey(employee, extension) { return `my-sawari/hr/employees/${employee}/${randomUUID()}.${extension}`; }
export function assertEmployeeAssetKey(key, employee) {
  // HR-only storage. Authorize the exact record's employee; legacy private HR
  // prefixes remain readable. No expense/booking/wallet asset code uses this.
  const match = typeof key === "string" && /^my-sawari\/hr\/(?:employees|[a-f0-9]{24})\/([a-f0-9]{24})\/[a-f0-9-]{36}\.(?:webp|pdf)$/.exec(key);
  if (!match || match[1] !== String(employee)) throw new ApiError(422, "Employee asset requires an authorized storage review");
}
export async function uploadEmployeeAsset(key, bytes) {
  try {
    await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream({ public_id: key, resource_type: "raw", type: "authenticated", overwrite: false, timeout: 15000 }, (error, result) => error || result?.public_id !== key ? reject(new Error("Private upload failed")) : resolve());
      stream.on("error", reject); stream.end(bytes);
    });
  } catch { throw new ApiError(503, "Employee file storage is unavailable"); }
}
export async function removeEmployeeAsset(key) {
  try {
    await new Promise((resolve, reject) => cloudinary.uploader.destroy(key, { resource_type: "raw", type: "authenticated", invalidate: true, timeout: 10000 }, error => error ? reject(error) : resolve()));
    return true;
  } catch { return false; } // Never log an asset key or hide the original result.
}
export async function readEmployeeAsset(key, employee, mimeType, digest = null) {
  assertEmployeeAssetKey(key, employee);
  return readPrivateAsset(key, mimeType, digest);
}
// Callers must validate their own record-specific namespace before reading.
export async function readPrivateAsset(key, mimeType, digest = null) {
  const url = cloudinary.url(key, { resource_type: "raw", type: "authenticated", secure: true, sign_url: true });
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.hostname !== "res.cloudinary.com") throw new ApiError(503, "Employee file storage is unavailable");
  try {
    const response = await axios.get(url, { responseType: "arraybuffer", timeout: 15000, maxContentLength: 5 * 1024 * 1024, maxRedirects: 0 });
    const bytes = Buffer.from(response.data);
    if (fileType(bytes) !== mimeType || digest && fileDigest(bytes) !== digest) throw new Error("Invalid asset bytes");
    return bytes;
  } catch { throw new ApiError(503, "Employee file could not be retrieved"); }
}
