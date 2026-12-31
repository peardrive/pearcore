import * as EVENTS from '@/constants/events.js';
import { createBaseMessage, generateNonceFromPayoad } from '../helper.js';
import type { SignedProtocolMessage } from '../types/base.js';
import type { ProfileUpdateMessageInput } from '../types/profile.js';

/**
 * Create a signed profile update message.
 *
 * - Additionally message will maintain deterministic nonce from profile payload and publicKey
 * to lower the duplicated message rate in the network. optionally pass params.nonce value to
 * avoid this behaviour.
 *
 * @param params - Input parameters.
 * @param params.profile - User profile metadata object
 * @param params.secretKey - Sender's Ed25519 secret key
 * @param params.publicKey - Sender's Ed25519 public key
 * @param params.topics - Topic hashes included in the profile payload
 * @param [params.nonce] - Optional pre-generated nonce (hex)
 * @param [params.timestamp] - Optional timestamp override
 *
 * @returns Signed profile update message
 */
export async function createProfileUpdateMessage({
  profile,
  topics,
  secretKey,
  publicKey,
  nonce,
  timestamp,
}: ProfileUpdateMessageInput): Promise<SignedProtocolMessage> {
  if (!profile) throw new Error('profile is required');
  if (!topics) throw new Error('Topics are required');
  if (!secretKey) throw new Error('secretKey is required');
  if (!publicKey) throw new Error('publicKey is required');

  const payload = {
    profile: profile,
    topics: topics,
  };

  return await createBaseMessage({
    type: EVENTS.ProfileUpdate,
    topic: EVENTS.noTopic,
    nonce: nonce || generateNonceFromPayoad({ publicKey, payload }),
    payload,
    publicKey,
    secretKey,
    timestamp,
  });
}