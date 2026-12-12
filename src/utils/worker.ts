import { existsSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import { indexLocalFile } from '@/utils/files/indexing.js';
import type { IndexTaskResult } from '@/utils/files/indexing.js';

/** Lifecycle callbacks for a {@link ManagedWorker}. */
export interface WorkerHandlers<TMessage = unknown> {
  onMessage?: (message: TMessage) => void;
  onError?: (error: unknown) => void;
  onExit?: (code: number) => void;
  /** Called when the thread could not be started at all. */
  onSpawnError?: (error: unknown) => void;
}

/**
 * Resolves a compiled worker entry point.
 *
 * Callers fall back to in-process execution when the package is imported
 * straight from `src/`.
 *
 * @param script - Worker script URL or path to resolve.
 * @returns The resolved URL, or `null` when the file is missing.
 */
export function resolveWorkerScript(script: URL | string): URL | null {
  const url = typeof script === 'string' ? new URL(script) : script;

  try {
    if (existsSync(fileURLToPath(url))) return url;
  } catch {
    // not resolvable: caller falls back to its in-process path
  }

  return null;
}

/**
 * Owns one worker thread and its lifecycle.
 *
 * Keeps raw `Worker` events out of callers while preserving the ability to
 * post messages and terminate cleanly. An `error` is reported once, and the
 * following `exit` is not reported again for that failed worker.
 */
export class ManagedWorker<TMessage = unknown> {
  private worker: Worker | null;
  private failed: boolean;
  private readonly handlers: WorkerHandlers<TMessage>;

  constructor(script: URL, handlers: WorkerHandlers<TMessage> = {}) {
    this.handlers = handlers;
    this.failed = false;
    this.worker = this.spawn(script);
  }

  /**
   * Whether the underlying thread is still attached.
   *
   * @returns `true` while the worker is running, otherwise `false`.
   */
  get active(): boolean {
    return this.worker !== null;
  }

  /**
   * Posts a message.
   *
   * @param message - Message to post to the worker.
   * @returns `true` when posted, `false` when the worker is not running.
   */
  postMessage(message: unknown): boolean {
    if (!this.worker) return false;

    this.worker.postMessage(message);
    return true;
  }

  /** Terminates the worker and waits for the thread to finish. */
  async terminate(): Promise<void> {
    const worker = this.worker;

    this.worker = null;

    if (!worker) return;

    try {
      await worker.terminate();
    } catch {
      // the worker may already be gone
    }
  }

  private spawn(script: URL): Worker | null {
    try {
      const worker = new Worker(script);

      worker.on('message', (message: TMessage) => {
        this.handlers.onMessage?.(message);
      });

      worker.on('error', (error) => {
        this.failed = true;
        this.handlers.onError?.(error);
      });

      worker.on('exit', (code) => {
        if (this.worker === worker) this.worker = null;

        if (this.failed) return;

        this.handlers.onExit?.(code);
      });

      return worker;
    } catch (error) {
      // the caller decides whether to retry or fall back in-process
      this.handlers.onSpawnError?.(error);
      return null;
    }
  }
}

/**
 * Creates a worker when {@link resolveWorkerScript} found a script.
 *
 * @param script - Resolved worker script URL, or `null`.
 * @param handlers - Lifecycle callbacks for the worker.
 * @returns The started worker, or `null` when worker threads are unavailable.
 */
export function spawnWorker<TMessage = unknown>(
  script: URL | null,
  handlers: WorkerHandlers<TMessage> = {},
): ManagedWorker<TMessage> | null {
  if (!script) return null;

  const worker = new ManagedWorker<TMessage>(script, handlers);

  return worker.active ? worker : null;
}

/** One file inside a worker batch. */
export interface WorkerIndexItem {
  taskId: number;
  filePath: string;
  expectedMetaHash: string | null;
  chunkSize: number;
  blockSize: number;
  verifyBlocks: boolean;
  abortCheckEveryLeaves: number;
  progressEveryLeaves: number;
}

/** Message sent from the pool to a worker thread. */
export interface WorkerIndexRequest {
  type: 'index';
  id: number;
  items: WorkerIndexItem[];
}

/**
 * Message sent from the pool to a worker thread asking it to stop working on
 * the given tasks. Ids are assigned by the pool and never reused.
 */
export interface WorkerCancelRequest {
  type: 'cancel';
  taskIds: number[];
}

/** Any message the pool may send to a worker thread. */
export type WorkerRequest = WorkerIndexRequest | WorkerCancelRequest;

/** Progress message sent from a worker thread to the pool. */
export interface WorkerProgressMessage {
  type: 'progress';
  taskId: number;
  completed: number;
  total: number;
}

/** One finished item inside a batch response. */
export type WorkerBatchItem =
  | { taskId: number; result: IndexTaskResult; durationMs: number }
  | {
      taskId: number;
      error: { message: string; code?: string };
      durationMs: number;
    };

/** Result message sent from a worker thread to the pool. */
export interface WorkerBatchMessage {
  type: 'batch';
  id: number;
  items: WorkerBatchItem[];
}

export type WorkerResponse = WorkerProgressMessage | WorkerBatchMessage;

/**
 * Indexing worker thread entry point.
 *
 * Each message carries a batch of files. The worker hashes them one by one and
 * replies with a single batch message, which keeps the thread round-trip
 * overhead low when the queue is full of small files.
 *
 * Cancellation arrives as a separate message and is only observed at the
 * checkpoints inside `indexLocalFile`, which yields to the event loop so this
 * message can actually be delivered mid-batch.
 *
 * The worker never touches the database: persistence, signing and broadcasting
 * stay on the main thread, so a worker crash cannot corrupt state.
 */
function startIndexingWorker(): void {
  const port = parentPort;

  if (!port) {
    throw new Error('Indexing worker must run inside a worker thread');
  }

  function send(message: WorkerResponse): void {
    port!.postMessage(message);
  }

  /** Task ids cancelled since the current batch started. */
  const cancelled = new Set<number>();

  /** Whether a batch is currently being processed. */
  let busy = false;

  port.on('message', async (message: WorkerRequest) => {
    if (message?.type === 'cancel') {
      for (const taskId of message.taskIds) {
        cancelled.add(taskId);
      }

      return;
    }

    if (message?.type !== 'index') return;

    const { id, items } = message;

    // The pool only dispatches to idle slots, so this should not happen. Answer
    // rather than drop the message, otherwise the slot would never be released.
    if (busy) {
      send({
        type: 'batch',
        id,
        items: items.map((item) => ({
          taskId: item.taskId,
          error: { message: 'indexing worker is busy' },
          durationMs: 0,
        })),
      });

      return;
    }

    busy = true;
    const results: WorkerBatchItem[] = [];

    try {
      for (const item of items) {
        const startedAt = performance.now();

        if (cancelled.has(item.taskId)) {
          results.push({
            taskId: item.taskId,
            result: { status: 'cancelled' },
            durationMs: 0,
          });

          continue;
        }

        try {
          const result = await indexLocalFile({
            filePath: item.filePath,
            expectedMetaHash: item.expectedMetaHash,
            chunkSize: item.chunkSize,
            blockSize: item.blockSize,
            verifyBlocks: item.verifyBlocks,
            abortCheckEveryLeaves: item.abortCheckEveryLeaves,
            progressEveryLeaves: item.progressEveryLeaves,
            onProgress: (completed, total) => {
              send({
                type: 'progress',
                taskId: item.taskId,
                completed,
                total,
              });
            },
            shouldAbort: () => cancelled.has(item.taskId),
          });

          results.push({
            taskId: item.taskId,
            result,
            durationMs: performance.now() - startedAt,
          });
        } catch (error) {
          const err = error as NodeJS.ErrnoException;

          results.push({
            taskId: item.taskId,
            error: { message: err?.message ?? String(error), code: err?.code },
            durationMs: performance.now() - startedAt,
          });
        }
      }
    } finally {
      // ids are monotonic, so clearing them after the batch keeps the set from
      // growing across the lifetime of the worker
      for (const item of items) {
        cancelled.delete(item.taskId);
      }

      busy = false;
    }

    send({ type: 'batch', id, items: results });
  });
}

if (!isMainThread) {
  startIndexingWorker();
}
