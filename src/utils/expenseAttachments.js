// Attachment metadata only. This module never initializes a storage client.
export const expenseReceiptFileName = receipt => {
  let name = receipt?.fileName;
  if (!name && receipt?.url) { try { name = decodeURIComponent(new URL(receipt.url).pathname.split("/").at(-1)); } catch {} }
  return typeof name === "string" ? name.split(/[\\/]/).at(-1).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 255) : undefined;
};
export const expenseReceiptUpload = file => ({ url: file.path, publicId: file.filename,
  fileName: expenseReceiptFileName({ fileName: file.originalname }), mimeType: file.mimetype, size: file.size });
export const expenseReceiptDto = (receipt, url) => ({ url, fileName: expenseReceiptFileName(receipt) });
