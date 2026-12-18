import { performance } from 'node:perf_hooks';
import { createChild } from '@/logger.js';
import {
  DEFAULT_CHUNK_SIZE,
  INDEX_BLOCK_SIZE,
} from '@/constants/global.js';
import { indexLocalFile } from '@/utils/files/indexing.js';
import {
  resolveWorkerScript,
  spawnWorker,
  type ManagedWorker,
  type WorkerResponse,
} from '@/utils/worker.js';
import { IndexTaskQueue, type QueuedIndexTask } from '@/managers/files/components/indexing/queue.js';
import type {
  IndexTaskInput,
  IndexTaskResult,
  IndexingServiceOptions,
} from '@/managers/files/components/indexing/types.js';

const logger = createChild('FileIndexing');

/** How many times a task may be re-dispatched after a worker crash. */
const MAX_ATTEMPTS = 2;

/** A worker slot, or an in-process slot when threads are unavailable. */
interface IndexingSlot {
  worker: ManagedWorker<WorkerResponse> | null;
  /** Tasks currently in flight for this slot (a batch, or one inline task). */
  tasks: QueuedIndexTask[];
  /** Pool-side task id -> task, for attributing progress and results. */
  assignments: Map<number, QueuedIndexTask>;
  requestId: number | null;
}

/**
 * Queue + worker pool that moves file hashing and Merkle tree construction off
 * the main thread.
 *
 * Responsibilities:
 * - deduplicate tasks by source path and order them by priority
 * - bound the pending queue so large startups apply backpressure
 * - dispatch batches of tasks to `workers` threads and respawn them on crash
 * - fall back to in-process execution when worker threads are unavailable
 *
 * Batches amortise the per-file thread round-trip: a message carries up to
 * `batchSize` paths and comes back with all results at once. Live progress is
 * only streamed for multi-leaf files. Single-leaf files get one synthetic
 * completion event, which keeps a large startup from sending a progress
 * message per file in addition to each batch result.
 *
 * The pool deliberately performs no database, signing or network work, so callers
 * own those and receive a plain {@link IndexTaskResult}.
 */
export class IndexingService {
  private queue: IndexTaskQueue;
  private slots: IndexingSlot[];
  private inFlightByPath: Map<string, QueuedIndexTask>;
  private idleWaiters: Array<() => void>;
  private workerScript: URL | null;
  private nextRequestId: number;
  private nextTaskId: number;
  private started: boolean;
  private stopped: boolean;
  private resetting: boolean;
  private generation: number;
  private readonly workers: number;
  private readonly progressEveryLeaves: number;
  private readonly chunkSize: number;
  private readonly blockSize: number;
  private readonly verifyBlocks: boolean;
  private readonly abortCheckEveryLeaves: number;
  private readonly batchSize: number;
  private readonly onTaskStart?: (filePath: string) => void;
  private readonly onTaskEnd?: (filePath: string, durationMs: number) => void;

  constructor(options: IndexingServiceOptions = {}) {
    this.workers = Math.max(0, options.workers ?? 2);
    this.progressEveryLeaves = Math.max(
      1,
      options.progressEveryLeaves ?? 1,
    );
    this.chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
    this.blockSize = Math.max(
      this.chunkSize,
      options.blockSize ?? INDEX_BLOCK_SIZE,
    );
    this.verifyBlocks = options.verifyBlocks ?? true;
    this.abortCheckEveryLeaves = Math.max(
      1,
      options.abortCheckEveryLeaves ?? 1,
    );
    this.batchSize = Math.max(1, options.batchSize ?? 8);
    this.onTaskStart = options.onTaskStart;
    this.onTaskEnd = options.onTaskEnd;

    this.queue = new IndexTaskQueue(options.maxPending ?? 20000);
    this.slots = [];
    this.inFlightByPath = new Map();
    this.idleWaiters = [];
    this.workerScript = null;
    this.nextRequestId = 0;
    this.nextTaskId = 0;
    this.started = false;
    this.stopped = false;
    this.resetting = false;
    this.generation = 0;
  }

  /**
   * @returns Number of tasks waiting to be dispatched.
   */
  get pending(): number {
    return this.queue.size;
  }

  /**
   * @returns Number of tasks currently running in a worker (or inline).
   */
  get active(): number {
    return this.slots.reduce((count, slot) => count + slot.tasks.length, 0);
  }

  /**
   * Queues a file for indexing.
   *
   * Callers that enqueue the same path while it is still queued share the same
   * task.
   *
   * @param input - Task request.
   * @returns A promise that settles with the task result once a worker has
   *   hashed the file.
   */
  async run(input: IndexTaskInput): Promise<IndexTaskResult> {
    if (this.stopped) {
      throw new Error('Indexing service has been stopped');
    }

    if (this.resetting) {
      throw new Error('Indexing service is being reset');
    }

    const generation = this.generation;

    // apply backpressure before the task is materialised
    await this.queue.reserve();

    if (this.stopped) {
      throw new Error('Indexing service has been stopped');
    }

    if (this.resetting || generation !== this.generation) {
      throw new Error('Indexing service was reset');
    }

    // a task for this path may already be running; share its result instead of
    // hashing the same file twice
    const running = this.inFlightByPath.get(input.filePath);

    if (running) {
      if (input.onProgress) {
        running.progressListeners.push(input.onProgress);
      }

      return running.promise;
    }

    const task = this.queue.enqueue(input);

    this.ensureStarted();
    this.pump();

    return task.promise;
  }

  /** Resolves once the queue is empty and every worker is idle. */
  async whenIdle(): Promise<void> {
    while (this.queue.size > 0 || this.active > 0) {
      await new Promise<void>((resolve) => {
        this.idleWaiters.push(resolve);
      });
    }
  }

  /**
   * @param filePath - Absolute path of the local file.
   * @returns Whether the path currently occupies a worker (or the inline slot).
   */
  isIndexing(filePath: string): boolean {
    return this.inFlightByPath.has(filePath);
  }

  /**
   * Asks the pool to stop working on a path that is currently being indexed.
   *
   * Only in-flight tasks are signalled: a task that is still queued will read
   * the file after the change anyway, so dropping it would only add a race.
   * The task is *not* removed from `inFlightByPath` here — it stays there until
   * the worker reports `cancelled`, so a concurrent `run()` cannot start a
   * second task for the same path.
   *
   * @param filePath - Absolute path of the local file.
   * @returns `true` when a running task was signalled.
   */
  cancel(filePath: string): boolean {
    if (this.stopped || this.resetting) return false;

    const task = this.inFlightByPath.get(filePath);

    if (!task) return false;

    task.cancelRequested = true;

    const slot = this.slots.find((candidate) =>
      candidate.tasks.includes(task),
    );

    if (slot?.worker && task.workerTaskId !== null) {
      slot.worker.postMessage({
        type: 'cancel',
        taskIds: [task.workerTaskId],
      });
    }

    return true;
  }

  /**
   * Rejects queued work and asks active tasks to stop, but keeps the worker
   * threads alive so the pool can be reused for the next account.
   *
   * @param options - Reset options.
   * @param options.timeoutMs - Maximum time to wait for active tasks to stop.
   */
  async reset(options: { timeoutMs?: number } = {}): Promise<void> {
    if (this.stopped || this.resetting) return;

    this.resetting = true;
    this.generation += 1;

    const error = new Error('Indexing service reset');

    try {
      this.queue.drain(error);

      const active = this.cancelActiveTasks();
      const settled = await this.waitForTasks(
        active,
        options.timeoutMs ?? 5000,
      );

      if (!settled) {
        // The worker or inline pass did not acknowledge cancellation in time.
        // Replace the affected slot instead of terminating the whole pool so
        // late work cannot interfere with the next account's tasks.
        for (let index = 0; index < this.slots.length; index++) {
          const slot = this.slots[index]!;

          if (slot.tasks.length === 0) continue;

          for (const task of slot.tasks) {
            task.reject(error);
          }

          if (slot.worker) {
            try {
              await slot.worker.terminate();
            } catch {
              // the worker may already be gone
            }
          }

          const replacement: IndexingSlot = {
            worker: null,
            tasks: [],
            assignments: new Map(),
            requestId: null,
          };

          this.attachWorker(replacement);
          this.slots[index] = replacement;
        }
      }

      this.queue.drain(error);

      for (const slot of this.slots) {
        for (const task of slot.tasks) {
          task.reject(error);
        }

        slot.tasks = [];
        slot.assignments.clear();
        slot.requestId = null;
      }

      this.inFlightByPath.clear();
      this.notifyIdle();
    } finally {
      this.resetting = false;
    }
  }

  /**
   * Stops accepting work, rejects queued tasks, cancels active tasks and
   * terminates the workers. This is terminal; use {@link reset} between
   * accounts.
   *
   * @param options - Shutdown options.
   * @param options.timeoutMs - Maximum time to wait for active tasks to stop.
   */
  async stop(options: { timeoutMs?: number } = {}): Promise<void> {
    if (this.stopped) return;

    this.stopped = true;
    this.generation += 1;

    const error = new Error('Indexing service stopped');

    this.queue.drain(error);

    const active = this.cancelActiveTasks();

    await this.waitForTasks(active, options.timeoutMs ?? 5000);

    for (const slot of this.slots) {
      for (const task of slot.tasks) {
        task.reject(error);
      }

      slot.tasks = [];
      slot.assignments.clear();
      slot.requestId = null;

      if (!slot.worker) continue;

      try {
        await slot.worker.terminate();
      } catch {
        // the worker may already be gone
      }
    }

    this.slots = [];
    this.inFlightByPath.clear();
    this.notifyIdle();
  }

  /** Creates the slots on first use so unused registries spawn no threads. */
  private ensureStarted(): void {
    if (this.started) return;

    this.started = true;
    this.workerScript = resolveWorkerScript(
      new URL('../../../../utils/worker.js', import.meta.url),
    );

    if (!this.workerScript) {
      logger.debug(
        'indexing worker script not found; running indexing in-process',
      );
    }

    const slotCount = Math.max(1, this.workers);

    for (let index = 0; index < slotCount; index++) {
      const slot: IndexingSlot = {
        worker: null,
        tasks: [],
        assignments: new Map(),
        requestId: null,
      };

      this.attachWorker(slot);
      this.slots.push(slot);
    }
  }

  /**
   * Starts a worker thread for the slot, or leaves it inline on failure.
   *
   * @param slot - Slot to attach the worker to.
   */
  private attachWorker(slot: IndexingSlot): void {
    if (!this.workerScript) return;

    slot.worker = spawnWorker<WorkerResponse>(this.workerScript, {
      onMessage: (message) => {
        this.onWorkerMessage(slot, message);
      },
      onError: (error) => {
        this.onWorkerFailure(slot, error);
      },
      onExit: (code) => {
        if (this.stopped || code === 0) return;

        this.onWorkerFailure(
          slot,
          new Error(`Indexing worker exited with code ${code}`),
        );
      },
      onSpawnError: (error) => {
        logger.warn({ error }, 'failed to start indexing worker; using inline');
      },
    });
  }

  /** Dispatches queued tasks to every idle slot. */
  private pump(): void {
    if (this.stopped || this.resetting) return;

    for (const slot of this.slots) {
      if (slot.tasks.length > 0) continue;

      const batch: QueuedIndexTask[] = [];

      while (batch.length < (slot.worker ? this.batchSize : 1)) {
        const task = this.queue.shift();

        if (!task) break;

        batch.push(task);
      }

      if (batch.length === 0) continue;

      this.dispatch(slot, batch);
    }
  }

  private dispatch(slot: IndexingSlot, batch: QueuedIndexTask[]): void {
    slot.tasks = batch;
    slot.assignments.clear();

    for (const task of batch) {
      task.dispatchedAt = performance.now();
      // cancellation only applies to a live dispatch; a task that was queued
      // when it was cancelled reads fresh content when it runs
      task.workerTaskId = null;
      task.cancelRequested = false;
    }

    if (slot.worker) {
      slot.requestId = ++this.nextRequestId;

      const items = batch.map((task) => {
        const taskId = ++this.nextTaskId;
        slot.assignments.set(taskId, task);
        task.workerTaskId = taskId;

        return {
          taskId,
          filePath: task.filePath,
          expectedMetaHash: task.expectedMetaHash,
          chunkSize: this.chunkSize,
          blockSize: this.blockSize,
          verifyBlocks: this.verifyBlocks,
          abortCheckEveryLeaves: this.abortCheckEveryLeaves,
          progressEveryLeaves: this.progressEveryLeaves,
        };
      });

      // register before notifying observers: a task id is already assigned, so
      // `cancel()` called from `onTaskStart` can post a cancel for this batch
      for (const task of batch) {
        this.inFlightByPath.set(task.filePath, task);
        this.onTaskStart?.(task.filePath);
      }

      slot.worker.postMessage({
        type: 'index',
        id: slot.requestId,
        items,
      });

      return;
    }

    const task = batch[0]!;

    this.inFlightByPath.set(task.filePath, task);
    this.onTaskStart?.(task.filePath);

    void this.runInline(slot, task);
  }

  private async runInline(
    slot: IndexingSlot,
    task: QueuedIndexTask,
  ): Promise<void> {
    const startedAt = performance.now();

    try {
      const result = await indexLocalFile({
        filePath: task.filePath,
        expectedMetaHash: task.expectedMetaHash,
        chunkSize: this.chunkSize,
        blockSize: this.blockSize,
        verifyBlocks: this.verifyBlocks,
        abortCheckEveryLeaves: this.abortCheckEveryLeaves,
        progressEveryLeaves: this.progressEveryLeaves,
        onProgress: (completed, total) => {
          this.emitProgress(task, completed, total);
        },
        shouldAbort: () => task.cancelRequested,
      });

      this.completeTask(task, result, performance.now() - startedAt);
      this.releaseSlot(slot);
    } catch (error) {
      this.failTasks(slot, [task], error);
    }
  }

  private onWorkerMessage(slot: IndexingSlot, message: WorkerResponse): void {
    if (message.type === 'progress') {
      const task = slot.assignments.get(message.taskId);

      if (task) {
        this.emitProgress(task, message.completed, message.total);
      }

      return;
    }

    const failures: Array<{ task: QueuedIndexTask; error: unknown }> = [];

    for (const item of message.items) {
      const task = slot.assignments.get(item.taskId);

      if (!task) continue;

      if ('error' in item) {
        failures.push({ task, error: item.error });
        continue;
      }

      this.completeTask(task, item.result, item.durationMs);
    }

    if (failures.length > 0) {
      this.failTasks(
        slot,
        failures.map((failure) => failure.task),
        failures[0]!.error,
      );
      return;
    }

    this.releaseSlot(slot);
  }

  private emitProgress(
    task: QueuedIndexTask,
    completed: number,
    total: number,
  ): void {
    task.sawProgress = true;
    this.queue.emitProgress(task, completed, total);
  }

  private completeTask(
    task: QueuedIndexTask,
    result: IndexTaskResult,
    durationMs?: number,
  ): void {
    if (this.inFlightByPath.get(task.filePath) === task) {
      this.inFlightByPath.delete(task.filePath);
    }

    // single-leaf files never stream progress; emit the completion event here
    // so callers still see a 100% snapshot.
    if (result.status === 'indexed' && !task.sawProgress) {
      this.emitProgress(task, result.leafCount, result.leafCount);
    }

    this.reportTaskEnd(task, durationMs);
    task.resolve(result);
  }

  private reportTaskEnd(task: QueuedIndexTask, durationMs?: number): void {
    if (!this.onTaskEnd) return;

    if (durationMs !== undefined) {
      this.onTaskEnd(task.filePath, durationMs);
      return;
    }

    const finishedAt = performance.now();
    const startedAt = task.dispatchedAt ?? finishedAt;

    this.onTaskEnd(task.filePath, finishedAt - startedAt);
  }

  /**
   * Frees the slot, retrying or rejecting the tasks that failed.
   *
   * @param slot - Slot whose tasks failed.
   * @param tasks - Failed tasks to retry or reject.
   * @param error - Failure reported to tasks that cannot retry.
   */
  private failTasks(
    slot: IndexingSlot,
    tasks: QueuedIndexTask[],
    error: unknown,
  ): void {
    slot.tasks = [];
    slot.assignments.clear();
    slot.requestId = null;

    for (const task of tasks) {
      if (this.inFlightByPath.get(task.filePath) === task) {
        this.inFlightByPath.delete(task.filePath);
      }

      if (!this.stopped && !this.resetting && task.attempts < MAX_ATTEMPTS) {
        task.attempts += 1;
        this.queue.unshift(task);
      } else {
        this.reportTaskEnd(task);
        task.reject(toError(error));
      }
    }

    this.pump();
    this.notifyIdle();
  }

  private releaseSlot(slot: IndexingSlot): void {
    slot.tasks = [];
    slot.assignments.clear();
    slot.requestId = null;

    this.pump();
    this.notifyIdle();
  }

  private onWorkerFailure(slot: IndexingSlot, error: unknown): void {
    if (this.stopped) return;

    logger.warn({ error }, 'indexing worker failed; respawning');

    const tasks = slot.tasks;

    slot.worker = null;
    slot.requestId = null;

    this.attachWorker(slot);

    this.failTasks(slot, tasks, error);
  }

  /**
   * Marks every active task as cancelled and signals its worker, if any.
   *
   * @returns The pending promises of the active tasks.
   */
  private cancelActiveTasks(): Array<Promise<IndexTaskResult>> {
    const active: Array<Promise<IndexTaskResult>> = [];

    for (const slot of this.slots) {
      const taskIds: number[] = [];

      for (const task of slot.tasks) {
        task.cancelRequested = true;
        active.push(task.promise);

        if (slot.worker && task.workerTaskId !== null) {
          taskIds.push(task.workerTaskId);
        }
      }

      if (slot.worker && taskIds.length > 0) {
        slot.worker.postMessage({ type: 'cancel', taskIds });
      }
    }

    return active;
  }

  /**
   * Waits for active tasks to settle, bounded by a timeout.
   *
   * @param tasks - Task promises to await.
   * @param timeoutMs - Maximum time to wait, in milliseconds.
   * @returns `true` when every task settled, `false` on timeout.
   */
  private async waitForTasks(
    tasks: Array<Promise<IndexTaskResult>>,
    timeoutMs: number,
  ): Promise<boolean> {
    if (tasks.length === 0) return true;

    let timer: ReturnType<typeof setTimeout> | undefined;

    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    });

    const settled = Promise.allSettled(tasks).then(() => true);
    const result = await Promise.race([settled, timeout]);

    if (timer) clearTimeout(timer);

    return result;
  }

  private notifyIdle(): void {
    if (this.queue.size > 0 || this.active > 0) return;

    while (this.idleWaiters.length > 0) {
      const waiter = this.idleWaiters.shift();
      waiter?.();
    }
  }
}

function toError(error: unknown): Error {
  if (error instanceof Error) return error;

  if (error && typeof error === 'object' && 'message' in error) {
    const shaped = error as { message: unknown; code?: string };
    const converted = new Error(String(shaped.message));

    if (shaped.code) {
      (converted as NodeJS.ErrnoException).code = shaped.code;
    }

    return converted;
  }

  return new Error(String(error));
}
