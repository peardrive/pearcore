import { createChild } from '@/logger.js';
import type { Logger } from 'pino';
import * as EVENTS from '@/constants/events.js';
import * as MESSAGES from '@/constants/messages.js';
import { calculateMessageSize } from '@/utils/general.js';
import { hex } from '@/utils/crypto';
import { parseJSON } from '@/utils/parsers.js';
import { FrameTypes } from '@/managers/multiplexer.js';
import type {
  MuxConnectionInfo,
  MuxManager,
  MuxSocket,
} from '@/managers/multiplexer.js';
import type { ThrottleManager } from '@/managers/throttle.js';
import type { SocketManager } from '@/managers/sockets.js';
import type { SessionManager } from '@/managers/session.js';
import type { BaseProtocolHandler } from '@/protocols/base.js';
import type { ProtocolMapEntry } from '@/protocols/map.js';
import type { ProtocolMessage, ProtocolSocket } from '@/protocols/base.js';
import {
  createRejectionForMessage,
  createRejectionMessage,
  validateBaseMessage,
  verifyMessageSignature,
} from '@/utils/protocol';
import type { SignedProtocolMessage } from '@/utils/protocol/types/base.js';
import { pushMessageToHistory } from '@/utils/message.js';
import type { Database } from '@/types/database.js';
import type { Emitter } from '@/types/emitter.js';
import type { StatusResult } from '@/types/common.js';

const logger: Logger = createChild('MessageManager');

/** Managers and transport dependencies required by {@link MessageManager}. */
export interface MessageManagerDependencies {
  /** Session state: credentials, configuration and database access. */
  sessionManager: Pick<
    SessionManager,
    'getDatabase' | 'getMessageConfig' | 'getCredentials'
  >;
  /** Per-peer and per-message rate limiting. */
  throttleManager: Pick<
    ThrottleManager,
    | 'updateByMessage'
    | 'updateByFrequency'
    | 'shouldBeThrottledByFrequency'
    | 'messageIsDuplicated'
  >;
  /** Socket registry used to report the target of each broadcast. */
  socketManager: Pick<SocketManager, 'getPeerInfoBySocket'>;
  /** Multiplexer used to write framed messages. */
  muxManager: Pick<MuxManager, 'send'>;
}

/** Result of broadcasting one message to many sockets. */
export interface BroadcastResult
  extends StatusResult<PromiseSettledResult<void>['status'], unknown> {
  publicKey: string;
  topics: string[];
}

export class MessageManager {
  sessionManager: MessageManagerDependencies['sessionManager'];
  throttleManager: MessageManagerDependencies['throttleManager'];
  socketManager: MessageManagerDependencies['socketManager'];
  muxManager: MessageManagerDependencies['muxManager'];
  protocolHandlers: Map<string, BaseProtocolHandler>;
  emitter: Emitter;

  constructor(emitter: Emitter, managers: MessageManagerDependencies) {
    this.sessionManager = managers.sessionManager;
    this.throttleManager = managers.throttleManager;
    this.socketManager = managers.socketManager;
    this.muxManager = managers.muxManager;

    this.protocolHandlers = new Map();
    this.emitter = emitter;
  }

  get db(): Database {
    return this.sessionManager.getDatabase().db!;
  }

  get messageConfig() {
    return this.sessionManager.getMessageConfig();
  }

  get credentials() {
    return this.sessionManager.getCredentials();
  }

  setProtocolMap(protocols: ProtocolMapEntry[]) {
    this.protocolHandlers = new Map();
    for (const { type, handler } of protocols) {
      this.protocolHandlers.set(type, handler);
    }
  }

  /**
   * Sends a message to a socket and optionally records it for event tracking
   * @param message - The message object to send
   * @param socket - The socket connection to send the message to
   */
  async sendMessageToSocket(
    message: SignedProtocolMessage,
    socket: MuxSocket,
  ): Promise<void> {
    try {
      // update the throttler to avoid duplicates in the future
      this.throttleManager.updateByMessage(message);

      if (this.messageConfig.recordMessagesForEvents.includes(message.type)) {
        const { publicKey } = this.credentials;
        const spaceId = readSpaceId(message.payload);
        if (typeof spaceId === 'number') {
          await pushMessageToHistory(this.db, {
            spaceId,
            message,
            senderPublicKey: publicKey!,
          });
        }
      }

      const messageStr = JSON.stringify(message);
      await this.muxManager.send(socket, messageStr, FrameTypes.JSON);
    } catch (error: unknown) {
      logger.warn(
        { message: message, error: error },
        'Failed to send message to socket',
      );
    }
  }

  /**
   * Send rejection message to connected socket
   * @param socket - Hyperswarm socket connection
   * @param message - The original message to reject
   * @param reason - The specific reason for rejection
   * @returns Resolves when rejection message has been sent to the socket
   */
  async reject(
    socket: MuxSocket,
    message: ProtocolMessage,
    reason: string,
  ): Promise<void> {
    const rejection = await createRejectionForMessage({
      message: message,
      reason: reason,
      publicKey: this.credentials.publicKey!,
      secretKey: this.credentials.secretKey!,
    });

    await this.sendMessageToSocket(rejection, socket);
  }

  async broadcastMessageToSockets(
    message: SignedProtocolMessage,
    sockets: MuxSocket[],
  ): Promise<BroadcastResult[]> {
    if (sockets.length === 0) return [];
    const promises = sockets.map((socket) =>
      this.sendMessageToSocket(message, socket),
    );
    const result = await Promise.allSettled(promises);

    return result.map((settled, index) => {
      let peerInfo: { publicKey: string; topics: string[] };

      try {
        peerInfo = this.socketManager.getPeerInfoBySocket(sockets[index]!);
      } catch (error: unknown) {
        peerInfo = { publicKey: 'unkown', topics: [] };
      }

      return {
        publicKey: peerInfo.publicKey,
        topics: peerInfo.topics,
        status: settled.status,
        reason: 'reason' in settled ? settled.reason : undefined,
      };
    });
  }

  /**
   * Processes incoming messages with validation and routing to appropriate handlers.
   * @param socket - Socket connection initialized by Hyperswarm
   * @param raw - Message context
   * @param info - Additional information from node (derived from Hyperswarm connection).
   */
  async handleIncomingMessage(
    socket: ProtocolSocket,
    raw: Buffer | string,
    info: MuxConnectionInfo,
  ): Promise<void> {
    raw = raw.toString('utf8');

    const publicKey = hex(info.publicKey);
    logger.debug(
      { senderPublicKey: publicKey },
      'Handling incomming message',
    );

    this.throttleManager.updateByFrequency(publicKey);

    if (this.throttleManager.shouldBeThrottledByFrequency(publicKey)) {
      if (this.messageConfig.allowThrottleRejection) {
        const rejection = await createRejectionMessage({
          reason: MESSAGES.MESSAGE_RATE_LIMIT_EXCEEDED,
          publicKey: this.credentials.publicKey!,
          secretKey: this.credentials.secretKey!,
        });

        await this.sendMessageToSocket(rejection, socket);
      }

      return;
    }

    if (calculateMessageSize(raw) > this.messageConfig.rawLimitSize) {
      const rejection = await createRejectionMessage({
        reason: MESSAGES.EXCEED_SIZE_MESSAGE,
        publicKey: this.credentials.publicKey!,
        secretKey: this.credentials.secretKey!,
      });

      await this.sendMessageToSocket(rejection, socket);
      return;
    }

    const message = parseJSON(raw) as SignedProtocolMessage | null;
    if (!message) {
      const rejection = await createRejectionMessage({
        reason: MESSAGES.BAD_JSON_MESSAGE,
        publicKey: this.credentials.publicKey!,
        secretKey: this.credentials.secretKey!,
      });

      await this.sendMessageToSocket(rejection, socket);
      return;
    }

    const { isValid: messageIsValid, reason } = validateBaseMessage(message);
    if (!messageIsValid) {
      const rejection = await createRejectionMessage({
        reason: reason,
        publicKey: this.credentials.publicKey!,
        secretKey: this.credentials.secretKey!,
      });

      await this.sendMessageToSocket(rejection, socket);
      return;
    }

    const signatureIsValid = await verifyMessageSignature(message);
    if (!signatureIsValid) {
      await this.reject(socket, message, MESSAGES.BAD_SIGNATURE_MESSAGE);
      return;
    }

    if (this.throttleManager.messageIsDuplicated(message)) {
      if (this.messageConfig.allowThrottleRejection) {
        await this.reject(socket, message, MESSAGES.MESSAGE_IS_DUPLICATED);
      }

      return;
    }

    this.throttleManager.updateByMessage(message);

    if (this.messageConfig.recordMessagesForEvents.includes(message.type)) {
      const { publicKey: senderPublicKey } = this.credentials;
      const spaceId = readSpaceId(message.payload);
      if (typeof spaceId === 'number') {
        await pushMessageToHistory(this.db, {
          spaceId,
          message,
          senderPublicKey: senderPublicKey!,
        });
      }
    }

    const handler = this.protocolHandlers.get(message.type);
    if (handler) {
      try {
        this.emitter.emit(EVENTS.General, { message, publicKey });
        await handler.handle(socket, message, info);
      } catch (error: unknown) {
        logger.error(
          {
            handlerType: message.type,
            message: message,
            error: error,
          },
          'Handler failed',
        );

        console.error(error);
        await this.reject(socket, message, MESSAGES.INTERNAL_ERROR_MESSAGE);
        return;
      }
    } else {
      await this.reject(socket, message, MESSAGES.NO_HANDLER_MESSAGE);
      return;
    }
  }
}

/**
 * Reads the optional `spaceId` carried by a payload.
 *
 * @param payload - Untrusted message payload.
 * @returns The numeric space id, or `undefined` when absent or not a number.
 */
function readSpaceId(payload: unknown): number | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;

  const spaceId = (payload as { spaceId?: unknown }).spaceId;
  return typeof spaceId === 'number' ? spaceId : undefined;
}