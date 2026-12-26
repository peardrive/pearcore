import type { SignedProfile } from '@/utils/profile.js';
import type { MessageSigningFields, SignedProtocolMessage } from './base.js';

/** Payload of a profile update message. */
export interface ProfileUpdatePayload {
  profile: SignedProfile;
  topics: string[];
}

export interface ProfileUpdateMessageInput extends MessageSigningFields {
  profile: unknown;
  topics: string[];
}

export type ProfileUpdateMessage = SignedProtocolMessage<ProfileUpdatePayload>;
