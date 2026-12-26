import * as EVENTS from '@/constants/events.js';
import * as MESSAGES from '@/constants/messages.js';
import { BaseProtocolHandler } from '@/protocols/base.js';
import type { PeerInfo, ProtocolMessage, ProtocolSocket } from '@/protocols/base.js';
import { validateNegentropySyncPayload } from '@/utils/protocol';
import { getSpaceByTopicHash } from '@/utils/space.js';
import {
  canRead,
  notRelayed,
  subscribed,
  validPayload,
} from '@/protocols/shared/guards.js';

/**
 * Handles one round of message-history reconciliation (Negentropy) for a space.
 * The peer only gets an answer once it is allowed to read the space.
 */
export class NegentropySyncHandler extends BaseProtocolHandler {
  override async handle(
    socket: ProtocolSocket,
    message: ProtocolMessage<any>,
    info: PeerInfo,
  ): Promise<void> {
    const ctx = this.context(socket, message, info);

    const space = await getSpaceByTopicHash(this.db, message.topic);
    if (!space) {
      await this.reject(ctx, MESSAGES.SPACE_NOT_FOUND_MESSAGE);
      return;
    }

    const { maxRanges, maxIdListSize } =
      this.sessionManager.getMessageConfig().reconciliation;

    const { status, reason } = await this.enforce(ctx, [
      // author must be the connected peer, not a relay.
      notRelayed,
      // sender must be subscribed to the message topic.
      subscribed(this.socketManager),
      // payload must contain valid reconciliation ranges and session id.
      validPayload((payload) =>
        validateNegentropySyncPayload(payload, {
          maxRanges,
          maxIdListSize,
        }),
      ),
      // sender must be allowed to read the space.
      canRead(space, 'sender'),
    ]);

    if (status === 'rejected') {
      await this.reject(ctx, reason);
      return;
    }

    this.emitProtocol(EVENTS.NegentropySync, ctx);
    await this.syncManager!.handleMessage(socket, message, space.id);
  }
}
