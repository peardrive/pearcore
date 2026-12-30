import * as EVENTS from '@/constants/events.js';
import { createBaseMessage } from '../helper.js';
import type { SignedProtocolMessage } from '../types/base.js';
import type {
  RejectionForMessageInput,
  RejectionMessageInput,
} from '../types/rejection.js';

/**
 * Create a signed rejection message.
 *
 * @param params - Input parameters.
 * @param params.topic - Topic the rejection belongs to
 * @param params.linkedMessageNonce - Nonce of the message being rejected
 * @param params.reason - Reason for rejection
 * @param params.secretKey - Sender's Ed25519 secret key
 * @param params.publicKey - Sender's Ed25519 public key
 * @param [params.nonce] - Optional pre-generated nonce (hex)
 * @param [params.timestamp] - Optional timestamp override
 *
 * @returns Signed rejection message
 */
export async function createRejectionMessage({
  topic,
  linkedMessageNonce,
  reason,
  secretKey,
  publicKey,
  nonce,
  timestamp,
}: RejectionMessageInput): Promise<
  SignedProtocolMessage<{ linkedMessageNonce: string; reason: string }>
> {
  if (!reason) throw new Error('reason is required');
  if (!secretKey) throw new Error('secretKey is required');
  if (!publicKey) throw new Error('publicKey is required');

  const payload = {
    linkedMessageNonce: linkedMessageNonce || EVENTS.noNonce,
    reason,
  };

  return await createBaseMessage({
    type: EVENTS.Reject,
    topic: topic || EVENTS.noTopic,
    nonce: nonce,
    payload,
    publicKey,
    secretKey,
    timestamp,
  });
}

/**
 * Creates a signed rejection response in reply to a protocol message.
 *
 * @param params - Input parameters.
 * @param params.message - Message to reject (must contain topic and nonce)
 * @param params.publicKey - Sender's Ed25519 public key
 * @param params.secretKey - Sender's Ed25519 secret key
 * @param [params.reason] - Optional rejection reason
 *
 * @returns Signed rejection message
 */
export async function createRejectionForMessage({
  message,
  publicKey,
  secretKey,
  reason = 'placeholder reason',
}: RejectionForMessageInput): Promise<SignedProtocolMessage> {
  if (!message) throw new Error('message is required');
  if (!message.topic) throw new Error('message.topic is required');
  if (!message.nonce) throw new Error('message.nonce is required');
  if (!secretKey) throw new Error('secretKey is not available');
  if (!publicKey) throw new Error('publicKey is not available');

  return await createRejectionMessage({
    // message context
    reason,
    topic: message.topic,
    linkedMessageNonce: message.nonce,

    // keypair
    secretKey,
    publicKey,
  });
}