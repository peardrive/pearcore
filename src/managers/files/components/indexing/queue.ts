import type {
  IndexTaskInput,
  IndexTaskResult,
  IndexingPriority,
} from '@/managers/files/components/indexing/types.js';

/** Highest priority first. */
const PRIORITY_ORDER: IndexingPriority[] = ['add', 'change', 'reconcile'];

/** A queued indexing task, deduplicated by source path. */
export interface QueuedIndexTask {
  filePath: string;
  expectedMetaHash: string | null;
  priority: IndexingPriority;
  /** Number of dispatch attempts, used for retry-after-crash. */
  attempts: number;
  /** `performance.now()` when the task was handed to a worker. */
  dispatchedAt: number | null;
  /** Pool-assigned id of this task inside the current worker batch. */
  workerTaskId: number | null;
  /** Set when the caller asked to stop work on this path. */
  cancelRequested: boolean;
  /** Progress callbacks of every caller that merged into this task. */
  progressListeners: Array<(completed: number, total: number) => void>;
  /** Whether a progress event was already emitted for this task. */
  sawProgress: boolean;
  resolve: (result: IndexTaskResult) => void;
  reject: (error: unknown) => void;
  /** Settles when the task produces a result (or fails permanently). */
  promise: Promise<IndexTaskResult>;
}

/**
 * Priority queue of pending indexing tasks, deduplicated by file path.
 */
export class IndexTaskQueue {
  private buckets: Map<IndexingPriority, Map<string, QueuedIndexTask>>;
  private capacityWaiters: Array<() => void>;
  private _size: number;
  readonly maxPending: number;

  constructor(maxPending: number) {
    this.maxPending = Math.max(1, maxPending);
    this.buckets = new Map(
      PRIORITY_ORDER.map((priority) => [priority, new Map()]),
    );
    this.capacityWaiters = [];
    this._size = 0;
  }

  /**
   * @returns Number of tasks waiting to be dispatched.
   */
  get size(): number {
    return this._size;
  }

  /**
   * Waits until the queue has room for another task.
   *
   * Returns immediately while below capacity, which is the common case; the
   * wait only applies when producers outrun the workers.
   */
  async reserve(): Promise<void> {
    if (this._size < this.maxPending) return;

    await new Promise<void>((resolve) => {
      this.capacityWaiters.push(resolve);
    });
  }

  /**
   * Adds a task, or merges it into the queued task for the same path.
   * @param input - Task request.
   * @returns The queued task whose `promise` settles with the result.
   */
  enqueue(input: IndexTaskInput): QueuedIndexTask {
    const priority = input.priority ?? 'change';
    const existing = this.find(input.filePath);

    if (existing) {
      this.upgradePriority(existing, priority);

      // the newest request carries the freshest "known" metadata hash
      if (input.expectedMetaHash !== undefined) {
        existing.expectedMetaHash = input.expectedMetaHash;
      }

      if (input.onProgress) {
        existing.progressListeners.push(input.onProgress);
      }

      return existing;
    }

    const task = this.createTask(input, priority);
    this.bucketFor(priority).set(task.filePath, task);
    this._size += 1;

    return task;
  }

  /**
   * @returns The highest-priority task, or `undefined` when the queue is empty.
   */
  shift(): QueuedIndexTask | undefined {
    for (const priority of PRIORITY_ORDER) {
      const bucket = this.bucketFor(priority);

      for (const [filePath, task] of bucket) {
        bucket.delete(filePath);
        this._size -= 1;
        this.notifyCapacity();
        return task;
      }
    }

    return undefined;
  }

  /**
   * Puts a task back into its priority bucket (used for retries).
   *
   * @param task - Task to requeue.
   */
  unshift(task: QueuedIndexTask): void {
    const bucket = this.bucketFor(task.priority);

    if (bucket.has(task.filePath)) return;

    bucket.set(task.filePath, task);
    this._size += 1;
  }

  /**
   * Rejects every queued task and clears the queue.
   * @param error - Reason passed to each task promise.
   */
  drain(error: unknown): void {
    for (const priority of PRIORITY_ORDER) {
      const bucket = this.bucketFor(priority);

      for (const task of bucket.values()) {
        task.reject(error);
      }

      bucket.clear();
    }

    this._size = 0;
    this.notifyCapacity();
  }

  /**
   * Emits a progress update to every caller merged into the task.
   *
   * @param task - Task whose listeners receive the update.
   * @param completed - Leaves hashed so far.
   * @param total - Total leaves in the file.
   */
  emitProgress(
    task: QueuedIndexTask,
    completed: number,
    total: number,
  ): void {
    for (const listener of task.progressListeners) {
      listener(completed, total);
    }
  }

  private createTask(
    input: IndexTaskInput,
    priority: IndexingPriority,
  ): QueuedIndexTask {
    let resolve!: (result: IndexTaskResult) => void;
    let reject!: (error: unknown) => void;

    const promise = new Promise<IndexTaskResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });

    // callers always await the task, but a drained queue may reject before a
    // caller attaches a handler; keep that from surfacing as unhandled.
    void promise.catch(() => {});

    return {
      filePath: input.filePath,
      expectedMetaHash: input.expectedMetaHash ?? null,
      priority,
      attempts: 0,
      dispatchedAt: null,
      workerTaskId: null,
      cancelRequested: false,
      progressListeners: input.onProgress ? [input.onProgress] : [],
      sawProgress: false,
      resolve,
      reject,
      promise,
    };
  }

  private upgradePriority(
    task: QueuedIndexTask,
    priority: IndexingPriority,
  ): void {
    const currentRank = PRIORITY_ORDER.indexOf(task.priority);
    const nextRank = PRIORITY_ORDER.indexOf(priority);

    if (nextRank >= currentRank) return;

    // moving between buckets does not change the total queue size
    this.bucketFor(task.priority).delete(task.filePath);
    task.priority = priority;
    this.bucketFor(priority).set(task.filePath, task);
  }

  private find(filePath: string): QueuedIndexTask | undefined {
    for (const priority of PRIORITY_ORDER) {
      const task = this.bucketFor(priority).get(filePath);
      if (task) return task;
    }

    return undefined;
  }

  private bucketFor(
    priority: IndexingPriority,
  ): Map<string, QueuedIndexTask> {
    const bucket = this.buckets.get(priority);

    if (!bucket) {
      throw new Error(`Unknown indexing priority: ${priority}`);
    }

    return bucket;
  }

  private notifyCapacity(): void {
    while (this.capacityWaiters.length > 0 && this._size < this.maxPending) {
      const waiter = this.capacityWaiters.shift();
      waiter?.();
    }
  }
}
