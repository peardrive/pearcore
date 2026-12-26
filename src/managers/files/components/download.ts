import type { EventEmitter } from 'node:events';
import * as EVENTS from '@/constants/events.js';
import { DEFAULT_CHUNK_SIZE } from '@/constants/global.js';
import { isDefined, now } from '@/utils/general.js';
import { getSpace, getSpaceTopicHash } from '@/utils/space.js';
import { fileExists, posixPathJoin } from '@/utils/system.js';
import {
  getFileRegistryRecord,
  getFileTreeRecord,
  getTemporarySourcePathForSpaceFile,
  createDownloadRecord,
  createFileIndexRecord,
  setDownloadAsComplete,
  type DownloadRecord,
} from '@/utils/files';
import { parseFilePath } from '@/utils/parsers.js';
import { createChild } from '@/logger.js';
import { hex, hash } from '@/utils/crypto';
import { createSpaceFileRecordSignature } from '@/utils/protocol';
import type { SpaceFileTreeResponseMessage } from '@/utils/protocol/types/files.js';
import type { SpaceHashListMessage } from '@/utils/protocol/types/space.js';
import type { MerkleTree } from '@/utils/merkletree.js';
import type { Database } from '@/types/database.js';
import {
  DEFAULT_DOWNLOAD_ADVERTISEMENT,
  type DownloadAdvertisementSession,
  type SessionManager,
} from '@/managers/session.js';
import type { SocketManager } from '@/managers/sockets.js';
import type { MessageManager } from '@/managers/message.js';
import type { ConnectionManager } from '@/managers/connection.js';
import type { FileRecords } from '@/managers/files/components/records.js';
import type { FileEventBroadcaster } from '@/managers/files/components/events.js';
import type { FilePipelineManager } from '@/managers/files/components/pipelines.js';
import type { LocalFileWatcher } from '@/managers/files/components/watcher.js';
import { ProviderList } from '@/managers/files/components/transfer/providers.js';
import { SpaceTreePuller } from '@/managers/files/components/transfer/trees.js';
import { LeafDeliveryScheduler } from '@/managers/files/components/transfer/scheduler.js';
import { SequentialWriter } from '@/managers/files/components/transfer/writer.js';
import { ProgressTracker } from '@/managers/files/components/progress.js';
import type { ProgressSnapshot } from '@/managers/files/components/progress.js';

const logger = createChild('SpaceDownloadTask');

/** The subset of a space record a download needs. */
export interface SpaceFileTarget {
  id: number;
  spaceName: string;
  publicKey: string;
  nonce: string;
}

/** Parameters for starting a brand new download. */
export interface SetDownloadTaskParams {
  space: SpaceFileTarget;
  spaceFilePath: string;
  rootHash: string;
  finalDestination: string;
}

/** Incoming `SpaceHashList` event context. */
interface SpaceHashListEvent {
  message: SpaceHashListMessage;
  topics: string[];
}

/** Incoming `SpaceFileTreeResponse` event context. */
interface SpaceFileTreeResponseEvent {
  message: SpaceFileTreeResponseMessage;
}

/** Incoming `Disconnect` event context. */
interface DisconnectEvent {
  publicKey: string;
}

/** Incoming `Connection` event context. */
interface ConnectionEvent {
  publicKey: string;
}

/** Managers required by {@link SpaceDownloadTask}. */
export interface SpaceDownloadTaskDependencies {
  sessionManager: Pick<
    SessionManager,
    'getDatabase' | 'session' | 'getAccount' | 'getCredentials' | 'getDownloadConfig'
  >;
  fileRecords: Pick<FileRecords, 'get' | 'add'>;
  fileEventBroadcaster: Pick<FileEventBroadcaster, 'add'>;
  fileWatcher: Pick<LocalFileWatcher, 'add'>;
  messageManager: Pick<MessageManager, 'sendMessageToSocket'>;
  socketManager: Pick<SocketManager, 'getConnectedSockets'>;
  connectionManager: Pick<ConnectionManager, 'connectWith'>;
  pipelines: Pick<FilePipelineManager, 'acquire' | 'release'>;
}

export class SpaceDownloadTask {
  emitter: Pick<EventEmitter, 'on' | 'off'>;
  sessionManager: SpaceDownloadTaskDependencies['sessionManager'];
  fileRecords: SpaceDownloadTaskDependencies['fileRecords'];
  fileEventBroadcaster: SpaceDownloadTaskDependencies['fileEventBroadcaster'];
  fileWatcher: SpaceDownloadTaskDependencies['fileWatcher'];
  messageManager: SpaceDownloadTaskDependencies['messageManager'];
  socketManager: SpaceDownloadTaskDependencies['socketManager'];
  connectionManager: SpaceDownloadTaskDependencies['connectionManager'];
  pipelines: SpaceDownloadTaskDependencies['pipelines'];

  // state
  downloadComplete: boolean;
  _finishing: boolean;
  paused: boolean;
  _started: boolean;
  _pausePromise: Promise<void> | null;
  _onCompleteCallback: (() => void) | null;
  _cleanupHook: (() => void) | null;
  _partialAdvertised: boolean;
  _lastAdvertisementTimestamp: number | null;

  // identity
  registryId: number | null;
  spaceId: number | null;
  topic: string | null;
  spaceFilePath: string | null;
  rootHash: string | null;
  finalDestination: string | null;
  key: string | null;

  // file / tree
  tempFilePath: string | null;
  tree: MerkleTree | null;
  leafCount: number | null;
  nextExpectedLeaf: number;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  _heartbeatRunning: boolean;
  _heartbeatPromise: Promise<void> | null;

  _onProviderEvent: (() => void) | null;
  _onTreeResponse: ((context: SpaceFileTreeResponseEvent) => void) | null;
  _onHashList: ((context: SpaceHashListEvent) => void) | null;
  _onDisconnect: ((context: DisconnectEvent) => void) | null;
  _onConnection: ((context: ConnectionEvent) => void) | null;

  providerList: ProviderList | null;
  puller: SpaceTreePuller | null;
  scheduler: LeafDeliveryScheduler | null;
  writer: SequentialWriter | null;
  tracker: ProgressTracker;

  constructor(emitter: Pick<EventEmitter, 'on' | 'off'>, managers: SpaceDownloadTaskDependencies) {
    this.emitter = emitter;
    this.sessionManager = managers.sessionManager;
    this.fileRecords = managers.fileRecords;
    this.fileEventBroadcaster = managers.fileEventBroadcaster;
    this.fileWatcher = managers.fileWatcher;
    this.messageManager = managers.messageManager;
    this.socketManager = managers.socketManager;
    this.connectionManager = managers.connectionManager;
    this.pipelines = managers.pipelines;

    // state
    this.downloadComplete = false;
    this._finishing = false;
    this.paused = false;
    this._started = false;
    this._pausePromise = null;
    this._onCompleteCallback = null;
    this._cleanupHook = null;
    this._partialAdvertised = false;
    this._lastAdvertisementTimestamp = null;

    // identity
    this.registryId = null;
    this.spaceId = null;
    this.topic = null;
    this.spaceFilePath = null;
    this.rootHash = null;
    this.finalDestination = null;
    this.key = null;

    // file / tree
    this.tempFilePath = null;
    this.tree = null;
    this.leafCount = null;
    this.nextExpectedLeaf = 0;

    this.heartbeatTimer = null;
    this._heartbeatRunning = false;
    this._heartbeatPromise = null;

    this._onProviderEvent = null;
    this._onTreeResponse = null;
    this._onHashList = null;
    this._onDisconnect = null;
    this._onConnection = null;

    this.providerList = null;
    this.puller = null;
    this.scheduler = null;
    this.writer = null;
    this.tracker = new ProgressTracker();
  }

  get db(): Database {
    return this.sessionManager.getDatabase().db!;
  }

  get session() {
    return this.sessionManager.session;
  }

  get heartbeatIntervalMs(): number {
    const configured =
      this.session.get<number>('download.heartbeatInterval') ??
      this.session.get<number>('download.heatbeatInterval');

    return configured ?? 5000;
  }

  /** Advertisement configuration with defaults applied when omitted. */
  get advertisementConfig(): DownloadAdvertisementSession {
    const config = this.session.get<Partial<DownloadAdvertisementSession>>(
      'download.advertisement',
    );

    return {
      ...DEFAULT_DOWNLOAD_ADVERTISEMENT,
      ...(config ?? {}),
    };
  }

  /**
   * Set the download key used to route incoming stream chunks to this task.
   * @param key - 24-char hex string.
   */
  setKey(key: string) {
    this.key = key;
  }

  getKey() {
    return this.key;
  }

  get pipelineOwner() {
    return this.key ? `download:${this.key}` : null;
  }

  /**
   * Acquire the shared write handler for the temporary file.
   *
   * @returns The acquired write handler.
   */
  async acquireWritePipeline() {
    if (!this.pipelineOwner) {
      throw new Error('Download key is not set');
    }

    return await this.pipelines.acquire(this.tempFilePath!, this.pipelineOwner, {
      mode: 'write',
    });
  }

  /**
   * Release the shared write handler for the temporary file.
   */
  async releaseWritePipeline() {
    if (!this.pipelineOwner) return;

    await this.pipelines.release(this.pipelineOwner);
  }

  _buildStack() {
    this.providerList = new ProviderList({
      publicKey: this.sessionManager.getCredentials().publicKey,
      fileRecords: this.fileRecords,
      topic: this.topic!,
      spaceFilePath: this.spaceFilePath!,
      rootHash: this.rootHash!,
      onDrop: (publicKey) => this.scheduler?.releaseProvider(publicKey),
    });

    this.puller = new SpaceTreePuller({
      sessionManager: this.sessionManager,
      socketManager: this.socketManager,
      messageManager: this.messageManager,
      connectionManager: this.connectionManager,
      topic: this.topic!,
      spaceFilePath: this.spaceFilePath!,
      rootHash: this.rootHash!,
    });

    this.scheduler = new LeafDeliveryScheduler({
      sessionManager: this.sessionManager,
      socketManager: this.socketManager,
      messageManager: this.messageManager,
      connectionManager: this.connectionManager,
      providerList: this.providerList,
      topic: this.topic!,
      spaceFilePath: this.spaceFilePath!,
      downloadKey: this.key!,
    });

    this.tracker = new ProgressTracker({ total: this.leafCount ?? undefined });
  }

  /**
   * Resume a download from a previously persisted download record.
   * @param record - Persisted download record to resume from.
   * @param record.finalDestination - Final destination path for the downloaded file.
   * @param record.lastPushedLeaf - The last pushed leaf into the file.
   * @param record.registryId - The file registry ID
   */
  async setRecord(record: DownloadRecord) {
    const { finalDestination, lastPushedLeaf, registryId } = record;

    const registry = await getFileRegistryRecord(this.db, registryId);
    if (!registry) {
      throw new Error('Registry not found for the download record');
    }

    const space = await getSpace(this.db, registry.spaceId);
    if (!space) {
      throw new Error(
        `Registry ${registry.id} references unknown space ${registry.spaceId}`,
      );
    }

    const exists = await fileExists(registry.fileSourcePath);
    if (!exists) {
      throw new Error(
        `Temporary file missing for download resume: ${registry.fileSourcePath}`,
      );
    }

    this.registryId = registryId;
    this.spaceId = registry.spaceId;
    this.topic = getSpaceTopicHash(space);
    this.spaceFilePath = posixPathJoin(
      registry.spacePath,
      registry.spaceFilename,
    );
    this.rootHash = registry.rootHash;
    this.tempFilePath = registry.fileSourcePath;
    this.finalDestination = finalDestination;
    this.leafCount = registry.leafCount;
    this.nextExpectedLeaf = lastPushedLeaf + 1;

    // reuse the cached tree only if it still matches what the registry expects
    const savedTree = await getFileTreeRecord(this.db, registryId);
    if (isDefined(savedTree) && savedTree.rootHash === registry.rootHash) {
      this.tree = savedTree;
      this.leafCount = savedTree.leafCount;
    }

    const fileHandler = await this.acquireWritePipeline();

    this._buildStack();

    this.tracker.seed(this.nextExpectedLeaf);

    this.writer = new SequentialWriter({
      db: this.db,
      registryId: this.registryId,
      fileHandler,
      nextExpectedLeaf: this.nextExpectedLeaf,
      leafCount: this.leafCount,
    });

    if (this.tree) {
      this.scheduler!.seed(this.nextExpectedLeaf, this.leafCount! - 1);
    }
  }

  /**
   * Start a brand new download.
   * @param params - The parameters object.
   * @param params.space - The space record object
   * @param params.spaceFilePath - The virtual file path inside space
   * @param params.rootHash - root hash of the file
   * @param params.finalDestination - Final destination path for the downloaded file
   */
  async setTask({
    space,
    spaceFilePath,
    rootHash,
    finalDestination,
  }: SetDownloadTaskParams) {
    this.spaceId = space.id;
    this.topic = getSpaceTopicHash(space);
    this.spaceFilePath = spaceFilePath;
    this.rootHash = rootHash;
    this.finalDestination = finalDestination;

    const account = this.sessionManager.getAccount();
    if (!account?.directory || !account.username) {
      throw new Error('Account directory and username must be configured');
    }

    this.tempFilePath = getTemporarySourcePathForSpaceFile({
      root: account.directory,
      username: account.username,
      spaceFilePath,
      rootHash,
      topic: this.topic,
    });

    this.nextExpectedLeaf = 0;

    this._buildStack();
    // SequentialWriter cannot be initialized yet
    // due to lack of tree information.
    // the instance will be created once tree data has been received
    this.writer = null;
  }

  async start() {
    if (!this.spaceFilePath || !this.rootHash) {
      throw new Error(
        'Task initialization failed. Call setRecord() or setTask() first.',
      );
    }

    const onProviderEvent = () => {
      if (this.paused) return;
      this.providerList?.refresh();
    };
    const onTreeResponse = ({ message }: SpaceFileTreeResponseEvent) =>
      this.onTreeResponse(message).catch((err: unknown) => logger.warn(err));
    const onHashList = (context: SpaceHashListEvent) =>
      this.onSpaceHashList(context).catch((err: unknown) => logger.warn(err));
    const onDisconnect = ({ publicKey }: DisconnectEvent) => {
      this.providerList?.remove(publicKey);
      this.puller?.clearPending(publicKey);
      if (!this.paused) this.scheduler?.assign();
    };
    const onConnection = ({ publicKey }: ConnectionEvent) => {
      this.providerList?.restore(publicKey);
      if (this.paused) return;
      this.providerList?.refresh();
      void this.heartbeat();
    };

    this._onProviderEvent = onProviderEvent;
    this._onTreeResponse = onTreeResponse;
    this._onHashList = onHashList;
    this._onDisconnect = onDisconnect;
    this._onConnection = onConnection;

    this.emitter.on(EVENTS.SpaceFileEvent, onProviderEvent);
    this.emitter.on(EVENTS.SpaceFileTreeResponse, onTreeResponse);
    this.emitter.on(EVENTS.SpaceHashList, onHashList);
    this.emitter.on(EVENTS.Disconnect, onDisconnect);
    this.emitter.on(EVENTS.Connection, onConnection);

    this._started = true;
    this.providerList!.refresh();

    await this.maybeAdvertisePartial();
    await this.heartbeat();
    this._startHeartbeatTimer();
  }

  _startHeartbeatTimer() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    this.heartbeatTimer = setInterval(
      () => this.heartbeat(),
      this.heartbeatIntervalMs,
    );
  }

  /**
   * Pause network activity for this download while keeping its in-memory state.
   *
   * Active providers receive content cancel requests, undelivered leaf ranges
   * return to the scheduler queue, pending tree requests are dropped, and the
   * heartbeat that periodically requests trees is stopped. The task remains in
   * memory with its tree, progress, writer and open temporary file handle so it
   * can continue where it left off when resumed.
   */
  async pause() {
    if (
      this.paused ||
      !this._started ||
      this.downloadComplete ||
      this._finishing
    ) {
      return;
    }

    this.paused = true;

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    const operation = (async () => {
      this.puller?.setSuspended(true);

      // Let an in-flight heartbeat settle before detaching assignments so the
      // scheduler cannot requeue the same range from both sides.
      if (this._heartbeatPromise) {
        await this._heartbeatPromise;
      }

      await this.scheduler?.cancelAll();
    })();

    this._pausePromise = operation;
    try {
      await operation;
    } finally {
      if (this._pausePromise === operation) {
        this._pausePromise = null;
      }
    }
  }

  /**
   * Resume a paused download by restarting tree requests and delivery
   * scheduling. Providers are refreshed and the heartbeat runs immediately.
   */
  async resume() {
    if (
      !this.paused ||
      !this._started ||
      this.downloadComplete ||
      this._finishing
    ) {
      return;
    }

    // Wait for any cancellation still being sent before resuming requests.
    if (this._pausePromise) {
      await this._pausePromise;
    }

    if (
      !this.paused ||
      !this._started ||
      this.downloadComplete ||
      this._finishing
    ) {
      return;
    }

    this.paused = false;
    this.puller?.setSuspended(false);
    this.providerList?.refresh();

    await this.heartbeat();

    if (
      this.paused ||
      !this._started ||
      this.downloadComplete ||
      this._finishing
    ) {
      return;
    }

    this._startHeartbeatTimer();
  }

  /** Whether this download is currently paused. */
  isPaused() {
    return this.paused;
  }

  async stop() {
    this._started = false;
    this.paused = false;
    this.puller?.setSuspended(false);

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    if (this._onProviderEvent) {
      this.emitter.off(EVENTS.SpaceFileEvent, this._onProviderEvent);
      this._onProviderEvent = null;
    }

    if (this._onTreeResponse) {
      this.emitter.off(EVENTS.SpaceFileTreeResponse, this._onTreeResponse);
      this._onTreeResponse = null;
    }

    if (this._onHashList) {
      this.emitter.off(EVENTS.SpaceHashList, this._onHashList);
      this._onHashList = null;
    }

    if (this._onDisconnect) {
      this.emitter.off(EVENTS.Disconnect, this._onDisconnect);
      this._onDisconnect = null;
    }

    if (this._onConnection) {
      this.emitter.off(EVENTS.Connection, this._onConnection);
      this._onConnection = null;
    }

    await this.writer?.close();
    await this.releaseWritePipeline();
  }

  /**
   * Event handlers for SpaceHashList messages received from providers.
   * @param params - The parameters object.
   * @param params.message - Received SpaceHashList message
   * @param params.topics - Provider's subscribed topics
   */
  async onSpaceHashList({ message, topics }: SpaceHashListEvent) {
    if (this.paused) return;
    if (!this.providerList!.has(message.publicKey)) return;
    if (!topics.includes(this.topic!)) return;

    const info = this.providerList!.get(message.publicKey);
    if (this.puller!.shouldRequest(message.publicKey, info, this.leafCount)) {
      await this.puller!.request(message.publicKey);
    }
  }

  /**
   * Event handler for SpaceFileTreeResponse message received from providers/
   * @param message - Received SpaceFileTreeResponse message
   */
  async onTreeResponse(message: SpaceFileTreeResponseMessage) {
    if (this.paused) return;

    const result = this.puller!.verify(message);
    if (!result.succeed) return;

    const { publicKey, tree, lastRequestableLeaf } = result;
    // Providers report the number of requestable leaves (an exclusive upper
    // bound); the scheduler and provider list track the inclusive last leaf.
    this.providerList!.setAdvertisedLeaf(publicKey, lastRequestableLeaf - 1);

    if (!this.tree) {
      await this.adoptTree(tree);
    }

    this.scheduler!.assign();
  }

  /**
   * Creates the internal download record and seed the download task.
   * @param tree - Merkle tree received from SpaceFileTreeRequest response.
   */
  async adoptTree(tree: MerkleTree) {
    this.tree = tree;
    const height = tree.levels.length - 1;
    this.leafCount = tree.levels[height].length;

    this.tracker.setTotal(this.leafCount);
    this.tracker.seed(this.nextExpectedLeaf);

    if (!this.registryId) {
      const parsed = parseFilePath(this.spaceFilePath!);
      const { registryId } = await createDownloadRecord(this.db, {
        tempFilePath: this.tempFilePath!,
        finalDestination: this.finalDestination!,
        spaceId: this.spaceId!,
        spacePath: parsed.dir,
        spaceFilename: parsed.filename,
        rootHash: this.rootHash!,
        leafCount: this.leafCount,
        height,
      });

      this.registryId = registryId;
    }

    // Persist the Merkle tree so this registry can answer tree requests and
    // serve available leaves while the download is still in progress.
    await createFileIndexRecord(this.db, this.registryId, tree);

    const fileHandler =
      this.writer?.fileHandler ?? (await this.acquireWritePipeline());

    if (!this.writer) {
      this.writer = new SequentialWriter({
        db: this.db,
        registryId: this.registryId,
        fileHandler,
        nextExpectedLeaf: this.nextExpectedLeaf,
        leafCount: this.leafCount,
      });
    }

    this.writer.open({
      registryId: this.registryId,
      fileHandler,
      leafCount: this.leafCount,
    });
    this.scheduler!.seed(this.nextExpectedLeaf, this.leafCount - 1);
    await this.maybeAdvertisePartial();
  }

  /**
   * Set the download task as finished and move the downloaded file into final destination.
   */
  async finish() {
    if (this.downloadComplete || this._finishing) return;
    this._finishing = true;

    try {
      // release the write handler before moving the file to its final destination
      await this.writer?.close();
      await this.releaseWritePipeline();

      await setDownloadAsComplete(this.db, this.registryId!);

      // Keep the completed file under the local watcher so later edits
      // re-index and update the advertised record.
      this.fileWatcher.add(this.finalDestination!);

      // Advertise the local peer as a full provider now that the final file is
      // in place and the download record is gone.
      await this.advertiseOnComplete();
    } finally {
      await this.stop();
      this._finishing = false;
    }

    // The final file is in place and the download record is gone, so observers
    // can treat the destination as readable.
    this.downloadComplete = true;

    try {
      this._cleanupHook?.();
    } catch (error) {} // fire and forget

    try {
      this._onCompleteCallback?.();
    } catch (error) {} // fire and forget
  }

  /**
   * Callback for receiving incoming chunks
   * @param leafIndex - Index of the received leaf.
   * @param chunk - Raw chunk bytes for the leaf.
   * @param publicKey - Public key of the provider that sent the chunk.
   */
  async handleChunk(leafIndex: number, chunk: Buffer, publicKey: string) {
    if (this.paused || this.downloadComplete || this._finishing) return;

    const height = this.tree!.levels.length - 1;
    const leafHashes = this.tree!.levels[height];
    const chunkHash = hex(hash(chunk));

    if (chunkHash !== leafHashes[leafIndex].hash) return;

    const staged = this.writer!.stage(leafIndex, chunk);
    // if stage=false, then the count will increase contribution pecentage
    // but not the total completion percentage.
    this.tracker.record(publicKey, staged);

    // The chunk matches the tree, so the provider delivered it even when the
    // writer already had the leaf (for example a leaf re-requested after pause).
    this.scheduler!.markDelivered(leafIndex);

    if (!staged) {
      if (!this.paused) this.scheduler!.assign();
      return;
    }

    const { status } = await this.writer!.flush();
    this.nextExpectedLeaf = this.writer!.getNextExpectedLeaf();

    if (status === 'complete') {
      await this.finish();
      return;
    }

    if (this.paused) return;

    await this.maybeAdvertisePartial();
    if (this.paused) return;
    this.scheduler!.assign();
  }

  /**
   * Internal scheduled callback to process tree adoption and delivery scheduling.
   */
  async heartbeat() {
    if (
      this._heartbeatRunning ||
      this.paused ||
      this.downloadComplete ||
      this._finishing
    ) {
      return;
    }
    this._heartbeatRunning = true;

    const run = this._runHeartbeat().finally(() => {
      this._heartbeatRunning = false;
      if (this._heartbeatPromise === run) {
        this._heartbeatPromise = null;
      }
    });
    this._heartbeatPromise = run;

    await run;
  }

  async _runHeartbeat() {
    try {
      this.providerList!.refresh();

      for (const [publicKey, info] of this.providerList!.entries()) {
        if (this.paused) return;
        if (this.puller!.shouldRequest(publicKey, info, this.leafCount)) {
          await this.puller!.request(publicKey);
        }
      }

      if (this.paused) return;

      await this.scheduler!.reclaimStalled();

      if (this.paused) return;
      this.scheduler!.assign();
    } catch (error) {
      console.log(error);
      logger.warn(error);
    }
  }

  /**
   * Advertise this peer before completion when the download is large enough
   * and enough of it is already available locally.
   */
  private async maybeAdvertisePartial(): Promise<void> {
    if (this._partialAdvertised || !this.registryId || !this.tree) return;

    const availableLeaves =
      this.writer?.getNextExpectedLeaf() ?? this.nextExpectedLeaf;

    if (!this.canAdvertisePartial(availableLeaves)) return;

    // Mark before publishing so a failed attempt is not retried on every
    // subsequent leaf flush: partial advertisement happens once per download.
    this._partialAdvertised = true;
    try {
      await this.publishAdvertisement();
    } catch (error: unknown) {
      logger.warn(
        { key: this.key, registryId: this.registryId, error },
        'Failed to advertise partial download',
      );
    }
  }

  /**
   * Whether current progress satisfies the partial advertisement policy.
   * @param availableLeaves - Number of contiguous leaves stored locally.
   */
  private canAdvertisePartial(availableLeaves: number): boolean {
    const config = this.advertisementConfig;
    if (!config.enabled || !config.partial) return false;
    if (!this.leafCount || this.leafCount <= 0) return false;
    if (availableLeaves <= 0 || availableLeaves >= this.leafCount) return false;

    // The tree does not carry the exact byte size. Leaves are fixed-size except
    // the last one, so leafCount * DEFAULT_CHUNK_SIZE is the full-size upper
    // bound and availableLeaves * DEFAULT_CHUNK_SIZE estimates stored bytes.
    const fullSizeEstimate = this.leafCount * DEFAULT_CHUNK_SIZE;
    if (fullSizeEstimate < config.minFileSize) return false;

    const downloadedBytes = availableLeaves * DEFAULT_CHUNK_SIZE;
    if (downloadedBytes < config.minDownloadedBytes) return false;

    const progress = availableLeaves / this.leafCount;
    if (progress < config.minProgress) return false;

    return true;
  }

  /** Advertise the local peer as a full provider after completion. */
  private async advertiseOnComplete(): Promise<void> {
    const config = this.advertisementConfig;
    if (!config.enabled || !config.onComplete) return;

    try {
      await this.publishAdvertisement();
    } catch (error: unknown) {
      logger.warn(
        { key: this.key, registryId: this.registryId, error },
        'Failed to advertise completed download',
      );
    }
  }

  /** Sign, store locally and broadcast an ADD record for this file. */
  private async publishAdvertisement(): Promise<void> {
    const { publicKey, secretKey } = this.sessionManager.getCredentials();
    if (!publicKey || !secretKey) return;
    if (!this.topic || !this.spaceFilePath || !this.rootHash) return;

    const timestamp = Math.max(
      now(),
      (this._lastAdvertisementTimestamp ?? 0) + 1,
    );
    const event = {
      topic: this.topic,
      path: this.spaceFilePath,
      publicKey,
      timestamp,
      rootHash: this.rootHash,
    };
    const signature = await createSpaceFileRecordSignature({
      ...event,
      secretKey,
    });
    const record = { ...event, signature };

    this._lastAdvertisementTimestamp = timestamp;
    this.fileRecords.add(record);
    this.fileEventBroadcaster.add(EVENTS.SpaceFileEventOptions.ADD, record);
  }

  /**
   * Get snapshot of progress of the download.
   *
   * @returns Current progress percentage and contribution breakdown.
   */
  getProgress(): ProgressSnapshot {
    return this.tracker.snapshot();
  }

  /**
   * Attach callback function to track the progress of the download
   * @param callback - Called with each progress snapshot.
   */
  onProgress(callback: (snapshot: ProgressSnapshot) => void) {
    this.tracker.on('progress', callback);
  }

  /**
   * Detach callback from tracker event emitter
   * @param callback - Progress callback to detach.
   */
  offProgress(callback: (snapshot: ProgressSnapshot) => void) {
    this.tracker.off('progress', callback);
  }

  /**
   * Attach callback function to track when the download completes.
   * @param callback - Called when the download finishes.
   */
  onComplete(callback: () => void) {
    if (this.downloadComplete) {
      callback();
      return;
    }

    this._onCompleteCallback = callback;
  }

  /**
   * Registers a hook to clean up after the download finishes.
   * @param callback - Runs once the download is complete and the task has stopped.
   */
  registerCleanupHook(callback: () => void) {
    this._cleanupHook = callback;
  }
}
