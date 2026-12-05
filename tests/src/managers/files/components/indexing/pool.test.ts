import path from 'node:path';
import fs from 'node:fs/promises';
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { cleanup, makeTempDir } from '../../../../../helpers/general.utils.js';
import { IndexingService } from '../../../../../../src/managers/files/components/indexing/index.js';

describe('IndexingService', () => {
  let directory: string;
  let service: IndexingService | null = null;

  beforeEach(async () => {
    directory = await makeTempDir();
  });

  afterEach(async () => {
    await service?.stop();
    service = null;
    await cleanup(directory);
  });

  it('indexes queued files and resolves every caller', async () => {
    const filePath = path.join(directory, 'a.bin');
    await fs.writeFile(filePath, Buffer.alloc(2048, 1));

    service = new IndexingService({ workers: 2 });

    const [first, second] = await Promise.all([
      service.run({ filePath }),
      service.run({ filePath }),
    ]);

    expect(first.status).toBe('indexed');
    expect(second).toEqual(first);
    expect(service.pending).toBe(0);
    expect(service.active).toBe(0);
  });

  it('reports progress for every task, including single-leaf files', async () => {
    const filePath = path.join(directory, 'small.bin');
    await fs.writeFile(filePath, Buffer.alloc(1024, 1));

    service = new IndexingService({ workers: 2 });

    const snapshots: Array<[number, number]> = [];

    await service.run({
      filePath,
      onProgress: (completed, total) => snapshots.push([completed, total]),
    });

    expect(snapshots).toEqual([[1, 1]]);
  });

  it('runs tasks in process when worker threads are disabled', async () => {
    const filePath = path.join(directory, 'b.bin');
    await fs.writeFile(filePath, Buffer.alloc(4096, 2));

    service = new IndexingService({ workers: 0 });

    const result = await service.run({ filePath });

    expect(result.status).toBe('indexed');
    expect((service as any).slots.every((slot: any) => !slot.worker)).toBe(true);
  });

  it('reports task timings through the observability hooks', async () => {
    const filePath = path.join(directory, 'c.bin');
    await fs.writeFile(filePath, Buffer.alloc(1024, 3));

    const starts: string[] = [];
    const ends: Array<[string, number]> = [];

    service = new IndexingService({
      workers: 2,
      onTaskStart: (file) => starts.push(file),
      onTaskEnd: (file, duration) => ends.push([file, duration]),
    });

    await service.run({ filePath });
    await service.whenIdle();

    expect(starts).toEqual([filePath]);
    expect(ends).toHaveLength(1);
    expect(ends[0][0]).toBe(filePath);
    expect(ends[0][1]).toBeGreaterThanOrEqual(0);
  });

  it('rejects queued tasks when stopped', async () => {
    service = new IndexingService({ workers: 2 });

    const filePath = path.join(directory, 'd.bin');
    await fs.writeFile(filePath, Buffer.alloc(1024, 4));

    const running = service.run({ filePath });

    await service.stop();

    await expect(running).rejects.toThrow(/stopped/);
    await expect(service.run({ filePath })).rejects.toThrow(/stopped/);
  });

  it('resolves missing files instead of failing the pool', async () => {
    service = new IndexingService({ workers: 2 });

    const result = await service.run({
      filePath: path.join(directory, 'does-not-exist.bin'),
    });

    expect(result.status).toBe('missing');
    expect(service.pending).toBe(0);
  });

  describe('cancellation', () => {
    it('cancels an in-flight task and reports it as cancelled', async () => {
      const filePath = path.join(directory, 'cancel-worker.bin');
      await fs.writeFile(filePath, Buffer.alloc(8 * 1024 * 1024, 7));

      service = new IndexingService({
        workers: 2,
        chunkSize: 1024,
        onTaskStart: (file) => {
          if (file === filePath) service!.cancel(file);
        },
      });

      const result = await service.run({ filePath });

      expect(result).toEqual({ status: 'cancelled' });
      expect(service.pending).toBe(0);
      expect(service.active).toBe(0);
    });

    it('cancels an in-process task', async () => {
      const filePath = path.join(directory, 'cancel-inline.bin');
      await fs.writeFile(filePath, Buffer.alloc(1024 * 1024, 9));

      service = new IndexingService({
        workers: 0,
        chunkSize: 1024,
        onTaskStart: (file) => {
          if (file === filePath) service!.cancel(file);
        },
      });

      const result = await service.run({ filePath });

      expect(result).toEqual({ status: 'cancelled' });
    });

    it('ignores paths that are not running', () => {
      service = new IndexingService({ workers: 0 });

      expect(service.cancel(path.join(directory, 'idle.bin'))).toBe(false);
    });

    it('still indexes a path after a cancelled pass is re-queued', async () => {
      const filePath = path.join(directory, 'requeue.bin');
      await fs.writeFile(filePath, Buffer.alloc(1024 * 1024, 2));

      let cancels = 0;

      service = new IndexingService({
        workers: 0,
        chunkSize: 1024,
        onTaskStart: (file) => {
          if (file === filePath && cancels === 0) {
            cancels += 1;
            service!.cancel(file);
          }
        },
      });

      const cancelled = await service.run({ filePath });
      expect(cancelled).toEqual({ status: 'cancelled' });

      const indexed = await service.run({ filePath });
      expect(indexed.status).toBe('indexed');
    });
  });
});
