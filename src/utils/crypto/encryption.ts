import { sodium } from './sodium.js';
import {
  bytesToUtf8,
  canonicalStringify,
  hex,
  hexToUint8,
  utf8ToBytes,
} from './general.js';

const CHACHA20_POLY1305_NONCE_BYTES = 12;
const SCRYPT_SALT_BYTES = 16;

/**
 * Encrypt a JSON object with a symmetric key using ChaCha20-Poly1305.
 * @param keyHex - 32-byte key as hex string
 * @param nonceHex - 12-byte nonce as hex string
 * @param data - JSON object to encrypt
 * @returns ciphertext as hex string
 */
export async function encryptJSON(
  keyHex: string,
  nonceHex: string,
  data: unknown,
): Promise<string> {
  const key = hexToUint8(keyHex);
  const nonce = hexToUint8(nonceHex);

  if (nonce.length !== CHACHA20_POLY1305_NONCE_BYTES) {
    throw new Error(
      `Invalid nonce length: expected 12 bytes for ChaCha20-Poly1305, got ${nonce.length}`,
    );
  }

  const plaintext = utf8ToBytes(canonicalStringify(data));

  const ciphertext = sodium.crypto_aead_chacha20poly1305_ietf_encrypt(
    plaintext,
    null,
    null,
    nonce,
    key,
  );

  return hex(ciphertext);
}

/**
 * Decrypt a JSON object with a symmetric key using ChaCha20-Poly1305.
 * @param keyHex - 32-byte key as hex string
 * @param nonceHex - 12-byte nonce as hex string
 * @param ciphertextHex - Ciphertext as hex string
 * @returns decrypted JSON
 */
export async function decryptJSON<T = unknown>(
  keyHex: string,
  nonceHex: string,
  ciphertextHex: string,
): Promise<T> {
  const key = hexToUint8(keyHex);
  const nonce = hexToUint8(nonceHex);

  if (nonce.length !== CHACHA20_POLY1305_NONCE_BYTES) {
    throw new Error(
      `Invalid nonce length: expected 12 bytes for ChaCha20-Poly1305, got ${nonce.length}`,
    );
  }

  const ciphertext = hexToUint8(ciphertextHex);

  let plaintext: Uint8Array;
  try {
    plaintext = sodium.crypto_aead_chacha20poly1305_ietf_decrypt(
      null,
      ciphertext,
      null,
      nonce,
      key,
    );
  } catch {
    // crypto_aead_chacha20poly1305_ietf_decrypt throws when the ciphertext or
    // authentication tag does not verify.
    throw new Error(
      'Decryption failed: invalid tag (authentication tag verification failed)',
    );
  }

  return JSON.parse(bytesToUtf8(plaintext)) as T;
}

/**
 * Derive a symmetric key from a password using the scrypt key derivation function.
 * By default the key length is 32 to match the required length for ChaCha20-Poly1305.
 *
 * @param password - The password to derive the key from.
 * @param salt - A unique salt for key derivation (must be 16 bytes).
 * @param [keyLen=32] - Desired length of the derived key in bytes.
 * @returns - The derived symmetric key.
 *
 * @example
 * const salt = await randomSalt(); // 16 bytes
 * const key = await deriveKeyFromPassword('myPassword123', salt, 32);
 */
export async function deriveKeyFromPassword(
  password: string | Uint8Array,
  salt: Uint8Array,
  keyLen: number = 32,
): Promise<Uint8Array> {
  if (salt.length !== SCRYPT_SALT_BYTES) {
    throw new Error(
      `Invalid salt length: expected 16 bytes, got ${salt.length}`,
    );
  }

  const passwordBytes =
    typeof password === 'string' ? utf8ToBytes(password) : password;

  return sodium.crypto_pwhash_scryptsalsa208sha256_ll(
    passwordBytes,
    salt,
    8192, // N - CPU/memory cost
    8, // r - block size
    1, // p - parallelism
    keyLen, // output length
  );
}
