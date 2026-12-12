import type { EventEmitter } from 'node:events';
import * as EVENTS from '@/constants/events.js';
import type { BaseProtocolHandler, ProtocolManagers } from '@/protocols/base.js';
import { ProfileProtocolHandler } from '@/protocols/profile/update.js';
import { RejectionProtocolHandler } from '@/protocols/rejection/reject.js';
import { SpaceHashListHandler } from '@/protocols/space/hashList.js';
import { SpaceSyncHandler } from '@/protocols/space/sync.js';
import { SpaceMessageHandler } from '@/protocols/message/spaceMessage.js';
import { NegentropySyncHandler } from '@/protocols/message/negentropySync.js';
import { NegentropyContentRequestHandler } from '@/protocols/message/negentropyContentRequest.js';
import { NegentropyContentCancelHandler } from '@/protocols/message/negentropyContentCancel.js';
import { NegentropyContentDeliveryHandler } from '@/protocols/message/negentropyContentDelivery.js';
import { SpaceFileEventHandler } from '@/protocols/files/fileEvent.js';
import { SpaceFileTreeRequestHandler } from '@/protocols/files/treeRequest.js';
import { SpaceFileTreeResponseHandler } from '@/protocols/files/treeResponse.js';
import { SpaceFileContentRequestHandler } from '@/protocols/files/contentRequest.js';
import { SpaceFileContentCancelHandler } from '@/protocols/files/contentCancel.js';

export interface ProtocolMapEntry {
  type: string;
  handler: BaseProtocolHandler;
}

type HandlerConstructor = new (
  emitter: EventEmitter,
  managers: ProtocolManagers,
) => BaseProtocolHandler;

/** Every protocol type served by this node, and the handler that owns it. */
const PROTOCOL_HANDLERS: Record<string, HandlerConstructor> = {
  [EVENTS.Reject]: RejectionProtocolHandler,
  [EVENTS.ProfileUpdate]: ProfileProtocolHandler,
  [EVENTS.SpaceHashList]: SpaceHashListHandler,
  [EVENTS.SpaceSync]: SpaceSyncHandler,
  [EVENTS.SpaceMessage]: SpaceMessageHandler,
  [EVENTS.NegentropySync]: NegentropySyncHandler,
  [EVENTS.NegentropyContentRequest]: NegentropyContentRequestHandler,
  [EVENTS.NegentropyContentDelivery]: NegentropyContentDeliveryHandler,
  [EVENTS.NegentropyContentCancel]: NegentropyContentCancelHandler,
  [EVENTS.SpaceFileEvent]: SpaceFileEventHandler,
  [EVENTS.SpaceFileTreeRequest]: SpaceFileTreeRequestHandler,
  [EVENTS.SpaceFileTreeResponse]: SpaceFileTreeResponseHandler,
  [EVENTS.SpaceFileContentRequest]: SpaceFileContentRequestHandler,
  [EVENTS.SpaceFileContentCancel]: SpaceFileContentCancelHandler,
};

export const ProtocolMapFactory = (
  emitter: EventEmitter,
  managers: ProtocolManagers,
): ProtocolMapEntry[] =>
  Object.entries(PROTOCOL_HANDLERS).map(([type, Handler]) => ({
    type,
    handler: new Handler(emitter, managers),
  }));
