import path from 'node:path';
import fs from 'node:fs/promises';
import { writeFileSync, truncateSync } from 'node:fs';
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { cleanup, makeTempDir } from '../../../helpers/general.utils.js';
import { indexLocalFile } from '../../../../src/utils/files/indexing.js';
import { generateMerkleTree } from '../../../../src/utils/merkletree.utils.js';
import { getFileMetaHashFromStat } from '../../../../src/utils/files/metadata.js';
import {
  createFileStream,
  getFileSize,
} from '../../../../src/utils/system.utils.js';

async function referenceRootHash(
  filePath: string,
  chunkSize?: number,
): Promise<string> {
  const size = await getFileSize(filePath);
  const stream = createFileStream(filePath);
  const tree = await generateMerkleTree({ stream, size, chunkSize });

  return tree.rootHash;
}

describe('indexLocalFile', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await makeTempDir();
  });

  afterEach(async () => {
    await cleanup(directory);
  });

  it('produces the same root hash as the streaming implementation', async () => {
    const cases = [0, 1, 1024, 256 * 1024, 256 * 1024 + 1, 700 * 1024];

    for (const size of cases) {
      const filePath = path.join(directory, `file-${size}.bin`);
      await fs.writeFile(filePath, Buffer.alloc(size, size % 251));

      const result = await indexLocalFile({ filePath });

      expect(result.status).toBe('indexed');

      if (result.status !== 'indexed') return;

      expect(result.tree.rootHash).toBe(await referenceRootHash(filePath));
      expect(result.size).toBe(size);
    }
  });

  it('reports unchanged without reading content when the meta hash matches', async () => {
    const filePath = path.join(directory, 'unchanged.bin');
    await fs.writeFile(filePath, Buffer.alloc(4096, 7));

    const stat = await fs.stat(filePath);
    const metaHash = getFileMetaHashFromStat(stat);

    const result = await indexLocalFile({
      filePath,
      expectedMetaHash: metaHash,
    });

    expect(result).toEqual({
      status: 'unchanged',
      metaHash,
      size: stat.size,
    });
  });

  it('reports missing for a file that does not exist', async () => {
    const result = await indexLocalFile({
      filePath: path.join(directory, 'nope.bin'),
    });

    expect(result.status).toBe('missing');
  });

  it('reports missing for a directory', async () => {
    const result = await indexLocalFile({ filePath: directory });

    expect(result.status).toBe('missing');
  });

  it('reports progress for multi-leaf files and not for single-leaf files', async () => {
    const small = path.join(directory, 'small.bin');
    await fs.writeFile(small, Buffer.alloc(2048, 1));

    const smallProgress: number[] = [];
    await indexLocalFile({
      filePath: small,
      onProgress: (completed) => smallProgress.push(completed),
    });

    expect(smallProgress).toHaveLength(0);

    const large = path.join(directory, 'large.bin');
    await fs.writeFile(large, Buffer.alloc(700 * 1024, 2));

    const largeProgress: number[] = [];
    await indexLocalFile({
      filePath: large,
      progressEveryLeaves: 1,
      onProgress: (completed) => largeProgress.push(completed),
    });

    expect(largeProgress).toEqual([1, 2, 3]);
  });

  describe('block reads', () => {
    it('produces the same tree when a file spans several blocks', async () => {
      const chunkSize = 1024;
      const blockSize = 4096; // four leaves per block
      const size = 10 * 1024 + 100; // 11 leaves, so three blocks

      const filePath = path.join(directory, 'multi-block.bin');
      await fs.writeFile(filePath, Buffer.alloc(size, 5));

      const result = await indexLocalFile({ filePath, chunkSize, blockSize });

      expect(result.status).toBe('indexed');

      if (result.status !== 'indexed') return;

      expect(result.leafCount).toBe(11);
      expect(result.tree.rootHash).toBe(
        await referenceRootHash(filePath, chunkSize),
      );
    });

    it('rounds an unaligned block size down to whole leaves', async () => {
      const chunkSize = 1024;
      const blockSize = 3000; // rounds down to two leaves per block
      const size = 5 * 1024 + 7; // 6 leaves

      const filePath = path.join(directory, 'unaligned.bin');
      await fs.writeFile(filePath, Buffer.alloc(size, 6));

      const result = await indexLocalFile({ filePath, chunkSize, blockSize });

      expect(result.status).toBe('indexed');

      if (result.status !== 'indexed') return;

      expect(result.tree.rootHash).toBe(
        await referenceRootHash(filePath, chunkSize),
      );
    });

    it('does not allocate a block larger than the file', async () => {
      const filePath = path.join(directory, 'tiny.bin');
      await fs.writeFile(filePath, Buffer.alloc(64, 3));

      const original = Buffer.allocUnsafe;
      const sizes: number[] = [];

      Buffer.allocUnsafe = ((size: number) => {
        sizes.push(size);
        return original(size);
      }) as typeof Buffer.allocUnsafe;

      try {
        const result = await indexLocalFile({
          filePath,
          chunkSize: 1024,
          blockSize: 32 * 1024 * 1024,
        });

        expect(result.status).toBe('indexed');
      } finally {
        Buffer.allocUnsafe = original;
      }

      expect(Math.max(...sizes)).toBeLessThan(1024 * 1024);
      expect(sizes).toContain(64);
      expect(sizes).not.toContain(32 * 1024 * 1024);
    });
  });

  describe('cancellation', () => {
    it('reports cancelled when shouldAbort turns true mid-read', async () => {
      const filePath = path.join(directory, 'cancel.bin');
      await fs.writeFile(filePath, Buffer.alloc(8 * 1024, 4));

      let checks = 0;

      const result = await indexLocalFile({
        filePath,
        chunkSize: 1024,
        shouldAbort: () => {
          checks += 1;
          return checks > 2;
        },
      });

      expect(result).toEqual({ status: 'cancelled' });
      expect(checks).toBeGreaterThan(2);
    });

    it('never reports cancelled when the caller does not abort', async () => {
      const filePath = path.join(directory, 'no-cancel.bin');
      await fs.writeFile(filePath, Buffer.alloc(4096, 8));

      const result = await indexLocalFile({
        filePath,
        chunkSize: 1024,
        shouldAbort: () => false,
      });

      expect(result.status).toBe('indexed');
    });
  });

  describe('consistency checks', () => {
    it('reports retry when the file changes before the final check', async () => {
      const chunkSize = 1024;
      const size = 8 * 1024;

      const filePath = path.join(directory, 'torn.bin');
      await fs.writeFile(filePath, Buffer.alloc(size, 1));

      let rewritten = false;

      const result = await indexLocalFile({
        filePath,
        chunkSize,
        // isolate the final check from the per-block check
        verifyBlocks: false,
        onProgress: () => {
          if (rewritten) return;

          rewritten = true;
          writeFileSync(filePath, Buffer.alloc(size * 2, 2));
        },
      });

      expect(result).toEqual({
        status: 'retry',
        reason: 'file changed while indexing',
      });
    });

    it('reports retry on a short read instead of leaving holes', async () => {
      const chunkSize = 1024;
      const size = 8 * 1024;

      const filePath = path.join(directory, 'short.bin');
      await fs.writeFile(filePath, Buffer.alloc(size, 3));

      let truncated = false;

      const result = await indexLocalFile({
        filePath,
        chunkSize,
        blockSize: 2 * chunkSize,
        verifyBlocks: false,
        onProgress: (completed) => {
          if (truncated || completed < 2) return;

          truncated = true;
          truncateSync(filePath, 4096);
        },
      });

      expect(result.status).toBe('retry');
    });
  });
});
