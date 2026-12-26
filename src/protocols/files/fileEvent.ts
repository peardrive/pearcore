import * as EVENTS from '@/constants/events.js';
import * as MESSAGES from '@/constants/messages.js';
import { BaseProtocolHandler } from '@/protocols/base.js';
import type { PeerInfo, ProtocolMessage, ProtocolSocket } from '@/protocols/base.js';
import { publicKeyIsAllowedToBroadcast } from '@/utils/policy.js';
import { getSpaceByTopicHash } from '@/utils/space.js';
import type { SpaceWithWhitelists } from '@/utils/space.js';
import {
  createSpaceFileEventMessage,
  validateSpaceFileEventPayload,
  verifySpaceFileRecordSignature,
} from '@/utils/protocol';
import {
  canBroadcast,
  canRead,
  subscribed,
  validPayload,
} from '@/protocols/shared/guards.js';
import type { FileRecordTuple } from '@/utils/files';
import type { SpaceFileEventPayload } from '@/utils/protocol/types/files.js';

export class SpaceFileEventHandler extends BaseProtocolHandler {
  /**
   * Filter file records by the signatrue and permission.
   * @param space - The space record.
   * @param topic - Space topic hash.
   * @param recordStack - File list stack.
   * @returns The records with valid signatures and permissions.
   */
  async filterVerifiedRecords(
    space: SpaceWithWhitelists,
    topic: string,
    recordStack: FileRecordTuple[],
  ): Promise<FileRecordTuple[]> {
    const verifiedRecords: FileRecordTuple[] = [];

    for (const record of recordStack) {
      const [path, publicKey, timestamp, rootHash, signature] = record;

      // ensure records are authorized
      if (!publicKeyIsAllowedToBroadcast(publicKey, space)) continue;

      const result = await verifySpaceFileRecordSignature({
        topic,
        path,
        publicKey,
        timestamp,
        rootHash,
        signature,
      });

      if (result) {
        verifiedRecords.push(record);
      }
    }

    return verifiedRecords;
  }

  override async handle(
    socket: ProtocolSocket,
    message: ProtocolMessage<SpaceFileEventPayload>,
    info: PeerInfo,
  ): Promise<void> {
    const ctx = this.context(socket, message, info);

    const space = await getSpaceByTopicHash(this.db, message.topic);
    if (!space) {
      await this.reject(ctx, MESSAGES.SPACE_NOT_FOUND_MESSAGE);
      return;
    }

    const { status, reason } = await this.enforce(ctx, [
      // sender must be subscribed to the message topic.
      subscribed(this.socketManager),
      // author must be allowed to broadcast in the space.
      canBroadcast(space, 'author'),
      // sender must be allowed to read the space.
      canRead(space, 'sender'),
      // payload must contain valid, signed file records.
      validPayload(validateSpaceFileEventPayload),
    ]);

    if (status === 'rejected') {
      await this.reject(ctx, reason);
      return;
    }

    const eventStack: SpaceFileEventPayload = [];

    for (const event of message.payload) {
      const { action, files } = event;
      const records = await this.filterVerifiedRecords(
        space,
        message.topic,
        files,
      );
      const fileList = this.spaceFileManager.convertStackToFileRecords(records);

      const diff = this.spaceFileManager.diffFileRecords({
        topic: message.topic,
        fileList: fileList,
        mode: action,
      });

      if (Object.keys(diff).length === 0) continue;

      switch (action) {
        case EVENTS.SpaceFileEventOptions.ADD: {
          this.spaceFileManager.mergeFileRecords({
            topic: message.topic,
            fileList: diff,
          });

          const broadcastStack =
            this.spaceFileManager.convertFileRecordsToStack(diff);
          eventStack.push({ action, files: broadcastStack });

          break;
        }

        case EVENTS.SpaceFileEventOptions.REMOVE: {
          const removeStack = this.spaceFileManager.convertFileRecordsToStack(
            diff,
          ) as FileRecordTuple[];

          removeStack.forEach((record) => {
            const [filepath, publicKey] = record;

            this.spaceFileManager.removeFileRecord({
              topic: message.topic,
              publicKey: publicKey,
              path: filepath,
            });
          });

          if (removeStack.length > 0) {
            eventStack.push({ action, files: removeStack });
          }

          break;
        }

        default:
          await this.reject(ctx, MESSAGES.INVALID_FILE_EVENT_ACTION_MESSAGE);
          return;
      }
    }

    this.emitProtocol(EVENTS.SpaceFileEvent, ctx);

    if (eventStack.length === 0) return;

    const broadcastMessage = await createSpaceFileEventMessage({
      topic: message.topic,
      events: eventStack,
      ...this.credentials,
    });

    await this.forward(ctx, broadcastMessage, {
      topic: message.topic,
      space,
    });
  }
}
