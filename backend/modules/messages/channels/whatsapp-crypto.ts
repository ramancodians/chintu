import crypto from 'node:crypto';

// Ported from ../d10/backend/services/whatsapp-web-auth-crypto.ts and
// ../d10/backend/services/whatsapp-onboarding/token-crypto.ts. Same versioned
// AES-256-GCM format; one key (WHATSAPP_ENCRYPTION_KEY) with a distinct AAD per use.

const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const WEB_AUTH_AAD = Buffer.from('d10:whatsapp-web-auth:v1', 'utf8');
const ACCESS_TOKEN_AAD = Buffer.from('d10:whatsapp-access-token:v1', 'utf8');

export function whatsAppEncryptionKey(): string {
  return process.env.WHATSAPP_ENCRYPTION_KEY || '';
}

function keyFor(encodedKey: string): Buffer {
  if (!encodedKey) throw new Error('WHATSAPP_ENCRYPTION_KEY is not configured');
  const key = Buffer.from(encodedKey, 'base64');
  if (key.length !== 32) throw new Error('WHATSAPP_ENCRYPTION_KEY must be a base64-encoded 32-byte key');
  return key;
}

function encrypt(value: string, encodedKey: string, aad: Buffer) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, keyFor(encodedKey), iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return [
    VERSION,
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    ciphertext.toString('base64url'),
  ].join('.');
}

function decrypt(value: string, encodedKey: string, aad: Buffer) {
  const [version, iv, tag, ciphertext, extra] = value.split('.');
  if (version !== VERSION || !iv || !tag || !ciphertext || extra)
    throw new Error('Malformed WhatsApp ciphertext');
  const decipher = crypto.createDecipheriv(ALGORITHM, keyFor(encodedKey), Buffer.from(iv, 'base64url'));
  decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return decipher.update(Buffer.from(ciphertext, 'base64url'), undefined, 'utf8') + decipher.final('utf8');
}

export const encryptWhatsAppWebAuth = (value: string, key: string) => encrypt(value, key, WEB_AUTH_AAD);
export const decryptWhatsAppWebAuth = (value: string, key: string) => decrypt(value, key, WEB_AUTH_AAD);

export function encryptWhatsAppToken(token: string, key: string): string {
  if (!token) throw new Error('Cannot encrypt an empty WhatsApp access token');
  return encrypt(token, key, ACCESS_TOKEN_AAD);
}
export const decryptWhatsAppToken = (value: string, key: string) => decrypt(value, key, ACCESS_TOKEN_AAD);
