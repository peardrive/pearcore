import * as EVENTS from '@/constants/events.js';
import { nonceIsValid } from '@/utils/general.js';
import { createBaseMessage } from '../core.js';
import { isPlainObject } from '../helpers.js';
import type { SignedProtocolMessage } from '../types/base.js';
import type {
  DeliveredMessage,
  NegentropyContentCancelInput,
  NegentropyContentDeliveryInput,
  NegentropyContentRequestInput,
  NegentropySyncMessageInput,
  SpaceMessageInput,
} from '../types/message.js';

/**
 * Creates a signed space message for broadcasting over the network.
 *
 * This function wraps a payload (list of space topics or related data) into
 * a properly formatted message and signs it using the sender's Ed25519 keys.
 * The resulting message can then be sent to peers or broadcast to a topic.
 *
 * @param params - Input parameters.
 * @param params.topic - Topic the message belongs to
 * @param params.messagePayload - Payload for the message (must be JSON-serializable)
 * @param params.secretKey - Sender's Ed25519 secret key
 * @param params.publicKey - Sender's Ed25519 public key
 * @param [params.nonce] - Optional pre-generated nonce (hex)
 * @param [params.timestamp] - Optional timestamp override
 *
 * @returns Signed space message
 */
export async function createSpaceMessage({
  topic,
  messagePayload,
  secretKey,
  publicKey,
  nonce,
  timestamp,
}: SpaceMessageInput): Promise<SignedProtocolMessage> {
  if (!topic) throw new Error('topic is required');
  if (!messagePayload) throw new Error('messagePayload is required');
  if (!secretKey) throw new Error('secretKey is required');
  if (!publicKey) throw new Error('publicKey is required');

  return await createBaseMessage({
    type: EVENTS.SpaceMessage,
    topic,
    payload: messagePayload,
    secretKey,
    publicKey,
    nonce,
    timestamp,
  });
}

/**
 * Creates signed Negentropy reconciliation message for one session round.
 *
 * @param params - Input parameters.
 * @param params.topic - Space topic hash the reconciliation belongs to.
 * @param params.sessionId - 24-char hex session id, created by the initiator.
 * @param params.ranges - Ranges produced by `NegentropySync` (empty array ends the session).
 * @param params.publicKey - Sender's public key.
 * @param params.secretKey - Sender's secret key.
 * @param [params.nonce] - Optional pre-generated nonce (hex).
 * @param [params.timestamp] - Optional timestamp override.
 */
export async function createNegentropySyncMessage({
  topic,
  sessionId,
  ranges,
  publicKey,
  secretKey,
  nonce,
  timestamp,
}: NegentropySyncMessageInput): Promise<SignedProtocolMessage> {
  if (!topic) throw new Error('topic is required');
  if (!nonceIsValid(sessionId))
    throw new Error('sessionId should be 24 character hex string');
  if (!Array.isArray(ranges)) throw new Error('ranges should be an array');
  if (!secretKey) throw new Error('secretKey is required');
  if (!publicKey) throw new Error('publicKey is required');

  return await createBaseMessage({
    type: EVENTS.NegentropySync,
    topic,
    payload: { sessionId, ranges },
    secretKey,
    publicKey,
    nonce,
    timestamp,
  });
}

/**
 * Creates a signed request for message contents (client -> provider).
 * @param params - Input parameters.
 * @param params.topic - Space topic hash.
 * @param params.assignmentKey - 24-char hex key of the scheduler assignment.
 * @param params.messageIds - Requested message ids.
 * @param params.publicKey - Sender's public key.
 * @param params.secretKey - Sender's secret key.
 * @param [params.nonce] - Optional pre-generated nonce (hex).
 * @param [params.timestamp] - Optional timestamp override.
 */
export async function createNegentropyContentRequestMessage({
  topic,
  assignmentKey,
  messageIds,
  publicKey,
  secretKey,
  nonce,
  timestamp,
}: NegentropyContentRequestInput): Promise<SignedProtocolMessage> {
  if (!topic) throw new Error('topic is required');
  if (!nonceIsValid(assignmentKey))
    throw new Error('assignmentKey should be 24 character hex string');
  if (!Array.isArray(messageIds) || messageIds.length === 0)
    throw new Error('messageIds should be a non-empty array');
  if (!secretKey) throw new Error('secretKey is required');
  if (!publicKey) throw new Error('publicKey is required');

  return await createBaseMessage({
    type: EVENTS.NegentropyContentRequest,
    topic,
    payload: { assignmentKey, messageIds },
    secretKey,
    publicKey,
    nonce,
    timestamp,
  });
}

/**
 * Creates a signed cancellation of an assignment. It travels in both directions:
 * - client -> provider: stop delivering (the assignment was reclaimed).
 * - provider -> client: these messages cannot be delivered (no longer available).
 *
 * @param params - Input parameters.
 * @param params.topic - Space topic hash.
 * @param params.assignmentKey - Key of the cancelled assignment.
 * @param [params.messageIds] - Only cancel these ids; omitted cancels the whole assignment.
 * @param params.publicKey - Sender's public key.
 * @param params.secretKey - Sender's secret key.
 * @param [params.nonce] - Optional pre-generated nonce (hex).
 * @param [params.timestamp] - Optional timestamp override.
 */
export async function createNegentropyContentCancelMessage({
  topic,
  assignmentKey,
  messageIds,
  publicKey,
  secretKey,
  nonce,
  timestamp,
}: NegentropyContentCancelInput): Promise<SignedProtocolMessage> {
  if (!topic) throw new Error('topic is required');
  if (!nonceIsValid(assignmentKey))
    throw new Error('assignmentKey should be 24 character hex string');
  if (
    messageIds !== undefined &&
    (!Array.isArray(messageIds) || messageIds.length === 0)
  ) {
    throw new Error('messageIds should be a non-empty array when provided');
  }
  if (!secretKey) throw new Error('secretKey is required');
  if (!publicKey) throw new Error('publicKey is required');

  const payload =
    messageIds === undefined
      ? { assignmentKey }
      : { assignmentKey, messageIds };

  return await createBaseMessage({
    type: EVENTS.NegentropyContentCancel,
    topic,
    payload,
    secretKey,
    publicKey,
    nonce,
    timestamp,
  });
}

/**
 * Creates a signed delivery of ONE stored message for an assignment (provider -> client).
 * Messages are delivered one per frame, so neither side holds more than one payload at a time.
 * @param params - Input parameters.
 * @param params.topic - Space topic hash.
 * @param params.assignmentKey - Key of the assignment being served.
 * @param params.content - The delivered message, see `toDeliverableMessage`.
 * @param params.publicKey - Sender's public key.
 * @param params.secretKey - Sender's secret key.
 * @param [params.nonce] - Optional pre-generated nonce (hex).
 * @param [params.timestamp] - Optional timestamp override.
 */
export async function createNegentropyContentDeliveryMessage({
  topic,
  assignmentKey,
  content,
  publicKey,
  secretKey,
  nonce,
  timestamp,
}: NegentropyContentDeliveryInput): Promise<
  SignedProtocolMessage<{ assignmentKey: string; content: DeliveredMessage }>
> {
  if (!topic) throw new Error('topic is required');
  if (!nonceIsValid(assignmentKey))
    throw new Error('assignmentKey should be 24 character hex string');
  if (!isPlainObject(content)) throw new Error('content should be an object');
  if (!secretKey) throw new Error('secretKey is required');
  if (!publicKey) throw new Error('publicKey is required');

  return await createBaseMessage({
    type: EVENTS.NegentropyContentDelivery,
    topic,
    payload: { assignmentKey, content },
    secretKey,
    publicKey,
    nonce,
    timestamp,
  });
}