/**
 * Base protocol message types shared by every message category.
 */

/** A signed protocol message after it has been serialized onto the wire. */
export interface SignedProtocolMessage<Payload = unknown> {
  type: string;
  topic: string;
  publicKey: string;
  nonce: string;
  timestamp: number;
  payload: Payload;
  signature: string;
}

/** An untrusted protocol message, passed to runtime validators. */
export interface ProtocolMessageLike {
  payload: any;
  [key: string]: any;
}

/** Common fields used when creating a signed message. */
export interface MessageSigningFields {
  publicKey: string;
  secretKey: string | Uint8Array;
  nonce?: string;
  timestamp?: number;
}

/** Parameters for creating a base signed message. */
export interface BaseMessageInput<Payload = unknown>
  extends MessageSigningFields {
  type: string;
  topic: string;
  payload: Payload;
}

/** Header fields covered by a message signature. */
export type ProtocolMessageHeader = Omit<
  SignedProtocolMessage,
  'payload' | 'signature'
>;
