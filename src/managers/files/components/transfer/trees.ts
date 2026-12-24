import { createSpaceFileTreeRequestMessage } from '@/utils/protocol';
import type { SignedProtocolMessage } from '@/utils/protocol';
import { verifyMerkleTree } from '@/utils/merkletree.js';
import type { MerkleTree } from '@/utils/merkletree.js';
import { createChild } from '@/logger.js';
import type { Logger } from 'pino';
import type { SessionManager } from '@/managers/session.js';
import type { SocketManager } from '@/managers/sockets.js';
import type { MessageManager } from '@/managers/message.js';
import type { ConnectionManager } from '@/managers/connection.js';

const logger: Logger = createChild('SpaceTreePuller');

/** Payload of an incoming `SpaceFileTreeResponse` message. */
export interface SpaceFileTreeResponsePayload {
  tree: MerkleTree;
  lastRequestableLeaf: number;
  replyNonce: string;
}

/** A verified `SpaceFileTreeResponse` message. */
export type SpaceFileTreeResponseMessage =
  SignedProtocolMessage<SpaceFileTreeResponsePayload>;

/** A failed tree-response verification. */
export interface SpaceTreeVerificationFailure {
  succeed: false;
  reason: string;
}

/** A successful tree-response verification. */
export interface SpaceTreeVerificationSuccess {
  succeed: true;
  reason: string;
  publicKey: string;
  tree: MerkleTree;
  lastRequestableLeaf: number;
}

export type SpaceTreeVerification =
  | SpaceTreeVerificationSuccess
  | SpaceTreeVerificationFailure;

/** Managers and identity required by {@link SpaceTreePuller}. */
export interface SpaceTreePullerDependencies {
  sessionManager: Pick<SessionManager, 'getCredentials'>;
  socketManager: Pick<SocketManager, 'getConnectedSockets'>;
  messageManager: Pick<MessageManager, 'sendMessageToSocket'>;
  connectionManager: Pick<ConnectionManager, 'connectWith'>;
  topic: string;
  spaceFilePath: string;
  rootHash: string;
}

export class SpaceTreePuller {
  private sessionManager: SpaceTreePullerDependencies['sessionManager'];
  private socketManager: SpaceTreePullerDependencies['socketManager'];
  private messageManager: SpaceTreePullerDependencies['messageManager'];
  private connectionManager: SpaceTreePullerDependencies['connectionManager'];
  private topic: string;
  private spaceFilePath: string;
  private rootHash: string;
  /** Request nonce -> public key the request was sent to. */
  private pendingRequests: Map<string, string>;
  /** While suspended, no tree requests are sent or tracked. */
  private suspended: boolean;

  constructor({
    sessionManager,
    socketManager,
    messageManager,
    connectionManager,
    topic,
    spaceFilePath,
    rootHash,
  }: SpaceTreePullerDependencies) {
    this.sessionManager = sessionManager;
    this.socketManager = socketManager;
    this.messageManager = messageManager;
    this.connectionManager = connectionManager;
    this.topic = topic;
    this.spaceFilePath = spaceFilePath;
    this.rootHash = rootHash;

    this.pendingRequests = new Map();
    this.suspended = false;
  }

  /**
   * Suspends or resumes tree requests. Suspending drops every pending request
   * so providers are requested again after resume instead of waiting forever
   * for a reply that may have arrived while the download was paused.
   * @param suspended - Whether tree requests should be blocked.
   */
  setSuspended(suspended: boolean) {
    this.suspended = suspended;
    if (suspended) {
      this.pendingRequests.clear();
    }
  }

  /** Whether the puller is currently blocked from sending requests. */
  isSuspended() {
    return this.suspended;
  }

  /** Local credentials, validated before signing a message. */
  private get credentials(): { publicKey: string; secretKey: string } {
    const { publicKey, secretKey } = this.sessionManager.getCredentials();

    if (!publicKey || !secretKey) {
      throw new Error('Missing credentials for SpaceTreePuller');
    }

    return { publicKey, secretKey };
  }

  /**
   * Checks whether the publicKey has pending SpaceFileTreeRequest to response.
   * @param publicKey
   */
  isPending(publicKey: string) {
    for (const pending of this.pendingRequests.values()) {
      if (pending === publicKey) return true;
    }

    return false;
  }

  /**
   * Drop pending tree requests for a peer, for example after it disconnects,
   * so it can be asked again once it reconnects.
   * @param publicKey - Peer's publicKey
   */
  clearPending(publicKey: string) {
    for (const [nonce, pending] of this.pendingRequests) {
      if (pending === publicKey) {
        this.pendingRequests.delete(nonce);
      }
    }
  }

  /**
   *
   * @param publicKey - Peer's publicKey
   * @param info
   * @param info.lastRequestableLeaf - Provider's maximum leaf index maintaind.
   * @param knownLeafCount - Number of leaves in the Merkle tree.
   */
  shouldRequest(
    publicKey: string,
    info: { lastRequestableLeaf?: number } | undefined,
    knownLeafCount: number | null,
  ) {
    if (this.suspended) return false;

    // avoid multiple request to one publicKey while they didn't response the earlier requests.
    if (this.isPending(publicKey)) return false;

    // should request if no context about provider's leaves is maintained.
    if (!info || info.lastRequestableLeaf === undefined) return true;

    // this means Merkle Tree is not maintained internally, request is required to maintain the full tree.
    if (!knownLeafCount) return true;

    return info.lastRequestableLeaf < knownLeafCount - 1;
  }

  /**
   * Sends SpaceFileTreeRequest message to the peer.
   * @param publicKey - Peer's publicKey
   */
  async request(publicKey: string) {
    if (this.suspended) return;

    const credentials = this.credentials;
    const message = await createSpaceFileTreeRequestMessage({
      topic: this.topic,
      spaceFilePath: this.spaceFilePath,
      rootHash: this.rootHash,
      publicKey: credentials.publicKey,
      secretKey: credentials.secretKey,
    });

    if (this.suspended) return;

    try {
      const sockets = this.socketManager.getConnectedSockets({
        peers: [publicKey],
        topics: [this.topic],
      });

      if (sockets.length === 0) {
        if (!this.suspended) {
          this.connectionManager.connectWith(publicKey);
        }
        return;
      }

      if (this.suspended) return;

      await this.messageManager.sendMessageToSocket(message, sockets[0]);
      if (this.suspended) return;

      this.pendingRequests.set(message.nonce, publicKey);
    } catch (error) {
      logger.warn(
        {
          publicKey,
          spaceFilePath: this.spaceFilePath,
          rootHash: this.rootHash,
          error,
        },
        'Failed to send SpaceFileTreeRequest',
      );

      this.pendingRequests.delete(message.nonce);
    }
  }

  /**
   * Validates an incoming SpacefileTreeResponse for valid tree and relevance to rootHash.
   * @param message
   * @returns The verification result, with the tree when it succeeds.
   */
  verify(message: SpaceFileTreeResponseMessage): SpaceTreeVerification {
    if (this.suspended) {
      return { succeed: false, reason: 'tree puller is suspended' };
    }

    if (message.topic !== this.topic) {
      return { succeed: false, reason: 'message topic mismatch' };
    }

    const { tree, lastRequestableLeaf, replyNonce } = message.payload;

    if (this.pendingRequests.get(replyNonce) !== message.publicKey) {
      return { succeed: false, reason: 'umatched message nonce' };
    }

    this.pendingRequests.delete(replyNonce);

    if (tree.rootHash !== this.rootHash) {
      return { succeed: false, reason: 'tree rootHash mismatch' };
    }

    const verification = verifyMerkleTree(tree);
    if (!verification.isValid) {
      return { succeed: false, reason: verification.reason };
    }

    return {
      succeed: true,
      reason: 'verification succeed',
      publicKey: message.publicKey,
      tree: tree,
      lastRequestableLeaf: lastRequestableLeaf,
    };
  }
}
