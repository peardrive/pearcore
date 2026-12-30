import { performance } from 'node:perf_hooks';
import { parentPort } from 'node:worker_threads';
import { isWorkerThread } from '@/utils/worker.js';
import { indexLocalFile } from '@/utils/files/indexing.js';
import type {
  WorkerBatchItem,
  WorkerRequest,
  WorkerResponse,
} from '@/managers/files/components/indexing/types.js';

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

if (isWorkerThread()) {
  startIndexingWorker();
}
