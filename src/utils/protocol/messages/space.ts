import * as EVENTS from '@/constants/events.js';
import { createBaseMessage, generateNonceFromPayoad } from '../helper.js';
import type { SignedProtocolMessage } from '../types/base.js';
import type {
  SpaceHashListMessageInput,
  SpaceSyncMessageInput,
} from '../types/space.js';

/**
 * Create a signed space sync message.
 *
 * - Additionally message will maintain deterministic nonce from the space payload
 * to lower the duplicated message rate in the network. optionally pass params.nonce value to
 * avoid this behaviour.
 *
 * @param params - Input parameters.
 * @param params.topic - Topic the space sync message belongs to
 * @param params.space - Space object
 * @param params.secretKey - Sender's Ed25519 secret key
 * @param params.publicKey - Sender's Ed25519 public key
 * @param [params.nonce] - Optional pre-generated nonce (hex)
 * @param [params.timestamp] - Optional timestamp override
 *
 * @returns Signed space sync message
 */
export async function createSpaceSyncMessage({
  topic,
  space,
  secretKey,
  publicKey,
  nonce,
  timestamp,
}: SpaceSyncMessageInput): Promise<SignedProtocolMessage> {
  if (!topic) throw new Error('topic is required');
  if (!space) throw new Error('space is required');
  if (!secretKey) throw new Error('secretKey is required');
  if (!publicKey) throw new Error('publicKey is required');

  const payload = space;

  return await createBaseMessage({
    type: EVENTS.SpaceSync,
    nonce: nonce || generateNonceFromPayoad(payload),
    topic,
    payload,
    publicKey,
    secretKey,
    timestamp,
  });
}

/**
 * Create a signed space-hash list message.
 *
 * This message is used during socket connection initialization to advertise
 * the set of spaces a node is interested in. The payload contains a list of
 * hashed space topics derived from local space metadata.
 *
 * By exchanging this message, both peers can determine which space topics
 * they have in common and therefore which topics they are permitted to
 * broadcast messages to each other on.
 *
 * This message is sent with `EVENTS.noTopic`: it is protocol-scoped rather
 * than space-scoped.
 *
 * @param params - Input parameters.
 * @param params.hashList - List of hashed space topic identifiers
 * @param params.secretKey - Sender's Ed25519 secret key
 * @param params.publicKey - Sender's Ed25519 public key
 * @param [params.nonce] - Optional pre-generated nonce (hex)
 * @param [params.timestamp] - Optional timestamp override
 *
 * @returns Signed space-hash list message
 */
export async function createSpaceHashListMessage({
  hashList,
  secretKey,
  publicKey,
  nonce,
  timestamp,
}: SpaceHashListMessageInput): Promise<SignedProtocolMessage> {
  if (!hashList) throw new Error('hashList is required');
  if (!secretKey) throw new Error('secretKey is required');
  if (!publicKey) throw new Error('publicKey is required');

  return await createBaseMessage({
    type: EVENTS.SpaceHashList,
    topic: EVENTS.noTopic,
    payload: hashList,
    nonce: nonce,
    secretKey,
    publicKey,
    timestamp,
  });
}