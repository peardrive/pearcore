import * as EVENTS from '@/constants/events.js';
import { BaseProtocolHandler } from '@/protocols/base.js';
import type { PeerInfo, ProtocolMessage, ProtocolSocket } from '@/protocols/base.js';
import { validateSpaceFileContentCancelPayload } from '@/utils/protocol';
import type { SpaceFileContentCancelPayload } from '@/utils/protocol/types/files.js';
import { notRelayed, subscribed, validPayload } from '@/protocols/shared/guards.js';

export class SpaceFileContentCancelHandler extends BaseProtocolHandler {
  override async handle(
    socket: ProtocolSocket,
    message: ProtocolMessage<SpaceFileContentCancelPayload>,
    info: PeerInfo,
  ): Promise<void> {
    const ctx = this.context(socket, message, info);

    const { status, reason } = await this.enforce(ctx, [
      // author must be the connected peer, not a relay.
      notRelayed,
      // sender must be subscribed to the message topic.
      subscribed(this.socketManager),
      // payload must contain a valid download key.
      validPayload(validateSpaceFileContentCancelPayload),
    ]);

    if (status === 'rejected') {
      await this.reject(ctx, reason);
      return;
    }

    const { key } = message.payload;
    // a peer can only abort the tasks it requested itself
    this.spaceFileManager.abortDeliveryTask(key, message.publicKey);
    this.emitProtocol(EVENTS.SpaceFileContentCancel, ctx, { key });
  }
}
