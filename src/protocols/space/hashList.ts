import * as EVENTS from '@/constants/events.js';
import { BaseProtocolHandler } from '@/protocols/base.js';
import type { PeerInfo, ProtocolMessage, ProtocolSocket } from '@/protocols/base.js';
import { publicKeyIsAllowedToRead } from '@/utils/policy.js';
import { stripIds } from '@/utils/general.js';
import {
  createSpaceSyncMessage,
  validateSpaceHashListPayload,
} from '@/utils/protocol';
import type { SpaceHashListPayload } from '@/utils/protocol/types/space.js';
import { getSpace, getTopicToSpaceMap } from '@/utils/space.js';
import { notRelayed, validPayload } from '@/protocols/shared/guards.js';

export class SpaceHashListHandler extends BaseProtocolHandler {
  override async handle(
    socket: ProtocolSocket,
    message: ProtocolMessage<SpaceHashListPayload>,
    info: PeerInfo,
  ): Promise<void> {
    const ctx = this.context(socket, message, info);

    const { status, reason } = await this.enforce(ctx, [
      // payload must be a valid list of topic hashes.
      validPayload(validateSpaceHashListPayload),
      // author must be the connected peer, not a relay.
      notRelayed,
    ]);

    if (status === 'rejected') {
      await this.reject(ctx, reason);
      return;
    }

    const peerTopicList = message.payload;
    this.socketManager.addSocket(socket, message.publicKey, peerTopicList);

    const localTopicList = await getTopicToSpaceMap(this.db);
    const { publicKey, secretKey } = this.credentials;

    for (const topic of peerTopicList) {
      const spaceId = localTopicList.get(topic);
      if (!spaceId) continue;

      const space = await getSpace(this.db, spaceId);
      if (!space) continue;
      if (!publicKeyIsAllowedToRead(ctx.senderPublicKey, space)) continue;

      const spaceSyncMessage = await createSpaceSyncMessage({
        topic,
        space: stripIds(space), // remove primary key from the space payload
        publicKey,
        secretKey,
      });

      await this.messageManager.sendMessageToSocket(spaceSyncMessage, socket);
    }

    this.emitProtocol(EVENTS.SpaceHashList, ctx, { topics: peerTopicList });
  }
}
