import path from 'path';
import { eq, and } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { FileHandle } from 'fs/promises';
import { now } from '@/utils/general.js';
import {
  downloadRecord,
  fileIndex,
  fileRegistry,
} from '@/database/schemas/file.js';
import { fileExists, openFile } from '@/utils/system.js';
import {
  isKeptPath,
  keepPath,
  keptRootsOf,
  rebaseCandidates,
  toLocalPath,
  toStoredPath,
} from '@/utils/files/kept-path.js';
import {
  getSpaceFilenameFromSource,
  getSpacePathFromSource,
} from '@/utils/files/metadata.js';
import { locateFile } from '@/utils/files/locate.js';
import type { Database } from '@/types/database.js';
import type { SpaceWithWhitelists } from '@/utils/space.js';
import { getSpace } from '@/utils/space.js';

export type FileRegistryRecord = typeof fileRegistry.$inferSelect;

/** Payload used to create or update a file registry record. */
export interface FileRegistryInput {
  fileSourcePath: string;
  timestamp?: number;
  spaceId: number;
  spacePath?: string;
  spaceFilename?: string;
  rootHash: string;
  metaHash: string;
  leafCount: number;
  height: number;
}

/** Filters accepted by {@link queryFileRegistryRecords}. */
export type FileRegistryFilters = Partial<FileRegistryRecord>;

/**
 * Returns a registry row with its stored path resolved for this run.
 *
 * `file_path` is stored in the kept form (see `kept-path.ts`); every row leaves
 * this module with an absolute `fileSourcePath`, so callers never see the
 * stored form.
 *
 * @param db - Database instance.
 * @param row - Row as selected from the database.
 * @returns The row with a local `fileSourcePath`.
 */
function toLocalRegistryRecord<T extends FileRegistryRecord | undefined>(
  db: Database,
  row: T,
): T {
  if (!row) return row;
  return { ...row, fileSourcePath: toLocalPath(db, row.fileSourcePath) };
}

/**
 * Builds the database payload for a file registry record.
 * @param params - Registry input.
 * @returns The insert payload for the file registry table.
 */
export function buildfileRegistryPayload(
  params: FileRegistryInput,
): typeof fileRegistry.$inferInsert {
  return {
    fileSourcePath: params.fileSourcePath,
    timestamp: params.timestamp || now(),
    spaceId: params.spaceId,
    spacePath:
      params.spacePath || getSpacePathFromSource(params.fileSourcePath),
    spaceFilename:
      params.spaceFilename || getSpaceFilenameFromSource(params.fileSourcePath),
    rootHash: params.rootHash,
    metaHash: params.metaHash,
    leafCount: params.leafCount,
    height: params.height,
  };
}

/**
 * Creates a new file registery record in the database.
 * @param db - Database instance.
 * @param params - Input paylod.
 * @param params.fileSourcePath - File source path.
 * @param params.timestamp - Timestamp of the file registry.
 * @param params.spaceId - Space ID that the file is assigned to.
 * @param params.spacePath - Space virtual path.
 * @param params.spaceFilename - Space virtual filename.
 * @param params.rootHash - Root hash string of the merkle tree.
 * @param params.metaHash - Hash of the local file's metadata.
 * @param params.leafCount - Number of all leaf node hashes within the merkle tree.
 * @param params.height - Depth value of the merkle tree.
 * @returns The new registry ID.
 */
export async function createfileRegistryRecord(
  db: Database,
  params: FileRegistryInput,
): Promise<{ registryId: number }> {
  const payload = buildfileRegistryPayload(params);
  payload.fileSourcePath = toStoredPath(db, payload.fileSourcePath);
  const result = await db
    .insert(fileRegistry)
    .values(payload)
    .returning({ registryId: fileRegistry.id });
  return result[0];
}

/**
 * Get a single file regitry record by ID.
 * @param db - Database instance.
 * @param registryId - ID of the file registry.
 * @returns The registry record, or `undefined` when it does not exist.
 */
export async function getFileRegistryRecord(
  db: Database,
  registryId: number,
): Promise<FileRegistryRecord | undefined> {
  const row = await db
    .select()
    .from(fileRegistry)
    .where(eq(fileRegistry.id, registryId))
    .get();

  return toLocalRegistryRecord(db, row);
}

/**
 * Create query filters for file registry records based on the given criteria.
 * @param filters - Filter criteria object.
 * @param filters.id - Unique registry ID (primary key).
 * @param filters.fileSourcePath - Original file path on the device.
 * @param filters.timestamp - Unix timestamp when the registry was created.
 * @param filters.spaceId - Foreign key referencing the space.
 * @param filters.spacePath - Virtual directory path within the space.
 * @param filters.spaceFilename - Virtual filename within the space.
 * @param filters.rootHash - Root hash of the Merkle tree (optional).
 * @param filters.metaHash - The file metadata hash.
 * @param filters.leafCount - Total number of leaf nodes in the Merkle tree.
 * @param filters.height - Height of the Merkle tree.
 * @param db - Database instance; `fileSourcePath` is matched in its stored form.
 * @returns An array of Drizzle equality conditions (`eq`) to be used in a `where()` clause.
 */
function createFileRegistryQueryFilters(
  filters: FileRegistryFilters,
  db: Database,
): SQL[] {
  const conditions: SQL[] = [];

  if (filters.id !== undefined) {
    conditions.push(eq(fileRegistry.id, filters.id));
  }
  if (filters.fileSourcePath !== undefined) {
    conditions.push(
      eq(fileRegistry.fileSourcePath, toStoredPath(db, filters.fileSourcePath)),
    );
  }
  if (filters.timestamp !== undefined) {
    conditions.push(eq(fileRegistry.timestamp, filters.timestamp));
  }
  if (filters.spaceId !== undefined) {
    conditions.push(eq(fileRegistry.spaceId, filters.spaceId));
  }
  if (filters.spacePath !== undefined) {
    conditions.push(eq(fileRegistry.spacePath, filters.spacePath));
  }
  if (filters.spaceFilename !== undefined) {
    conditions.push(eq(fileRegistry.spaceFilename, filters.spaceFilename));
  }
  if (filters.rootHash !== undefined) {
    conditions.push(eq(fileRegistry.rootHash, filters.rootHash));
  }

  if (filters.metaHash !== undefined) {
    conditions.push(eq(fileRegistry.metaHash, filters.metaHash));
  }

  if (filters.leafCount !== undefined) {
    conditions.push(eq(fileRegistry.leafCount, filters.leafCount));
  }
  if (filters.height !== undefined) {
    conditions.push(eq(fileRegistry.height, filters.height));
  }

  return conditions;
}

/**
 * Query file registry records using filters.
 * @param db - Database instance.
 * @param filters - Filter criteria object.
 * @param filters.id - Unique registry ID (primary key).
 * @param filters.fileSourcePath - Original file path on the device.
 * @param filters.timestamp - Unix timestamp when the registry was created.
 * @param filters.spaceId - Foreign key referencing the space.
 * @param filters.spacePath - Artificial directory path within the space.
 * @param filters.spaceFilename - Artificial filename within the space.
 * @param filters.rootHash - Root hash of the Merkle tree (optional).
 * @param filters.metaHash - The file metadata hash.
 * @param filters.leafCount - Total number of leaf nodes in the Merkle tree.
 * @param filters.height - Height of the Merkle tree.
 * @returns The matching registry records.
 */
export async function queryFileRegistryRecords(
  db: Database,
  filters: FileRegistryFilters = {},
): Promise<FileRegistryRecord[]> {
  const conditions = createFileRegistryQueryFilters(filters, db);
  const query = db.select().from(fileRegistry);

  const rows =
    conditions.length > 0 ? await query.where(and(...conditions)) : await query;

  return rows.map((row) => toLocalRegistryRecord(db, row));
}

/**
 * Update a single file registry record by ID.
 * @param db - Database instance.
 * @param registryId - ID of the file registry.
 * @param params - Input paylod.
 * @param params.fileSourcePath - File source path.
 * @param params.timestamp - Timestamp of the file registry.
 * @param params.spaceId - Space ID that the file is assigned to.
 * @param params.spacePath - Space virtual path.
 * @param params.spaceFilename - Space virtual filename.
 * @param params.rootHash - Root hash string of the merkle tree.
 * @param params.metaHash - The file metadata hash.
 * @param params.leafCount - Number of all leaf node hashes within the merkle tree.
 * @param params.height - Depth value of the merkle tree.
 * @returns Resolves when the record updated in the database.
 */
export async function updateFileRegistryRecord(
  db: Database,
  registryId: number,
  params: FileRegistryInput,
): Promise<void> {
  const payload = buildfileRegistryPayload(params);
  payload.fileSourcePath = toStoredPath(db, payload.fileSourcePath);
  const result = await db
    .update(fileRegistry)
    .set(payload)
    .where(eq(fileRegistry.id, registryId));

  if (result.changes === 0) {
    throw new Error(`File registry ${registryId} does not exist`);
  }
}

/**
 * Get referenced space object from registry record.
 * @param db - Database instace.
 * @param record - The file registry record.
 * @param record.spaceId - Space ID reference.
 * @returns Resolves with associated space object.
 */
export async function getSpaceFromRegistryRecord(
  db: Database,
  record: Pick<FileRegistryRecord, 'spaceId'>,
): Promise<SpaceWithWhitelists | null> {
  if (!record || !record.spaceId) {
    throw new Error('file registry record does not include spaceId paramater');
  }

  const space = await getSpace(db, record.spaceId);
  return space;
}

/**
 * Deletes multiple file registries with all related indexing records.
 *
 * Used when a batch of registries sharing one source file disappears at once.
 *
 * @param db - Database instance.
 * @param registryIds - IDs of the registries to delete.
 */
export async function deleteFileRecords(
  db: Database,
  registryIds: number[],
): Promise<void> {
  if (registryIds.length === 0) return;

  db.transaction((tx) => {
    for (const registryId of registryIds) {
      tx.delete(fileIndex).where(eq(fileIndex.registryId, registryId)).run();
      tx.delete(downloadRecord)
        .where(eq(downloadRecord.registryId, registryId))
        .run();
      tx.delete(fileRegistry).where(eq(fileRegistry.id, registryId)).run();
    }
  });
}

/**
 * Deletes file registry with all related indexing records from database.
 * @param db - Database instace.
 * @param registryId - ID of the file registry record.
 */
export async function deleteFileRecord(
  db: Database,
  registryId: number,
): Promise<void> {
  await deleteFileRecords(db, [registryId]);
}

/**
 * Creates file handler from registry file source path.
 * @param db - Drizle database instance.
 * @param registryId - The file registry ID.
 * @returns An open read handler for the registry's source file.
 */
export async function openFileFromRegistry(
  db: Database,
  registryId: number,
): Promise<FileHandle> {
  const registry = await getFileRegistryRecord(db, registryId);

  if (!registry) {
    throw new Error(`File registry not found: ${registryId}`);
  }

  const filePath = registry.fileSourcePath;
  const exists = await fileExists(filePath);

  if (!exists) {
    throw new Error(`file source is not available for registry: ${registryId}`);
  }

  const handler = await openFile(filePath);
  return handler;
}
/** Outcome of {@link keepRegistryPaths}. */
export interface KeepRegistryPathsResult {
  /** Records rewritten in the kept form. */
  kept: number;
  /** Of those, records whose file was found again under a moved folder. */
  found: number;
}

/**
 * Rewrites stored absolute paths in the kept form, once at sign-in and before
 * anything looks for a file.
 *
 * - An absolute path inside a named folder is rewritten as `@name/way`.
 * - An absolute path that leads nowhere because its folder moved after it was
 *   stored is looked for under each named folder as it is now, and kept from
 *   there.
 * - A path outside every named folder is left as it is: a person's own folder,
 *   an external disk that is not attached now.
 *
 * Only records that still hold an absolute path are examined, so a second run
 * reads the two tables and writes nothing.
 *
 * @param db - Database instance whose folders were named with `setKeptRoots`.
 * @returns How many records were rewritten and how many of them were found
 *   under a moved folder.
 */
export async function keepRegistryPaths(
  db: Database,
): Promise<KeepRegistryPathsResult> {
  const roots = keptRootsOf(db);
  const dirs = Object.values(roots).filter(
    (dir) => typeof dir === 'string' && dir,
  );
  if (dirs.length === 0) return { kept: 0, found: 0 };

  const exists = async (p: string): Promise<boolean> => {
    try {
      return await fileExists(p);
    } catch {
      return false;
    }
  };

  let kept = 0;
  let found = 0;

  const registries = await db
    .select({
      id: fileRegistry.id,
      at: fileRegistry.fileSourcePath,
      metaHash: fileRegistry.metaHash,
    })
    .from(fileRegistry);

  for (const row of registries) {
    if (typeof row.at !== 'string' || isKeptPath(row.at)) continue;

    let next = keepPath(row.at, roots);
    if (next === row.at && !(await exists(row.at))) {
      // Several files can stand at likely places. The one with the size and
      // time the record holds is the record's file; without such a match the
      // first file found is taken, and the registry's check at start hashes
      // it again because its size or time differ.
      const candidates = dirs.flatMap((dir) => rebaseCandidates(row.at, dir));
      let first: string | null = null;
      let match: string | null = null;
      for (const here of candidates) {
        const location = await locateFile({
          fileSourcePath: here,
          metaHash: row.metaHash,
        }).catch(() => null);
        if (!location || location.state === 'gone') continue;
        if (location.state === 'here') {
          match = here;
          break;
        }
        first ??= here;
      }

      const at = match ?? first;
      if (at) {
        next = keepPath(at, roots);
        found++;
      }
    }

    if (next === row.at) continue;
    await db
      .update(fileRegistry)
      .set({ fileSourcePath: next })
      .where(eq(fileRegistry.id, row.id));
    kept++;
  }

  // Where an unfinished download will be moved to. That file does not exist
  // yet, so a destination that moved is recognized by its directory: missing
  // where it was stored, present under the folder as it is now.
  const downloads = await db
    .select({ id: downloadRecord.id, at: downloadRecord.finalDestination })
    .from(downloadRecord);

  for (const row of downloads) {
    if (typeof row.at !== 'string' || isKeptPath(row.at)) continue;

    let next = keepPath(row.at, roots);
    if (next === row.at && !(await exists(path.dirname(row.at)))) {
      const candidates = dirs.flatMap((dir) => rebaseCandidates(row.at, dir));
      for (const here of candidates) {
        if (!(await exists(path.dirname(here)))) continue;
        next = keepPath(here, roots);
        found++;
        break;
      }
    }

    if (next === row.at) continue;
    await db
      .update(downloadRecord)
      .set({ finalDestination: next })
      .where(eq(downloadRecord.id, row.id));
    kept++;
  }

  return { kept, found };
}
