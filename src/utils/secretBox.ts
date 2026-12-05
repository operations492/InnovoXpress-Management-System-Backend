import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { env } from '../config/env.js';

/**
 * Reversible encryption for the one secret this API must be able to show again:
 * a driver's app password, which admins read back on the Drivers page.
 *
 * AES-256-GCM, so a tampered value fails to open rather than opening to garbage.
 * The key is derived from DRIVER_PASSWORD_KEY, or from the service-role key when
 * that is unset; both live only in the server's environment, never the database.
 * Changing the key makes stored values unreadable — they then read as "not on
 * record" and an admin generates new passwords; nothing else breaks.
 */
const KEY = createHash('sha256')
  .update(`innovo:driver-app-password:${env.DRIVER_PASSWORD_KEY ?? env.SUPABASE_SERVICE_ROLE_KEY}`)
  .digest();

const b64 = (b: Buffer) => b.toString('base64url');

/** Seal a secret as `v1.<iv>.<tag>.<ciphertext>`. */
export function seal(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', KEY, iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', b64(iv), b64(cipher.getAuthTag()), b64(body)].join('.');
}

/** Open a sealed value; null when absent, tampered or sealed under another key. */
export function unseal(sealed: string | null | undefined): string | null {
  if (!sealed) return null;
  const [version, iv, tag, body] = sealed.split('.');
  if (version !== 'v1' || !iv || !tag || !body) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', KEY, Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(body, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return null;
  }
}
