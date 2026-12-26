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
import { computeMessageId } from '@/utils/message.js';
import type { ProtocolRecord } from './helpers.js';
import type {
  BaseMessageInput,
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
 * @param [params.payload]
 * @param [params.nonce] - Hex string
 * @param [params.timestamp]
 *
 * @returns Signed message
 */
export function createBaseMessage<Payload>(
  params: BaseMessageInput<Payload> & { payload: Payload },
): Promise<SignedProtocolMessage<Payload>>;
export function createBaseMessage(
  params: BaseMessageInput,
): Promise<SignedProtocolMessage<unknown | null>>;
export async function createBaseMessage<Payload = unknown>({
  type,
  topic,
  publicKey,
  secretKey,
  payload = null as Payload,
  nonce,
  timestamp,
}: BaseMessageInput<Payload>): Promise<SignedProtocolMessage<Payload | null>> {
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
    payload: payload as Payload | null,
    signature,
  };
}

/**
 * Builds the exact string a base message is signed over (`canonicalStringify` of the
 * unsigned message) from its header fields and the canonical JSON of its payload.
 *
 * RFC 8785 sorts the keys (nonce, payload, publicKey, timestamp, topic, type) and
 * serializes primitives like `JSON.stringify`, so splicing the already canonical payload
 * gives byte-identical output without parsing or re-serializing the payload.
 *
 * @param header - Unsigned message header fields.
 * @param canonicalPayload - Canonical JSON of the payload (as stored in the messages table).
 */
export function buildCanonicalMessageString(
  {
    type,
    topic,
    publicKey,
    nonce,
    timestamp,
  }: {
    type: string;
    topic: string;
    publicKey: string;
    nonce: string;
    timestamp: number;
  },
  canonicalPayload: string,
): string {
  return (
    '{"nonce":' +
    JSON.stringify(nonce) +
    ',"payload":' +
    canonicalPayload +
    ',"publicKey":' +
    JSON.stringify(publicKey) +
    ',"timestamp":' +
    JSON.stringify(timestamp) +
    ',"topic":' +
    JSON.stringify(topic) +
    ',"type":' +
    JSON.stringify(type) +
    '}'
  );
}

/**
 * Verifies a message signature from its header and canonical payload, without
 * materializing (or re-serializing) the payload object.
 * The header fields must be validated beforehand (hex keys, integer timestamp).
 *
 * @param header - Unsigned message header fields.
 * @param canonicalPayload - Canonical JSON of the payload.
 * @param signature - 128-char hex signature.
 */
export async function verifyCanonicalMessageSignature(
  header: {
    type: string;
    topic: string;
    publicKey: string;
    nonce: string;
    timestamp: number;
  },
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