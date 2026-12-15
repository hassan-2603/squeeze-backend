import crypto from 'node:crypto';
import { env } from '../config/env.js';

/**
 * Standard Fernet (AES-128-CBC + PKCS7 + HMAC-SHA256) implementation
 * 100% wire-compatible with Python `cryptography.fernet.Fernet` keys
 * (`CREDENTIAL_ENCRYPTION_KEY` = 32 random bytes encoded as URL-safe base64).
 */
function resolveFernetKeys(customKey?: string): { signingKey: Buffer; encryptionKey: Buffer } {
  const raw = (customKey ?? env.CREDENTIAL_ENCRYPTION_KEY).trim();
  let keyBytes: Buffer;

  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    keyBytes = Buffer.from(raw, 'hex');
  } else {
    // URL-safe base64 decode (accepts standard or url-safe base64 with/without padding)
    const normalized = raw.replace(/-/g, '+').replace(/_/g, '/');
    keyBytes = Buffer.from(normalized, 'base64');
  }

  if (keyBytes.length !== 32) {
    throw new Error(
      'CREDENTIAL_ENCRYPTION_KEY must decode to exactly 32 bytes (Fernet base64url key or 64-char hex).'
    );
  }

  return {
    signingKey: keyBytes.subarray(0, 16),
    encryptionKey: keyBytes.subarray(16, 32),
  };
}

export function generateFernetKey(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function encryptSecret(plaintext: string, customKey?: string): string {
  const { signingKey, encryptionKey } = resolveFernetKeys(customKey);
  const version = Buffer.from([0x80]);
  const timestamp = Buffer.alloc(8);
  timestamp.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)));
  const iv = crypto.randomBytes(16);

  const cipher = crypto.createCipheriv('aes-128-cbc', encryptionKey, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);

  const payload = Buffer.concat([version, timestamp, iv, ciphertext]);
  const hmac = crypto.createHmac('sha256', signingKey).update(payload).digest();

  return Buffer.concat([payload, hmac]).toString('base64url');
}

export function decryptSecret(token: string, customKey?: string): string {
  const { signingKey, encryptionKey } = resolveFernetKeys(customKey);
  const normalized = token.replace(/-/g, '+').replace(/_/g, '/');
  const data = Buffer.from(normalized, 'base64');

  if (data.length < 1 + 8 + 16 + 16 + 32 || data[0] !== 0x80) {
    throw new Error('Invalid Fernet token format.');
  }

  const payload = data.subarray(0, data.length - 32);
  const receivedHmac = data.subarray(data.length - 32);
  const expectedHmac = crypto.createHmac('sha256', signingKey).update(payload).digest();

  if (!crypto.timingSafeEqual(receivedHmac, expectedHmac)) {
    throw new Error('Invalid Fernet token HMAC signature.');
  }

  const iv = payload.subarray(9, 25);
  const ciphertext = payload.subarray(25);
  const decipher = crypto.createDecipheriv('aes-128-cbc', encryptionKey, iv);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

export function maskSecret(value: string | null | undefined): string {
  if (!value) return '';
  const trimmed = value.trim();
  if (trimmed.length <= 4) return '****';
  if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}****${trimmed.slice(-2)}`;
  return `${trimmed.slice(0, 3)}****${trimmed.slice(-3)}`;
}

/**
 * Resolves either a 6-digit TOTP code directly or generates the current 6-digit
 * RFC 6238 TOTP from a Base32 secret (identical to pyotp.TOTP(secret).now()).
 */
export function resolveTotp(totpOrSecret: string, nowMs: number = Date.now()): string {
  const cleaned = totpOrSecret.trim().replace(/\s+/g, '');
  if (/^\d{6}$/.test(cleaned)) {
    return cleaned;
  }

  const secretBytes = base32Decode(cleaned.toUpperCase());
  const counter = BigInt(Math.floor(nowMs / 1000 / 30));
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(counter);

  const hmac = crypto.createHmac('sha1', secretBytes).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  return String(binary % 1_000_000).padStart(6, '0');
}

function base32Decode(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const cleaned = input.replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (const ch of cleaned) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) {
      throw new Error('Invalid Base32 character in TOTP secret.');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/**
 * Computes next 06:00:00 AM IST normalized to UTC:
 * - If current IST time < 06:00, returns today 06:00:00 IST (00:30:00 UTC).
 * - Otherwise returns tomorrow 06:00:00 IST.
 */
export function computeNextSixAmIstUtc(now: Date = new Date()): Date {
  const IST_OFFSET_MS = (5 * 60 + 30) * 60_000;
  const istShifted = new Date(now.getTime() + IST_OFFSET_MS);
  const year = istShifted.getUTCFullYear();
  const month = istShifted.getUTCMonth();
  const day = istShifted.getUTCDate();
  const hour = istShifted.getUTCHours();

  const targetDay = hour < 6 ? day : day + 1;
  // 06:00:00 IST in UTC = Date.UTC(year, month, targetDay, 6, 0, 0) - IST_OFFSET_MS
  return new Date(Date.UTC(year, month, targetDay, 6, 0, 0) - IST_OFFSET_MS);
}
