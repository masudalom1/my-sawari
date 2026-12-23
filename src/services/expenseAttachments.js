import axios from "axios";
import cloudinary from "../config/cloudinary.js";
import ApiError from "../utils/ApiError.js";
import { expenseReceiptDto as receiptDto } from "../utils/expenseAttachments.js";
export { expenseReceiptFileName, expenseReceiptUpload } from "../utils/expenseAttachments.js";

export const expenseAttachmentPath = (id, kind) => `/expenses/${id}/attachments/${kind}`;
export function reusableExpenseReceipt(receipt) {
  try {
    expenseAsset({ receipt }, "receipt");
    return (receipt.size === undefined || Number.isSafeInteger(receipt.size) && receipt.size > 0 && receipt.size <= 10 * 1024 * 1024)
      && (!receipt.mimeType || ["image/jpeg", "image/jpg", "image/png", "image/webp"].includes(receipt.mimeType));
  } catch { return false; }
}
export const expenseReceiptDto = (receipt, url) => ({ ...receiptDto(receipt, url), reusable: reusableExpenseReceipt(receipt) });

// Preserve the wire fields, but never send a public storage URL or public_id.
// Both website and native clients fetch these paths with their authentication.
export function protectExpenseAttachments(data, row, { qr = false } = {}) {
  if (row.receipt?.url) data.receipt = expenseReceiptDto(row.receipt, expenseAttachmentPath(row._id, "receipt"));
  if (data.maintenanceAllocation) {
    const original = row.ownerExpense?.requestReceipt || row.receipt;
    if (original?.url) data.maintenanceAllocation.requestReceipt = expenseReceiptDto(original, expenseAttachmentPath(row._id, "receipt"));
    if (row.ownerExpense?.receipt?.url) data.maintenanceAllocation.receipt = expenseReceiptDto(row.ownerExpense.receipt, expenseAttachmentPath(row._id, "owner-receipt"));
  }
  if (data.payout) {
    delete data.payout.qrUrl;
    data.payout.qrUri = qr && row.payout?.qrUrl ? expenseAttachmentPath(row._id, "qr") : null;
  }
  return data;
}

export function expenseAsset(row, kind) {
  const raw = kind === "receipt" ? row.receipt?.url : row.payout?.qrUrl;
  if (!raw) throw new ApiError(404, "Attachment not found");
  let url;
  try { url = new URL(raw); } catch { throw new ApiError(422, "This legacy attachment needs an authorized storage review"); }
  const prefix = `/${cloudinary.config().cloud_name}/image/`;
  if (url.protocol !== "https:" || url.hostname !== "res.cloudinary.com" || url.port || url.username || url.password || url.search || !url.pathname.startsWith(prefix)) throw new ApiError(422, "This legacy attachment needs an authorized storage review");
  const [type, ...parts] = url.pathname.slice(prefix.length).split("/");
  if (!["upload", "authenticated"].includes(type)) throw new ApiError(422, "Unsupported attachment storage type");
  if (/^s--[\w-]+--$/.test(parts[0])) parts.shift();
  if (/^v\d+$/.test(parts[0])) parts.shift();
  const asset = parts.join("/");
  if (!/^[A-Za-z0-9_/-]+\.(png|jpe?g|webp)$/i.test(asset) || asset.includes("..")) throw new ApiError(422, "Unsupported legacy attachment reference");
  // Do not accept transformations, redirects, foreign clouds or caller URLs.
  return { publicId: asset.replace(/\.[^.]+$/, ""), type, format: asset.split(".").at(-1) };
}

export async function readExpenseAsset(row, kind) {
  const asset = expenseAsset(row, kind);
  const url = cloudinary.url(`${asset.publicId}.${asset.format}`, { secure: true, sign_url: asset.type === "authenticated", type: asset.type, resource_type: "image" });
  const image = await axios.get(url, { responseType: "arraybuffer", timeout: 15000, maxContentLength: 10 * 1024 * 1024, maxRedirects: 0 });
  const contentType = String(image.headers["content-type"] || "").split(";")[0];
  if (!["image/png", "image/jpeg", "image/webp"].includes(contentType)) throw new ApiError(422, "The attachment is not a supported image");
  const bytes = Buffer.from(image.data);
  const matches = contentType === "image/png" ? bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
    : contentType === "image/jpeg" ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
    : bytes.toString("ascii",0,4) === "RIFF" && bytes.toString("ascii",8,12) === "WEBP";
  if (!matches) throw new ApiError(422, "The attachment is not a supported image");
  return { contentType, bytes };
}
