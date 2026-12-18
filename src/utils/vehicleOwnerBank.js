import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

function bankKey() {
  const secret = process.env.EXPENSE_ENC_KEY;
  if (!secret || secret.length < 32 || secret === "dev-only-expense-key-change-me") {
    throw new Error("Bank encryption is not configured; set the existing EXPENSE_ENC_KEY");
  }
  // Same secret and AES-GCM convention as expenses/employees, with a distinct
  // purpose so another feature's ciphertext cannot be mistaken for this one.
  return createHmac("sha256", secret).update("mysawari:vehicle-owner-bank:v1").digest();
}

export const maskVehicleOwnerAccount = last4 => last4 ? `••••${last4}` : "";

export function encryptVehicleOwnerAccount(value) {
  if (value == null || typeof value === "string" && !value.trim()) return { encrypted: undefined, last4: "" };
  if (typeof value !== "string" || !/^\d{9,18}$/.test(value.trim())) {
    throw new TypeError("Account number must be a string containing 9–18 digits");
  }
  const clean = value.trim(), iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", bankKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(clean, "utf8"), cipher.final()]);
  return { encrypted: [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString("base64")).join("."), last4: clean.slice(-4) };
}

export function decryptVehicleOwnerAccount(payload) {
  if (!payload) return "";
  try {
    const [iv, tag, ciphertext] = payload.split(".").map(part => Buffer.from(part, "base64"));
    const decipher = createDecipheriv("aes-256-gcm", bankKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Bank account could not be decrypted");
  }
}
