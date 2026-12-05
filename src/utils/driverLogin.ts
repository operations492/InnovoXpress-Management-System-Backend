import { randomInt } from 'node:crypto';
import { env } from '../config/env.js';

/**
 * Drivers' app logins are generated, not typed: nobody invents an address or a
 * password, and the address can never collide with a real mailbox.
 */

/** No i, l, o, 0 or 1 — nothing that reads two ways when spoken or copied by hand. */
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/**
 * `k7mp-r4xq-h9tw`: lowercase so it types easily on a phone, three groups so it
 * can be read out over a call. 12 symbols from 31 is about 59 bits.
 */
export function generatePassword(): string {
  const group = () =>
    Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return [group(), group(), group()].join('-');
}

/**
 * `drv-009@drivers.innovoxpress.com` from the driver code. `attempt` adds a
 * suffix (`drv-009-2@…`) for the rare case an old login still holds the address.
 */
export function loginEmailFor(codeOrName: string, attempt = 0): string {
  const local =
    codeOrName
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '') // Ä -> A, not "a-"
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'driver';
  return `${local}${attempt > 0 ? `-${attempt + 1}` : ''}@${env.DRIVER_LOGIN_DOMAIN}`;
}
