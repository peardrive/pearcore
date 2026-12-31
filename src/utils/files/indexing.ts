import fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  DEFAULT_CHUNK_SIZE,
  INDEX_BLOCK_SIZE,
} from '@/constants/global.js';
import { getFileMetaHashFromStat } from '@/utils/files/metadata.js';
import { hash } from '@/utils/crypto';
import {
  buildMerkleTreeFromLeafHashes,
  getLeafCount,
} from '@/utils/merkletree.js';
import type { MerkleTree } from '@/utils/merkletree.js';
import type { StatusResult } from '@/types/common.js';

/** Result of indexing one local file. */
export type IndexTaskResult =
  | StatusResult<'missing'>
  | (StatusResult<'unchanged'> & { metaHash: string; size: number })
  | (StatusResult<'indexed'> & {
      metaHash: string;
      size: number;
      leafCount: number;
      tree: MerkleTree;
    })
  /** A watcher event arrived for the file while it was being read. */
  | StatusResult<'cancelled'>
  | Required<StatusResult<'retry', string>>;

/** Options accepted by {@link indexLocalFile}. */
export interface IndexLocalFileParams {
  /** Absolute path of the local file. */
  filePath: string;
  /**
   * Metadata hash currently stored for the file. When it matches, the file is
   * reported as unchanged and no content is read.
   */
  expectedMetaHash?: string | null;
  /** Merkle leaf size in bytes. */
  chunkSize?: number;
  /**
   * Target read block size in bytes. Rounded down to a whole number of leaves
   * and clamped to the file size.
   */
  blockSize?: number;
  /** Emit a progress update every N leaves. */
  progressEveryLeaves?: number;
  /** Re-check the file metadata after every block. */
  verifyBlocks?: boolean;
  /** Leaves hashed between abort checks. Lower means faster cancellation. */
  abortCheckEveryLeaves?: number;
  /** Called with `(completedLeaves, totalLeaves)` while hashing. */
  onProgress?: (completed: number, total: number) => void;
  /**
   * Polled while hashing. Returning `true` stops the read and reports
   * `cancelled` so the caller can re-queue the file.
   */
  shouldAbort?: () => boolean;
}

function isMissingError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR';
}

/**
 * Hashes one local file into Merkle leaf hashes and builds its tree.
 *
 * This is the single implementation shared by the worker threads and the
 * in-process fallback. The file is read in leaf-aligned blocks, split into
 * leaf-sized views without copying, and checked for changes before the result
 * is accepted.
 *
 * Cancellation is cooperative: `shouldAbort` is polled before each block and
 * every `abortCheckEveryLeaves` leaves. Hashing is synchronous, so the loop
 * yields to the event loop before polling to let a queued cancel message run.
 *
 * @param params - File path, expected metadata hash and tuning.
 * @returns `missing`, `unchanged`, `indexed`, `cancelled` or `retry`.
 */
export async function indexLocalFile(
  params: IndexLocalFileParams,
): Promise<IndexTaskResult> {
  const {
    filePath,
    expectedMetaHash,
    chunkSize = DEFAULT_CHUNK_SIZE,
    blockSize: blockSizeTarget = INDEX_BLOCK_SIZE,
    progressEveryLeaves = 1,
    verifyBlocks = true,
    abortCheckEveryLeaves = 1,
    onProgress,
    shouldAbort,
  } = params;

  // Cheap probe first: startup mostly sees unchanged files.
  let probe: Awaited<ReturnType<typeof fs.stat>>;

  try {
    probe = await fs.stat(filePath);
  } catch (error) {
    if (isMissingError(error)) return { status: 'missing' };
    throw error;
  }

  if (!probe.isFile()) return { status: 'missing' };

  const probeMetaHash = getFileMetaHashFromStat(probe);

  if (expectedMetaHash && probeMetaHash === expectedMetaHash) {
    return { status: 'unchanged', metaHash: probeMetaHash, size: probe.size };
  }

  let handler: FileHandle;

  try {
    handler = await fs.open(filePath, 'r');
  } catch (error) {
    if (isMissingError(error)) return { status: 'missing' };
    throw error;
  }

  try {
    const before = await handler.stat();
    const metaHash = getFileMetaHashFromStat(before);
    const size = before.size;
    const leafCount = getLeafCount(size, chunkSize);

    // Blocks must start on a leaf boundary, otherwise a leaf straddles two
    // reads. Round the target down to whole leaves, then clamp to the file so
    // small files allocate only their own size.
    const leavesPerBlock = Math.max(1, Math.floor(blockSizeTarget / chunkSize));
    const blockSize = Math.min(size, leavesPerBlock * chunkSize);
    const buffer = Buffer.allocUnsafe(blockSize);
    const leafHashes = new Array<Uint8Array>(leafCount);

    const report = (completed: number) => {
      // single-leaf files get a synthetic completion event from the pool, so
      // a worker message per tiny file is avoided.
      if (!onProgress || leafCount <= 1) return;

      if (completed % progressEveryLeaves === 0 || completed === leafCount) {
        onProgress(completed, leafCount);
      }
    };

    for (let leaf = 0; leaf < leafCount; leaf += leavesPerBlock) {
      if (shouldAbort?.()) return { status: 'cancelled' };

      const blockStart = leaf * chunkSize;
      const blockBytes = Math.min(blockSize, size - blockStart);
      const { bytesRead } = await handler.read(
        buffer,
        0,
        blockBytes,
        blockStart,
      );

      if (bytesRead !== blockBytes) {
        // The file shrank while it was being read. Continuing would leave
        // holes in `leafHashes` and produce a tree that never matches a file.
        return { status: 'retry', reason: 'short read' };
      }

      // `size === 0` yields a single empty leaf, so the block still contributes.
      const leavesInBlock = Math.max(1, Math.ceil(blockBytes / chunkSize));

      for (let index = 0; index < leavesInBlock; index++) {
        const start = index * chunkSize;
        const end = Math.min(start + chunkSize, blockBytes);

        leafHashes[leaf + index] = hash(buffer.subarray(start, end));
        report(leaf + index + 1);

        if ((index + 1) % abortCheckEveryLeaves === 0) {
          await yieldToEventLoop();

          if (shouldAbort?.()) return { status: 'cancelled' };
        }
      }

      if (verifyBlocks) {
        // Cheap defence against watcher events the OS coalesced or dropped.
        const afterBlock = await handler.stat();

        if (getFileMetaHashFromStat(afterBlock) !== metaHash) {
          return { status: 'retry', reason: 'file changed while indexing' };
        }
      }
    }

    // Final consistency check: the file may have been rewritten while it was
    // being read, and indexing a torn snapshot would publish a root hash that
    // no longer matches the file.
    const after = await handler.stat();

    if (getFileMetaHashFromStat(after) !== metaHash) {
      return { status: 'retry', reason: 'file changed while indexing' };
    }

    return {
      status: 'indexed',
      metaHash,
      size,
      leafCount,
      tree: buildMerkleTreeFromLeafHashes(leafHashes),
    };
  } finally {
    await handler.close();
  }
}
