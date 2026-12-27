import { createChild } from '@/logger.js';
import {
  listDownloadRecords,
  deleteFileRecord,
  getFileRegistryRecord,
  isKeptPath,
  type FileRecordAddInput,
  type FileRecordDiffInput,
  type FileRecordList,
  type FileRecordListInput,
  type FileRecordQuery,
  type FileRecordTuple,
  type FileRecordRemoveInput,
  locateFile,
  proveFile,
} from '@/utils/files';
import { getErrorMessage } from '@/utils/general.js';
import { parseFilePath } from '@/utils/parsers.js';
import { hex, randomNonce } from '@/utils/crypto';
import type { SpaceRecord } from '@/utils/space.js';
import type { Database } from '@/types/database.js';
import type { Emitter } from '@/types/emitter.js';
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
import { FileRecords } from '@/managers/files/components/records.js';

const logger = createChild('FileManager');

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
}

export class SpaceFileManager {
  private emitter: Emitter;
  private sessionManager: SpaceFileManagerDependencies['sessionManager'];
  private socketManager: SpaceFileManagerDependencies['socketManager'];
  private messageManager: SpaceFileManagerDependencies['messageManager'];
  private connectionManager: SpaceFileManagerDependencies['connectionManager'];
  private muxManager: SpaceFileManagerDependencies['muxManager'];
  private fileRecords: FileRecords;

  private pipelines: FilePipelineManager;
  private fileWatcher: LocalFileWatcher;
  private deliveryManager: FileContentDeliveryManager;
  private fileEventBroadcaster: FileEventBroadcaster;
  private localFileRegistry: LocalFileRegistry;

  /** Active download tasks, keyed by download key. */
  private downloadTasks: Map<string, SpaceDownloadTask>;

  constructor(
    emitter: Emitter,
    managers: SpaceFileManagerDependencies,
  ) {
    this.emitter = emitter;
    this.sessionManager = managers.sessionManager;
    this.socketManager = managers.socketManager;
    this.messageManager = managers.messageManager;
    this.connectionManager = managers.connectionManager;
    this.muxManager = managers.muxManager;
    this.fileRecords = new FileRecords(emitter, {
      sessionManager: this.sessionManager,
    });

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
      fileRecords: this.fileRecords,
      fileEventBroadcaster: this.fileEventBroadcaster,
      pipelines: this.pipelines,
      fileWatcher: this.fileWatcher,
    });

    this.downloadTasks = new Map();
  }

  get db(): Database {
    return this.sessionManager.getDatabase().db!;
  }

  /** Get the file-record list of a space topic. */
  getFileRecords(topic: string): FileRecordList {
    return this.fileRecords.get(topic);
  }

  /** Clear every topic's file-record list. */
  clearFileRecords() {
    this.fileRecords.clear();
  }

  /** Convert a file-record list structure into its flat stack form. */
  convertFileRecordsToStack(spaceFiles: FileRecordList): FileRecordTuple[] {
    return this.fileRecords.convertListToStack(spaceFiles);
  }

  /** Convert a flat file-record stack into its list structure. */
  convertStackToFileRecords(stack: FileRecordTuple[]): FileRecordList {
    return this.fileRecords.convertStackToList(stack);
  }

  /** Query file records of a topic with a predicate. */
  queryFileRecords(
    topic: string,
    filter: (record: FileRecordQuery) => boolean,
  ): FileRecordList {
    return this.fileRecords.query(topic, filter);
  }

  /** Add a signed file record to the local view. */
  addFileRecord(context: FileRecordAddInput) {
    this.fileRecords.add(context);
  }

  /** Remove a provider from a path in the local view. */
  removeFileRecord(context: FileRecordRemoveInput) {
    this.fileRecords.remove(context);
  }

  /** Merge a remote file-record list into the local view. */
  mergeFileRecords(context: FileRecordListInput) {
    this.fileRecords.merge(context);
  }

  /** Compute file records that are news relative to the local view. */
  diffFileRecords(context: FileRecordDiffInput): FileRecordList {
    return this.fileRecords.diff(context);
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
      fileRecords: this.fileRecords,
      fileEventBroadcaster: this.fileEventBroadcaster,
      fileWatcher: this.fileWatcher,
      messageManager: this.messageManager,
      socketManager: this.socketManager,
      connectionManager: this.connectionManager,
      pipelines: this.pipelines,
    });

    task.registerCleanupHook(() => {
      const key = task.getKey();
      if (key && this.downloadTasks.get(key) === task) {
        this.downloadTasks.delete(key);
      }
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
      // A download stored under a folder that is not named in this run cannot
      // be resumed here, and it is not lost either: it waits for the run that
      // names the folder again.
      const registry = await getFileRegistryRecord(this.db, task.registryId);
      if (
        isKeptPath(task.finalDestination) ||
        (registry && isKeptPath(registry.fileSourcePath))
      ) {
        logger.warn(
          { registryId: task.registryId },
          'download not resumed: its folder is not named in this run',
        );
        continue;
      }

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
   * Finds the local file of a registry record with one look at it: no hashing.
   * @param registryId - Local file registry ID.
   * @returns Where the file is (`here`, `changed`, `gone` or `unavailable`),
   * or `undefined` when there is no such record.
   */
  async locateLocalFile(registryId: number) {
    const record = await getFileRegistryRecord(this.db, registryId);
    return record ? locateFile(record) : undefined;
  }

  /**
   * Proves the local file of a registry record: hashes all of it and compares
   * the result with the record's root hash. This reads the whole file, so it
   * is meant to be asked for (a person opening a file's details, a background
   * pass on a computer), never run for every record at start.
   * @param registryId - Local file registry ID.
   * @returns `here` when the bytes are the record's, `changed` when they are
   * not, `gone` or `unavailable`; `undefined` when there is no such record.
   */
  async proveLocalFile(registryId: number) {
    const record = await getFileRegistryRecord(this.db, registryId);
    return record ? proveFile(record) : undefined;
  }

  /**
   * Finds the running download of one version of a file in a space.
   * @param spaceId - Space ID.
   * @param spaceFilePath - Full space file path.
   * @param rootHash - Root hash of the version.
   * @returns The key of its download task, or `undefined`.
   */
  findDownloadKey(spaceId: number, spaceFilePath: string, rootHash: string) {
    for (const [key, task] of this.downloadTasks) {
      if (
        task.spaceId === spaceId &&
        task.spaceFilePath === spaceFilePath &&
        task.rootHash === rootHash
      ) {
        return key;
      }
    }
    return undefined;
  }

  /**
   * Creates new download task.
   * @param space - Space object instance including ID.
   * @param spaceFilePath - Full space file path.
   * @param rootHash - Root hash of space file's Merkle tree.
   * @param finalDestination - Final local destination path for the downloaded file.
   * @returns The key of the download task. A version that is already being
   * downloaded in this space returns the key of that task: the destination of
   * the first request holds.
   */
  async download(
    space: SpaceRecord,
    spaceFilePath: string,
    rootHash: string,
    finalDestination: string,
  ) {
    // One download per version of a file in a space. The temporary file is
    // named by the space, the path and the root hash, so a second task for the
    // same version would write the same file and add a second record.
    const running = this.findDownloadKey(space.id, spaceFilePath, rootHash);
    if (running) return running;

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
    this.fileRecords.clear();
  }
}
