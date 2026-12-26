import type { SignedSpace } from '@/utils/space.js';
import type { MessageSigningFields, SignedProtocolMessage } from './base.js';

/** Payload of a space-sync message. */
export type SpaceSyncPayload = SignedSpace;

/** Payload of a space-hash-list message. */
export type SpaceHashListPayload = string[];

export interface SpaceSyncMessageInput extends MessageSigningFields {
  topic: string;
  space: unknown;
}

export interface SpaceHashListMessageInput extends MessageSigningFields {
  hashList: Array<string | Uint8Array>;
}

export type SpaceSyncMessage = SignedProtocolMessage<SpaceSyncPayload>;

export type SpaceHashListMessage = SignedProtocolMessage<SpaceHashListPayload>;
