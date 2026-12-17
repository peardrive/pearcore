import bip39 from 'bip39';
import { sodium } from './sodium.js';
import {
  canonicalStringify,
  hex,
  hexToUint8,
  utf8ToBytes,
} from './general.js';

/** An Ed25519 key pair in Hyperswarm layout: `secretKey` is `seed (32) || publicKey (32)`. */
export interface KeyPair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

/**
 * Generate a new 12-word mnemonic.
 */
export function generateMnemonic(): string {
  return bip39.generateMnemonic(128); // 128 bits entropy → 12 words
}

/**
 * Derive a 32-byte seed from a BIP39 mnemonic.
 */
export function seedFromMnemonic(mnemonic: string): Uint8Array {
  if (!bip39.validateMnemonic(mnemonic)) {
    throw new Error('Invalid mnemonic');
  }

  const seed = bip39.mnemonicToSeedSync(mnemonic);
  return seed.subarray(0, 32);
}

/**
 * Create an Ed25519 key pair from a 32-byte seed.
 *
 * `secretKey` is libsodium's 64-byte private key: `seed (32) || publicKey (32)`.
 */
export async function edKeyPairFromSeed(seed32: Uint8Array): Promise<KeyPair> {
  if (seed32.length !== 32) {
    throw new Error(`Seed must be 32 bytes, got ${seed32.length}`);
  }

  const { publicKey, privateKey } = sodium.crypto_sign_seed_keypair(seed32);

  return { publicKey, secretKey: privateKey };
}

/**
 * Validate a Ed25519 keypair.
 * @param keyPair - { publicKey: Uint8Array, secretKey: Uint8Array }
 * @returns - true if valid, throws descriptive error otherwise
 */
export function validateKeypair({
  publicKey,
  secretKey,
  seedLength = 32,
}: KeyPair & { seedLength?: number }): boolean {
  if (!publicKey || !secretKey) {
    throw new Error('publicKey and secretKey are required');
  }

  if (
    !(publicKey instanceof Uint8Array) ||
    !(secretKey instanceof Uint8Array)
  ) {
    throw new Error(
      'Invalid keyPair: publicKey, and secretKey must be Uint8Array',
    );
  }

  if (publicKey.length !== seedLength) {
    throw new Error(
      `Public key must be ${seedLength} bytes, got ${publicKey.length}`,
    );
  }

  if (secretKey.length !== seedLength * 2) {
    throw new Error(
      `Secret key must be ${seedLength * 2} bytes, got ${secretKey.length}. If you have a 32-byte seed, you must expand it: secretKey = seed + publicKey`,
    );
  }

  // secretKey layout: seed (32) || publicKey (32)
  const seed = secretKey.subarray(0, seedLength);
  const embeddedPublicKey = secretKey.subarray(seedLength);

  // 1. The seed half is 32 bytes.
  if (seed.length !== 32) {
    throw new Error('Secret key seed is not a valid Ed25519 secret key.');
  }

  // 2. Derive the public key from the seed and compare it with publicKey.
  const derivedPublicKey = sodium.crypto_sign_seed_keypair(seed).publicKey;
  if (hex(derivedPublicKey) !== hex(publicKey)) {
    throw new Error(
      'Public key does not match the seed part of secretKey. The key pair is inconsistent.',
    );
  }

  // 3. Compare the public key copy embedded in secretKey.
  if (hex(embeddedPublicKey) !== hex(publicKey)) {
    throw new Error(
      'The second half of secretKey does not match publicKey (expected layout: seed || publicKey).',
    );
  }

  return true;
}

/**
 * Sign a JSON object with an Ed25519 secret key.
 *
 * The object is serialized with `canonicalStringify` before signing. `secretKey`
 * may be a 32-byte seed, a 64-byte key, or a hex string of either.
 * @returns signature hex
 */
export async function signJSON(
  obj: unknown,
  secretKey: Uint8Array | string,
): Promise<string> {
  return signString(canonicalStringify(obj), secretKey);
}

/**
 * Sign a serialized string with an Ed25519 secret key.
 *
 * Hex strings are decoded first. A 32-byte seed is expanded to a 64-byte private
 * key with `crypto_sign_seed_keypair`; a 64-byte key is used directly. The
 * signature is produced by `crypto_sign_detached` over the UTF-8 bytes.
 *
 * @param secretKey - 64-byte Uint8Array (seed || publicKey) or 128-character hex string
 * @returns signature hex
 */
export async function signString(
  str: string,
  secretKey: Uint8Array | string,
): Promise<string> {
  // Convert hex string to Uint8Array if needed
  if (typeof secretKey === 'string') {
    secretKey = hexToUint8(secretKey);
  }

  // Expand a bare 32-byte seed to the 64-byte private key libsodium signs with.
  if (secretKey.length === 32) {
    secretKey = sodium.crypto_sign_seed_keypair(secretKey).privateKey;
  }

  if (secretKey.length !== 64) {
    throw new Error(`Invalid ed25519 secretKey length ${secretKey.length}`);
  }

  const signature = sodium.crypto_sign_detached(
    utf8ToBytes(str),
    secretKey,
  );

  return hex(signature);
}

/**
 * Verify a signed JSON object using Ed25519.
 * - Converts publicKey hex to Uint8Array if needed
 * - Validates publicKey length
 * @param publicKey - 32-byte Uint8Array or 64-character hex string
 * @returns true if signature is valid
 */
export async function verifySignedJSON(
  obj: unknown,
  signatureHex: string,
  publicKey: Uint8Array | string,
): Promise<boolean> {
  return verifySignedString(canonicalStringify(obj), signatureHex, publicKey);
}

/**
 * Verify an Ed25519 signature over an already serialized string (e.g. canonical JSON).
 * @param publicKey - 32-byte Uint8Array or 64-character hex string
 * @returns true if signature is valid
 */
export async function verifySignedString(
  str: string,
  signatureHex: string,
  publicKey: Uint8Array | string,
): Promise<boolean> {
  // Convert hex to Uint8Array if needed
  if (typeof publicKey === 'string') {
    publicKey = hexToUint8(publicKey);
  }

  const signature = hexToUint8(signatureHex);

  try {
    return sodium.crypto_sign_verify_detached(
      signature,
      utf8ToBytes(str),
      publicKey,
    );
  } catch {
    return false;
  }
}
