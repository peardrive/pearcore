import type { FileHandle } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CHUNK_SIZE } from '@/constants/global.js';
import { SequentialWriter } from '@/managers/files/components/transfer/writer.js';
import type { Database } from '@/types/database.js';

interface RecordedWrite {
  buffer: Uint8Array;
  position: number;
}

interface RecordedUpdate {
  values: Record<string, unknown>;
}

function createMockDb() {
  const updates: RecordedUpdate[] = [];
  let failNextUpdates = false;

  const db = {
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          if (failNextUpdates) {
            failNextUpdates = false;
            throw new Error('simulated database failure');
          }
          updates.push({ values });
        },
      }),
    }),
  };

  return {
    db: db as unknown as Database,
    updates,
    failNextUpdates() {
      failNextUpdates = true;
    },
  };
}

function createMockFileHandler() {
  const writes: RecordedWrite[] = [];

  const fileHandler = {
    async write(
      buffer: Uint8Array,
      _offset: number,
      _length: number,
      position: number,
    ) {
      writes.push({ buffer, position });
      return { bytesWritten: buffer.length, buffer };
    },
    async stat() {
      return { size: 0, mtime: new Date(0) };
    },
  };

  return {
    fileHandler: fileHandler as unknown as FileHandle,
    writes,
  };
}

function createWriter(params: {
  db: Database;
  fileHandler: FileHandle;
  leafCount?: number;
  nextExpectedLeaf?: number;
}) {
  return new SequentialWriter({
    db: params.db,
    registryId: 1,
    fileHandler: params.fileHandler,
    leafCount: params.leafCount ?? 4,
    nextExpectedLeaf: params.nextExpectedLeaf ?? 0,
  });
}

function chunk(label: string) {
  return Buffer.from(label);
}

describe('SequentialWriter', () => {
  it('writes all contiguous staged leaves in one batch and updates records once', async () => {
    const { db, updates } = createMockDb();
    const { fileHandler, writes } = createMockFileHandler();
    const writer = createWriter({ db, fileHandler });
    const chunks = [chunk('leaf-0'), chunk('leaf-1'), chunk('leaf-2')];

    expect(writer.stage(0, chunks[0])).toBe(true);
    expect(writer.stage(1, chunks[1])).toBe(true);
    expect(writer.stage(2, chunks[2])).toBe(true);

    await expect(writer.flush()).resolves.toEqual({ status: 'progress' });

    expect(writes.map((write) => write.position)).toEqual([
      0,
      DEFAULT_CHUNK_SIZE,
      DEFAULT_CHUNK_SIZE * 2,
    ]);
    expect(writes.map((write) => write.buffer)).toEqual(chunks);
    expect(writer.getNextExpectedLeaf()).toBe(3);

    expect(updates).toHaveLength(2);
    const downloadUpdate = updates.find(
      (update) => 'lastPushedLeaf' in update.values,
    );
    expect(downloadUpdate?.values.lastPushedLeaf).toBe(2);
  });

  it('only writes the contiguous run starting at the next expected leaf', async () => {
    const { db, updates } = createMockDb();
    const { fileHandler, writes } = createMockFileHandler();
    const writer = createWriter({ db, fileHandler });

    writer.stage(0, chunk('leaf-0'));
    writer.stage(1, chunk('leaf-1'));
    writer.stage(3, chunk('leaf-3'));

    await expect(writer.flush()).resolves.toEqual({ status: 'progress' });
    expect(writer.getNextExpectedLeaf()).toBe(2);
    expect(writes.map((write) => write.position)).toEqual([
      0,
      DEFAULT_CHUNK_SIZE,
    ]);
    expect(updates).toHaveLength(2);
    expect(
      updates.find((update) => 'lastPushedLeaf' in update.values)?.values
        .lastPushedLeaf,
    ).toBe(1);

    writes.length = 0;
    updates.length = 0;

    writer.stage(2, chunk('leaf-2'));
    await expect(writer.flush()).resolves.toEqual({ status: 'complete' });
    expect(writer.getNextExpectedLeaf()).toBe(4);
    expect(writes.map((write) => write.position)).toEqual([
      DEFAULT_CHUNK_SIZE * 2,
      DEFAULT_CHUNK_SIZE * 3,
    ]);
    expect(
      updates.find((update) => 'lastPushedLeaf' in update.values)?.values
        .lastPushedLeaf,
    ).toBe(3);
  });

  it('returns idle when the next expected leaf is not staged', async () => {
    const { db, updates } = createMockDb();
    const { fileHandler, writes } = createMockFileHandler();
    const writer = createWriter({ db, fileHandler });

    writer.stage(1, chunk('leaf-1'));

    await expect(writer.flush()).resolves.toEqual({ status: 'idle' });
    expect(writer.getNextExpectedLeaf()).toBe(0);
    expect(writes).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  it('returns complete when the final leaf is already written', async () => {
    const { db } = createMockDb();
    const { fileHandler, writes } = createMockFileHandler();
    const writer = createWriter({
      db,
      fileHandler,
      leafCount: 1,
      nextExpectedLeaf: 1,
    });

    await expect(writer.flush()).resolves.toEqual({ status: 'complete' });
    expect(writes).toHaveLength(0);
  });

  it('keeps staged leaves if the batch write fails', async () => {
    const { db, updates, failNextUpdates } = createMockDb();
    const { fileHandler, writes } = createMockFileHandler();
    const writer = createWriter({ db, fileHandler });

    writer.stage(0, chunk('leaf-0'));
    writer.stage(1, chunk('leaf-1'));
    failNextUpdates();

    await expect(writer.flush()).rejects.toThrow('simulated database failure');
    expect(writer.getNextExpectedLeaf()).toBe(0);
    expect(updates).toHaveLength(0);

    // The leaves remain staged, so a retry writes them without restaging.
    writes.length = 0;
    await expect(writer.flush()).resolves.toEqual({ status: 'progress' });
    expect(writer.getNextExpectedLeaf()).toBe(2);
    expect(writes).toHaveLength(2);
    expect(updates).toHaveLength(2);
  });
});
