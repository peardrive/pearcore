import { createChild } from '@/logger.js';
import { now } from '@/utils/general.js';
import {
  createSpaceFileContentRequestMessage,
  createSpaceFileContentCancelMessage,
} from '@/utils/protocol';
import type { Logger } from 'pino';
import type { SessionManager } from '@/managers/session.js';
import type { SocketManager } from '@/managers/sockets.js';
import type { MessageManager } from '@/managers/message.js';
import type { ConnectionManager } from '@/managers/connection.js';
import type { ProviderList } from '@/managers/files/components/transfer/providers.js';

const logger: Logger = createChild('LeafDerliveryScheduler');

/** One in-flight leaf-range assignment for a provider. */
export interface LeafAssignment {
  start: number;
  end: number;
  remaining: Set<number>;
  requestedAt: number;
}

/** Managers and connection information required by {@link LeafDeliveryScheduler}. */
export interface LeafDeliverySchedulerDependencies {
  sessionManager: Pick<SessionManager, 'getCredentials' | 'getDownloadConfig'>;
  socketManager: Pick<SocketManager, 'getConnectedSockets'>;
  messageManager: Pick<MessageManager, 'sendMessageToSocket'>;
  connectionManager: Pick<ConnectionManager, 'connectWith'>;
  providerList: ProviderList;
  topic: string;
  spaceFilePath: string;
  downloadKey: string;
  /** Root hash of the version being downloaded, named in every request. */
  rootHash?: string;
}

export class LeafDeliveryScheduler {
  private sessionManager: LeafDeliverySchedulerDependencies['sessionManager'];
  private socketManager: LeafDeliverySchedulerDependencies['socketManager'];
  private messageManager: LeafDeliverySchedulerDependencies['messageManager'];
  private connectionManager: LeafDeliverySchedulerDependencies['connectionManager'];
  private providerList: ProviderList;
  private topic: string;
  private spaceFilePath: string;
  private downloadKey: string;
  private rootHash: string | undefined;
  private queue: Array<[number, number]>;
  private assignments: Map<string, LeafAssignment>;
  private penalties: Map<string, number>;

  constructor({
    sessionManager,
    socketManager,
    messageManager,
    connectionManager,
    providerList,
    topic,
    spaceFilePath,
    downloadKey,
    rootHash,
  }: LeafDeliverySchedulerDependencies) {
    this.sessionManager = sessionManager;
    this.socketManager = socketManager;
    this.messageManager = messageManager;
    this.connectionManager = connectionManager;
    this.providerList = providerList;
    this.topic = topic;
    this.spaceFilePath = spaceFilePath;
    this.downloadKey = downloadKey;
    this.rootHash = rootHash;

    /**
     * Queue the leaf index ranges pending for assignment.
     * @type {Array<[number, number]>}
     *
     * Each elemnt is a range of `[startLeaf, endLeaf]` which represents leaves that
     * have not yet been assigned to any provider.
     */
    this.queue = []; // [[startLeaf, endLeaf], ...] ascending, not yet assigned
    this.assignments = new Map(); // publicKey -> { start, end, remaining: Set<leaf>, requestedAt }
    this.penalties = new Map(); // publicKey -> counter
  }

  /** Local credentials, validated before signing a message. */
  private get credentials(): { publicKey: string; secretKey: string } {
    const { publicKey, secretKey } = this.sessionManager.getCredentials();

    if (!publicKey || !secretKey) {
      throw new Error('Missing credentials for LeafDeliveryScheduler');
    }

    return { publicKey, secretKey };
  }

  get settings() {
    return this.sessionManager.getDownloadConfig();
  }

  /** Initialize the internal queue */
  seed(startLeaf: number, endLeaf: number) {
    this.queue = startLeaf <= endLeaf ? [[startLeaf, endLeaf]] : [];
  }

  /**
   * Checks if the provider has any assigned delivery.
   * @param publicKey
   */
  isIdle(publicKey: string): boolean {
    return !this.assignments.has(publicKey);
  }

  /**
   * Picks and returns the publicKey of the first provider that is:
   * 1. idle with no assigments
   * 2. maintains the minimum expected leaf index.
   * @param minLeafIndex
   */
  pickIdleProvider(minLeafIndex: number): string | null {
    let optimalProvider: string | null = null;
    let highestPenalty: number | null = null;

    for (const [publicKey, info] of this.providerList.entries()) {
      if (!this.isIdle(publicKey)) continue;
      if (info.lastRequestableLeaf === undefined) continue;
      if (info.lastRequestableLeaf < minLeafIndex) continue;

      const penalty = this.penalties.get(publicKey) || 0;
      if (highestPenalty === null || penalty < highestPenalty) {
        optimalProvider = publicKey;
        highestPenalty = penalty;
      }
    }

    return optimalProvider;
  }

  /**
   * Returns the provider publicKey that is assigned to deliver that specific leaf index.
   * @param leafIndex
   */
  getProviderForLeaf(leafIndex: number): string | null {
    for (const [publicKey, assignments] of this.assignments) {
      if (leafIndex >= assignments.start && leafIndex <= assignments.end) {
        return publicKey;
      }
    }

    return null;
  }

  /**
   * Set state that a lead has arrived and free its provider once the assignment is fully complete.
   * @param leafIndex - the arrived leaf index.
   */
  markDelivered(leafIndex: number) {
    const publicKey = this.getProviderForLeaf(leafIndex);
    if (!publicKey) return;

    const assignment = this.assignments.get(publicKey);
    assignment!.remaining.delete(leafIndex);

    if (assignment!.remaining.size === 0) {
      this.assignments.delete(publicKey);
    }
  }

  /**
   * General method to distribute queued ranges to idle providers.
   * - This method assigns a range of leafs to each provider based on their lastRequestableLeaf value.
   * - The maximum allowed range assigned to single provider is capped with `settings.assignedChunkSize`.
   */
  assign() {
    while (this.queue.length > 0) {
      const [rangeStart] = this.queue[0];
      const publicKey = this.pickIdleProvider(rangeStart);

      if (!publicKey) break;

      const [start, rangeEnd] = this.queue.shift()!;
      const providerLimit =
        this.providerList.get(publicKey)!.lastRequestableLeaf!;
      const maximumAllowedChunkSize = start + this.settings.assignedChunkSize - 1;
      const end = Math.min(rangeEnd, providerLimit, maximumAllowedChunkSize);

      if (end < rangeEnd) {
        this.queue.unshift([end + 1, rangeEnd]);
      }

      this.assignRange(publicKey, start, end);
    }
  }

  /**
   * Sends SpaceFileContentRequest message to provider.
   * @param publicKey - provider publicKey
   * @param start - start leaf index
   * @param end - end leaf index
   */
  async sendContentRequest(
    publicKey: string,
    start: number,
    end: number,
  ): Promise<void> {
    const credentials = this.credentials;
    const message = await createSpaceFileContentRequestMessage({
      topic: this.topic,
      spaceFilePath: this.spaceFilePath,
      leafStart: start,
      leafStop: end,
      downloadKey: this.downloadKey,
      rootHash: this.rootHash,
      publicKey: credentials.publicKey,
      secretKey: credentials.secretKey,
    });

    const sockets = this.socketManager.getConnectedSockets({
      peers: [publicKey],
      topics: [this.topic],
    });
    if (sockets.length === 0) {
      this.connectionManager.connectWith(publicKey);
      return;
    }

    await this.messageManager.sendMessageToSocket(message, sockets[0]);
  }

  /**
   * Send SpaceFileContentCancel message to provider.
   * @param publicKey - provider publicKey
   */
  async sendCancelRequest(publicKey: string): Promise<void> {
    const credentials = this.credentials;
    const message = await createSpaceFileContentCancelMessage({
      topic: this.topic,
      downloadKey: this.downloadKey,
      publicKey: credentials.publicKey,
      secretKey: credentials.secretKey,
    });

    const sockets = this.socketManager.getConnectedSockets({
      peers: [publicKey],
      topics: [this.topic],
    });
    if (sockets.length > 0) {
      await this.messageManager.sendMessageToSocket(message, sockets[0]);
    }
  }

  /**
   * Create new assigment delivery range to provider.
   * @param publicKey
   * @param start
   * @param end
   */
  assignRange(publicKey: string, start: number, end: number): Promise<void> {
    const remaining = new Set<number>();
    for (let leaf = start; leaf <= end; leaf++) {
      remaining.add(leaf);
    }

    this.assignments.set(publicKey, {
      start,
      end,
      remaining,
      requestedAt: now(),
    });
    const requestPromise = this.sendContentRequest(publicKey, start, end);

    requestPromise.catch((error: unknown) => {
      logger.warn(
        {
          publicKey,
          range: { start, end },
          error,
        },
        'Failed to request SpaceFileContentRequest',
      );
    });

    return requestPromise;
  }

  /**
   * Release the delivery assigment from the provider.
   * @param publicKey - Provider publicKey
   */
  releaseProvider(publicKey: string) {
    const assignment = this.assignments.get(publicKey);
    if (!assignment) return;

    this.assignments.delete(publicKey);
    this.requeue(assignment);
  }

  /**
   * Cancel every active assignment, send a content cancel request to each
   * assigned provider, and return the undelivered leaves to the queue.
   *
   * Used when a download is paused: providers abort their delivery tasks while
   * the scheduler keeps the remaining work ready for a future resume.
   */
  async cancelAll(): Promise<void> {
    const assignments = [...this.assignments.entries()];
    if (assignments.length === 0) return;

    // Detach and requeue synchronously so no new deliveries are considered
    // active while the cancel messages are being sent.
    this.assignments.clear();
    for (const [, assignment] of assignments) {
      this.requeue(assignment);
    }

    await Promise.all(
      assignments.map(async ([publicKey]) => {
        try {
          await this.sendCancelRequest(publicKey);
        } catch (error) {
          logger.warn(
            { publicKey, error },
            'Failed to send SpaceFileContentCancel',
          );
        }
      }),
    );
  }

  /**
   * Move the provider's delivery assigment as free-to-pick range into queue.
   * The new inserted range in queue then can be picked by other providers.
   * @param assigment - The provider's assignment record.
   */
  requeue(assigment: LeafAssignment) {
    const leaves = [...assigment.remaining].sort((a, b) => a - b);
    if (leaves.length === 0) return;

    const ranges: Array<[number, number]> = [];
    let start = leaves[0];
    let previous = leaves[0];

    for (let index = 1; index < leaves.length; index++) {
      if (leaves[index] === previous + 1) {
        previous = leaves[index];
        continue;
      }

      ranges.push([start, previous]);
      start = leaves[index];
      previous = leaves[index];
    }

    ranges.push([start, previous]);

    this.queue.push(...ranges);
    this.queue.sort((a, b) => a[0] - b[0]);
  }

  /**
   * Cancels any assignment that is past the timeout. This method proceeds only when
   * there is an idle provider available as alternative.
   */
  async reclaimStalled(): Promise<void> {
    if (this.assignments.size === 0) return;
    // maximum allowed time to finish assigment
    const staleBefore = now() - this.settings.requestTimeout;

    for (const [publicKey, assignment] of [...this.assignments.entries()]) {
      if (assignment.requestedAt > staleBefore) continue;

      const latestRemaining = Math.max(...assignment.remaining);
      const canBeReleased = [...this.providerList.entries()].some(
        ([providerPublicKey, info]) =>
          providerPublicKey != publicKey &&
          this.isIdle(providerPublicKey) &&
          info.lastRequestableLeaf !== undefined &&
          info.lastRequestableLeaf >= latestRemaining,
      );

      // skip the process if the alternative provider
      // doesn't carry the full coverage for the leaf range.
      if (!canBeReleased) continue;

      // sending SpaceFileContentCancel to relieve provider from delivery
      await this.sendCancelRequest(publicKey);
      // free the leaf range and feed back to queue
      this.assignments.delete(publicKey);
      this.requeue(assignment);

      const currentPenalty = this.penalties.get(publicKey) || 0;
      this.penalties.set(publicKey, currentPenalty + 1);
    }
  }
}
