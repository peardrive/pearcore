import type { EventEmitter } from 'node:events';
import { createChild } from '@/logger.js';
import {
  listDownloadRecords,
  deleteFileRecord,
  type SpaceFileAddInput,
  type SpaceFileDiffInput,
  type SpaceFileList,
  type SpaceFileListInput,
  type SpaceFileMap,
  type SpaceFilePeerRecord,
  type SpaceFileQueryRecord,
  type SpaceFileRecordTuple,
  type SpaceFileRemoveInput,
} from '@/utils/files';
import { entries, getErrorMessage } from '@/utils/general.js';
import { parseFilePath } from '@/utils/parsers.js';
import { hex, randomNonce } from '@/utils/crypto';
import type { SpaceRecord } from '@/utils/space.js';
import type { Database } from '@/types/database.js';
import type { SessionManager } from '@/managers/session.js';
import type { SocketManager } from '@/managers/sockets.js';
import type { MessageManager } from '@/managers/message.js';
import type { ConnectionManager } from '@/managers/connection.js';
import type {
  MuxConnectionInfo,
  MuxManager,
  MuxSocket,
} from '@/managers/multiplexer.js';
import { FileEventBroadcaster } from '@/managers/files/components/events.js';
import { LocalFileRegistry } from '@/managers/files/components/registry.js';
import { SpaceDownloadTask } from '@/managers/files/components/download.js';
import { FilePipelineManager } from '@/managers/files/components/pipelines.js';
import {
  FileContentDeliveryManager,
  type DeliveryTaskParams,
} from '@/managers/files/components/delivery.js';
import { LocalFileWatcher } from '@/managers/files/components/watcher.js';
import type { ProgressTracker } from '@/managers/files/components/progress.js';
import type { CooldownStatus } from '@/managers/files/components/indexing';

const logger = createChild('FileManager');

/** Managers required by {@link SpaceFileListManager}. */
export interface SpaceFileListManagerDependencies {
  sessionManager: Pick<SessionManager, 'getCredentials'>;
}

export class SpaceFileListManager {
  private sessionManager: SpaceFileListManagerDependencies['sessionManager'];
  private spaceFileMap: SpaceFileMap;

  constructor(
    _emitter: EventEmitter,
    managers: SpaceFileListManagerDependencies,
  ) {
    this.sessionManager = managers.sessionManager;

    this.spaceFileMap = {};
  }

  /**
   * Get space's file list using space topic hash
   * @param topic - Space topic hash.
   * @returns The space file list, or an empty object when unknown.
   */
  get(topic: string): SpaceFileList {
    return this.spaceFileMap[topic] || {};
  }

  clear() {
    this.spaceFileMap = {};
  }

  /**
   * Convert the list structure for into a stack (flat array).
   * @param spaceFiles - Space file list.
   * @returns Flat array of file entries.
   */
  convertListToStack(spaceFiles: SpaceFileList): SpaceFileRecordTuple[] {
    const stack: SpaceFileRecordTuple[] = [];

    for (const [filepath, variants] of entries(spaceFiles)) {
      for (const [rootHash, variant] of entries(variants)) {
        const peers = variant.peers || {};
        for (const [publicKey, info] of entries(peers)) {
          const { timestamp, signature } = info;

          stack.push([filepath, publicKey, timestamp, rootHash, signature]);
        }
      }
    }

    return stack;
  }

  /**
   * Convert a stack (flat array) into a list structure for a given topic.
   * @param stack - File entries to convert.
   * @returns File list keyed by path and root hash.
   */
  convertStackToList(stack: SpaceFileRecordTuple[]): SpaceFileList {
    const fileList: SpaceFileList = {};

    for (const entry of stack) {
      const [filepath, publicKey, timestamp, rootHash, signature] = entry;

      if (!fileList[filepath]) fileList[filepath] = {};
      if (!fileList[filepath][rootHash]) {
        fileList[filepath][rootHash] = { peers: {} };
      }

      const variant = fileList[filepath][rootHash];
      const existing = variant.peers[publicKey];

      if (!existing || timestamp > existing.timestamp) {
        variant.peers[publicKey] = { timestamp, signature };
      }
    }

    return fileList;
  }

  /**
   * Returns a copy of the topic's file list containing only the entries
   * for which `filter` returns `true`. The returned structure matches
   * `get(topic)`.
   *
   * @param topic - Space topic hash.
   * @param filter - Predicate applied to each record.
   * @returns Filtered copy of the space file list.
   */
  query(
    topic: string,
    filter: (record: SpaceFileQueryRecord) => boolean,
  ): SpaceFileList {
    const spaceFiles = this.spaceFileMap[topic];
    if (!spaceFiles) return {};

    const result: SpaceFileList = {};

    for (const [path, variants] of entries(spaceFiles)) {
      for (const [rootHash, variant] of entries(variants)) {
        const peers = variant.peers || {};

        for (const [publicKey, info] of entries(peers)) {
          const record: SpaceFileQueryRecord = {
            topic,
            path,
            rootHash,
            publicKey,
            timestamp: info.timestamp,
            signature: info.signature,
          };

          if (!filter(record)) continue;

          if (!result[path]) {
            result[path] = {};
          }
          if (!result[path][rootHash]) {
            result[path][rootHash] = { peers: {} };
          }

          result[path][rootHash].peers[publicKey] = {
            timestamp: info.timestamp,
            signature: info.signature,
          };
        }
      }
    }

    return result;
  }

  /**
   * Add a new file registry to the space.
   * @param context - The record to add.
   * @param context.topic - Space topic hash
   * @param context.path - Space file path
   * @param context.rootHash - File's merkle tree root hash
   * @param context.publicKey - Peer publicKey
   * @param context.timestamp - File's action event timestamp
   */
  add(context: SpaceFileAddInput) {
    const { topic, path, rootHash, publicKey, timestamp, signature } = context;

    // get space file list, create object map if not exists
    if (!this.spaceFileMap[topic]) {
      this.spaceFileMap[topic] = {};
    }
    const spaceFiles = this.spaceFileMap[topic];

    // file path does not exists in the map
    // register the path and add the provider
    if (!spaceFiles[path]) {
      spaceFiles[path] = {
        [rootHash]: {
          peers: { [publicKey]: { timestamp, signature } },
        },
      };

      return;
    }

    const variants = spaceFiles[path];

    // remove the peer as provider of other variants of the file path
    for (const [existingRootHash, variant] of entries(variants)) {
      if (existingRootHash !== rootHash && publicKey in variant.peers) {
        // avoid the action if local timestamp is newer
        const currentTimestamp = variant.peers[publicKey].timestamp;
        if (currentTimestamp >= timestamp) return;

        delete variant.peers[publicKey];

        if (Object.keys(variant.peers).length === 0) {
          delete variants[existingRootHash];
        }

        break;
      }
    }

    if (!variants[rootHash]) {
      variants[rootHash] = {
        peers: { [publicKey]: { timestamp, signature } },
      };

      return;
    }

    const variant = variants[rootHash];
    const existingEntry = variant.peers[publicKey];

    if (existingEntry && existingEntry.timestamp >= timestamp) return;

    // update the provider registry timestamp
    variant.peers[publicKey] = { timestamp, signature };
  }

  /**
   * Remove publicKey as a provider for file path.
   *
   * @param context - Removal context.
   * @param context.topic - Space topic hash.
   * @param context.path - Space file path.
   * @param context.publicKey - Peer publicKey.
   */
  remove(context: SpaceFileRemoveInput) {
    const { topic, path, publicKey } = context;
    const spaceFiles = this.spaceFileMap[topic];
    if (!spaceFiles) return;

    const variants = spaceFiles[path];
    if (!variants) return;

    for (const [rootHash, variant] of entries(variants)) {
      if (publicKey in variant.peers) {
        delete variant.peers[publicKey];

        // delete the variant if no provider has left after delettion
        if (Object.keys(variant.peers).length === 0) {
          delete variants[rootHash];
        }

        break;
      }
    }

    // cleanup file path if no variant has been left
    if (Object.keys(variants).length === 0) {
      delete spaceFiles[path];
    }

    // remove topic from the map if left empty
    if (Object.keys(spaceFiles).length === 0) {
      delete this.spaceFileMap[topic];
    }
  }

  /**
   * Merge external space file list with the internal record.
   *
   * @param context - Merge context.
   * @param context.topic - Space topic hash.
   * @param context.fileList - External space file list for merge.
   */
  merge(context: SpaceFileListInput) {
    const { topic, fileList } = context;
    const { publicKey: localPublicKey } = this.sessionManager.getCredentials();

    for (const [path, variants] of entries(fileList)) {
      for (const [rootHash, variant] of entries(variants)) {
        // skip if the provider list is empty
        if (!variant.peers) continue;

        for (const [publicKey, info] of entries(variant.peers)) {
          const { timestamp, signature } = info;
          // add the provider registry only if it's foreign publicKey
          if (publicKey !== localPublicKey) {
            this.add({
              topic,
              path,
              rootHash,
              publicKey,
              timestamp,
              signature,
            });
          }
        }
      }
    }
  }

  diff(context: SpaceFileDiffInput): SpaceFileList {
    const { topic, fileList, mode = 'add' } = context;
    const { publicKey: localPublicKey } = this.sessionManager.getCredentials();

    const localSpace = this.spaceFileMap[topic] || {};

    const diffResult: SpaceFileList = {};

    for (const [path, remoteVariants] of entries(fileList)) {
      const localPath = localSpace[path];

      for (const [rootHash, remoteVariant] of entries(remoteVariants)) {
        const localVariant = localPath?.[rootHash];
        const remotePeers = remoteVariant.peers || {};

        const relevantPeers: Record<string, SpaceFilePeerRecord> = {};

        for (const [publicKey, remoteInfo] of entries(remotePeers)) {
          if (publicKey === localPublicKey) continue;

          const localPeerInfo = localVariant?.peers?.[publicKey];
          const localTimestamp = localPeerInfo?.timestamp ?? 0;

          if (mode === 'add') {
            // include only if peer is missing or remote timestamp is newer
            if (!localPeerInfo || remoteInfo.timestamp > localTimestamp) {
              relevantPeers[publicKey] = { ...remoteInfo };
            }
          }

          if (mode === 'remove') {
            if (localPeerInfo && remoteInfo.timestamp > localTimestamp) {
              relevantPeers[publicKey] = { ...remoteInfo };
            }
          }
        }

        if (Object.keys(relevantPeers).length > 0) {
          // create the file path object if not already exists
          if (!diffResult[path]) {
            diffResult[path] = {};
          }
          diffResult[path][rootHash] = { peers: relevantPeers };
        }
      }
    }

    return diffResult;
  }
}

/** Options accepted by {@link SpaceFileManager.addLocalFile}. */
export interface AddLocalFileOptions {
  onIndexingStart?: (tracker: ProgressTracker) => void;
  onComplete?: (registryId: number) => void;
  onError?: (error: unknown) => void;
}

/** Managers required by {@link SpaceFileManager}. */
export interface SpaceFileManagerDependencies {
  sessionManager: Pick<
    SessionManager,
    | 'getDatabase'
    | 'getCredentials'
    | 'session'
    | 'getAccount'
    | 'getDownloadConfig'
  >;
  socketManager: Pick<
    SocketManager,
    'getConnectedSockets' | 'getPeerKeys'
  >;
  messageManager: Pick<
    MessageManager,
    'sendMessageToSocket' | 'broadcastMessageToSockets'
  >;
  connectionManager: Pick<ConnectionManager, 'connectWith'>;
  muxManager: Pick<MuxManager, 'send'>;
  spaceFileListManager: SpaceFileListManager;
}

export class SpaceFileManager {
  private emitter: EventEmitter;
  private sessionManager: SpaceFileManagerDependencies['sessionManager'];
  private socketManager: SpaceFileManagerDependencies['socketManager'];
  private messageManager: SpaceFileManagerDependencies['messageManager'];
  private connectionManager: SpaceFileManagerDependencies['connectionManager'];
  private muxManager: SpaceFileManagerDependencies['muxManager'];
  private spaceFileListManager: SpaceFileListManager;

  private pipelines: FilePipelineManager;
  private fileWatcher: LocalFileWatcher;
  private deliveryManager: FileContentDeliveryManager;
  private fileEventBroadcaster: FileEventBroadcaster;
  private localFileRegistry: LocalFileRegistry;

  /** Active download tasks, keyed by download key. */
  private downloadTasks: Map<string, SpaceDownloadTask>;

  constructor(
    emitter: EventEmitter,
    managers: SpaceFileManagerDependencies,
  ) {
    this.emitter = emitter;
    this.sessionManager = managers.sessionManager;
    this.socketManager = managers.socketManager;
    this.messageManager = managers.messageManager;
    this.connectionManager = managers.connectionManager;
    this.muxManager = managers.muxManager;
    this.spaceFileListManager = managers.spaceFileListManager;

    this.pipelines = new FilePipelineManager();
    this.fileWatcher = new LocalFileWatcher();

    this.deliveryManager = new FileContentDeliveryManager({
      sessionManager: this.sessionManager,
      muxManager: this.muxManager,
      pipelines: this.pipelines,
      fileWatcher: this.fileWatcher,
      // delivery refuses files that are being rewritten or re-indexed; the
      // registry is constructed after the delivery manager, so resolve lazily
      isFileBusy: (filePath: string) =>
        this.localFileRegistry?.isFileIndexing(filePath) ?? false,
    });

    this.fileEventBroadcaster = new FileEventBroadcaster(this.emitter, {
      sessionManager: this.sessionManager,
      socketManager: this.socketManager,
      messageManager: this.messageManager,
    });

    this.localFileRegistry = new LocalFileRegistry(this.emitter, {
      sessionManager: this.sessionManager,
      spaceFileListManager: this.spaceFileListManager,
      fileEventBroadcaster: this.fileEventBroadcaster,
      pipelines: this.pipelines,
      fileWatcher: this.fileWatcher,
    });

    this.downloadTasks = new Map();
  }

  get db(): Database {
    return this.sessionManager.getDatabase().db!;
  }

  /**
   * Generates random 24-character hex strings as key.
   */
  generateDownloadKey() {
    return hex(randomNonce());
  }

  /**
   * Creates fresh SpaceDownloadTask instance.
   */
  createDownloadTask() {
    const task = new SpaceDownloadTask(this.emitter, {
      sessionManager: this.sessionManager,
      spaceFileListManager: this.spaceFileListManager,
      messageManager: this.messageManager,
      socketManager: this.socketManager,
      connectionManager: this.connectionManager,
      pipelines: this.pipelines,
    });

    return task;
  }

  /**
   * Get SpaceDownloadTask instance using key.
   *
   * @param key - Download task key.
   */
  getDownloadTask(key: string) {
    return this.downloadTasks.get(key);
  }

  /**
   * Pause an active download task while keeping it in memory.
   *
   * @param key - Download task key.
   * @returns `true` when the task exists and was paused.
   */
  async pauseDownloadTask(key: string) {
    const task = this.downloadTasks.get(key);
    if (!task) return false;

    await task.pause();
    return true;
  }

  /**
   * Resume a paused download task.
   *
   * @param key - Download task key.
   * @returns `true` when the task exists and was resumed.
   */
  async resumeDownloadTask(key: string) {
    const task = this.downloadTasks.get(key);
    if (!task) return false;

    await task.resume();
    return true;
  }

  /**
   * Creates a new file-content delivery task.
   * @param params - Delivery task parameters.
   */
  async createDeliveryTask(params: DeliveryTaskParams) {
    return await this.deliveryManager.createTask(params);
  }

  /**
   * Wait for a file-content delivery task to finish.
   * @param key - Delivery task key.
   */
  async waitForDeliveryTask(key: string) {
    return await this.deliveryManager.waitForTask(key);
  }

  /**
   * Abort file-content delivery tasks for a key.
   * @param key - Delivery task key.
   * @param [publicKey=null] - When given, only tasks requested by this peer are aborted.
   */
  abortDeliveryTask(key: string, publicKey: string | null = null) {
    this.deliveryManager.abortTask(key, publicKey);
  }

  async init() {
    await this.deliveryManager.init();
    await this.localFileRegistry.init();

    const downloads = await listDownloadRecords(this.db);
    for (const task of downloads) {
      const spaceDownloadTask = this.createDownloadTask();
      // create and assign the download key to the task to be used for requests.
      const downloadKey = this.generateDownloadKey();
      spaceDownloadTask.setKey(downloadKey);
      // assign the instance to key in order to map incomming streams to dedicated task instance
      this.downloadTasks.set(downloadKey, spaceDownloadTask);
      // load the download record and start the task. A download that cannot resume (its half-written file is
      // gone: the app was reinstalled mid-download, or the OS cleared it) is dropped with its registry row, so the
      // file is asked for again when it is wanted. One such record must never stop the account from opening.
      try {
        await spaceDownloadTask.setRecord(task);
        await spaceDownloadTask.start();
      } catch (error: unknown) {
        this.downloadTasks.delete(downloadKey);
        logger.warn(
          { err: getErrorMessage(error), registryId: task.registryId },
          'dropped a download that cannot resume',
        );
        try {
          await deleteFileRecord(this.db, task.registryId);
        } catch (error: unknown) {
          logger.warn(
            { err: getErrorMessage(error), registryId: task.registryId },
            'could not remove the dropped download',
          );
        }
      }
    }
  }

  /**
   * Add new file to local file registry.
   *
   * @param space - Space record the file belongs to.
   * @param space.id - ID of the space.
   * @param spaceFilePath - Virtual path within the space.
   * @param fileSourcePath - Absolute local path of the source file.
   * @param options - Indexing callbacks.
   * @param options.onIndexingStart - optional callback to trigger when the indexing starts
   * @param options.onComplete - optional callback to trigger when the indexing completed locally.
   */
  async addLocalFile(
    space: SpaceRecord,
    spaceFilePath: string,
    fileSourcePath: string,
    options: AddLocalFileOptions,
  ) {
    const parsed = parseFilePath(spaceFilePath);

    const registryId = await this.localFileRegistry.add({
      spaceId: space.id,
      spacePath: parsed.dir,
      spaceFilename: parsed.filename,
      fileSourcePath: fileSourcePath,
      onIndexingStart: options.onIndexingStart,
      onCompletion: options.onComplete,
      onError: options.onError,
    });

    return registryId;
  }

  /**
   * Remove local file registry.
   * @param registryId - Local file registry ID
   */
  async removeLocalFile(registryId: number) {
    await this.localFileRegistry.delete({ registryId });
  }

  /**
   * Creates new download task.
   * @param space - Space object instance including ID.
   * @param spaceFilePath - Full space file path.
   * @param rootHash - Root hash of space file's Merkle tree.
   * @param finalDestination - Final local destination path for the downloaded file.
   */
  async download(
    space: SpaceRecord,
    spaceFilePath: string,
    rootHash: string,
    finalDestination: string,
  ) {
    const spaceDownloadTask = this.createDownloadTask();

    const key = this.generateDownloadKey();
    this.downloadTasks.set(key, spaceDownloadTask);
    spaceDownloadTask.setKey(key);

    await spaceDownloadTask.setTask({
      space,
      spaceFilePath,
      rootHash,
      finalDestination,
    });

    await spaceDownloadTask.start();
    return key;
  }

  /**
   * Get progress tracker for local file indexing process.
   *
   * @param filePath - Absolute path of the local file.
   */
  getIndexingProgress(filePath: string) {
    return this.localFileRegistry.getProgressTracker(filePath);
  }

  /**
   * Cooldown state for one local file, if it has been triggered.
   *
   * Only files that received a change event are tracked, so this never reads
   * the registry.
   * @param filePath - Absolute path of the local file.
   */
  getIndexingCooldown(filePath: string) {
    return this.localFileRegistry.getCooldownState(filePath);
  }

  /**
   * Local indexing state of a file: `idle`, `indexing`, `pending` or
   * `deferred`. Delivery refuses to serve anything other than `idle`.
   * @param filePath - Absolute path of the local file.
   */
  getFileIndexingState(filePath: string) {
    return this.localFileRegistry.getFileIndexingState(filePath);
  }

  /**
   * Cooldown state for specific local files.
   * @param filePaths - Absolute paths of the local files to report.
   */
  getIndexingCooldowns(filePaths: string[]) {
    return this.localFileRegistry.getCooldownStates(filePaths);
  }

  /**
   * Cooldown state of every triggered file, optionally filtered by status.
   * Bounded by changed files, not by the number of registry records.
   * @param [filter]
   */
  listIndexingCooldowns(filter: { status?: CooldownStatus[] } = {}) {
    return this.localFileRegistry.listCooldownStates(filter);
  }

  /**
   * Resolves once the startup indexing pass and every queued indexing task
   * have finished. `init()` starts that work in the background, so hosts that
   * need a fully reconciled view (or tests) can await this.
   */
  async whenIndexed() {
    await this.localFileRegistry.whenIdle();
  }

  /**
   * Handles incoming stream data from connections and routes them to download tasks.
   *
   * @param socket - Socket that received the data.
   * @param data - Framed stream data.
   * @param info - Stream metadata.
   */
  async handleIncomingStream(
    _socket: MuxSocket,
    data: Buffer,
    info: MuxConnectionInfo,
  ) {
    const keyLength = 12; // 12 bytes
    const keyBuffer = data.subarray(0, keyLength);
    const keyHex = hex(keyBuffer);

    const task = this.downloadTasks.get(keyHex);
    if (!task) return;

    const leafIndex = data.readUInt32BE(keyLength);
    const chunk = data.subarray(keyLength + 4);

    const publicKey = hex(info.publicKey);
    await task.handleChunk(leafIndex, chunk, publicKey);
  }

  async stop() {
    await this.localFileRegistry.stop();
    await this.fileEventBroadcaster.flush();

    const tasks = this.downloadTasks.values();
    for (const task of tasks) {
      await task.stop();
    }

    this.downloadTasks.clear();

    await this.deliveryManager.stop();
    await this.fileWatcher.close();
    await this.pipelines.stop();
  }
}
