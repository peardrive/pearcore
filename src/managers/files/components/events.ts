import type { EventEmitter } from 'node:events';
import * as EVENTS from '@/constants/events.js';
import { getSpace, getSpaceToTopicMap } from '@/utils/space.js';
import { createSpaceFileEventMessage } from '@/utils/protocol';
import type { SignedSpaceFileRecord } from '@/utils/protocol/types/files.js';
import { publicKeyIsAllowedToRead } from '@/utils/policy.js';
import type { FileRecordTuple } from '@/utils/files';
import type { Database } from '@/types/database.js';
import type { SessionManager } from '@/managers/session.js';
import type { SocketManager } from '@/managers/sockets.js';
import type { MessageManager } from '@/managers/message.js';

export type SpaceFileEventMode = 'add' | 'remove';

/** Tuple broadcast as one file-event entry. */
export type SpaceFileEventEntry = FileRecordTuple;

/** Managers required by {@link FileEventBroadcaster}. */
export interface FileEventBroadcasterDependencies {
  sessionManager: Pick<
    SessionManager,
    'getDatabase' | 'getCredentials' | 'session'
  >;
  socketManager: Pick<SocketManager, 'getPeerKeys' | 'getConnectedSockets'>;
  messageManager: Pick<MessageManager, 'broadcastMessageToSockets'>;
}

export class FileEventBroadcaster {
  private sessionManager: FileEventBroadcasterDependencies['sessionManager'];
  private socketManager: FileEventBroadcasterDependencies['socketManager'];
  private messageManager: FileEventBroadcasterDependencies['messageManager'];
  /** topic -> { add: [event stack], remove: [event stack] } */
  private stack: Map<string, Record<SpaceFileEventMode, SpaceFileEventEntry[]>>;
  private timer: ReturnType<typeof setTimeout> | null;

  constructor(
    _emitter: EventEmitter,
    {
      sessionManager,
      socketManager,
      messageManager,
    }: FileEventBroadcasterDependencies,
  ) {
    this.sessionManager = sessionManager;
    this.socketManager = socketManager;
    this.messageManager = messageManager;

    this.stack = new Map();
    this.timer = null;
  }

  get broadcastThrottleTime(): number {
    return (
      this.sessionManager.session.get<number>('files.broadcastThrottleTime') ??
      1000
    );
  }

  get db(): Database {
    return this.sessionManager.getDatabase().db!;
  }

  /** Local credentials, validated before signing a message. */
  private get credentials(): { publicKey: string; secretKey: string } {
    const { publicKey, secretKey } = this.sessionManager.getCredentials();

    if (!publicKey || !secretKey) {
      throw new Error('Missing credentials for FileEventBroadcaster');
    }

    return { publicKey, secretKey };
  }

  /**
   * Fills internal stack if no record already exists.
   * @param topic - Space topic hash.
   */
  ensureTopicStack(topic: string) {
    if (!this.stack.has(topic)) {
      this.stack.set(topic, {
        [EVENTS.SpaceFileEventOptions.ADD]: [],
        [EVENTS.SpaceFileEventOptions.REMOVE]: [],
      });
    }
  }

  /**
   * Add a file event to the pending stack and (re)start the throttle timer.
   *
   * @param mode - Exactly one of EVENTS.SpaceFileEventOptions values.
   * @param params - The signed record; only its fields are broadcast.
   */
  add(mode: SpaceFileEventMode, params: SignedSpaceFileRecord) {
    const { topic, path, publicKey, timestamp, rootHash, signature } = params;

    if (!Object.values(EVENTS.SpaceFileEventOptions).includes(mode)) {
      throw new Error(
        'add mode should be defined in EVENTS.SpaceFileEventOptions',
      );
    }

    this.ensureTopicStack(topic);
    this.stack
      .get(topic)!
      [mode].push([path, publicKey, timestamp, rootHash, signature]);

    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      this.timer = null;
      await this.broadcast();
    }, this.broadcastThrottleTime);
  }

  /**
   * Broadcast all remaining events and disable to timers. (used to stop internal)
   */
  async flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    await this.broadcast();
  }

  /**
   * Broadcast accumulated file events to each space seperately.
   */
  async broadcast() {
    if (this.stack.size === 0) return;

    const { publicKey, secretKey } = this.credentials;
    const topicMap = await getSpaceToTopicMap(this.db);

    for (const [spaceId, topicHash] of topicMap.entries()) {
      if (!this.stack.has(topicHash)) continue;

      const eventStack = this.stack.get(topicHash)!;
      const space = await getSpace(this.db, spaceId);

      if (!space) continue;

      const addonEvents = eventStack[EVENTS.SpaceFileEventOptions.ADD];
      const removalEvents = eventStack[EVENTS.SpaceFileEventOptions.REMOVE];

      const messageEvents: Array<{
        action: SpaceFileEventMode;
        files: SpaceFileEventEntry[];
      }> = [];

      if (addonEvents.length > 0) {
        messageEvents.push({
          action: EVENTS.SpaceFileEventOptions.ADD,
          files: addonEvents,
        });
      }

      if (removalEvents.length > 0) {
        messageEvents.push({
          action: EVENTS.SpaceFileEventOptions.REMOVE,
          files: removalEvents,
        });
      }

      if (messageEvents.length <= 0) continue;

      const message = await createSpaceFileEventMessage({
        topic: topicHash,
        events: messageEvents,
        publicKey: publicKey,
        secretKey: secretKey,
      });

      const peers = this.socketManager.getPeerKeys((publicKey: string) =>
        publicKeyIsAllowedToRead(publicKey, space),
      );

      const sockets = this.socketManager.getConnectedSockets({
        peers: peers,
        topics: [topicHash],
      });
      await this.messageManager.broadcastMessageToSockets(message, sockets);
    }

    this.stack.clear();
  }
}
