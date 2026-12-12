import type { EventEmitter } from 'node:events';
import type { Logger } from 'pino';
import * as EVENTS from '@/constants/events.js';
import * as MESSAGES from '@/constants/messages.js';
import { SPACE_SYNC_STATES } from '@/constants/space.js';
import { createChild } from '@/logger.js';
import { hex, randomNonce } from '@/utils/crypto.js';
import { now } from '@/utils/general.js';
import {
  buildMessageRecordPayload,
  insertMessageRecords,
  isReconciliationInitiator,
} from '@/utils/message.js';
import {
  publicKeyIsAllowedToBroadcast,
  publicKeyIsAllowedToRead,
} from '@/utils/policy.js';
import {
  computeDeliveredMessageId,
  createNegentropyContentCancelMessage,
  createNegentropyContentRequestMessage,
  createNegentropySyncMessage,
  verifyDeliveredMessage,
} from '@/utils/protocol';
import type {
  DeliveredMessage,
  NegentropyRange,
} from '@/utils/protocol';
import {
  getSpace,
  getSpaceTopicHash,
  getTopicToSpaceMap,
} from '@/utils/space.js';
import type { SpacePayload, SpaceWithWhitelists } from '@/utils/space.js';
import type { Database } from '@/types/database.js';
import type { PeerInfo, ProtocolMessage } from '@/protocols/base.js';
import type { MuxSocket } from '@/managers/multiplexer.js';
import type { MessageManager } from '@/managers/message.js';
import type { SessionManager } from '@/managers/session.js';
import type { SocketManager } from '@/managers/sockets.js';
import { NegentropyRole, NegentropySync } from '@/managers/negentropy/components/sync.js';
import type { NegentropyRoleValue } from '@/managers/negentropy/components/sync.js';
import { MessageRequestScheduler } from '@/managers/negentropy/components/scheduler.js';
import { MessageDeliveryTasks } from '@/managers/negentropy/components/delivery.js';

const logger: Logger = createChild('NegentropySyncManager');

/** Payload of a `NegentropySync` message. */
export interface NegentropySyncPayload {
  sessionId: string;
  ranges: NegentropyRange[];
}

/** Payload of a `NegentropyContentRequest` message. */
export interface NegentropyContentRequestPayload {
  assignmentKey: string;
  messageIds: string[];
}

/** Payload of a `NegentropyContentCancel` message. */
export interface NegentropyContentCancelPayload {
  assignmentKey: string;
  messageIds?: string[] | null;
}

/** Payload of a `NegentropyContentDelivery` message. */
export interface NegentropyContentDeliveryPayload {
  assignmentKey: string;
  content: DeliveredMessage;
}

/** One active reconciliation session between the local node and one peer. */
export interface NegentropySession {
  sync: NegentropySync;
  sessionId: string;
  peerPublicKey: string;
  topic: string;
  spaceId: number;
  role: NegentropyRoleValue;
  lastActivity: number;
  lastSentNonce: string | null;
}

/** Parameters accepted by {@link NegentropySyncManager.createSession}. */
export interface CreateSessionParams {
  peerPublicKey: string;
  topic: string;
  spaceId: number;
  role: NegentropyRoleValue;
  sessionId: string;
}

/** Context of a `SpaceSync` event. */
interface SpaceSyncEventContext {
  info: PeerInfo;
  message: ProtocolMessage<SpacePayload>;
  action: string;
}

/** Context of a `Disconnect` event. */
interface DisconnectEventContext {
  publicKey: string;
}

/** Context of a `Reject` event. */
interface RejectEventContext {
  fromPublicKey: string;
  linkedMessageNonce?: string;
}

/** Outcome of a content cancellation, for either side. */
export interface NegentropyCancelResult {
  role: 'provider' | 'requester' | null;
  messageIds: string[];
}

/** Outcome of accepting a delivered message. */
export interface NegentropyDeliveryResult {
  messageId: string | null;
  status: 'ignored' | 'refused' | 'forged' | 'stored' | 'duplicate';
}

/** Managers required by {@link NegentropySyncManager}. */
export interface NegentropySyncManagerDependencies {
  sessionManager: Pick<
    SessionManager,
    'getDatabase' | 'getCredentials' | 'getMessageConfig'
  >;
  socketManager: Pick<SocketManager, 'getConnectedSockets'>;
  messageManager: Pick<MessageManager, 'sendMessageToSocket' | 'reject'>;
}

/**
 * Coordinates message-history reconciliation with every connected peer.
 *
 * - One `NegentropySync` session per (peer, space topic).
 * - Sessions start after `SpaceSync`: the peer chosen by `isReconciliationInitiator()`
 *   initiates. On a first encounter only the newcomer receives a `SpaceSync`, so it
 *   always initiates; the other peer creates its responder session on the first message.
 * - Once a session is done, the peer is registered as provider of the ids the local node
 *   needs, in the topic's `MessageRequestScheduler` (work-stealing between peers).
 * - Requester side: the schedulers decide who delivers what; this class sends their
 *   `NegentropyContentRequest`/`NegentropyContentCancel` messages and feeds the delivered
 *   `NegentropyContentDelivery` messages back to them once verified and stored.
 * - Provider side: `MessageDeliveryTasks` serves the requests of other peers.
 *
 * Registered on the manager stack as `managers.sync`; protocol handlers only talk to this class.
 */
export class NegentropySyncManager {
  emitter: EventEmitter;
  sessionManager: NegentropySyncManagerDependencies['sessionManager'];
  socketManager: NegentropySyncManagerDependencies['socketManager'];
  messageManager: NegentropySyncManagerDependencies['messageManager'];
  delivery: MessageDeliveryTasks;
  /** `${peerPublicKey}:${topic}` -> session entry */
  sessions: Map<string, NegentropySession>;
  /** topic -> MessageRequestScheduler */
  schedulers: Map<string, MessageRequestScheduler>;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  _heartbeatRunning: boolean;
  _onSpaceSync: ((context: SpaceSyncEventContext) => void) | null;
  _onDisconnect: ((context: DisconnectEventContext) => void) | null;
  _onReject: ((context: RejectEventContext) => void) | null;

  constructor(
    emitter: EventEmitter,
    managers: NegentropySyncManagerDependencies,
  ) {
    this.emitter = emitter;
    this.sessionManager = managers.sessionManager;
    this.socketManager = managers.socketManager;
    this.messageManager = managers.messageManager;

    this.sessions = new Map();
    this.schedulers = new Map();
    /** serves message contents requested by other peers */
    this.delivery = new MessageDeliveryTasks({
      sessionManager: this.sessionManager,
      messageManager: this.messageManager,
    });

    this.heartbeatTimer = null;
    this._heartbeatRunning = false;

    this._onSpaceSync = null;
    this._onDisconnect = null;
    this._onReject = null;
  }

  get db(): Database {
    return this.sessionManager.getDatabase().db!;
  }

  get credentials() {
    return this.sessionManager.getCredentials();
  }

  get settings() {
    return this.sessionManager.getMessageConfig().reconciliation;
  }

  static sessionKey(peerPublicKey: string, topic: string) {
    return `${peerPublicKey}:${topic}`;
  }

  /**
   * Starts listening to space and connection events.
   */
  async init() {
    this._onSpaceSync = (context: SpaceSyncEventContext) =>
      this.onSpaceSync(context).catch((error: unknown) => logger.warn(error));
    this._onDisconnect = (context: DisconnectEventContext) =>
      this.onDisconnect(context);
    this._onReject = (context: RejectEventContext) => this.onReject(context);

    this.emitter.on(EVENTS.SpaceSync, this._onSpaceSync);
    this.emitter.on(EVENTS.Disconnect, this._onDisconnect);
    this.emitter.on(EVENTS.Reject, this._onReject);

    this.heartbeatTimer = setInterval(
      () => this.heartbeat(),
      this.settings.heartbeatInterval,
    );
    this.heartbeatTimer.unref?.();
  }

  /**
   * Stops listening and drops every session and scheduler.
   */
  async stop() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    if (this._onSpaceSync) {
      this.emitter.off(EVENTS.SpaceSync, this._onSpaceSync);
    }
    if (this._onDisconnect) {
      this.emitter.off(EVENTS.Disconnect, this._onDisconnect);
    }
    if (this._onReject) {
      this.emitter.off(EVENTS.Reject, this._onReject);
    }

    this._onSpaceSync = null;
    this._onDisconnect = null;
    this._onReject = null;

    this.delivery.stop();
    this.sessions.clear();
    this.schedulers.clear();
  }

  /**
   * @param peerPublicKey
   * @param topic
   * @returns The session entry.
   */
  getSession(peerPublicKey: string, topic: string) {
    return this.sessions.get(
      NegentropySyncManager.sessionKey(peerPublicKey, topic),
    );
  }

  /**
   * Returns (and lazily creates) the request scheduler of a topic.
   * @param topic
   * @returns */
  getScheduler(topic: string): MessageRequestScheduler {
    let scheduler = this.schedulers.get(topic);

    if (!scheduler) {
      scheduler = new MessageRequestScheduler({
        sessionManager: this.sessionManager,
        topic: topic,
        request: (
          publicKey: string,
          messageIds: string[],
          assignmentKey: string,
        ) =>
          this.sendContentRequest(topic, publicKey, messageIds, assignmentKey),
        cancel: (publicKey: string, assignmentKey: string) =>
          this.sendContentCancel(topic, publicKey, assignmentKey),
      });

      this.schedulers.set(topic, scheduler);
    }

    return scheduler;
  }

  /**
   * Marks messages of a space as delivered (e.g. received through gossip),
   * freeing their providers for the next batch.
   * @param topic
   * @param messageIds
   */
  markDelivered(topic: string, messageIds: string[]) {
    const scheduler = this.schedulers.get(topic);
    if (!scheduler) return;

    scheduler.markDelivered(messageIds);
    scheduler.assign();
  }

  /**
   * Resolves the local space record of a topic.
   * @param topic
   * @returns */
  async resolveSpace(topic: string) {
    const topicMap = await getTopicToSpaceMap(this.db);
    const spaceId = topicMap.get(topic);
    if (!spaceId) return null;

    const space = await getSpace(this.db, spaceId);
    return space ? { spaceId, space } : null;
  }

  /**
   * `SpaceSync` event handler: starts a session when the local node is the initiator.
   * @param context
   * @param context.info - Hyperswarm info of the sender.
   * @param context.message - The SpaceSync message (payload is the space).
   * @param context.action - SPACE_SYNC_STATES value.
   */
  async onSpaceSync({ info, message, action }: SpaceSyncEventContext) {
    const peerPublicKey = hex(info.publicKey);
    const topic = getSpaceTopicHash(message.payload);
    const { publicKey } = this.credentials;

    // on a first encounter, only the newcomer is notified: it always initiates.
    const isFirstEncounter = action === SPACE_SYNC_STATES.FIRST_ENCOUNTER;

    if (
      !isFirstEncounter &&
      !isReconciliationInitiator(topic, publicKey!, peerPublicKey)
    ) {
      return;
    }

    await this.startSession(peerPublicKey, topic);
  }

  /**
   * Starts a reconciliation session as initiator, unless one is already running or done.
   * @param peerPublicKey
   * @param topic
   * @returns The session entry, or null if the session cannot start.
   */
  async startSession(
    peerPublicKey: string,
    topic: string,
  ): Promise<NegentropySession | null> {
    const key = NegentropySyncManager.sessionKey(peerPublicKey, topic);
    if (this.sessions.has(key)) return this.sessions.get(key)!;

    const resolved = await this.resolveSpace(topic);
    if (!resolved) return null;
    if (!publicKeyIsAllowedToRead(peerPublicKey, resolved.space)) return null;

    // re-check, another trigger may have started the session meanwhile
    if (this.sessions.has(key)) return this.sessions.get(key)!;

    const session = this.createSession({
      peerPublicKey,
      topic,
      spaceId: resolved.spaceId,
      role: NegentropyRole.INITIATOR,
      sessionId: hex(randomNonce()),
    });

    try {
      const ranges = await session.sync.initiate();
      await this.send(session, ranges);
    } catch (error: unknown) {
      logger.warn(
        {
          peerPublicKey,
          topic,
          error,
        },
        'Failed to initiate reconciliation',
      );
      this.dropSession(session);
      return null;
    }

    return session;
  }

  /**
   * Handles a validated NegentropySync message from a peer allowed to read the space.
   * Called by `NegentropySyncHandler`.
   * @param socket - Socket of the sender.
   * @param message - NegentropySync message.
   * @param spaceId - Local id of the space.
   */
  async handleMessage(
    socket: MuxSocket,
    message: ProtocolMessage<NegentropySyncPayload>,
    spaceId: number,
  ) {
    const peerPublicKey = message.publicKey;
    const { topic } = message;
    const { sessionId, ranges } = message.payload;

    let session: NegentropySession | null =
      this.getSession(peerPublicKey, topic) ?? null;

    if (session && session.sessionId !== sessionId) {
      const isOwnActiveSession =
        session.role === NegentropyRole.INITIATOR && !session.sync.isDone;
      const keepOwnSession = isReconciliationInitiator(
        topic,
        this.credentials.publicKey!,
        peerPublicKey,
      );

      // both peers initiated at the same time: the rule decides which session survives
      if (isOwnActiveSession && keepOwnSession) {
        await this.messageManager.reject(
          socket,
          message,
          MESSAGES.NEGENTROPY_SESSION_CONFLICT_MESSAGE,
        );
        return;
      }

      // a new session from the peer replaces ours (lost the conflict, or an old session)
      this.dropSession(session);
      session = null;
    }

    if (!session) {
      // a closing message of a session we no longer know about
      if (ranges.length === 0) return;

      session = this.createSession({
        peerPublicKey,
        topic,
        spaceId,
        role: NegentropyRole.RESPONDER,
        sessionId,
      });
    }

    session.lastActivity = now();

    let reply: NegentropyRange[] | null = null;
    try {
      reply = await session.sync.reconcile(ranges);
    } catch (error: unknown) {
      logger.warn({ peerPublicKey, topic, error }, 'Reconciliation failed');
      this.dropSession(session);
      await this.messageManager.reject(
        socket,
        message,
        MESSAGES.NEGENTROPY_SYNC_FAILED_MESSAGE,
      );
      return;
    }

    if (reply !== null) {
      await this.send(session, reply);
    }

    if (session.sync.isDone) {
      await this.complete(session);
    }
  }

  /**
   * Registers the finished session's peer as provider of the missing messages.
   * @param session
   */
  async complete(session: NegentropySession) {
    const need = await session.sync.resolveNeeds();
    const scheduler = this.getScheduler(session.topic);

    scheduler.addProvider(session.peerPublicKey, need);

    this.emitter.emit(EVENTS.NegentropySyncComplete, {
      publicKey: session.peerPublicKey,
      topic: session.topic,
      role: session.role,
      have: [...session.sync.have],
      need: need,
    });

    scheduler.assign();
  }

  /**
   * Provider side: serves a validated `NegentropyContentRequest`.
   * Called by `NegentropyContentRequestHandler`. Resolves when the delivery is over,
   * the handler does not wait for it.
   * @param socket - Socket of the requester.
   * @param message - NegentropyContentRequest message.
   * @param spaceId - Local id of the space.
   * @returns */
  serveContentRequest(
    socket: MuxSocket,
    message: ProtocolMessage<NegentropyContentRequestPayload>,
    spaceId: number,
  ) {
    const { assignmentKey, messageIds } = message.payload;

    return this.delivery.start({
      socket,
      peerPublicKey: message.publicKey,
      topic: message.topic,
      spaceId,
      assignmentKey,
      messageIds,
    });
  }

  /**
   * Handles a validated `NegentropyContentCancel`, in either direction:
   * - as provider: the requester gave the assignment up, stop (or skip some ids).
   * - as requester: the provider cannot deliver (some of) the ids, withdraw them.
   * Assignment keys are random, so a key matches at most one side.
   * @param message - NegentropyContentCancel message.
   * @returns */
  handleContentCancel(
    message: ProtocolMessage<NegentropyContentCancelPayload>,
  ): NegentropyCancelResult {
    const peerPublicKey = message.publicKey;
    const { topic } = message;
    const { assignmentKey, messageIds = null } = message.payload;

    if (this.delivery.cancel(peerPublicKey, topic, assignmentKey, messageIds)) {
      return { role: 'provider', messageIds: messageIds ?? [] };
    }

    const scheduler = this.schedulers.get(topic);
    if (!scheduler) return { role: null, messageIds: [] };

    const withdrawn = scheduler.withdraw(
      peerPublicKey,
      assignmentKey,
      messageIds,
    );
    if (withdrawn.length === 0) return { role: null, messageIds: [] };

    scheduler.assign();
    return { role: 'requester', messageIds: withdrawn };
  }

  /**
   * Requester side: accepts a validated `NegentropyContentDelivery` (one message).
   * Called by `NegentropyContentDeliveryHandler`.
   *
   * - A delivery for an unknown or reclaimed assignment, or of an id that is not part of
   *   it, is dropped quietly (a late delivery is a normal race, not misbehaviour).
   * - The message must be signed by its author, and the author must be allowed to
   *   broadcast in the space.
   * - The canonical payload string is stored as received: nothing is parsed or
   *   re-serialized, and the message id is computed once.
   * - A forged message penalizes the provider and takes its assignment back.
   *
   * @param message - NegentropyContentDelivery message.
   * @param spaceId - Local id of the space.
   * @param space - Local space record.
   * @returns */
  async acceptContentDelivery(
    message: ProtocolMessage<NegentropyContentDeliveryPayload>,
    spaceId: number,
    space: SpaceWithWhitelists,
  ): Promise<NegentropyDeliveryResult> {
    const peerPublicKey = message.publicKey;
    const { topic } = message;
    const { assignmentKey, content } = message.payload;

    const scheduler = this.schedulers.get(topic);
    if (!scheduler) return { messageId: null, status: 'ignored' };

    const messageId = computeDeliveredMessageId(content);
    if (!scheduler.expectsDelivery(peerPublicKey, assignmentKey, messageId)) {
      return { messageId, status: 'ignored' };
    }

    // nobody can deliver it in an acceptable way: resolve it instead of retrying
    if (!publicKeyIsAllowedToBroadcast(content.publicKey, space)) {
      scheduler.markDelivered([messageId]);
      scheduler.assign();
      return { messageId, status: 'refused' };
    }

    if (!(await verifyDeliveredMessage(topic, content))) {
      if (scheduler.getAssignment(peerPublicKey, assignmentKey)) {
        logger.warn(
          { peerPublicKey, topic },
          'Provider delivered a message with an invalid signature',
        );
        scheduler.releaseProvider(peerPublicKey, {
          penalize: true,
          notify: true,
        });
        scheduler.assign();
      }

      return { messageId, status: 'forged' };
    }

    const row = buildMessageRecordPayload({
      message: {
        type: content.type,
        publicKey: content.publicKey,
        timestamp: content.timestamp,
        nonce: content.nonce,
        signature: content.signature,
        payload: content.canonicalPayload,
      },
      spaceId,
      senderPublicKey: peerPublicKey,
      timestamp: now(),
      canonicalPayload: content.canonicalPayload,
      messageId,
    });

    const [inserted] = await insertMessageRecords(this.db, [row]);

    // an already stored message counts as delivered too: the local node has it
    scheduler.markDelivered([messageId]);

    if (inserted) {
      this.emitter.emit(EVENTS.NegentropyContentDelivered, {
        publicKey: peerPublicKey,
        topic,
        spaceId,
        messageId,
      });
    }

    scheduler.assign();
    return { messageId, status: inserted ? 'stored' : 'duplicate' };
  }

  /**
   * `Disconnect` event handler: drops the peer's sessions, stops serving it and
   * reassigns its requests.
   * @param context - Disconnect context.
   */
  onDisconnect({ publicKey }: DisconnectEventContext) {
    for (const session of [...this.sessions.values()]) {
      if (session.peerPublicKey === publicKey) this.dropSession(session);
    }

    this.delivery.abortPeer(publicKey);

    for (const scheduler of this.schedulers.values()) {
      scheduler.removeProvider(publicKey);
      scheduler.assign();
    }
  }

  /**
   * `Reject` event handler: a peer refused our last session message.
   * @param context - Rejection context.
   */
  onReject({ fromPublicKey, linkedMessageNonce }: RejectEventContext) {
    for (const session of [...this.sessions.values()]) {
      if (
        session.peerPublicKey === fromPublicKey &&
        session.lastSentNonce === linkedMessageNonce
      ) {
        this.dropSession(session);
      }
    }
  }

  /**
   * Housekeeping: drops idle sessions and reassigns stalled requests.
   */
  async heartbeat() {
    if (this._heartbeatRunning) return;
    this._heartbeatRunning = true;

    try {
      const idleBefore = now() - this.settings.sessionTimeout;

      for (const session of [...this.sessions.values()]) {
        if (!session.sync.isDone && session.lastActivity <= idleBefore) {
          logger.warn(
            {
              peerPublicKey: session.peerPublicKey,
              topic: session.topic,
            },
            'Reconciliation session timed out',
          );
          this.dropSession(session);
        }
      }

      for (const scheduler of this.schedulers.values()) {
        scheduler.reclaimStalled();
        scheduler.assign();
      }
    } catch (error: unknown) {
      logger.warn(error);
    } finally {
      this._heartbeatRunning = false;
    }
  }

  /** @private */
  createSession({
    peerPublicKey,
    topic,
    spaceId,
    role,
    sessionId,
  }: CreateSessionParams): NegentropySession {
    const session: NegentropySession = {
      sync: new NegentropySync({
        session: this.sessionManager,
        spaceId,
        topic,
        peerPublicKey,
        role,
      }),
      sessionId,
      peerPublicKey,
      topic,
      spaceId,
      role,
      lastActivity: now(),
      lastSentNonce: null,
    };

    this.sessions.set(
      NegentropySyncManager.sessionKey(peerPublicKey, topic),
      session,
    );
    return session;
  }

  /** @private */
  dropSession(session: NegentropySession) {
    const key = NegentropySyncManager.sessionKey(
      session.peerPublicKey,
      session.topic,
    );
    if (this.sessions.get(key) === session) {
      this.sessions.delete(key);
    }
  }

  /**
   * Sends a scheduler assignment to its provider.
   * @private
   */
  async sendContentRequest(
    topic: string,
    publicKey: string,
    messageIds: string[],
    assignmentKey: string,
  ) {
    const sockets = this.socketManager.getConnectedSockets({
      peers: [publicKey],
    });
    if (sockets.length === 0) {
      throw new Error('peer is not connected');
    }

    const credentials = this.credentials;
    const message = await createNegentropyContentRequestMessage({
      topic,
      assignmentKey,
      messageIds,
      publicKey: credentials.publicKey!,
      secretKey: credentials.secretKey!,
    });

    await this.messageManager.sendMessageToSocket(message, sockets[0]!);
  }

  /**
   * Tells a provider to stop delivering a reclaimed assignment.
   * @private
   */
  async sendContentCancel(
    topic: string,
    publicKey: string,
    assignmentKey: string,
  ) {
    const sockets = this.socketManager.getConnectedSockets({
      peers: [publicKey],
    });
    if (sockets.length === 0) return;

    const credentials = this.credentials;
    const message = await createNegentropyContentCancelMessage({
      topic,
      assignmentKey,
      publicKey: credentials.publicKey!,
      secretKey: credentials.secretKey!,
    });

    await this.messageManager.sendMessageToSocket(message, sockets[0]!);
  }

  /**
   * Sends the session ranges to the peer.
   * @private
   */
  async send(session: NegentropySession, ranges: NegentropyRange[]) {
    const sockets = this.socketManager.getConnectedSockets({
      peers: [session.peerPublicKey],
    });
    if (sockets.length === 0) {
      throw new Error('peer is not connected');
    }

    const { publicKey, secretKey } = this.credentials;
    const message = await createNegentropySyncMessage({
      topic: session.topic,
      sessionId: session.sessionId,
      ranges,
      publicKey: publicKey!,
      secretKey: secretKey!,
    });

    session.lastSentNonce = message.nonce;
    session.lastActivity = now();

    await this.messageManager.sendMessageToSocket(message, sockets[0]!);
  }
}