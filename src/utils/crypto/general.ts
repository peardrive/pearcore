import canonicalize from 'canonicalize';
import { sodium } from './sodium.js';

/**
 * Create 8 bytes big-endian Uint8 array from 64-bit number.
 */
export function u64(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), false);
  return out;
}

/**
 * Concatenate multiple buffers into single Uint8Array.
 */
export function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  let total = 0;

  for (const arr of arrays) {
    if (!(arr instanceof Uint8Array)) {
      throw new Error(`ConcatBytes received unexpected input: ${arr}`);
    }

    total += arr.length;
  }

  const buffer = new Uint8Array(total);

  let offset = 0;
  for (const arr of arrays) {
    buffer.set(arr, offset);
    offset += arr.length;
  }

  return buffer;
}

/**
 * Decode UTF-8 bytes into a string.
 */
export function bytesToUtf8(bytes: Uint8Array): string {
  return sodium.to_string(bytes);
}

/**
 * Encode a string as UTF-8 bytes.
 */
export function utf8ToBytes(value: string): Uint8Array {
  return sodium.from_string(value);
}

/**
 * Convert hex string to Uint8Array.
 */
export function hexToUint8(hexStr: string): Uint8Array {
  return sodium.from_hex(hexStr);
}

/**
 * Convert hex string to Buffer.
 */
export function hexToBuffer(hexStr: string): Buffer {
  return Buffer.from(hexStr, 'hex');
}

/**
 * Convert a Uint8Array to hex string.
 */
export function hex(bytes: Uint8Array): string {
  return sodium.to_hex(bytes);
}

/**
 * Convert a Uint8Array into a UTF-8 string.
 */
export const toUTF8 = (buffer: Uint8Array): string => sodium.to_string(buffer);

/**
 * Base64 encode a Uint8Array using the standard (padded) alphabet.
 */
export const toBase64 = (u8: Uint8Array): string =>
  sodium.to_base64(u8, sodium.base64_variants.ORIGINAL);

/**
 * Base64 decode to Uint8Array using the standard (padded) alphabet.
 */
export const fromBase64 = (s: string): Uint8Array =>
  sodium.from_base64(s, sodium.base64_variants.ORIGINAL);

/**
 * Deterministically stringify a JSON-compatible value with stable key ordering.
 * Ensures identical byte output for logically equivalent objects (used for hashing/signing).
 * @param object - JSON-serializable value
 * @returns Canonical JSON string
 */
export function canonicalStringify(object: unknown): string {
  const canonical = canonicalize(object);

  if (canonical === undefined) {
    throw new TypeError(
      'canonicalStringify received a value that cannot be serialized to JSON',
    );
  }

  return canonical;
}

/**
 * Generate a cryptographically secure random secret key (hex encoded)
 *
 * @param bytes - Number of random bytes to generate
 * @returns Hex-encoded random key
 * @throws {TypeError} If bytes is not a positive integer
 */
export function generateRandomSecretKey(bytes: number = 32): string {
  if (!Number.isInteger(bytes) || bytes <= 0) {
    throw new TypeError('bytes must be a positive integer');
  }

  return hex(sodium.randombytes_buf(bytes));
}

/**
 * Random secret generator
 */
export function randomSecret(): Uint8Array {
  return sodium.randombytes_buf(12);
}

/**
 * Random nonce generator
 */
export function randomNonce(): Uint8Array {
  return sodium.randombytes_buf(12);
}

/**
 * Generate a random salt for password key derivation.
 */
export async function randomSalt(): Promise<Uint8Array> {
  return sodium.randombytes_buf(16);
}
