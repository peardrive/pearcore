import {
  hex,
  hash,
  signJSON,
  encryptJSON,
  decryptJSON,
  randomNonce,
  verifySignedJSON,
  verifySignedString,
  canonicalStringify,
} from '@/utils/crypto';
import { nonceIsValid, now, spaceSecretIsValid } from '@/utils/general.js';
import type { ProtocolRecord } from '@/utils/general.js';
import { computeMessageId } from '@/utils/message.js';
import type {
  BaseMessageInput,
  ProtocolMessageHeader,
  SignedProtocolMessage,
} from './types/base.js';
import type {
  DeliveredMessage,
  StoredMessageLike,
} from './types/message.js';

/**
 * Generates deterministic nonce from object payload
 * @param payload - The payload used to derive the nonce.
 * @returns A 24 character hex string as nonce.
 */
export function generateNonceFromPayoad(payload: unknown): string {
  const str = canonicalStringify(payload);
  const payloadHash = hex(hash(str));
  return payloadHash.slice(0, 24); // only the first 24 characters
}

/**
 * Verify a signed message.
 * @param message - The full signed message
 * @returns True if the signature is valid, false otherwise
 */
export async function verifyMessageSignature(
  message: ProtocolRecord,
): Promise<boolean> {
  if (!message.signature || !message.publicKey) {
    throw new Error('Message missing signature or publicKey');
  }

  if (typeof message.signature !== 'string') {
    return false;
  }

  const hexRegex = /^[0-9a-fA-F]+$/;
  if (!hexRegex.test(message.signature) || message.signature.length % 2 !== 0) {
    return false;
  }

  const { signature, ...messageContext } = message;

  const isValid = await verifySignedJSON(
    messageContext,
    signature,
    messageContext.publicKey,
  );
  return isValid;
}

/**
 * Encrypt a message payload using the space secret.
 *
 * @param params - Input parameters.
 * @param params.payload - Plain JSON payload
 * @param params.spaceSecret - 32-byte hex symmetric key
 * @param params.nonce - 24 character hex string as cipher nonce.
 *
 * @returns Encrypted payload, or `null` when encryption fails.
 */
export async function encryptPayload({
  payload,
  spaceSecret,
  nonce,
}: {
  payload: unknown;
  spaceSecret: string;
  nonce: string;
}): Promise<string | null> {
  if (!nonceIsValid(nonce)) throw new Error('nonce is invalid');
  if (!spaceSecretIsValid(spaceSecret))
    throw new Error('spaceSecret is invalid');

  try {
    const encrypted = await encryptJSON(spaceSecret, nonce, payload);

    return encrypted;
  } catch {
    return null;
  }
}

/**
 * Decrypt a message payload using the space secret.
 *
 * @param params - Input parameters.
 * @param params.payload - Encrypted payload (hex/base64 depending on your encryptJSON output)
 * @param params.spaceSecret - 32-byte hex symmetric key
 * @param params.nonce - 12-byte hex nonce used during encryption
 *
 * @returns Decrypted JSON payload
 */
export async function decryptPayload({
  payload,
  spaceSecret,
  nonce,
}: {
  payload: string;
  spaceSecret: string;
  nonce: string;
}): Promise<unknown | null> {
  if (!nonceIsValid(nonce)) throw new Error('nonce is invalid');
  if (!spaceSecretIsValid(spaceSecret))
    throw new Error('spaceSecret is invalid');

  try {
    const decrypted = await decryptJSON(spaceSecret, nonce, payload);

    return decrypted;
  } catch {
    return null;
  }
}

/**
 * Create a signed base message.
 * If nonce or timestamp are not provided, they are generated.
 *
 * @param params - Input parameters.
 * @param params.type - Message type
 * @param params.topic - Topic name
 * @param params.publicKey - Ed25519 public key
 * @param params.secretKey - Ed25519 secret key (64 bytes)
 * @param params.payload - Message payload
 * @param [params.nonce] - Hex string
 * @param [params.timestamp]
 *
 * @returns Signed message
 */
export async function createBaseMessage<Payload>({
  type,
  topic,
  publicKey,
  secretKey,
  payload,
  nonce,
  timestamp,
}: BaseMessageInput<Payload>): Promise<SignedProtocolMessage<Payload>> {
  if (!type) throw new Error('type is required');
  if (!topic) throw new Error('topic is required');
  if (!publicKey) throw new Error('publicKey is required');
  if (!secretKey) throw new Error('secretKey is required');

  const finalNonce = nonce ?? hex(randomNonce());
  const finalTimestamp = timestamp ?? now();

  const unsignedMsg = {
    type,
    topic,
    publicKey,
    nonce: finalNonce,
    timestamp: finalTimestamp,
    payload,
  };

  const signature = await signJSON(unsignedMsg, secretKey);

  return {
    ...unsignedMsg,
    signature,
  };
}

/**
 * Rebuilds the exact string that was signed for a message.
 *
 * The signature covers the canonical JSON of all unsigned fields. Header values are
 * canonicalized and sorted by key here. The payload is already canonical JSON, so it
 * is inserted directly without parsing or serializing it again.
 *
 * @param header - Unsigned message fields.
 * @param canonicalPayload - Canonical JSON of the payload.
 */
export function buildCanonicalMessageString(
  header: ProtocolMessageHeader,
  canonicalPayload: string,
): string {
  const entries: Array<[string, string]> = Object.entries(header).map(
    ([key, value]) => [key, canonicalStringify(value)],
  );
  entries.push(['payload', canonicalPayload]);
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  return `{${entries
    .map(([key, value]) => `${canonicalStringify(key)}:${value}`)
    .join(',')}}`;
}

/**
 * Verifies a signature using the message header and canonical payload JSON.
 * The payload is not parsed or re-serialized. Header fields must already be validated.
 *
 * @param header - Unsigned message fields.
 * @param canonicalPayload - Canonical JSON of the payload.
 * @param signature - Hex signature of the canonical message string.
 */
export async function verifyCanonicalMessageSignature(
  header: ProtocolMessageHeader,
  canonicalPayload: string,
  signature: string,
): Promise<boolean> {
  try {
    return await verifySignedString(
      buildCanonicalMessageString(header, canonicalPayload),
      signature,
      header.publicKey,
    );
  } catch (error) {
    return false;
  }
}

/**
 * Converts a stored message row into the form carried by `NegentropyContentDelivery`.
 * The canonical payload string is forwarded as-is: the provider never parses it.
 * The topic is not repeated: it is the topic of the carrying message.
 * @param record - Row of the messages table.
 */
export function toDeliverableMessage(
  record: StoredMessageLike,
): DeliveredMessage {
  return {
    type: record.type,
    publicKey: record.ownerPublicKey,
    nonce: record.nonce,
    timestamp: record.messageTimestamp,
    signature: record.signature,
    canonicalPayload: record.payload,
  };
}

/**
 * Network-wide id of a delivered message (same derivation as stored records).
 *
 * @param message - Delivered message whose id is computed.
 */
export function computeDeliveredMessageId(
  message: Pick<
    DeliveredMessage,
    'type' | 'publicKey' | 'nonce' | 'timestamp' | 'canonicalPayload'
  >,
): string {
  return computeMessageId({
    type: message.type,
    publicKey: message.publicKey,
    timestamp: message.timestamp,
    nonce: message.nonce,
    payload: message.canonicalPayload,
  });
}

/**
 * Verifies the original author's signature of a delivered message.
 * @param topic - Topic of the carrying message (the space topic).
 * @param message - Delivered message, see `toDeliverableMessage`.
 */
export function verifyDeliveredMessage(
  topic: string,
  message: DeliveredMessage,
): Promise<boolean> {
  return verifyCanonicalMessageSignature(
    {
      type: message.type,
      topic,
      publicKey: message.publicKey,
      nonce: message.nonce,
      timestamp: message.timestamp,
    },
    message.canonicalPayload,
    message.signature,
  );
}