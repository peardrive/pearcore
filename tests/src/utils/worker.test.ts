import { describe, expect, it, vi } from 'vitest';
import {
  isWorkerThread,
  postWorkerMessage,
  resolveWorkerScript,
  startWorker,
  terminateWorker,
} from '@/utils/worker.js';

describe('worker utilities', () => {
  it('resolves an existing script', () => {
    const script = new URL('./worker.test.ts', import.meta.url);

    expect(resolveWorkerScript(script)).toBe(script);
  });

  it('returns null for a missing script', () => {
    expect(
      resolveWorkerScript(new URL('./missing-worker.js', import.meta.url)),
    ).toBeNull();
  });

  it('reports the main thread', () => {
    expect(isWorkerThread()).toBe(false);
  });

  it('handles a missing worker safely', async () => {
    expect(startWorker(null)).toBeNull();
    expect(postWorkerMessage(null, { type: 'ping' })).toBe(false);
    await expect(terminateWorker(null)).resolves.toBeUndefined();
  });

  it('starts a thread, posts a message and terminates it', async () => {
    const script = new URL('../../fixtures/echo-worker.mjs', import.meta.url);
    const messages: unknown[] = [];
    let exited = false;

    const worker = startWorker(script, {
      onMessage: (message) => messages.push(message),
      onExit: () => {
        exited = true;
      },
    });

    expect(worker).not.toBeNull();
    expect(postWorkerMessage(worker, { hello: 'world' })).toBe(true);

    await vi.waitFor(() => {
      expect(messages).toEqual([{ type: 'echo', value: { hello: 'world' } }]);
    });

    await terminateWorker(worker);

    await vi.waitFor(() => {
      expect(exited).toBe(true);
    });
  });
});
