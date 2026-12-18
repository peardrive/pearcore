import { EventEmitter } from 'node:events';
import { SocketManager } from '@/managers/sockets.js';
import {
  SessionManager,
  type AccountSessionInput,
  type CredentialsSessionInput,
  type DatabaseSessionInput,
} from '@/managers/session.js';
import { MessageManager } from '@/managers/message.js';
import { ProtocolMapFactory } from '@/protocols/map.js';
import { ThrottleManager } from '@/managers/throttle.js';
import { ConnectionManager } from '@/managers/connection.js';
import { MuxManager, FrameTypes } from '@/managers/multiplexer.js';
import {
  SpaceFileListManager,
  SpaceFileManager,
} from '@/managers/files/files.js';
import { NegentropySyncManager } from '@/managers/negentropy/negentropy.js';
import type { PeerNetworkFactory } from '@/types/peer-network.js';

export interface ManagerOptions {
  /**
   * Optional peer network used by the connection manager.
   * Defaults to HyperDHT/Hyperswarm.
   */
  peerNetworkFactory?: PeerNetworkFactory;
}

/** Session data installed by the lifecycle before managers start. */
export interface ManagerStartSession {
  credentials: CredentialsSessionInput;
  account: AccountSessionInput;
  database: DatabaseSessionInput;
}

export function initializeManagers(
  emitter: EventEmitter = new EventEmitter(),
  options: ManagerOptions = {},
) {
  const sessionManager = new SessionManager();
  const socketManager = new SocketManager();
  const muxManager = new MuxManager(emitter, { sessionManager });

  const spaceFileListManager = new SpaceFileListManager(emitter, {
    sessionManager,
  });

  const throttleManager = new ThrottleManager(emitter, {
    sessionManager,
  });

  const messageManager = new MessageManager(emitter, {
    socketManager,
    sessionManager,
    throttleManager,
    muxManager,
  });

  const connectionManager = new ConnectionManager(emitter, {
    sessionManager,
    socketManager,
    messageManager,
    muxManager,
    peerNetworkFactory: options.peerNetworkFactory,
  });

  const spaceFileManager = new SpaceFileManager(emitter, {
    sessionManager,
    socketManager,
    messageManager,
    connectionManager,
    spaceFileListManager,
    muxManager,
  });

  const negentropySyncManager = new NegentropySyncManager(emitter, {
    sessionManager,
    socketManager,
    messageManager,
  });

  muxManager.setHandlers([
    {
      type: FrameTypes.JSON,
      handler: (socket, data, info) =>
        messageManager.handleIncomingMessage(socket, data, info),
    },
    {
      type: FrameTypes.STREAM,
      handler: (socket, data, info) =>
        spaceFileManager.handleIncomingStream(socket, data, info),
    },
  ]);

  const protocols = ProtocolMapFactory(emitter, {
    socket: socketManager,
    session: sessionManager,
    message: messageManager,
    spaceFileList: spaceFileListManager,
    spaceFiles: spaceFileManager,
    mux: muxManager,
    sync: negentropySyncManager,
  });

  messageManager.setProtocolMap(protocols);

  /**
   * Installs session data and starts the managers that need an authenticated
   * session: peer discovery, space file management and message-history
   * reconciliation.
   */
  const start = async (session?: ManagerStartSession): Promise<void> => {
    if (session) {
      sessionManager.setCredentials(session.credentials);
      sessionManager.setAccount(session.account);
      sessionManager.setDatabase(session.database);
    }

    throttleManager.start();
    await connectionManager.init();
    await spaceFileManager.init();
    await negentropySyncManager.init();
  };

  /**
   * Stops the managers started by `start()`, tears down the peer network and
   * releases the session's database and account-scoped state.
   */
  const stop = async (): Promise<void> => {
    await connectionManager.destroy();
    await spaceFileManager.stop();
    await negentropySyncManager.stop();
    throttleManager.stop();

    const { sqlite } = sessionManager.getDatabase();
    sqlite?.close();
    sessionManager.reset();
    spaceFileListManager.clear();
  };

  return {
    start,
    stop,
    session: sessionManager,
    sockets: socketManager,
    throttle: throttleManager,
    mux: muxManager,
    message: messageManager,
    connection: connectionManager,
    spaceFileList: spaceFileListManager,
    spaceFiles: spaceFileManager,
    sync: negentropySyncManager,
  };
}
