import type { MessageBound } from '@/utils/message.js';
import type { MessageSigningFields, SignedProtocolMessage } from './base.js';

/** Payload of a space message. */
export type SpaceMessagePayload = unknown;

export interface SpaceMessageInput extends MessageSigningFields {
  topic: string;
  messagePayload: unknown;
}

export type SpaceMessage = SignedProtocolMessage<SpaceMessagePayload>;

export interface NegentropySyncMessageInput extends MessageSigningFields {
  topic: string;
  sessionId: string;
  ranges: NegentropyRange[];
}

export interface NegentropyContentRequestInput extends MessageSigningFields {
  topic: string;
  assignmentKey: string;
  messageIds: string[];
}

export interface NegentropyContentCancelInput extends MessageSigningFields {
  topic: string;
  assignmentKey: string;
  messageIds?: string[];
}

export interface DeliveredMessage {
  type: string;
  publicKey: string;
  nonce: string;
  timestamp: number;
  signature: string;
  canonicalPayload: string;
}

/** Relevant fields from a message row before delivery. */
export interface StoredMessageLike {
  type: string;
  ownerPublicKey: string;
  nonce: string;
  messageTimestamp: number;
  signature: string;
  payload: string;
}

export interface NegentropyContentDeliveryInput extends MessageSigningFields {
  topic: string;
  assignmentKey: string;
  content: DeliveredMessage;
}

/**
 * One range of a Negentropy reconciliation round.
 *
 * Ranges are contiguous; `upperBound` is exclusive and `null` means
 * +infinity (only allowed on the last range).
 */
export interface NegentropyRange {
  upperBound: MessageBound | null;
  /** One of the `NegentropyModeOptions` values. */
  mode: string;
  /** Set for `fingerprint` ranges. */
  fingerprint?: string;
  /** Set for `id_list` and `id_list_response` ranges. */
  ids?: string[];
}

/** Payload of a `NegentropySync` message. */
export interface NegentropySyncPayload {
  sessionId: string;
  ranges: NegentropyRange[];
}

/** Payload of a `NegentropyContentRequest` message. */
export interface NegentropyContentRequestPayload {
  assignmentKey: string;
  messageIds: string[];
}

/** Payload of a `NegentropyContentCancel` message. */
export interface NegentropyContentCancelPayload {
  assignmentKey: string;
  messageIds?: string[] | null;
}

/** Payload of a `NegentropyContentDelivery` message. */
export interface NegentropyContentDeliveryPayload {
  assignmentKey: string;
  content: DeliveredMessage;
}

export type NegentropySyncMessage =
  SignedProtocolMessage<NegentropySyncPayload>;
  
export type NegentropyContentRequestMessage =
  SignedProtocolMessage<NegentropyContentRequestPayload>;
  
export type NegentropyContentCancelMessage =
  SignedProtocolMessage<NegentropyContentCancelPayload>;
  
export type NegentropyContentDeliveryMessage =
  SignedProtocolMessage<NegentropyContentDeliveryPayload>;
