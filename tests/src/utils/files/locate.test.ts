import path from 'path';
import fs from 'fs/promises';
import { describe, it, afterEach, beforeEach, expect } from 'vitest';
import { cleanup, makeTempDir } from '../../../helpers/general.js';
import { generateMerkleTree } from '@/utils/merkletree.js';
import { createFileStream, getFileSize } from '@/utils/system.js';
import {
  getFileMetaHashFromSource,
  locateFile,
  proveFile,
} from '@/utils/files';

describe('locateFile / proveFile', () => {
  let root: string;
  let filePath: string;
  let record: { fileSourcePath: string; metaHash: string; rootHash: string };

  /** Reads the root hash of a file as the registry would. */
  async function rootHashOf(source: string): Promise<string> {
    const size = await getFileSize(source);
    const { rootHash } = await generateMerkleTree({
      stream: createFileStream(source),
      size,
    });
    return rootHash;
  }

  beforeEach(async () => {
    root = await makeTempDir();
    filePath = path.join(root, 'a.bin');
    await fs.writeFile(filePath, 'a'.repeat(5000));
    record = {
      fileSourcePath: filePath,
      metaHash: await getFileMetaHashFromSource(filePath),
      rootHash: await rootHashOf(filePath),
    };
  });

  afterEach(async () => {
    await cleanup(root);
  });

  it('should find a file that is as the record says', async () => {
    expect(await locateFile(record)).toEqual({ state: 'here', path: filePath });
    expect(await proveFile(record)).toEqual({ state: 'here', path: filePath });
  });

  it('should say when the file has another size', async () => {
    await fs.writeFile(filePath, 'a'.repeat(5001));

    expect(await locateFile(record)).toEqual({
      state: 'changed',
      path: filePath,
    });
    expect(await proveFile(record)).toEqual({
      state: 'changed',
      path: filePath,
    });
  });

  it('should say when the file has another time, and prove that its bytes are the same', async () => {
    const later = new Date(Date.now() + 60_000);
    await fs.utimes(filePath, later, later);

    // one look cannot tell a touched file from a rewritten one ...
    expect((await locateFile(record)).state).toBe('changed');
    // ... the hash can
    expect(await proveFile(record)).toEqual({ state: 'here', path: filePath });
  });

  it('should prove that other bytes of the same size and time are not the file', async () => {
    const { atime, mtime } = await fs.stat(filePath);
    await fs.writeFile(filePath, 'b'.repeat(5000));
    await fs.utimes(filePath, atime, mtime);

    // one look sees nothing ...
    expect((await locateFile(record)).state).toBe('here');
    // ... the hash does
    expect((await proveFile(record)).state).toBe('changed');
  });

  it('should say when the file is gone', async () => {
    await fs.rm(filePath);

    expect(await locateFile(record)).toEqual({ state: 'gone', path: filePath });
    expect(await proveFile(record)).toEqual({ state: 'gone', path: filePath });
  });

  it('should say gone when a folder stands where the file was', async () => {
    await fs.rm(filePath);
    await fs.mkdir(filePath);

    expect((await locateFile(record)).state).toBe('gone');
  });

  it('should say gone when a file stands where a folder of the path was', async () => {
    const inside = { ...record, fileSourcePath: path.join(filePath, 'b.bin') };

    expect((await locateFile(inside)).state).toBe('gone');
  });

  it('should say unavailable for a record whose folder is not named in this run', async () => {
    const kept = { ...record, fileSourcePath: '@data/rooms/x/a.bin' };

    expect(await locateFile(kept)).toEqual({ state: 'unavailable', path: null });
    expect(await proveFile(kept)).toEqual({ state: 'unavailable', path: null });
  });
});
