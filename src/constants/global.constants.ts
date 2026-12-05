import os from 'os';
import path from 'path';

/**
 * Default chunk size for Merkle Tree (file indexing).
 */
export const DEFAULT_CHUNK_SIZE = 256 * 1024; // 256KB

/**
 * Default number of `file_index` rows written per INSERT statement when
 * persisting a Merkle tree.
 */
export const DEFAULT_INDEX_DB_BATCH_SIZE = 100;

/**
 * Target read size for file indexing.
 *
 * A file is read in blocks of at most this many bytes, then split into Merkle
 * leaves from memory. The effective block size is rounded down to a whole
 * number of leaves and never exceeds the file size, so small files are read
 * with one call and no oversized buffer is ever allocated.
 *
 * Peak memory is roughly `workers * INDEX_BLOCK_SIZE` (32MB per active task),
 * plus one block for the in-process fallback.
 */
export const INDEX_BLOCK_SIZE = 32 * 1024 * 1024; // 32MB

/**
 * Default batch size to load samples from the database.
 * This parameter is explicitly used for message sync.
 */
export const DEFAULT_READ_BATCH_SIZE = 256;

/**
 * Default logging level
 * use "debug" for more detailed logs which helps debugging
 * other options: info, warn, error
 */
export const PEARCORE_LOG_LEVEL = process.env.PEARCORE_LOG_LEVEL || 'info';

/**
 * Default local storage path for PearDrive.
 * Uses platform-specific home directories:
 * - Windows: C:\Users\<user>\.pearcore
 * - macOS/Linux: /home/<user>/.pearcore
 */
export const DEFAULT_ACCOUNT_DIR =
  process.env.DEFAULT_ACCOUNT_DIR || path.join(os.homedir(), '.pearcore');
