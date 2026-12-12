import * as EVENTS from '@/constants/events.js';
import * as MESSAGES from '@/constants/messages.js';
import { BaseProtocolHandler } from '@/protocols/base.js';
import type { PeerInfo, ProtocolMessage, ProtocolSocket } from '@/protocols/base.js';
import { verifyMerkleTree } from '@/utils/merkletree.js';
import type { MerkleTree } from '@/utils/merkletree.js';
import { validateSpaceFileTreeResponsePayload } from '@/utils/protocol';
import { getSpaceByTopicHash } from '@/utils/space.js';
import {
  canRead,
  notRelayed,
  subscribed,
  validPayload,
} from '@/protocols/shared/guards.js';

type SpaceFileTreeResponsePayload = {
  tree: MerkleTree;
  lastRequestableLeaf: number;
  replyNonce: string;
};

export class SpaceFileTreeResponseHandler extends BaseProtocolHandler {
  override async handle(
    socket: ProtocolSocket,
    message: ProtocolMessage<SpaceFileTreeResponsePayload>,
    info: PeerInfo,
  ): Promise<void> {
    const ctx = this.context(socket, message, info);

    const space = await getSpaceByTopicHash(this.db, message.topic);
    if (!space) {
      await this.reject(ctx, MESSAGES.SPACE_NOT_FOUND_MESSAGE);
      return;
    }

    const { result, reason } = await this.enforce(ctx, [
      // author must be the connected peer, not a relay.
      notRelayed,
      // sender must be subscribed to the message topic.
      subscribed(this.socketManager),
      // author must be allowed to read the space.
      canRead(space, 'author'),
      // payload must contain a structurally valid Merkle tree.
      validPayload(validateSpaceFileTreeResponsePayload),
    ]);

    if (!result) {
      await this.reject(ctx, reason);
      return;
    }

    const verificationResult = verifyMerkleTree(message.payload.tree);

    if (!verificationResult.isValid) {
      await this.reject(ctx, verificationResult.reason);
      return;
    }

    this.emitProtocol(EVENTS.SpaceFileTreeResponse, ctx);
  }
}
