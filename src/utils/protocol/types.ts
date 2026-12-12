import type { MessageBound } from '@/utils/message.js';

/**
 * Protocol message types.
 *
 * These describe both messages on the wire and the inputs accepted by the
 * creators in `messages/` and validators in `validators/`.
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
export interface BaseMessageInput<
  Payload = unknown,
> extends MessageSigningFields {
  type: string;
  topic: string;
  payload?: Payload;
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

export interface ProfileUpdateMessageInput extends MessageSigningFields {
  profile: unknown;
  topics: string[];
}

export interface SpaceSyncMessageInput extends MessageSigningFields {
  topic: string;
  space: unknown;
}

export interface SpaceHashListMessageInput extends MessageSigningFields {
  hashList: Array<string | Uint8Array>;
}

export interface SpaceMessageInput extends MessageSigningFields {
  topic: string;
  messagePayload: unknown;
}

export interface SpaceFileEventMessageInput extends MessageSigningFields {
  topic: string;
  events: unknown;
}

/** The space-file record fields that get signed and broadcast to the network. */
export interface SpaceFileRecordBody {
  /** Space topic hash the record belongs to. */
  topic: string;
  /** File path within the space. */
  path: string;
  /** Public key of the record author. */
  publicKey: string;
  /** Record timestamp. */
  timestamp: number;
  /** Root hash of the file's Merkle tree. */
  rootHash: string;
}

/** A space-file record before its signature is attached. */
export interface SpaceFileRecordPayload extends SpaceFileRecordBody {
  /** Author secret key used to produce the signature; never broadcast. */
  secretKey: string;
}

/** A space-file record with its signature attached, as broadcast in file events. */
export interface SignedSpaceFileRecord extends SpaceFileRecordBody {
  /** Hex-encoded Ed25519 signature over the record body. */
  signature: string;
}

/** A space-file record with optional signing material, as the signature helpers accept it. */
export interface SpaceFileRecordInput
  extends Omit<SpaceFileRecordBody, 'publicKey'> {
  publicKey: string | Uint8Array;
  secretKey?: string | Uint8Array;
  signature?: string;
}

export interface SpaceFileTreeRequestInput extends MessageSigningFields {
  topic: string;
  spaceFilePath: string;
  rootHash: string;
}

export interface SpaceFileTreeResponseInput extends MessageSigningFields {
  topic: string;
  tree: unknown;
  lastRequestableLeaf: number;
  replyNonce: string;
}

export interface SpaceFileContentRequestInput extends MessageSigningFields {
  topic: string;
  spaceFilePath: string;
  leafStart: number;
  leafStop: number;
  downloadKey: string;
}

export interface SpaceFileContentCancelInput extends MessageSigningFields {
  topic: string;
  downloadKey: string;
}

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