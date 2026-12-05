import path from 'path';
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import {
  cleanup,
  generateRandomFile,
  makeTempDir,
} from '../../../../helpers/general.utils.js';
import { FilePipelineManager } from '../../../../../src/managers/files/components/pipelines.js';

describe('FilePipelineManager', () => {
  let rootDirectory: any;
  let testFilePath: any;
  let manager: any;

  beforeEach(async () => {
    rootDirectory = await makeTempDir();
    testFilePath = path.join(rootDirectory, 'testfile');

    await generateRandomFile(testFilePath, 2); // 2MB
    manager = new FilePipelineManager();
  });

  afterEach(async () => {
    await manager.stop();
    await cleanup(rootDirectory);
  });

  it('should open a file and return a handler', async () => {
    const key = 'x01';
    const handler = await manager.acquire(testFilePath, key);

    expect(handler).toBeDefined();
    expect(typeof handler.stat).toBe('function');

    const stats = await handler.stat();
    expect(stats.size).toBeGreaterThan(0);

    const entry = manager.pipelines.get(testFilePath);
    expect(entry.read.refs).toBe(1);
    expect(manager.leases.get(key)).toEqual({
      filePath: testFilePath,
      mode: 'read',
    });
  });

  it('should reuse the same handler for concurrent gets', async () => {
    const key1 = '0x1';
    const key2 = '0x2';

    const [handler1, handler2] = await Promise.all([
      manager.acquire(testFilePath, key1),
      manager.acquire(testFilePath, key2),
    ]);

    expect(handler1).toBe(handler2);

    const entry = manager.pipelines.get(testFilePath);
    expect(entry.read.refs).toBe(2);
    expect(manager.leases.get(key1)).toEqual({
      filePath: testFilePath,
      mode: 'read',
    });
    expect(manager.leases.get(key2)).toEqual({
      filePath: testFilePath,
      mode: 'read',
    });
  });

  it('should throw if a key is reused for a different file', async () => {
    const key = 'sharedKey';
    const file1 = testFilePath;
    const file2 = path.join(rootDirectory, 'another');
    await generateRandomFile(file2, 1);

    await manager.acquire(file1, key);
    await expect(manager.acquire(file2, key)).rejects.toThrow(
      /already holds a file pipeline/,
    );
  });

  it('should drop a reference and close the handle when refCount reaches zero', async () => {
    const key = 'lastKey0x1';
    const handler = await manager.acquire(testFilePath, key);
    expect(handler).toBeDefined();

    let entry = manager.pipelines.get(testFilePath);
    expect(entry.read.refs).toBe(1);

    // drop the task assigned to the key
    await manager.release(key);

    expect(manager.pipelines.has(testFilePath)).toBe(false);
    expect(manager.leases.has(key)).toBe(false);
  });

  it('should keep separate read and write lanes for the same file', async () => {
    const readOwner = 'read-owner';
    const writeOwner = 'write-owner';

    const readHandler = await manager.acquire(testFilePath, readOwner);
    const writeHandler = await manager.acquire(testFilePath, writeOwner, {
      mode: 'write',
    });

    expect(readHandler).not.toBe(writeHandler);

    const entry = manager.pipelines.get(testFilePath);
    expect(entry.read.refs).toBe(1);
    expect(entry.write.refs).toBe(1);

    await manager.release(readOwner);
    expect(manager.pipelines.has(testFilePath)).toBe(true);

    await manager.release(writeOwner);
    expect(manager.pipelines.has(testFilePath)).toBe(false);
  });

  it('should retry opening a file after a failed acquisition', async () => {
    const missingPath = path.join(rootDirectory, 'missing-file');

    await expect(manager.acquire(missingPath, 'missing-owner')).rejects.toThrow();
    expect(manager.has(missingPath)).toBe(false);
    expect(manager.leases.has('missing-owner')).toBe(false);

    await generateRandomFile(missingPath, 1);

    const handler = await manager.acquire(missingPath, 'retry-owner');
    expect(handler).toBeDefined();

    await manager.release('retry-owner');
    expect(manager.has(missingPath)).toBe(false);
  });

  it('should invalidate every pipeline and lease for a file', async () => {
    await manager.acquire(testFilePath, 'read-owner');
    await manager.acquire(testFilePath, 'write-owner', { mode: 'write' });

    await manager.invalidate(testFilePath);

    expect(manager.has(testFilePath)).toBe(false);
    expect(manager.leases.size).toBe(0);
  });
});
