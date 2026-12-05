import { describe, expect, it, vi } from 'vitest';
import { IndexTaskQueue } from '../../../../../../src/managers/files/components/indexing/index.js';

describe('IndexTaskQueue', () => {
  it('deduplicates tasks by file path and merges progress listeners', () => {
    const queue = new IndexTaskQueue(10);
    const first = vi.fn();
    const second = vi.fn();

    const a = queue.enqueue({ filePath: '/a', onProgress: first });
    const b = queue.enqueue({ filePath: '/a', onProgress: second });

    expect(a).toBe(b);
    expect(queue.size).toBe(1);

    queue.emitProgress(a, 1, 1);

    expect(first).toHaveBeenCalledWith(1, 1);
    expect(second).toHaveBeenCalledWith(1, 1);
  });

  it('keeps the freshest expected meta hash when merging', () => {
    const queue = new IndexTaskQueue(10);

    const task = queue.enqueue({ filePath: '/a', expectedMetaHash: 'old' });
    queue.enqueue({ filePath: '/a', expectedMetaHash: 'new' });

    expect(task.expectedMetaHash).toBe('new');
  });

  it('upgrades the priority of a queued task without duplicating it', () => {
    const queue = new IndexTaskQueue(10);

    const task = queue.enqueue({
      filePath: '/a',
      priority: 'reconcile',
    });

    queue.enqueue({ filePath: '/a', priority: 'add' });

    expect(queue.size).toBe(1);
    expect(task.priority).toBe('add');
    expect(queue.shift()).toBe(task);
    expect(queue.size).toBe(0);
  });

  it('dispatches by priority: add, then change, then reconcile', () => {
    const queue = new IndexTaskQueue(10);

    queue.enqueue({ filePath: '/reconcile', priority: 'reconcile' });
    queue.enqueue({ filePath: '/change', priority: 'change' });
    queue.enqueue({ filePath: '/add', priority: 'add' });

    expect(queue.shift()?.filePath).toBe('/add');
    expect(queue.shift()?.filePath).toBe('/change');
    expect(queue.shift()?.filePath).toBe('/reconcile');
    expect(queue.shift()).toBeUndefined();
  });

  it('rejects every queued task on drain', async () => {
    const queue = new IndexTaskQueue(10);

    const task = queue.enqueue({ filePath: '/a' });
    const error = new Error('stopped');

    queue.drain(error);

    await expect(task.promise).rejects.toBe(error);
    expect(queue.size).toBe(0);
  });

  it('applies backpressure once the queue reaches capacity', async () => {
    const queue = new IndexTaskQueue(1);

    queue.enqueue({ filePath: '/a' });

    let reserved = false;
    const reservation = queue.reserve().then(() => {
      reserved = true;
    });

    await Promise.resolve();
    expect(reserved).toBe(false);

    queue.shift();
    await reservation;

    expect(reserved).toBe(true);
  });
});
