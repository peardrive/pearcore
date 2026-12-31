import type { EventEmitter } from 'node:events';
import type { SpaceSyncAction } from '@/constants/space.js';
import type { NegentropyRoleValue } from '@/managers/negentropy/components/sync.js';
import type { PeerInfo, ProtocolMessage } from '@/protocols/base.js';
import type { ProfileRecord } from '@/utils/profile.js';
import type {
  SpaceFileContentCancelPayload,
  SpaceFileContentRequestPayload,
  SpaceFileEventPayload,
  SpaceFileTreeRequestPayload,
  SpaceFileTreeResponsePayload,
} from '@/utils/protocol/types/files.js';
import type {
  NegentropyContentCancelPayload,
  NegentropyContentDeliveryPayload,
  NegentropyContentRequestPayload,
  NegentropySyncPayload,
  SpaceMessagePayload,
} from '@/utils/protocol/types/message.js';
import type { ProfileUpdatePayload } from '@/utils/protocol/types/profile.js';
import type { RejectionPayload } from '@/utils/protocol/types/rejection.js';
import type {
  SpaceHashListPayload,
  SpaceSyncPayload,
} from '@/utils/protocol/types/space.js';

/**
 * Shared event contracts for the core emitter.
 *
 * Events are produced either by managers (`src/managers`) or by protocol
 * handlers through `emitProtocol` (`src/protocols`). Keeping every payload
 * shape here gives emitters and listeners one contract to share.
 */

/** Context shared by every event emitted from a protocol handler. */
export interface ProtocolEventBase<Message = ProtocolMessage> {
  info: PeerInfo;
  message: Message;
}

/** Result of the connection handshake, emitted with {@link HandshakeEvent}. */
export interface ConnectionHandshakeResult {
  topics: string[];
  profile: ProfileRecord | null;
}

export interface ConnectionEvent {
  publicKey: string;
  topics: string[];
}

export interface DisconnectEvent {
  publicKey: string;
}

export interface HandshakeEvent {
  publicKey: string;
  context: ConnectionHandshakeResult | undefined;
}

/** Emitted by the message manager for every handled protocol message. */
export interface GeneralEvent {
  message: ProtocolMessage;
  publicKey: string;
}

/** Emitted when a peer rejects a message. */
export interface RejectEvent
  extends ProtocolEventBase<ProtocolMessage<RejectionPayload>> {
  fromPublicKey: string;
  reason: string;
  linkedMessageNonce: string;
}

export interface SpaceHashListEvent
  extends ProtocolEventBase<ProtocolMessage<SpaceHashListPayload>> {
  topics: string[];
}

export interface SpaceSyncEvent
  extends ProtocolEventBase<ProtocolMessage<SpaceSyncPayload>> {
  action: SpaceSyncAction;
}

export interface SpaceMessageEvent
  extends ProtocolEventBase<ProtocolMessage<SpaceMessagePayload>> {
  content: unknown;
}

export interface ProfileUpdateEvent
  extends ProtocolEventBase<ProtocolMessage<ProfileUpdatePayload>> {}

export interface NegentropySyncEvent
  extends ProtocolEventBase<ProtocolMessage<NegentropySyncPayload>> {}

export interface NegentropyContentRequestEvent
  extends ProtocolEventBase<
    ProtocolMessage<NegentropyContentRequestPayload>
  > {}

/** Delivery outcome of one negentropy content frame. */
export type NegentropyDeliveryStatus =
  | 'ignored'
  | 'refused'
  | 'forged'
  | 'stored'
  | 'duplicate';

export interface NegentropyContentDeliveryEvent
  extends ProtocolEventBase<
    ProtocolMessage<NegentropyContentDeliveryPayload>
  > {
  messageId: string | null;
  status: NegentropyDeliveryStatus;
}

/** Role of the local peer when a content assignment is cancelled. */
export type NegentropyContentCancelRole =
  | 'provider'
  | 'requester'
  | null;

export interface NegentropyContentCancelEvent
  extends ProtocolEventBase<ProtocolMessage<NegentropyContentCancelPayload>> {
  role: NegentropyContentCancelRole;
  messageIds: string[];
}

export interface NegentropySyncCompleteEvent {
  publicKey: string;
  topic: string;
  role: NegentropyRoleValue;
  have: string[];
  need: string[];
}

export interface NegentropyContentDeliveredEvent {
  publicKey: string;
  topic: string;
  spaceId: number;
  messageId: string;
}

export type LocalFileChangeEvent = string;
export type LocalFileDeleteEvent = string;

export interface SpaceFileEvent
  extends ProtocolEventBase<ProtocolMessage<SpaceFileEventPayload>> {}

export interface SpaceFileTreeRequestEvent
  extends ProtocolEventBase<ProtocolMessage<SpaceFileTreeRequestPayload>> {}

export interface SpaceFileTreeResponseEvent
  extends ProtocolEventBase<ProtocolMessage<SpaceFileTreeResponsePayload>> {}

export interface SpaceFileContentRequestEvent
  extends ProtocolEventBase<
    ProtocolMessage<SpaceFileContentRequestPayload>
  > {}

export interface SpaceFileContentCancelEvent
  extends ProtocolEventBase<ProtocolMessage<SpaceFileContentCancelPayload>> {
  key: string;
}

/** Event name -> payload map for the shared core emitter. */
export interface EmitterEventPayloads {
  Connection: ConnectionEvent;
  Disconnect: DisconnectEvent;
  Handshake: HandshakeEvent;
  General: GeneralEvent;
  Reject: RejectEvent;
  SpaceHashList: SpaceHashListEvent;
  SpaceSync: SpaceSyncEvent;
  SpaceMessage: SpaceMessageEvent;
  NegentropySync: NegentropySyncEvent;
  NegentropySyncComplete: NegentropySyncCompleteEvent;
  NegentropyContentRequest: NegentropyContentRequestEvent;
  NegentropyContentDelivery: NegentropyContentDeliveryEvent;
  NegentropyContentCancel: NegentropyContentCancelEvent;
  NegentropyContentDelivered: NegentropyContentDeliveredEvent;
  ProfileUpdate: ProfileUpdateEvent;
  LocalFileChange: LocalFileChangeEvent;
  LocalFileDelete: LocalFileDeleteEvent;
  SpaceFileEvent: SpaceFileEvent;
  SpaceFileTreeRequest: SpaceFileTreeRequestEvent;
  SpaceFileTreeResponse: SpaceFileTreeResponseEvent;
  SpaceFileContentRequest: SpaceFileContentRequestEvent;
  SpaceFileContentCancel: SpaceFileContentCancelEvent;
}

export type EmitterEventName = keyof EmitterEventPayloads;
export type EmitterEvent<Name extends EmitterEventName> =
  EmitterEventPayloads[Name];
export type EmitterListener<Name extends EmitterEventName> = (
  event: EmitterEvent<Name>,
) => void;

/** Events emitted through a protocol handler's `emitProtocol` helper. */
export type ProtocolEventName =
  | 'Reject'
  | 'SpaceHashList'
  | 'SpaceSync'
  | 'SpaceMessage'
  | 'NegentropySync'
  | 'NegentropyContentRequest'
  | 'NegentropyContentDelivery'
  | 'NegentropyContentCancel'
  | 'ProfileUpdate'
  | 'SpaceFileEvent'
  | 'SpaceFileTreeRequest'
  | 'SpaceFileTreeResponse'
  | 'SpaceFileContentRequest'
  | 'SpaceFileContentCancel';

/** Extra fields of one protocol event beyond its message context. */
export type ProtocolEventExtra<Name extends ProtocolEventName> = Omit<
  EmitterEventPayloads[Name],
  keyof ProtocolEventBase
>;

/** Tuple event map expected by Node's generic `EventEmitter`. */
export type EmitterEvents = {
  [Name in EmitterEventName]: [EmitterEventPayloads[Name]];
};

/** Loose emit signature for callers forwarding dynamic event names. */
export type EmitterEmit = (
  event: string | symbol,
  ...args: any[]
) => boolean;

/** Shared core event bus with typed event names and payloads. */
export type Emitter = EventEmitter<EmitterEvents>;
