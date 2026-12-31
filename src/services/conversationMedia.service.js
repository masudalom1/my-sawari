import { randomUUID } from "node:crypto";
import axios from "axios";
import cloudinary from "../config/cloudinary.js";
import ApiError from "../utils/ApiError.js";
import { MAX_FILE_BYTES } from "../integrations/messaging.js";

// Conversation files use the existing Cloudinary account as private ("authenticated")
// assets. Browsers never get a storage address: every read goes through the API.
export const mediaStore = {
  put: (key, bytes) => new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream({ public_id: key, resource_type: "raw", type: "authenticated", overwrite: false, timeout: 60000 }, error => error ? reject(new Error("Private upload failed")) : resolve());
    stream.on("error", reject); stream.end(bytes);
  }),
  async get(key) {
    const url = cloudinary.url(key, { resource_type: "raw", type: "authenticated", secure: true, sign_url: true });
    return Buffer.from((await axios.get(url, { responseType: "arraybuffer", timeout: 30000, maxContentLength: MAX_FILE_BYTES, maxRedirects: 0 })).data);
  },
};
export const mediaKey = (conversation, extension) => `my-sawari/lead-conversations/${conversation}/${randomUUID()}.${extension}`;

const MB = 1024 * 1024, ascii = (bytes, from, to) => bytes.toString("latin1", from, to);
const OFFICE = { docx: "vnd.openxmlformats-officedocument.wordprocessingml.document", xlsx: "vnd.openxmlformats-officedocument.spreadsheetml.sheet", pptx: "vnd.openxmlformats-officedocument.presentationml.presentation",
  doc: "msword", xls: "vnd.ms-excel", ppt: "vnd.ms-powerpoint" };
// The type comes from the bytes. A name only tells apart formats that share a container.
export function sniffFile(bytes, name = "") {
  const extension = /\.([a-z0-9]{1,5})$/i.exec(name || "")?.[1].toLowerCase(), office = allowed => allowed.includes(extension) ? [`application/${OFFICE[extension]}`, extension] : null;
  if (bytes.length < 4) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return ["image/jpeg", "jpg"];
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return ["image/png", "png"];
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return ["image/webp", "webp"];
  if (ascii(bytes, 0, 5) === "%PDF-") return ["application/pdf", "pdf"];
  if (ascii(bytes, 0, 4) === "OggS") return ["audio/ogg", "ogg"];
  if (ascii(bytes, 0, 5) === "#!AMR") return ["audio/amr", "amr"];
  if (ascii(bytes, 4, 8) === "ftyp") { const brand = ascii(bytes, 8, 11); return brand === "M4A" ? ["audio/mp4", "m4a"] : brand.startsWith("3g") ? ["video/3gpp", "3gp"] : ["video/mp4", "mp4"]; }
  if (ascii(bytes, 0, 3) === "ID3" || bytes[0] === 0xff && [0xfb, 0xf3, 0xf2].includes(bytes[1])) return ["audio/mpeg", "mp3"];
  if (bytes[0] === 0xff && [0xf1, 0xf9].includes(bytes[1])) return ["audio/aac", "aac"];
  if (ascii(bytes, 0, 4) === "PK\x03\x04") return office(["docx", "xlsx", "pptx"]);
  if (bytes.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))) return office(["doc", "xls", "ppt"]);
  if (extension === "txt" && !bytes.includes(0)) return ["text/plain", "txt"];
  return null;
}
export const fileName = (name, extension) => {
  const base = String(name || "").split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f"<>|:*?\u202a-\u202e\u2066-\u2069]/g, "").replace(/\.[^.]*$/, "").trim().slice(0, 120);
  return `${base || "file"}.${extension}`;
};
export function checkUpload(file) {
  if (!file?.buffer?.length) throw new ApiError(400, "Choose a file to send.");
  // Multer reads the name as Latin-1; browsers send UTF-8.
  const name = Buffer.from(file.originalname || "", "latin1").toString("utf8"), found = sniffFile(file.buffer, name);
  if (!found) throw new ApiError(400, "This file type is not supported. Send a JPG, PNG, PDF, Office document, text, MP4, 3GP or audio file.");
  const [mimeType, extension] = found, kind = /^(image|video|audio)\//.exec(mimeType)?.[1] || "document";
  if (kind === "image" && file.buffer.length > 5 * MB) throw new ApiError(400, "Images can be up to 5 MB on WhatsApp.");
  return { mimeType, extension, kind, size: file.buffer.length, name: fileName(name, extension) };
}
