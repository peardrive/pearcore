import * as EVENTS from '@/constants/events.js';
import { signJSON, verifySignedJSON } from '@/utils/crypto';
import { createBaseMessage } from '../helper.js';
import type { SignedProtocolMessage } from '../types/base.js';
import type {
  SpaceFileContentCancelInput,
  SpaceFileContentRequestInput,
  SpaceFileEventMessageInput,
  SpaceFileRecordInput,
  SpaceFileTreeRequestInput,
  SpaceFileTreeResponseInput,
} from '../types/files.js';

/**
 * Creates a signed space file event list.
 * @param params - Input parameters.
 * @param params.topic - Topic the message belongs
 * @param params.events - File event list payload.
 * @param params.secretKey - Sender's Ed25519 secret key
 * @param params.publicKey - Sender's Ed25519 public key
 * @param params.nonce - Optional pre-generated nonce (hex)
 * @param params.timestamp - Optional timestamp override
 * @returns Signed space file event message.
 */
export async function createSpaceFileEventMessage({
  topic,
  events,
  publicKey,
  secretKey,
  nonce,
  timestamp,
}: SpaceFileEventMessageInput): Promise<SignedProtocolMessage> {
  if (!topic) throw new Error('topic is required');
  if (!events) throw new Error('events is required');
  if (!secretKey) throw new Error('secretKey is required');
  if (!publicKey) throw new Error('publicKey is required');

  return await createBaseMessage({
    type: EVENTS.SpaceFileEvent,
    topic,
    payload: events,
    secretKey,
    publicKey,
    nonce,
    timestamp,
  });
}

/**
 * Create space file event signature.
 * @param record - Space file record fields.
 * @param record.topic - Space topic hash.
 * @param record.path - Space file path.
 * @param record.publicKey - 64-character hex string publickey.
 * @param record.timestamp - File record timestamp.
 * @param record.rootHash - File Merkle-tree root hash.
 * @param record.signature - File record signature.
 * @returns Hex-encoded Ed25519 signature over the record body.
 */
export async function createSpaceFileRecordSignature(
  record: SpaceFileRecordInput & { secretKey: string | Uint8Array },
): Promise<string> {
  const { topic, path, publicKey, timestamp, rootHash, secretKey } = record;
  const payload = { topic, path, publicKey, timestamp, rootHash };
  return await signJSON(payload, secretKey);
}

/**
 * Verify space file event signature.
 * @param record - Space file record fields.
 * @param record.topic - Space topic hash.
 * @param record.path - Space file path.
 * @param record.publicKey - 64-character hex string publickey.
 * @param record.timestamp - File record timestamp.
 * @param record.rootHash - File Merkle-tree root hash.
 * @param record.signature - File record signature.
 * @returns True when the record signature is valid.
 */
export async function verifySpaceFileRecordSignature(
  record: SpaceFileRecordInput & { signature: string },
): Promise<boolean> {
  const { topic, path, publicKey, timestamp, rootHash, signature } = record;
  const payload = { topic, path, publicKey, timestamp, rootHash };
  return await verifySignedJSON(payload, signature, publicKey);
}

/**
 * Creates request message for file Merkle Tree.
 * @param params - Input parameters.
 * @param params.topic - Topic the message belongs
 * @param params.spaceFilePath - The file path within the space.
 * @param params.rootHash - The specific root hash of the requested space file.
 * @param params.secretKey - Sender's Ed25519 secret key
 * @param params.publicKey - Sender's Ed25519 public key
 * @param params.nonce - Optional pre-generated nonce (hex)
 * @param params.timestamp - Optional timestamp override
 * @returns Signed space file tree request message.
 */
export async function createSpaceFileTreeRequestMessage({
  topic,
  spaceFilePath,
  rootHash,
  publicKey,
  secretKey,
  nonce,
  timestamp,
}: SpaceFileTreeRequestInput): Promise<SignedProtocolMessage> {
  if (!topic) throw new Error('topic is required');
  if (!rootHash) throw new Error('rootHash is required');
  if (!spaceFilePath) throw new Error('spaceFilePath is required');
  if (!secretKey) throw new Error('secretKey is required');
  if (!publicKey) throw new Error('publicKey is required');

  const payload = { spaceFilePath, rootHash };

  return await createBaseMessage({
    type: EVENTS.SpaceFileTreeRequest,
    topic,
    payload: payload,
    secretKey,
    publicKey,
    nonce,
    timestamp,
  });
}

/**
 * Creates a response message carrying a file Merkle tree.
 * @param params - Input parameters.
 * @param params.topic - Topic the message belongs
 * @param params.tree - The Merkle tree being returned.
 * @param params.lastRequestableLeaf - Index of the last leaf peers may request.
 * @param params.replyNonce - Nonce of the tree request being answered.
 * @param params.secretKey - Sender's Ed25519 secret key
 * @param params.publicKey - Sender's Ed25519 public key
 * @param params.nonce - Optional pre-generated nonce (hex)
 * @param params.timestamp - Optional timestamp override
 * @returns Signed space file tree response message.
 */
export async function createSpaceFileTreeResponseMessage({
  topic,
  tree,
  lastRequestableLeaf,
  replyNonce,
  secretKey,
  publicKey,
  nonce,
  timestamp,
}: SpaceFileTreeResponseInput): Promise<SignedProtocolMessage> {
  if (!topic) throw new Error('topic is required');
  if (!tree) throw new Error('tree is required');
  if (!Number.isInteger(lastRequestableLeaf))
    throw new Error('lastRequestableLeaf is required');
  if (!replyNonce) throw new Error('replyNonce is required');
  if (!secretKey) throw new Error('secretKey is required');
  if (!publicKey) throw new Error('publicKey is required');

  const payload = { tree, lastRequestableLeaf, replyNonce };

  return await createBaseMessage({
    type: EVENTS.SpaceFileTreeResponse,
    topic,
    payload: payload,
    secretKey,
    publicKey,
    nonce,
    timestamp,
  });
}

/**
 * Creates signed space file content request.
 * @param params - Input parameters.
 * @param params.topic - Topic the message belongs
 * @param params.spaceFilePath - Virtual file path in the space.
 * @param params.leafStart - First leaf of the Merkle tree in the sequence.
 * @param params.leafStop - Last leaf of the Merkle tree in the sequence.
 * @param params.downloadKey - Request download key for stream routing.
 * @param params.rootHash - Optional root hash of the version asked for.
 * @param params.secretKey - Sender's Ed25519 secret key
 * @param params.publicKey - Sender's Ed25519 public key
 * @param params.nonce - Optional pre-generated nonce (hex)
 * @param params.timestamp - Optional timestamp override
 * @returns Signed space file content request message.
 */
export async function createSpaceFileContentRequestMessage({
  topic,
  spaceFilePath,
  leafStart,
  leafStop,
  downloadKey,
  rootHash,
  secretKey,
  publicKey,
  nonce,
  timestamp,
}: SpaceFileContentRequestInput): Promise<SignedProtocolMessage> {
  if (!topic) throw new Error('topic is required');
  if (!spaceFilePath) throw new Error('spaceFilePath is required');
  if (!downloadKey) throw new Error('downloadKey is required');
  if (!Number.isInteger(leafStart))
    throw new Error('leafStart is required and should be number');
  if (!Number.isInteger(leafStop))
    throw new Error('leafStop is required and should be number');
  if (!secretKey) throw new Error('secretKey is required');
  if (!publicKey) throw new Error('publicKey is required');

  // the version is named only when the caller knows it, so a message without
  // it stays exactly what earlier versions send
  const payload = {
    spaceFilePath,
    slice: [leafStart, leafStop],
    key: downloadKey,
    ...(rootHash ? { rootHash } : {}),
  };

  return await createBaseMessage({
    type: EVENTS.SpaceFileContentRequest,
    topic,
    payload: payload,
    secretKey,
    publicKey,
    nonce,
    timestamp,
  });
}

/**
 * Creates signed space file content 'cancel' request.
 * @param params - Input parameters.
 * @param params.topic - Topic the message belongs
 * @param params.downloadKey - Request download key for stream routing.
 * @param params.secretKey - Sender's Ed25519 secret key
 * @param params.publicKey - Sender's Ed25519 public key
 * @param params.nonce - Optional pre-generated nonce (hex)
 * @param params.timestamp - Optional timestamp override
 * @returns Signed space file content cancel message.
 */
export async function createSpaceFileContentCancelMessage(
  params: SpaceFileContentCancelInput,
): Promise<SignedProtocolMessage> {
  const { topic, downloadKey, publicKey, secretKey, nonce, timestamp } = params;

  if (!topic) throw new Error('topic is required');
  if (!downloadKey) throw new Error('key is required');
  if (!secretKey) throw new Error('secretKey is required');
  if (!publicKey) throw new Error('publicKey is required');

  const payload = { key: downloadKey };
  return await createBaseMessage({
    type: EVENTS.SpaceFileContentCancel,
    topic,
    payload: payload,
    secretKey,
    publicKey,
    nonce,
    timestamp,
  });
}