import { sodium } from './sodium.js';
import { utf8ToBytes } from './general.js';

/**
 * Return a 32-byte BLAKE2b-256 digest of a string or byte array.
 *
 * String input is encoded as UTF-8 and hashed with libsodium's
 * `crypto_generichash`; `Uint8Array` input is hashed as-is.
 *
 * @param input - UTF-8 string or bytes to hash.
 * @returns 32-byte digest.
 */
export function hash(input: string | Uint8Array): Uint8Array {
  const bytes = typeof input === 'string' ? utf8ToBytes(input) : input;

  return sodium.crypto_generichash(32, bytes, null);
}
