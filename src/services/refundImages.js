import { createHmac, timingSafeEqual } from "node:crypto";
import cloudinary from "../config/cloudinary.js";
import sharp from "sharp";
import { randomUUID } from "node:crypto";
import Refund from "../models/refundRequest.model.js";
import ApiError from "../utils/ApiError.js";

const signature = image => createHmac("sha256", cloudinary.config().api_secret)
  .update(JSON.stringify(image)).digest("hex");
export const REFUND_PENDING_UPLOAD_TAG = "sawari_refund_pending";
export const REFUND_UPLOAD_TTL_MS = 30 * 60 * 1000;
const imageFields = ["url", "publicId", "originalName", "mimeType", "size", "uploadedAt", "uploadedBy", "uploadedByName"];

// Preserve storage metadata and the real uploading actor across the existing
// separate upload/create requests without trusting browser-supplied audit data.
export function uploadedRefundImage(file, user) {
  const image = { url: file.path, publicId: file.filename,
    originalName: file.originalname, mimeType: file.mimetype, size: file.size,
    uploadedAt: new Date().toISOString(), uploadedBy: String(user._id),
    uploadedByName: user.fullName || user.name || "" };
  return { ...image, uploadToken: signature(image) };
}

export function readRefundImage(value, user) {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new ApiError(400, "Invalid refund image upload.");
  const image = Object.fromEntries(imageFields.map(field => [field, value[field]]));
  const expected = signature(image), token = value.uploadToken;
  const folder = `my-sawari/refunds/${user.company || user.createdBy || user._id}/`;
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token) ||
      !timingSafeEqual(Buffer.from(expected), Buffer.from(token)) ||
      !Number.isFinite(Date.parse(image.uploadedAt)) || Date.now() - Date.parse(image.uploadedAt) > REFUND_UPLOAD_TTL_MS ||
      Date.parse(image.uploadedAt) > Date.now() + 60000 ||
      typeof image.publicId !== "string" || !image.publicId.startsWith(folder)) {
    throw new ApiError(400, "Upload this refund image again using the image picker.");
  }
  return image;
}


export async function storeRefundImage(file, user) {
  if (!file?.buffer) throw new ApiError(400, "An image is required.");
  const allowed = { jpeg: ["image/jpeg", "image/jpg"], png: ["image/png"], webp: ["image/webp"] };
  try {
    const image = sharp(file.buffer, { failOn: "warning" });
    const metadata = await image.metadata();
    if (!allowed[metadata.format]?.includes(file.mimetype)) throw new Error("Image type mismatch");
    await image.stats(); // Fully decode; a file extension/header alone is insufficient.
  } catch { throw new ApiError(400, "Upload a valid JPG, JPEG, PNG or WEBP image matching its MIME type."); }
  const result = await new Promise((resolve, reject) => {
    cloudinary.uploader.upload_stream({
      folder: `my-sawari/refunds/${user.company || user.createdBy || user._id}`,
      public_id: randomUUID(), type: "authenticated", resource_type: "image",
      allowed_formats: ["jpg", "jpeg", "png", "webp"], overwrite: false,
      tags: [REFUND_PENDING_UPLOAD_TAG],
    }, (error, image) => error ? reject(error) : resolve(image)).end(file.buffer);
  });
  if (!result?.secure_url || !result?.public_id) throw new ApiError(502, "Image storage did not confirm the upload.");
  return uploadedRefundImage({ ...file, path: result.secure_url, filename: result.public_id,
    size: file.buffer.length }, user);
}

export async function removeUnusedRefundImage(image) {
  if (!image?.publicId) return;
  // Only unique uploads kept server-side (never issued as reusable upload
  // receipts) are removed immediately after a failed attachment write.
  try {
    await new Promise((resolve, reject) => cloudinary.uploader.destroy(image.publicId,
      { type: "authenticated", resource_type: "image", invalidate: true },
      (error, result) => error ? reject(error) : resolve(result)));
    return true;
  } catch {
    // The upload already has the durable pending tag for recoverable cleanup.
    console.warn("Unused refund image retained for pending-upload cleanup.");
    return false;
  }
}

// Expired signed receipts cannot be attached again. The one-day grace period
// also exceeds the application's Mongo transaction lifetime, avoiding a race
// with an in-flight creation using a still-valid receipt. No active file is deleted.
export async function cleanupPendingRefundImages({ now = new Date() } = {}) {
  let nextCursor, removed = 0;
  do {
    const page = await cloudinary.api.resources_by_tag(REFUND_PENDING_UPLOAD_TAG, {
      resource_type: "image", type: "authenticated", max_results: 100, next_cursor: nextCursor,
    });
    for (const image of page.resources || []) {
      if (!image.public_id?.startsWith("my-sawari/refunds/") ||
          !Number.isFinite(Date.parse(image.created_at)) ||
          now.getTime() - Date.parse(image.created_at) < 24 * 60 * 60 * 1000) continue;
      const used = await Refund.exists({ $or: [
        ...["refundImage", "customerQrImage", "refundProof"].flatMap(field => [
          { [`${field}.publicId`]: image.public_id },
          ...(image.secure_url ? [{ [`${field}.url`]: image.secure_url }] : []),
        ]),
        ...(image.secure_url ? [{ proofImageUrl: image.secure_url }, { completionProofImageUrl: image.secure_url }] : []),
      ] });
      if (!used && await removeUnusedRefundImage({ publicId: image.public_id })) removed++;
    }
    nextCursor = page.next_cursor;
  } while (nextCursor);
  return { removed };
}
