import * as EVENTS from '@/constants/events.js';
import * as MESSAGES from '@/constants/messages.js';
import { BaseProtocolHandler } from '@/protocols/base.js';
import type { PeerInfo, ProtocolMessage, ProtocolSocket } from '@/protocols/base.js';
import { parseFilePath } from '@/utils/parsers.js';
import {
  getDownloadRecord,
  locateFile,
  queryFileRegistryRecords,
} from '@/utils/files';
import { validateSpaceFileContentRequestPayload } from '@/utils/protocol';
import type { SpaceFileContentRequestPayload } from '@/utils/protocol/types/files.js';
import { getSpaceByTopicHash } from '@/utils/space.js';
import {
  canRead,
  notRelayed,
  subscribed,
  validPayload,
} from '@/protocols/shared/guards.js';

export class SpaceFileContentRequestHandler extends BaseProtocolHandler {
  override async handle(
    socket: ProtocolSocket,
    message: ProtocolMessage<SpaceFileContentRequestPayload>,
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
      // payload must contain a valid path, slice and request key.
      validPayload(validateSpaceFileContentRequestPayload),
      // author must be allowed to read the space.
      canRead(space, 'author'),
    ]);

    if (status === 'rejected') {
      await this.reject(ctx, reason);
      return;
    }

    const { spaceFilePath, slice, key, rootHash } = message.payload;

    const parsed = parseFilePath(spaceFilePath);
    const spacePath = parsed.dir;
    const spaceFilename = parsed.filename;

    // One space path can hold more than one version on this device: a file
    // shared again under the same name, or a newer version being downloaded
    // beside the one held. A request that names its version is served that
    // version or nothing; one that does not is served the first record.
    const registryRecords = await queryFileRegistryRecords(this.db, {
      spaceId: space.id,
      spacePath,
      spaceFilename,
      ...(rootHash ? { rootHash } : {}),
    });

    if (registryRecords.length === 0) {
      await this.reject(ctx, MESSAGES.SPACE_FILE_NOT_FOUND);
      return;
    }

    const registry = registryRecords[0]!;
    const downloadRecord = await getDownloadRecord(this.db, registry.id);
    const maxAvailableLeafs = downloadRecord
      ? downloadRecord.lastPushedLeaf
      : registry.leafCount - 1;

    // The one door to the local file. A file that is gone, or whose folder is
    // not named in this run, cannot be sent. A file whose size or time changed
    // since its tree was made holds other bytes than the tree describes, until
    // the watcher has indexed it again. A download in progress is the
    // exception: its file grows with every leaf, and each leaf it holds was
    // verified against the tree before it was written.
    const location = await locateFile(registry);
    if (
      location.state === 'gone' ||
      location.state === 'unavailable' ||
      (location.state === 'changed' && !downloadRecord)
    ) {
      await this.reject(ctx, MESSAGES.FILE_NOT_ACCESSIBLE_MESSAGE);
      return;
    }

    const [startLeaf, endLeaf] = slice;

    if (startLeaf < 0 || endLeaf > maxAvailableLeafs || startLeaf > endLeaf) {
      await this.reject(ctx, MESSAGES.SLICE_NOT_AVAILABLE_MESSAGE);
      return;
    }

    const taskResult = await this.spaceFileManager.createDeliveryTask({
      socket,
      key,
      publicKey: message.publicKey,
      filePath: registry.fileSourcePath,
      startLeaf,
      endLeaf,
    });

    if (!taskResult.succeed) {
      await this.reject(ctx, taskResult.reason);
    }

    this.emitProtocol(EVENTS.SpaceFileContentRequest, ctx);
  }
}
