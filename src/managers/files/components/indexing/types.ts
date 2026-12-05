export type { IndexTaskResult } from '../../../../utils/files/indexing.js';

/**
 * Why a file is being indexed. Used to order the shared task queue:
 * interactive adds first, watcher changes next, startup reconciliation last.
 */
export type IndexingPriority = 'add' | 'change' | 'reconcile';

/** A request to hash one local file and (optionally) build its Merkle tree. */
export interface IndexTaskInput {
  /** Absolute path of the local source file. */
  filePath: string;
  /**
   * Metadata hash currently stored for this file. When it matches the file on
   * disk the task short-circuits and no tree is built.
   */
  expectedMetaHash?: string | null;
  /** Queue priority (defaults to `change`). */
  priority?: IndexingPriority;
  /** Called with `(completedLeaves, totalLeaves)` while hashing. */
  onProgress?: (completed: number, total: number) => void;
}

/** Tuning for {@link IndexingService}. Mirrors `files.indexing` in the session. */
export interface IndexingServiceOptions {
  /** Worker threads to run. `0` forces in-process execution. */
  workers?: number;
  /** Queue capacity before `run()` waits for room. */
  maxPending?: number;
  /** Emit a progress message every N leaves (multi-leaf files only). */
  progressEveryLeaves?: number;
  /** Merkle leaf size in bytes. */
  chunkSize?: number;
  /** Target read block size in bytes, rounded down to whole leaves. */
  blockSize?: number;
  /** Re-check file metadata after every block. Defaults to `true`. */
  verifyBlocks?: boolean;
  /** Leaves hashed between cancellation checks. Defaults to `1`. */
  abortCheckEveryLeaves?: number;
  /** Files handed to a worker per message. Amortises thread round-trips. */
  batchSize?: number;
  /** Called when a task is handed to a worker (or run inline). */
  onTaskStart?: (filePath: string) => void;
  /** Called when a task finishes, with its wall-clock processing time. */
  onTaskEnd?: (filePath: string, durationMs: number) => void;
}

export type {
  WorkerBatchItem,
  WorkerBatchMessage,
  WorkerCancelRequest,
  WorkerIndexItem,
  WorkerIndexRequest,
  WorkerProgressMessage,
  WorkerRequest,
  WorkerResponse,
} from '../../../../utils/worker.utils.js';
