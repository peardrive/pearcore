import os from 'os';
import path from 'path';
import type { Stats } from 'node:fs';
import type fs from 'fs/promises';
import { canonicalStringify, hash, hex } from '../crypto.utils.js';
import { closeFile, readFile } from '../system.utils.js';
import { isDefined, isString } from '../general.utils.js';
import { accountDriveDir } from '../accounts.utils.js';
import { parseFilePath } from '../parsers.utils.js';

/** Result of validating a space file path. */
export interface FileValidationResult {
  isValid: boolean;
  reason: string;
}

interface TemporarySpaceFilePathInput {
  root: string;
  username: string;
  topic: string;
  spaceFilePath: string;
  rootHash: string;
}

/**
 * The subset of `fs.Stats` that contributes to a file's metadata hash.
 *
 * Kept structural so callers can pass either a `fs.Stats` instance or a plain
 * object built from `fstatSync` / `fstat` results.
 */
export type FileMetaStats = Pick<Stats, 'size' | 'mtime'>;

/**
 * Computes the deterministic metadata hash for a local file.
 *
 * The payload is `{ size, time }` where `time` is the file's `mtime`; both are
 * canonicalized before hashing so the same file always produces the same hash
 * on every platform and process.
 *
 * @param stats - File stats (size + mtime) from `stat` or `fstat`.
 * @returns Metadata hash as a hex string.
 */
export function getFileMetaHashFromStat(stats: FileMetaStats): string {
  const payload = { size: stats.size, time: stats.mtime };
  return hex(hash(canonicalStringify(payload)));
}

/**
 * Computes deterministic hash from file metadata.
 * @param handler - The read file handler.
 * @returns Hash as hex string.
 */
export async function getFileMetaHash(handler: fs.FileHandle): Promise<string> {
  const stats = await handler.stat();
  return getFileMetaHashFromStat(stats);
}

/**
 * Computes deterministic hash from file metadata
 * @param filePath - The file path
 * @returns Hash as hex string.
 */
export async function getFileMetaHashFromSource(
  filePath: string,
): Promise<string> {
  const handler = await readFile(filePath);
  const metaHash = await getFileMetaHash(handler);

  await closeFile(handler);
  return metaHash;
}

/**
 * Create space directory from the file source path.
 * @param source - file source path.
 * @returns returns the generated space path.
 */
export const getSpacePathFromSource = (source: string): string => {
  const baseDirectory = path.resolve(os.homedir());
  const localFilePath = path.resolve(source);

  const relativePath = path.relative(baseDirectory, localFilePath);
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    return '.';
  }

  return path.dirname(relativePath.replace(/\\/g, '/'));
};

/**
 * Extracts the filename from file source path and return as space filename
 * @param source - file source path.
 * @returns returns the filename.
 */
export const getSpaceFilenameFromSource = (source: string): string => {
  return path.basename(source);
};

/**
 * Validates space file path.
 * @param spaceFilePath - The file path within the space.
 * @returns Whether the path is valid, with the reason for the result.
 */
export function validateSpaceFilePath(
  spaceFilePath: unknown,
): FileValidationResult {
  if (!isDefined(spaceFilePath) || !isString(spaceFilePath)) {
    return { isValid: false, reason: 'spaceFilePath is required to be string' };
  }

  const segments = spaceFilePath.split('/').filter((segment) => segment !== '');
  if (segments.some((segment) => segment === '..' || segment === '.')) {
    return {
      isValid: false,
      reason: 'spaceFilePath path traversal (./ or ../) is not allowed',
    };
  }

  return { isValid: true, reason: 'spaceFilePath is valid' };
}

/**
 * Builds the local temporary file path for a space file.
 * @param params - The parameters object.
 * @param params.root - The root directory or mount point for the user's drive.
 * @param params.username - The username of the account.
 * @param params.topic - The topic/subdirectory name under the user's drive.
 * @param params.spaceFilePath - A POSIX-style file path within the space
 *   (e.g., `"docs/report.pdf"`). Only its filename is used.
 * @param params.rootHash - The Merkle tree root hash used to create a
 *   unique subdirectory, preventing conflicts between different file versions.
 *
 * @returns The absolute local file path:
 *   `<driveDir>/<topic>/<rootHash>/<filename>`.
 */
export function getTemporarySourcePathForSpaceFile({
  root,
  username,
  topic,
  spaceFilePath,
  rootHash,
}: TemporarySpaceFilePathInput): string {
  if (!root || !username || !topic || !spaceFilePath || !rootHash) {
    throw new Error(
      'Invalid parameters for getTemporarySourcePathForSpaceFile()',
    );
  }

  const driveDirectory = accountDriveDir(username, root);
  const spaceDirectory = path.join(driveDirectory, topic);
  const parsed = parseFilePath(spaceFilePath);

  return path.join(spaceDirectory, rootHash, parsed.filename);
}
