import type { MessageSigningFields, SignedProtocolMessage } from './base.js';

/** Payload of a rejection message. */
export interface RejectionPayload {
  linkedMessageNonce: string;
  reason: string;
}

export interface RejectionMessageInput extends MessageSigningFields {
  topic?: string;
  linkedMessageNonce?: string;
  reason: string;
}

export interface RejectionForMessageInput {
  message: { topic?: string; nonce?: string };
  publicKey: string;
  secretKey: string;
  reason?: string;
}

export type RejectionMessage = SignedProtocolMessage<RejectionPayload>;
