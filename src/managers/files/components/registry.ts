import type { FileHandle } from 'node:fs/promises';
import * as EVENTS from '@/constants/events.js';
import path from 'node:path';
import { now } from '@/utils/general.js';
import {
  getSpace,
  getSpaceTopicHash,
  getSpaceToTopicMap,
} from '@/utils/space.js';
import {
  fileExists,
  getFileSize,
  posixPathJoin,
} from '@/utils/system.js';
import { createSpaceFileRecordSignature } from '@/utils/protocol';
import type {
  SignedSpaceFileRecord,
  SpaceFileRecordPayload,
} from '@/utils/protocol/types/files.js';
import {
  deleteFileRecord,
  deleteFileRecords,
  generateFileTreeRecord,
  queryFileRegistryRecords,
  getFileMetaHash,
  updateFileTreeRecords,
  getDownloadRecord,
  getFileRegistryRecord,
  listDownloadRegistryIds,
  isKeptPath,
  type FileRegistryRecord,
} from '@/utils/files';
import {
  generateMerkleTree,
  getLeafCount,
  type MerkleTree,
} from '@/utils/merkletree.js';
import { createChild } from '@/logger.js';
import { ProgressTracker } from '@/managers/files/components/progress.js';
import { DEFAULT_CHUNK_SIZE } from '@/constants/global.js';
import {
  DEFAULT_FILES_INDEXING,
  DEFAULT_FILES_LOCAL_CHANGE_BACKOFF,
} from '@/managers/session.js';
import { hex, randomNonce } from '@/utils/crypto';
import {
  IndexingService,
  FileCooldownTable,
} from '@/managers/files/components/indexing';
import type {
  CooldownReason,
  CooldownState,
  CooldownStatus,
} from '@/managers/files/components/indexing';
import type { Database } from '@/types/database.js';
import type { Emitter } from '@/types/emitter.js';
import type { SessionManager, FilesSession } from '@/managers/session.js';
import type { FileRecords } from '@/managers/files/components/records.js';
import type { FileEventBroadcaster } from '@/managers/files/components/events.js';
import type { FilePipelineManager } from '@/managers/files/components/pipelines.js';
import type { LocalFileWatcher } from '@/managers/files/components/watcher.js';

const logger = createChild('LocalFileRegistry');

/** Managers and shared state required by {@link LocalFileRegistry}. */
export interface LocalFileRegistryDependencies {
  /** Credentials, configuration and database access. */
  sessionManager: Pick<SessionManager,
    'getDatabase' | 'getCredentials' | 'session'
  >;
  /** Space file manager, used to keep its file records in sync while indexing. */
  fileRecords: Pick<FileRecords, 'add' | 'remove'>;
  /** Broadcasts file add/remove events to the space. */
  fileEventBroadcaster: Pick<FileEventBroadcaster, 'add'>;
  /**
   * Shared read pipeline manager used to acquire file handlers for metadata
   * hashing.
   */
  pipelines: Pick<FilePipelineManager, 'acquire' | 'release'>;
  /** Shared local-file bus; the registry subscribes to change and delete. */
  fileWatcher: Pick<LocalFileWatcher,
    'start' | 'add' | 'remove' | 'on' | 'off'
  >;
  /**
   * Optional indexing pool. Defaults to a pool configured from
   * `files.indexing`; tests can inject an inline or instrumented instance.
   */
  indexingService?: IndexingService;
}

/** Metadata and callbacks for indexing a new local file. */
export interface AddLocalFileParams {
  spaceId: number;
  spacePath: string;
  spaceFilename: string;
  fileSourcePath: string;
  onIndexingStart?: (tracker: ProgressTracker) => void;
  onCompletion?: (registryId: number) => void;
  onError?: (error: unknown) => void;
}

/** Identifies the registry to remove. */
export interface DeleteLocalFileParams {
  registryId: number;
}

/**
 * Local indexing state of a source file, used to gate reads.
 *
 * - idle: no indexing work pending; the file on disk matches the registry
 * - indexing: the indexing pool is processing the file
 * - pending: a change was seen and a re-index is queued or scheduled
 * - deferred: repeated retries gave up; the file waits for a new event
 */
export type LocalFileIndexingState =
  | 'idle'
  | 'indexing'
  | 'pending'
  | 'deferred';

export class LocalFileRegistry {
  emitter: Pick<Emitter, 'emit'>;
  sessionManager: LocalFileRegistryDependencies['sessionManager'];
  fileRecords: LocalFileRegistryDependencies['fileRecords'];
  fileEventBroadcaster: LocalFileRegistryDependencies['fileEventBroadcaster'];
  pipelines: LocalFileRegistryDependencies['pipelines'];
  fileWatcher: LocalFileRegistryDependencies['fileWatcher'];

  /** Queue + worker pool that hashes files off the main thread. */
  indexing: IndexingService;

  /** Detachable listeners bound to the shared file watcher. */
  onWatcherChange: (filePath: string) => void;
  onWatcherDelete: (filePath: string) => void;

  /** Pending re-indexing state, keyed by source file path. */
  cooldowns: FileCooldownTable;
  /** Source files that are currently being indexed. */
  indexingInProgress: Map<string, boolean>;
  /** Source files that changed while their indexing was still running. */
  pendingAfterIndex: Map<string, CooldownReason>;
  /** Active progress trackers, keyed by source file path. */
  progressTrackers: Map<string, ProgressTracker>;
  /** Watcher handlers that started and have not settled yet. */
  pendingWatcherOperations: Set<Promise<void>>;

  /** Startup reconciliation tasks, one per source path group. */
  initTasks: Array<Promise<void>>;
  /** Settles when the current startup reconciliation pass finishes. */
  initCompletion: Promise<void> | null;
  /** True between `stop()` and the next `init()`, suppresses late scheduling. */
  private stopping: boolean;

  constructor(
    emitter: Pick<Emitter, 'emit'>,
    {
      sessionManager,
      fileRecords,
      fileEventBroadcaster,
      pipelines,
      fileWatcher,
      indexingService,
    }: LocalFileRegistryDependencies,
  ) {
    this.emitter = emitter;
    this.sessionManager = sessionManager;
    this.fileRecords = fileRecords;
    this.fileEventBroadcaster = fileEventBroadcaster;
    this.pipelines = pipelines;
    this.fileWatcher = fileWatcher;

    const indexingConfig = this.indexingConfig;

    this.indexing =
      indexingService ??
      new IndexingService({
        workers: indexingConfig.workers,
        maxPending: indexingConfig.maxPending,
        batchSize: indexingConfig.batchSize,
        progressEveryLeaves: indexingConfig.progressEveryLeaves,
        blockSize: indexingConfig.blockSize,
        verifyBlocks: indexingConfig.verifyBlocks,
        abortCheckEveryLeaves: indexingConfig.abortCheckEveryLeaves,
      });

    // stable listeners so they can be detached from the shared watcher
    this.onWatcherChange = (filePath: string) => {
      this.trackWatcherOperation(this.onChangeEvent(filePath), filePath);
    };

    this.onWatcherDelete = (filePath: string) => {
      this.trackWatcherOperation(this.onDeleteEvent(filePath), filePath);
    };

    /**
     * Per-file cooldown state for changed files.
     *
     * Each entry keeps the escalated delay, its scheduling status
     * (see `CooldownStatus`) and the counters for the current change window,
     * and owns the timer that re-indexes the path. A file that keeps changing
     * backs off instead of being re-read every `baseDelay`.
     *
     * @type {FileCooldownTable}
     */
    this.cooldowns = new FileCooldownTable(this.backoffConfig);

    /**
     * Source files with an indexing pass in progress, keyed by path.
     * A watcher event for one of these paths is deferred until the pass
     * settles.
     * @type {Map<string, boolean>}
     */
    this.indexingInProgress = new Map();

    /**
     * Follow-up reason for paths that changed, retried or were cancelled while
     * an indexing pass was running. Scheduled once that pass settles.
     * @type {Map<string, CooldownReason>}
     */
    this.pendingAfterIndex = new Map();

    /**
     * Active progress trackers for in-progress file indexing, tracked by the source file path.
     * Entries are removed once indexing settles.
     * @type {Map<string, ProgressTracker>}
     */
    this.progressTrackers = new Map();

    /**
     * Handlers already running for watcher events. `stop()` drains them before
     * the session database is closed, and their failures are logged here instead
     * of surfacing as unhandled rejections.
     * @type {Set<Promise<void>>}
     */
    this.pendingWatcherOperations = new Set();

    this.initTasks = [];
    this.initCompletion = null;
    this.stopping = false;
  }

  /**
   * Tracks an async watcher handler until it settles.
   *
   * `EventEmitter.emit` does not await listeners, so a rejection would otherwise
   * become an unhandled rejection. Tracking the promise also lets `stop()` wait
   * for work that started before the listeners were detached.
   *
   * @param operation - Handler promise for one watcher event.
   * @param filePath - Path that triggered the event, used for logging.
   */
  private trackWatcherOperation(
    operation: Promise<void>,
    filePath: string,
  ): void {
    const tracked = operation.catch((error) => {
      logger.warn({ filePath, error }, 'local file watcher handler failed');
    });

    this.pendingWatcherOperations.add(tracked);
    void tracked.finally(() => {
      this.pendingWatcherOperations.delete(tracked);
    });
  }

  get db(): Database {
    return this.sessionManager.getDatabase().db!;
  }

  get credentials(): { publicKey: string; secretKey: string } {
    const { publicKey, secretKey } = this.sessionManager.getCredentials();

    if (!publicKey || !secretKey) {
      throw new Error('Missing credentials for local file registry');
    }

    return { publicKey, secretKey };
  }

  get backoffConfig(): FilesSession['localChangeBackoff'] {
    const config = this.sessionManager.session.get('files.localChangeBackoff');

    return {
      ...DEFAULT_FILES_LOCAL_CHANGE_BACKOFF,
      ...((config as Partial<FilesSession['localChangeBackoff']>) ?? {}),
    };
  }

  /**
   * Indexing configuration, with defaults applied when the session omits
   * `files.indexing`.
   *
   * @returns Effective indexing configuration.
   */
  get indexingConfig(): FilesSession['indexing'] {
    const config = this.sessionManager.session.get('files.indexing');

    return {
      ...DEFAULT_FILES_INDEXING,
      ...((config as Partial<FilesSession['indexing']>) ?? {}),
    };
  }

  /**
   * Get progressTracker instance for active file-indexing process.
   * @param sourceFilePath - the local file path.
   * @returns The active tracker, or `undefined` when the file is not being indexed.
   */
  getProgressTracker(sourceFilePath: string) {
    return this.progressTrackers.get(sourceFilePath);
  }

  /**
   * Creates a unique owner token for a cached file handler.
   * @param filePath - the local file path.
   * @returns Unique lease token for the pipeline.
   */
  createPipelineOwner(filePath: string) {
    return `registry:${filePath}:${hex(randomNonce())}`;
  }

  /**
   * Run a callback with a cached read handler for the file.
   * @param filePath - the local file path.
   * @param callback - callback receiving the file handler.
   * @returns The value produced by the callback.
   */
  async withFileHandler<T>(
    filePath: string,
    callback: (handler: FileHandle) => Promise<T>,
  ): Promise<T> {
    const owner = this.createPipelineOwner(filePath);
    const handler = await this.pipelines.acquire(filePath, owner);

    try {
      return await callback(handler);
    } finally {
      await this.pipelines.release(owner);
    }
  }

  /**
   * Generate a Merkle tree from an already acquired file handler.
   *
   * @param handler - the cached file handler.
   * @param size - file size in bytes.
   * @param [onLeaf] - optional leaf progress callback.
   * @returns The Merkle tree built from the file content.
   */
  async generateTreeFromHandler(
    handler: FileHandle,
    size: number,
    onLeaf?: (leafHash: Uint8Array, leafIndex: number) => void,
  ): Promise<MerkleTree> {
    const stream = handler.createReadStream({
      highWaterMark: DEFAULT_CHUNK_SIZE,
      autoClose: false,
      start: 0,
    });

    try {
      return await generateMerkleTree({
        stream,
        size,
        onLeaf,
      });
    } finally {
      if (stream && !stream.destroyed) {
        await stream.destroy();
      }
    }
  }

  /**
   * Creates and adds signature to the event using public and secret keys.
   * The secret key is only used for signing and is not part of the result.
   * @param event - The event object containing the record metadata.
   * @param event.topic - The space topic hash associated with the record.
   * @param event.path - The file path within the space.
   * @param event.publicKey - The public key used for signature.
   * @param event.secretKey - The secret key used for signature.
   * @param event.timestamp - The timestamp when the event was created.
   * @param event.rootHash - The root hash of the space file.
   * @returns The signed record without the secret key.
   */
  async createSignedEvent(
    event: SpaceFileRecordPayload,
  ): Promise<SignedSpaceFileRecord> {
    const { topic, path, publicKey, timestamp, rootHash } = event;
    const signature = await createSpaceFileRecordSignature(event);

    return { topic, path, publicKey, timestamp, rootHash, signature };
  }

  /**
   * Reconciles every local file registry against the files on disk.
   *
   * Registries are grouped by source path so a file shared into several spaces
   * is hashed once. The pass itself runs in the indexing pool: `init()` groups
   * the work, starts the watcher and returns, unless `files.indexing.waitForInit`
   * is set. Use {@link whenIdle} to await completion.
   */
  async init() {
    this.stopping = false;

    const spaceTopicMap = await getSpaceToTopicMap(this.db);
    const stored = await queryFileRegistryRecords(this.db, {});
    const downloadIds = await listDownloadRegistryIds(this.db);

    // A record stored under a folder that is not named in this run cannot be
    // resolved to a local path. Its file is not available here, which is not
    // the same as deleted: the record is neither indexed nor watched, and it
    // is kept for the run that names the folder again.
    const records = stored.filter((rec) => !isKeptPath(rec.fileSourcePath));
    if (records.length < stored.length) {
      logger.warn(
        { count: stored.length - records.length },
        'file records skipped: their folder is not named in this run',
      );
    }

    /**
     * reduce() will group file regisries by the sourceFilePath
     * which helps to avoid recomputing Merkle tree for identical files.
     */
    const groups = records.reduce((map, rec) => {
      const key = rec.fileSourcePath;
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(rec);
      return map;
    }, new Map<string, FileRegistryRecord[]>());

    const sourcePaths: string[] = [];
    const tasks: Array<Promise<void>> = [];

    for (const [sourcePath, registries] of groups) {
      const pendingDownloads = registries.filter((registry) =>
        downloadIds.has(registry.id),
      );

      if (pendingDownloads.length > 0) {
        const settledRegistries = registries.filter(
          (registry) => !downloadIds.has(registry.id),
        );

        if (settledRegistries.length > 0) {
          /**
           * raise awarness about potential conflict between local registries
           * and pending downloads fight over same file source
           */
          logger.warn(
            {
              sourcePath,
              downloadIds: pendingDownloads.map((r) => r.id),
              registryIds: settledRegistries.map((r) => r.id),
            },
            `Conflict: ${pendingDownloads.length} pending downloads and ${settledRegistries.length} settled registeries share the same path`,
          );
        }

        if (pendingDownloads.length > 1) {
          /**
           * raise awareness about potential conflict between
           * multiple pending downloads using same file source 
           */
          logger.warn(
            {
              sourcePath,
              downloadIds: pendingDownloads.map((r) => r.id),
            },
            `Conflict: ${pendingDownloads.length} pending downloads share same path`,
          );
        }

        continue;
      }

      sourcePaths.push(sourcePath);
      tasks.push(
        this.reconcileSourcePath(sourcePath, registries, spaceTopicMap),
      );
    }

    this.initTasks = tasks;
    this.initCompletion = Promise.allSettled(tasks).then(() => undefined);

    await this.fileWatcher.start(sourcePaths);

    // detach first so a repeated init does not register duplicate listeners
    this.fileWatcher.off('change', this.onWatcherChange);
    this.fileWatcher.off('delete', this.onWatcherDelete);
    this.fileWatcher.on('change', this.onWatcherChange);
    this.fileWatcher.on('delete', this.onWatcherDelete);

    if (this.indexingConfig.waitForInit) {
      await this.initCompletion;
    }
  }

  /** Resolves once the startup pass and every queued indexing task finished. */
  async whenIdle(): Promise<void> {
    if (this.initCompletion) {
      await this.initCompletion;
    }

    await this.indexing.whenIdle();
  }

  /**
   * Indexes one source path group and publishes the resulting records.
   *
   * A single task serves every registry that shares the source file: the tree
   * is built once and written to all of them inside one transaction.
   *
   * @param sourcePath - Absolute path of the local source file.
   * @param registries - Registries that share the source file.
   * @param spaceTopicMap - Map from space IDs to their topic hashes.
   */
  private async reconcileSourcePath(
    sourcePath: string,
    registries: FileRegistryRecord[],
    spaceTopicMap: Map<number, string>,
  ): Promise<void> {
    if (this.stopping) return;

    // a change event during startup must not start a second pass for this path
    if (!this.beginIndexing(sourcePath)) return;

    try {
      const result = await this.indexing.run({
        filePath: sourcePath,
        expectedMetaHash: registries[0].metaHash,
        priority: 'reconcile',
        onProgress: this.createProgressListener(sourcePath),
      });

      if (result.status === 'missing') {
        // delete registry source file not longer exists
        await deleteFileRecords(
          this.db,
          registries.map((registry) => registry.id),
        );

        // detach source path from watcher
        this.fileWatcher.remove(sourcePath);
        return;
      }

      if (result.status === 'cancelled') {
        // a watcher event arrived mid-read; the change path owns it now
        this.scheduleCooldown(sourcePath, 'cancelled');
        return;
      }

      if (result.status === 'retry') {
        // the file changed while it was being read; re-queue under cooldown
        // instead of publishing a torn snapshot.
        this.scheduleCooldown(sourcePath, 'retry');
        return;
      }

      if (result.status === 'unchanged') {
        // re-advertise the existing root hash so peers that missed the original
        // event learn about the file again after a restart.
        await this.publishRegistries(
          registries,
          registries[0].rootHash,
          spaceTopicMap,
        );
        return;
      }

      await updateFileTreeRecords(this.db, {
        registryIds: registries.map((registry) => registry.id),
        metaHash: result.metaHash,
        tree: result.tree,
        batchSize: this.indexingConfig.dbBatchSize,
      });

      await this.publishRegistries(
        registries,
        result.tree.rootHash,
        spaceTopicMap,
      );
    } catch (error) {
      logger.warn({ sourcePath, error }, 'generating new tree failed');
    } finally {
      this.progressTrackers.delete(sourcePath);
      this.endIndexing(sourcePath);
    }
  }

  /**
   * Signs and advertises every registry in a group with the given root hash.
   *
   * @param registries - Registries to publish.
   * @param rootHash - Root hash advertised for the group.
   * @param spaceTopicMap - Map from space IDs to their topic hashes.
   */
  private async publishRegistries(
    registries: FileRegistryRecord[],
    rootHash: string,
    spaceTopicMap: Map<number, string>,
  ): Promise<void> {
    const { publicKey, secretKey } = this.credentials;

    for (const registry of registries) {
      const spaceTopicHash = spaceTopicMap.get(registry.spaceId);

      if (!spaceTopicHash) continue;

      const record = await this.createSignedEvent({
        topic: spaceTopicHash,
        path: posixPathJoin(registry.spacePath, registry.spaceFilename),
        publicKey,
        secretKey,
        timestamp: now(),
        rootHash,
      });

      // add the record to the local file list
      this.fileRecords.add(record);
      // advertise the registry to the space
      this.fileEventBroadcaster.add(EVENTS.SpaceFileEventOptions.ADD, record);
    }
  }

  /**
   * Builds a progress callback that lazily creates the tracker on the first
   * leaf, so files that turn out unchanged never allocate one.
   *
   * @param filePath - Absolute path of the local source file.
   * @returns Callback that records a leaf against the file's tracker.
   */
  private createProgressListener(
    filePath: string,
  ): (completed: number, total: number) => void {
    return (_completed: number, total: number) => {
      if (this.stopping) return;

      let tracker = this.progressTrackers.get(filePath);

      if (!tracker) {
        tracker = new ProgressTracker({ total });
        this.progressTrackers.set(filePath, tracker);
      }

      tracker.record('local');
    };
  }

  /**
   * Add a new file registry for a local file.
   *
   * @param params - File registration input.
   * @param params.spaceId - ID of the space
   * @param params.spacePath - Path within the space (directory)
   * @param params.spaceFilename - Filename within the space
   * @param params.fileSourcePath - Absolute local file path
   * @param params.onIndexingStart - optional callback once the file-indexing has begun.
   * @param params.onCompletion - optional callback once the file indexing has been complete locally.
   * @param params.onError - optional callback once an error has been thrown.
   * @returns The new registry ID, or `undefined` when indexing failed.
   */
  async add(params: AddLocalFileParams) {
    const {
      spaceId,
      spacePath,
      spaceFilename,
      fileSourcePath,
      onIndexingStart,
      onCompletion,
      onError,
    } = params;

    const source = path.resolve(fileSourcePath);

    try {
      const exists = await fileExists(source);
      if (!exists) {
        throw new Error(`File does not exists: ${source}`);
      }

      const existingRecords = await queryFileRegistryRecords(this.db, {
        spaceId: spaceId,
        spacePath: spacePath,
        spaceFilename: spaceFilename,
        fileSourcePath: source,
      });

      if (existingRecords.length > 0) {
        throw new Error(`Registry already exists`);
      }

      const space = await getSpace(this.db, spaceId);
      if (!space) {
        throw new Error(`Space not found with id: ${spaceId}`);
      }

      const size = await getFileSize(source);
      const leafCount = getLeafCount(size, DEFAULT_CHUNK_SIZE);
      const tracker = new ProgressTracker({ total: leafCount });

      this.progressTrackers.set(source, tracker);

      let registryId: number;
      let rootHash: string;
      try {
        onIndexingStart?.(tracker);

        const result = await this.indexing.run({
          filePath: source,
          expectedMetaHash: null,
          priority: 'add',
          onProgress: () => {
            tracker.record('local');
          },
        });

        if (result.status === 'missing') {
          throw new Error(`File does not exists: ${source}`);
        }

        if (result.status !== 'indexed') {
          throw new Error(
            `File could not be indexed: ${source} (${result.status})`,
          );
        }

        const created = await generateFileTreeRecord(this.db, {
          fileSourcePath: source,
          spacePath: spacePath,
          spaceFilename: spaceFilename,
          spaceId: spaceId,
          tree: result.tree,
          metaHash: result.metaHash,
          leafCount: result.leafCount,
        });

        registryId = created.registryId;
        rootHash = created.rootHash;

        this.fileWatcher.add(source);
      } finally {
        this.progressTrackers.delete(source);
      }

      const { publicKey, secretKey } = this.credentials;
      const spaceTopicHash = getSpaceTopicHash(space);
      const spaceFilePath = posixPathJoin(spacePath, spaceFilename);

      const record = await this.createSignedEvent({
        topic: spaceTopicHash,
        path: spaceFilePath,
        publicKey,
        secretKey,
        timestamp: now(),
        rootHash,
      });

      this.fileRecords.add(record);
      this.fileEventBroadcaster.add(EVENTS.SpaceFileEventOptions.ADD, record);

      // trigger completion callback
      onCompletion?.(registryId);

      return registryId;
    } catch (error) {
      onError?.(error);
    }
  }

  /**
   * Delete a registry and remove associated resources.
   *
   * @param params - Delete input.
   * @param params.registryId - ID of the registry to delete
   */
  async delete(params: DeleteLocalFileParams) {
    const { registryId } = params;
    const registry = await getFileRegistryRecord(this.db, registryId);

    if (!registry) {
      throw new Error(`Registry ${registryId} not found`);
    }

    await deleteFileRecord(this.db, registryId);
    // check if there are other registries using the same fileSourcePath
    const remainingRegistries = await queryFileRegistryRecords(this.db, {
      fileSourcePath: registry.fileSourcePath,
    });

    if (remainingRegistries.length === 0) {
      this.fileWatcher.remove(registry.fileSourcePath);
    }

    const { publicKey, secretKey } = this.credentials;
    const space = await getSpace(this.db, registry.spaceId);
    if (!space) return;
    const spaceFilePath = posixPathJoin(
      registry.spacePath,
      registry.spaceFilename,
    );

    const record = await this.createSignedEvent({
      topic: getSpaceTopicHash(space),
      path: spaceFilePath,
      publicKey,
      secretKey,
      timestamp: now(),
      rootHash: registry.rootHash,
    });

    this.fileRecords.remove(record);
    this.fileEventBroadcaster.add(EVENTS.SpaceFileEventOptions.REMOVE, record);
  }

  async stop() {
    this.stopping = true;

    // the watcher is shared, so only detach this component's listeners
    this.fileWatcher.off('change', this.onWatcherChange);
    this.fileWatcher.off('delete', this.onWatcherDelete);

    // let handlers that started before detaching finish while the database is open
    while (this.pendingWatcherOperations.size > 0) {
      await Promise.allSettled([...this.pendingWatcherOperations]);
    }

    this.cooldowns.stop();
    this.pendingAfterIndex.clear();
    this.indexingInProgress.clear();
    this.progressTrackers.clear();

    // Cancel active indexing and reject queued work before the session
    // database is closed. The pool and its workers are kept for the next
    // account loading; only its pending/in-flight tasks are cleaned up.
    await this.indexing.reset({ timeoutMs: 5000 });

    if (this.initCompletion) {
      await this.initCompletion;
    }

    this.initTasks = [];
    this.initCompletion = null;

    // Late continuations from cancelled passes must not leave work behind.
    this.cooldowns.stop();
    this.pendingAfterIndex.clear();
    this.indexingInProgress.clear();
    this.progressTrackers.clear();
  }

  async onChangeEvent(filePath: string) {
    const exists = await fileExists(filePath);
    if (!exists) return;

    const { publicKey, secretKey } = this.credentials;
    const registeries = await queryFileRegistryRecords(this.db, {
      fileSourcePath: filePath,
    });

    if (registeries.length === 0) return;

    const sourceHashDownloadRecord = await getDownloadRecord(
      this.db,
      registeries[0].id,
    );
    if (sourceHashDownloadRecord) return;

    const currentMetaHash = await this.withFileHandler(
      filePath,
      async (handler) => await getFileMetaHash(handler),
    );

    if (currentMetaHash === registeries[0].metaHash) return;

    this.emitter.emit(EVENTS.LocalFileChange, filePath);

    // stop an in-flight read of the previous content before rescheduling; the
    // pool reports `cancelled` and the change path owns the path from here
    this.indexing.cancel(filePath);
    this.scheduleFileIndexing(filePath);

    for (const registry of registeries) {
      const space = await getSpace(this.db, registry.spaceId);

      if (space) {
        const spaceTopicHash = getSpaceTopicHash(space);
        const spaceFilePath = posixPathJoin(
          registry.spacePath,
          registry.spaceFilename,
        );

        const record = await this.createSignedEvent({
          topic: spaceTopicHash,
          path: spaceFilePath,
          publicKey,
          secretKey,
          timestamp: now(),
          rootHash: registeries[0].rootHash,
        });

        // remove the old record into local file list
        this.fileRecords.remove(record);
        // broadcast the removal to the network
        this.fileEventBroadcaster.add(
          EVENTS.SpaceFileEventOptions.REMOVE,
          record,
        );
      }
    }
  }

  async onDeleteEvent(filePath: string) {
    // cancel the in-flight read and drop any scheduled re-index for this path
    this.indexing.cancel(filePath);
    this.cooldowns.clear(filePath);

    const exists = await fileExists(filePath);
    if (exists) return; // avoid deletion if the file still exists; rare condition.

    const { publicKey, secretKey } = this.credentials;

    const registeries = await queryFileRegistryRecords(this.db, {
      fileSourcePath: filePath,
    });

    if (registeries.length === 0) return;

    const sourceHashDownloadRecord = await getDownloadRecord(
      this.db,
      registeries[0].id,
    );
    if (sourceHashDownloadRecord) return;

    this.emitter.emit(EVENTS.LocalFileDetele, filePath);

    for (const registry of registeries) {
      await deleteFileRecord(this.db, registry.id);

      const space = await getSpace(this.db, registry.spaceId);

      if (space) {
        const spaceTopicHash = getSpaceTopicHash(space);
        const spaceFilePath = posixPathJoin(
          registry.spacePath,
          registry.spaceFilename,
        );

        const record = await this.createSignedEvent({
          topic: spaceTopicHash,
          path: spaceFilePath,
          publicKey,
          secretKey,
          timestamp: now(),
          rootHash: registry.rootHash,
        });

        this.fileRecords.remove(record);
        this.fileEventBroadcaster.add(
          EVENTS.SpaceFileEventOptions.REMOVE,
          record,
        );
      }
    }
  }

  /**
   * Schedules a re-index for a changed file.
   *
   * The delay escalates while changes keep arriving inside
   * `files.localChangeBackoff.resetAfterMs`. If a pass is already running for
   * the path, the work is deferred until that pass settles instead of racing it.
   *
   * @param filePath - Absolute path of the local file.
   */
  scheduleFileIndexing(filePath: string): void {
    this.scheduleCooldown(filePath, 'change');
  }

  /**
   * Current cooldown state for one path, if it has been triggered.
   * @param filePath - Absolute path of the local file.
   * @returns The cooldown state, or `undefined` when no entry exists.
   */
  getCooldownState(filePath: string): CooldownState | undefined {
    return this.cooldowns.get(filePath);
  }

  /**
   * Local indexing state of a source file.
   *
   * A read of the file's bytes must not be served while this is anything other
   * than `idle`: the tree in the database describes the previous content, so a
   * stream started now would ship bytes that do not match the advertised root
   * hash.
   *
   * Note that startup reconciliation only reports `indexing` once a file has
   * been dispatched to the pool, not while it still waits in the queue, so a
   * boot pass does not make every file unservable.
   *
   * @param filePath - Absolute path of the local file.
   * @returns The current indexing state of the file.
   */
  getFileIndexingState(filePath: string): LocalFileIndexingState {
    if (this.indexing.isIndexing(filePath)) return 'indexing';

    const status = this.cooldowns.get(filePath)?.status;

    if (status === 'scheduled' || status === 'indexing') return 'pending';
    if (status === 'deferred') return 'deferred';

    return 'idle';
  }

  /**
   * Whether the file has indexing work pending or in flight.
   * @param filePath - Absolute path of the local file.
   * @returns `true` when the file is not idle.
   */
  isFileIndexing(filePath: string): boolean {
    return this.getFileIndexingState(filePath) !== 'idle';
  }

  /**
   * Cooldown state for specific paths only.
   *
   * Deliberately path-scoped: the table holds changed files, never the whole
   * registry, so callers cannot accidentally enumerate every file record.
   *
   * @param filePaths - Absolute paths of the local files to report.
   * @returns Cooldown states for the requested paths.
   */
  getCooldownStates(filePaths: string[]): CooldownState[] {
    return this.cooldowns.getMany(filePaths);
  }

  /**
   * Cooldown state of every file that received an event, optionally filtered
   * by status. Bounded by changed files, not by registry size.
   *
   * @param [filter]
   * @param [filter.status] - Only report entries in these states.
   * @returns Cooldown states matching the filter.
   */
  listCooldownStates(filter: { status?: CooldownStatus[] } = {}): CooldownState[] {
    const states = this.cooldowns.all();

    if (!filter.status || filter.status.length === 0) return states;

    const allowed = new Set(filter.status);
    return states.filter((state) => allowed.has(state.status));
  }

  /**
   * Marks a path as being indexed.
   *
   * @param filePath - Absolute path of the local file.
   * @returns `false` when a pass is already running, in which case the caller
   * must not start another one; the change is remembered for a follow-up.
   */
  private beginIndexing(filePath: string): boolean {
    if (this.indexingInProgress.get(filePath)) {
      this.deferIndexing(filePath, 'change');
      return false;
    }

    this.indexingInProgress.set(filePath, true);
    this.cooldowns.markIndexing(filePath);

    return true;
  }

  /**
   * Clears the in-flight flag and schedules the deferred follow-up, if any.
   *
   * @param filePath - Absolute path of the local file.
   */
  private endIndexing(filePath: string): void {
    this.indexingInProgress.delete(filePath);

    const pending = this.pendingAfterIndex.get(filePath);

    if (!pending) return;

    this.pendingAfterIndex.delete(filePath);
    this.scheduleCooldown(filePath, pending);
  }

  /**
   * Records a pending follow-up for a path that is currently indexing.
   * A real change event wins over a retry/cancel reason.
   *
   * @param filePath - Absolute path of the local file.
   * @param reason - Reason that triggered the follow-up.
   */
  private deferIndexing(filePath: string, reason: CooldownReason): void {
    if (this.pendingAfterIndex.get(filePath) === 'change') return;

    this.pendingAfterIndex.set(filePath, reason);
  }

  /**
   * Applies the session cooldown config, escalates and arms the timer.
   *
   * @param filePath - Absolute path of the local file.
   * @param reason - Reason that triggered the cooldown.
   */
  private scheduleCooldown(filePath: string, reason: CooldownReason): void {
    if (this.stopping) return;

    if (this.indexingInProgress.get(filePath)) {
      this.deferIndexing(filePath, reason);
      return;
    }

    this.cooldowns.configure(this.backoffConfig);

    if (reason === 'retry') {
      this.cooldowns.noteRetry(filePath);
    } else if (reason === 'cancelled') {
      this.cooldowns.noteCancelled(filePath);
    } else {
      this.cooldowns.noteChange(filePath);
    }

    this.cooldowns.schedule(filePath, () => this.processFileIndex(filePath));
  }

  /**
   * Compute new Merkle tree and update registeries, creates new file-events and broadcasts to the network.
   * @param filePath - Absolute path of the local file to index.
   */
  async processFileIndex(filePath: string) {
    if (this.stopping) return;

    if (!this.beginIndexing(filePath)) return;

    try {
      const registeries = await queryFileRegistryRecords(this.db, {
        fileSourcePath: filePath,
      });
      if (registeries.length === 0) return;

      const downloadRecord = await getDownloadRecord(
        this.db,
        registeries[0].id,
      );
      if (downloadRecord) return;

      const result = await this.indexing.run({
        filePath: filePath,
        expectedMetaHash: registeries[0].metaHash,
        priority: 'change',
        onProgress: this.createProgressListener(filePath),
      });

      if (result.status === 'missing') {
        // the file vanished between the watcher event and indexing
        await this.onDeleteEvent(filePath);
        return;
      }

      if (result.status === 'cancelled') {
        // a newer change event stopped the read; re-queue under cooldown
        this.scheduleCooldown(filePath, 'cancelled');
        return;
      }

      if (result.status === 'retry') {
        this.scheduleCooldown(filePath, 'retry');
        return;
      }

      if (result.status === 'unchanged') return;

      await updateFileTreeRecords(this.db, {
        registryIds: registeries.map((registry) => registry.id),
        metaHash: result.metaHash,
        tree: result.tree,
        batchSize: this.indexingConfig.dbBatchSize,
      });

      const { publicKey, secretKey } = this.credentials;

      for (const registry of registeries) {
        const space = await getSpace(this.db, registry.spaceId);

        if (space) {
          const spaceTopicHash = getSpaceTopicHash(space);
          const spaceFilePath = posixPathJoin(
            registry.spacePath,
            registry.spaceFilename,
          );

          const record = await this.createSignedEvent({
            topic: spaceTopicHash,
            path: spaceFilePath,
            publicKey,
            secretKey,
            timestamp: now(),
            rootHash: result.tree.rootHash,
          });

          // remove the old record and re-add with new rootHash into local file list
          this.fileRecords.remove(record);
          this.fileRecords.add(record);
          // advertise the updated registry to the space
          // the new timestamp will forcefully remove the old record from other nodes
          this.fileEventBroadcaster.add(
            EVENTS.SpaceFileEventOptions.ADD,
            record,
          );
        }
      }
    } catch (error) {
      logger.error({ filePath, error }, 'Indexing local file registry failed');
    } finally {
      this.progressTrackers.delete(filePath);
      this.cooldowns.markSettled(filePath);
      this.endIndexing(filePath);
    }
  }
}
