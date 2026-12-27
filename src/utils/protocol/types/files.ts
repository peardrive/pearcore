import type { FileRecordTuple } from '@/utils/files/file-records.js';
import type { MerkleTree } from '@/utils/merkletree.js';
import type { MessageSigningFields, SignedProtocolMessage } from './base.js';

/** One action entry in a space-file event message payload. */
export interface SpaceFileEventEntry {
  action: string;
  files: FileRecordTuple[];
}

/** Payload of a space-file event message. */
export type SpaceFileEventPayload = SpaceFileEventEntry[];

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

export interface SpaceFileEventMessageInput extends MessageSigningFields {
  topic: string;
  events: unknown;
}

/** Payload of a space-file tree request message. */
export interface SpaceFileTreeRequestPayload {
  spaceFilePath: string;
  rootHash: string;
}

export interface SpaceFileTreeRequestInput extends MessageSigningFields {
  topic: string;
  spaceFilePath: string;
  rootHash: string;
}

/** Payload of a space-file tree response message. */
export interface SpaceFileTreeResponsePayload {
  tree: MerkleTree;
  lastRequestableLeaf: number;
  replyNonce: string;
}

export interface SpaceFileTreeResponseInput extends MessageSigningFields {
  topic: string;
  tree: unknown;
  lastRequestableLeaf: number;
  replyNonce: string;
}

/** Payload of a space-file content request message. */
export interface SpaceFileContentRequestPayload {
  spaceFilePath: string;
  slice: [number, number];
  key: string;
  /**
   * Root hash of the version asked for. Optional: a peer that does not send it
   * is served the first record under `spaceFilePath`, as before.
   */
  rootHash?: string;
}

export interface SpaceFileContentRequestInput extends MessageSigningFields {
  topic: string;
  spaceFilePath: string;
  leafStart: number;
  leafStop: number;
  downloadKey: string;
  rootHash?: string;
}

/** Payload of a space-file content cancel message. */
export interface SpaceFileContentCancelPayload {
  key: string;
}

export interface SpaceFileContentCancelInput extends MessageSigningFields {
  topic: string;
  downloadKey: string;
}

export type SpaceFileEventMessage =
  SignedProtocolMessage<SpaceFileEventPayload>;
  
export type SpaceFileTreeRequestMessage =
  SignedProtocolMessage<SpaceFileTreeRequestPayload>;
  
export type SpaceFileTreeResponseMessage =
  SignedProtocolMessage<SpaceFileTreeResponsePayload>;
  
export type SpaceFileContentRequestMessage =
  SignedProtocolMessage<SpaceFileContentRequestPayload>;
  
export type SpaceFileContentCancelMessage =
  SignedProtocolMessage<SpaceFileContentCancelPayload>;
