// Secrets at rest (apps/docs/src/content/docs/engineering/decisions.md D4): AES-256-GCM with SECRETS_KEY (base64, 32
// bytes; `openssl rand -base64 32`). Stored form: "v1:<iv b64>:<ciphertext||tag b64>". The Go
// adapters decrypt the same format with the same key (packages/go-infra/secrets). Fails closed:
// no key, no encryption -- a secret is never silently stored in plaintext.
import { createCipheriv, createDecipheriv, randomBytes } from "crypto";

function key(): Buffer {
  const raw = process.env.SECRETS_KEY;
  if (!raw) throw new Error("SECRETS_KEY is not set -- cannot store secrets (see .env.example)");
  const k = Buffer.from(raw, "base64");
  if (k.length !== 32) throw new Error("SECRETS_KEY must be 32 bytes, base64-encoded");
  return k;
}

export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return `v1:${iv.toString("base64")}:${ct.toString("base64")}`;
}

export function decryptSecret(stored: string): string {
  const [version, ivB64, ctB64] = stored.split(":");
  if (version !== "v1" || !ivB64 || !ctB64) throw new Error("unrecognized secret format");
  const data = Buffer.from(ctB64, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(data.subarray(data.length - 16));
  return Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString("utf8");
}
