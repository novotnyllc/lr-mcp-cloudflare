import type { HmacDomainInfo } from "../types.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** Fixed 32-byte zero salt for RFC 5869 HKDF domain separation over a high-entropy secret. */
const HKDF_ZERO_SALT = new Uint8Array(32);

const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;

export type VerifyTokenResult<T> =
  | { ok: true; payload: T }
  | { ok: false; reason: "malformed" | "invalid_signature" | "expired" };

/**
 * Encodes bytes as unpadded URL-safe Base64 (RFC 4648 §5).
 */
export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Decodes unpadded URL-safe Base64 strictly; returns `null` if invalid.
 */
export function fromBase64Url(input: string): Uint8Array<ArrayBuffer> | null {
  if (input.length === 0 || !BASE64URL_REGEX.test(input)) return null;
  const remainder = input.length % 4;
  if (remainder === 1) return null;
  const base64 = input.replace(/-/g, "+").replace(/_/g, "/") + (remainder === 0 ? "" : "=".repeat(4 - remainder));
  try {
    const binary = atob(base64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Derives a domain-separated HMAC-SHA256 CryptoKey via Web Crypto HKDF-SHA256.
 */
export async function deriveHmacKey(
  secret: string,
  info: HmacDomainInfo,
): Promise<CryptoKey> {
  if (!secret) {
    throw new Error("HMAC derivation requires a non-empty secret");
  }
  const ikm = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: HKDF_ZERO_SALT,
      info: encoder.encode(info),
    },
    ikm,
    {
      name: "HMAC",
      hash: "SHA-256",
      length: 256,
    },
    false,
    ["sign", "verify"],
  );
}

/**
 * Signs a JSON payload with an HKDF-derived HMAC-SHA256 key, returning `<b64url(payload)>.<b64url(sig)>`.
 */
export async function signToken<T extends { exp: number }>(
  secret: string,
  info: HmacDomainInfo,
  payload: T,
): Promise<string> {
  const key = await deriveHmacKey(secret, info);
  const encodedPayload = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const sigBuffer = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(encodedPayload),
  );
  const encodedSig = toBase64Url(new Uint8Array(sigBuffer));
  return `${encodedPayload}.${encodedSig}`;
}

/**
 * Verifies an HKDF-HMAC-SHA256 token using constant-time `crypto.subtle.verify`.
 */
export async function verifyToken<T extends { exp: number }>(
  secret: string,
  info: HmacDomainInfo,
  token: string,
  nowSeconds?: number,
): Promise<VerifyTokenResult<T>> {
  if (typeof token !== "string") {
    return { ok: false, reason: "malformed" };
  }
  const dotIndex = token.indexOf(".");
  if (dotIndex <= 0 || dotIndex === token.length - 1 || token.indexOf(".", dotIndex + 1) !== -1) {
    return { ok: false, reason: "malformed" };
  }

  const encodedPayload = token.slice(0, dotIndex);
  const encodedSig = token.slice(dotIndex + 1);

  const sigBytes = fromBase64Url(encodedSig);
  if (!sigBytes) {
    return { ok: false, reason: "malformed" };
  }

  const payloadBytes = fromBase64Url(encodedPayload);
  if (!payloadBytes) {
    return { ok: false, reason: "malformed" };
  }

  const key = await deriveHmacKey(secret, info);
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes,
    encoder.encode(encodedPayload),
  );
  if (!valid) {
    return { ok: false, reason: "invalid_signature" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(payloadBytes));
  } catch {
    return { ok: false, reason: "malformed" };
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    typeof (parsed as { exp?: unknown }).exp !== "number" ||
    !Number.isFinite((parsed as { exp: number }).exp)
  ) {
    return { ok: false, reason: "malformed" };
  }

  const now = nowSeconds ?? Math.floor(Date.now() / 1000);
  if ((parsed as { exp: number }).exp <= now) {
    return { ok: false, reason: "expired" };
  }

  return { ok: true, payload: parsed as T };
}

const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;

/**
 * Derives a domain-separated AES-256-GCM CryptoKey via Web Crypto HKDF-SHA256.
 * Uses a distinct HKDF info suffix (`:aes-gcm-v1`) from HMAC derivation so
 * encryption and MAC keys are always cryptographically independent.
 */
export async function deriveAesGcmKey(
  secret: string,
  info: HmacDomainInfo,
): Promise<CryptoKey> {
  if (!secret) {
    throw new Error("AES-GCM derivation requires a non-empty secret");
  }
  const ikm = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: HKDF_ZERO_SALT,
      info: encoder.encode(`${info}:aes-gcm-v1`),
    },
    ikm,
    {
      name: "AES-GCM",
      length: 256,
    },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * Encrypts and authenticates a JSON payload with HKDF-derived AES-256-GCM
 * (random 96-bit IV + ciphertext + 128-bit GCM tag, base64url encoded).
 */
export async function sealToken<T extends { exp: number }>(
  secret: string,
  info: HmacDomainInfo,
  payload: T,
): Promise<string> {
  const key = await deriveAesGcmKey(secret, info);
  const iv = crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES));
  const plaintext = encoder.encode(JSON.stringify(payload));
  const cipherBuffer = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: encoder.encode(info),
    },
    key,
    plaintext,
  );
  const cipherBytes = new Uint8Array(cipherBuffer);
  const combined = new Uint8Array(AES_GCM_IV_BYTES + cipherBytes.byteLength);
  combined.set(iv, 0);
  combined.set(cipherBytes, AES_GCM_IV_BYTES);
  return toBase64Url(combined);
}

/**
 * Decrypts and authenticates an HKDF-AES-256-GCM sealed token.
 */
export async function openToken<T extends { exp: number }>(
  secret: string,
  info: HmacDomainInfo,
  token: string,
  nowSeconds?: number,
): Promise<VerifyTokenResult<T>> {
  if (typeof token !== "string") {
    return { ok: false, reason: "malformed" };
  }
  const combined = fromBase64Url(token);
  if (
    !combined ||
    combined.byteLength < AES_GCM_IV_BYTES + AES_GCM_TAG_BYTES ||
    toBase64Url(combined) !== token
  ) {
    return { ok: false, reason: "malformed" };
  }

  const iv = combined.subarray(0, AES_GCM_IV_BYTES);
  const ciphertext = combined.subarray(AES_GCM_IV_BYTES);
  const key = await deriveAesGcmKey(secret, info);

  let plaintextBuffer: ArrayBuffer;
  try {
    plaintextBuffer = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: encoder.encode(info),
      },
      key,
      ciphertext,
    );
  } catch {
    return { ok: false, reason: "invalid_signature" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(new Uint8Array(plaintextBuffer)));
  } catch {
    return { ok: false, reason: "malformed" };
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    typeof (parsed as { exp?: unknown }).exp !== "number" ||
    !Number.isFinite((parsed as { exp: number }).exp)
  ) {
    return { ok: false, reason: "malformed" };
  }

  const now = nowSeconds ?? Math.floor(Date.now() / 1000);
  if ((parsed as { exp: number }).exp <= now) {
    return { ok: false, reason: "expired" };
  }

  return { ok: true, payload: parsed as T };
}

/**
 * Computes a lowercase hex SHA-256 digest using Web Crypto.
 */
export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes: Uint8Array<ArrayBuffer> =
    typeof data === "string"
      ? encoder.encode(data)
      : new Uint8Array(data);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
