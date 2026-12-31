import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  isMainThread,
  Worker,
  type Transferable,
  type WorkerOptions,
} from 'node:worker_threads';

/** Lifecycle callbacks for one worker thread. */
export interface WorkerListeners<TMessage = unknown> {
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
 * Starts one worker thread and attaches its lifecycle callbacks.
 *
 * This function keeps no state between calls. The caller owns the returned
 * thread: it decides when to post messages and when to terminate it.
 *
 * Failure handling:
 * - `onError` runs when the thread emits `error`; the following `exit` is then
 *   skipped so a failed worker is not reported twice.
 * - `onSpawnError` runs if `new Worker()` throws.
 *
 * @param script - Resolved worker script URL, or `null` to skip spawning.
 * @param listeners - Callbacks for `message`, `error`, `exit`, and spawn failure.
 * @param options - Native `Worker` options such as `workerData` or `env`.
 * @returns The started thread, or `null` if no script was given or spawning failed.
 *
 * @example
 * const script = resolveWorkerScript(new URL('./worker.js', import.meta.url));
 * const worker = startWorker(script, {
 *   onMessage: (message) => console.log(message),
 *   onError: (error) => console.error(error),
 * });
 * postWorkerMessage(worker, { type: 'ping' });
 * await terminateWorker(worker);
 *
 */
export function startWorker<TMessage = unknown>(
  script: URL | null,
  listeners: WorkerListeners<TMessage> = {},
  options: WorkerOptions = {},
): Worker | null {
  if (!script) return null;

  let failed = false;

  try {
    const worker = new Worker(script, options);

    worker.on('message', (message: TMessage) => {
      listeners.onMessage?.(message);
    });

    worker.on('error', (error) => {
      failed = true;
      listeners.onError?.(error);
    });

    worker.on('exit', (code) => {
      if (failed) return;

      listeners.onExit?.(code);
    });

    return worker;
  } catch (error) {
    // the caller decides whether to retry or fall back in-process
    listeners.onSpawnError?.(error);
    return null;
  }
}

/**
 * Posts a message to a worker thread.
 *
 * @param worker - Worker thread, or `null`.
 * @param message - Message to post.
 * @param transfer - Optional transferable objects.
 * @returns `true` when posted, `false` when the worker is not running.
 */
export function postWorkerMessage(
  worker: Worker | null,
  message: unknown,
  transfer?: readonly Transferable[],
): boolean {
  if (!worker) return false;

  try {
    worker.postMessage(message, transfer);
    return true;
  } catch {
    // the worker may have exited between the caller's check and this call
    return false;
  }
}

/**
 * Terminates a worker thread.
 *
 * Safe to call when the worker is already gone.
 *
 * @param worker - Worker thread, or `null`.
 */
export async function terminateWorker(worker: Worker | null): Promise<void> {
  if (!worker) return;

  try {
    await worker.terminate();
  } catch {
    // the worker may already be gone
  }
}

/**
 * Whether the current thread is a worker thread.
 *
 * Worker entry points use this to avoid running their message loop when the
 * module is imported by the main thread (for example in tests).
 *
 * @returns `true` inside a worker thread, otherwise `false`.
 */
export function isWorkerThread(): boolean {
  return !isMainThread;
}
