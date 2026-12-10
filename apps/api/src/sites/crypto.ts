// Signatures the sites need (D84), with node:crypto's Ed25519 -- no extra dependency.
//   NKeys: a site's zc-agent enrolls with a NATS user public key ("U..." = base32 of prefix byte + 32-byte
//   Ed25519 key + CRC16) and proves it holds the private key by signing its one-time code.
//   Release manifests: tools/zc-release signs the manifest bytes with an offline Ed25519 key; the public keys
//   allowed to sign are the platform setting sites.releaseKeys (base64, one per line).
import { createPublicKey, verify } from "node:crypto";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

function base32Decode(s: string): Uint8Array | null {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of s) {
    const i = B32.indexOf(ch);
    if (i < 0) return null;
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

// CRC-16/XMODEM, what NKeys append (little-endian).
function crc16(data: Uint8Array) {
  let crc = 0;
  for (const b of data) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

const PREFIX_USER = 20 << 3; // "U"

// The raw 32-byte Ed25519 key of a NATS user public key, or null if it isn't one.
export function userNkeyRaw(nkey: string): Uint8Array | null {
  if (!/^U[A-Z2-7]{55}$/.test(nkey)) return null;
  const raw = base32Decode(nkey);
  if (!raw || raw.length !== 35 || raw[0] !== PREFIX_USER) return null;
  const body = raw.subarray(0, 33);
  const crc = raw[33]! | (raw[34]! << 8);
  if (crc16(body) !== crc) return null;
  return raw.subarray(1, 33);
}

export function ed25519Verify(rawKey: Uint8Array, data: Uint8Array | string, sig: Uint8Array) {
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(rawKey)]), format: "der", type: "spki" });
    return verify(null, typeof data === "string" ? Buffer.from(data) : Buffer.from(data), key, Buffer.from(sig));
  } catch {
    return false;
  }
}

// base64 or base64url, padded or not
export function b64(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/_-]+=*$/.test(s)) return null;
  return Uint8Array.from(Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64"));
}

export function verifyNkeySignature(nkey: string, data: string, sigB64: string) {
  const key = userNkeyRaw(nkey);
  const sig = b64(sigB64);
  return !!key && !!sig && sig.length === 64 && ed25519Verify(key, data, sig);
}
