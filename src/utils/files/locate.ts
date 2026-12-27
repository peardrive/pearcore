/**
 * The one door to a local file.
 *
 * A registry record says where a file was when it was registered. Before its
 * bytes are sent, offered, opened or taken up again, the question is always
 * the same: is that file still what the record says? `locateFile()` answers it
 * with one look at the file and no hashing, and `proveFile()` answers it with
 * the full hash when a caller needs to be sure.
 */
import fs from 'fs/promises';
import { DEFAULT_CHUNK_SIZE } from '@/constants/global.js';
import { isKeptPath } from '@/utils/files/kept-path.js';
import { getFileMetaHashFromStat } from '@/utils/files/metadata.js';
import { generateMerkleTree } from '@/utils/merkletree.js';
import { createFileStream } from '@/utils/system.js';

/**
 * Where a record's file is in this run.
 *
 * - `here`: a file is at the path, with the size and time the record holds.
 * - `changed`: a file is at the path, but its size or time differ. Its bytes
 *   may no longer be the ones the record's tree describes.
 * - `gone`: there is no file at the path.
 * - `unavailable`: the record is stored under a folder that is not named in
 *   this run (see `kept-path.ts`). The file is not lost; it cannot be reached
 *   from here.
 */
export type FileLocation =
  | { state: 'here'; path: string }
  | { state: 'changed'; path: string }
  | { state: 'gone'; path: string }
  | { state: 'unavailable'; path: null };

/** The part of a registry record the door needs. */
export interface LocatableRecord {
  fileSourcePath: string;
  metaHash: string;
}

/** The part of a registry record a proof needs. */
export interface ProvableRecord extends LocatableRecord {
  rootHash: string;
}

/**
 * Finds a record's file: one `stat`, no hashing.
 *
 * @param record - Registry record, as returned by the registry helpers (its
 * `fileSourcePath` already resolved for this run).
 * @returns Where the file is.
 */
export async function locateFile(
  record: LocatableRecord,
): Promise<FileLocation> {
  const filePath = record.fileSourcePath;

  // a kept path that could not be resolved is returned as stored
  if (isKeptPath(filePath)) return { state: 'unavailable', path: null };

  let stats;
  try {
    stats = await fs.stat(filePath);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { state: 'gone', path: filePath };
    }
    throw error;
  }

  if (!stats.isFile()) return { state: 'gone', path: filePath };

  return getFileMetaHashFromStat(stats) === record.metaHash
    ? { state: 'here', path: filePath }
    : { state: 'changed', path: filePath };
}

/**
 * Proves a record's file: hashes all of it and compares the root hash.
 *
 * A file whose size or time changed can still hold the same bytes (a copy, a
 * restored backup), and a file whose size and time are unchanged can hold
 * others (a disk fault). Only the hash tells. The cost is one full read of the
 * file, so this is run on demand and never at start.
 *
 * @param record - Registry record.
 * @returns `here` when the bytes are the record's, `changed` when they are
 * not, `gone` and `unavailable` as `locateFile()`.
 */
export async function proveFile(record: ProvableRecord): Promise<FileLocation> {
  const location = await locateFile(record);
  if (location.state === 'gone' || location.state === 'unavailable') {
    return location;
  }

  const { size } = await fs.stat(location.path);
  const stream = createFileStream(location.path, DEFAULT_CHUNK_SIZE);
  const { rootHash } = await generateMerkleTree({ stream, size });

  return {
    state: rootHash === record.rootHash ? 'here' : 'changed',
    path: location.path,
  };
}
