import * as EVENTS from '@/constants/events.js';
import * as MESSAGES from '@/constants/messages.js';
import { BaseProtocolHandler } from '@/protocols/base.js';
import type { PeerInfo, ProtocolMessage, ProtocolSocket } from '@/protocols/base.js';
import { parseFilePath } from '@/utils/parsers.js';
import {
  getDownloadRecord,
  getFileTreeRecord,
  queryFileRegistryRecords,
} from '@/utils/files';
import {
  createSpaceFileTreeResponseMessage,
  validateSpaceFileTreeRequestPayload,
} from '@/utils/protocol';
import type { SpaceFileTreeRequestPayload } from '@/utils/protocol/types/files.js';
import { getSpaceByTopicHash } from '@/utils/space.js';
import {
  canRead,
  notRelayed,
  subscribed,
  validPayload,
} from '@/protocols/shared/guards.js';

export class SpaceFileTreeRequestHandler extends BaseProtocolHandler {
  override async handle(
    socket: ProtocolSocket,
    message: ProtocolMessage<SpaceFileTreeRequestPayload>,
    info: PeerInfo,
  ): Promise<void> {
    const ctx = this.context(socket, message, info);

    const space = await getSpaceByTopicHash(this.db, message.topic);
    if (!space) {
      await this.reject(ctx, MESSAGES.SPACE_NOT_FOUND_MESSAGE);
      return;
    }

    const { status, reason } = await this.enforce(ctx, [
      // author must be the connected peer, not a relay.
      notRelayed,
      // sender must be subscribed to the message topic.
      subscribed(this.socketManager),
      // author must be allowed to read the space.
      canRead(space, 'author'),
      // payload must contain a valid space path and root hash.
      validPayload(validateSpaceFileTreeRequestPayload),
    ]);

    if (status === 'rejected') {
      await this.reject(ctx, reason);
      return;
    }

    const { spaceFilePath, rootHash } = message.payload;
    const parsedSpacePath = parseFilePath(spaceFilePath);

    // the tree of a file is given only from the space the request names: the
    // same path and root hash can exist in a space the requester cannot read
    const registryQuery = await queryFileRegistryRecords(this.db, {
      spaceId: space.id,
      rootHash,
      spacePath: parsedSpacePath.dir,
      spaceFilename: parsedSpacePath.filename,
    });

    if (registryQuery.length === 0) {
      await this.reject(ctx, MESSAGES.SPACE_FILE_NOT_FOUND);
      return;
    }

    const registry = registryQuery[0]!;
    const tree = await getFileTreeRecord(this.db, registry.id);

    let lastRequestableLeaf = 0;

    const downloadRecord = await getDownloadRecord(this.db, registry.id);

    if (downloadRecord) {
      lastRequestableLeaf = downloadRecord.lastPushedLeaf + 1; // index + 1
    } else {
      lastRequestableLeaf = registry.leafCount;
    }

    const { publicKey, secretKey } = this.credentials;
    const response = await createSpaceFileTreeResponseMessage({
      topic: message.topic,
      tree,
      lastRequestableLeaf,
      replyNonce: message.nonce,
      publicKey,
      secretKey,
    });

    this.emitProtocol(EVENTS.SpaceFileTreeRequest, ctx);
    await this.messageManager.sendMessageToSocket(response, socket);
  }
}
