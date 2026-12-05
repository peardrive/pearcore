import path from 'path';
import fs from 'fs/promises';
import chokidar from 'chokidar';
import { eq, and } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DEFAULT_CHUNK_SIZE } from '../../constants/global.constants.js';
import { getSpace } from '../space.utils.js';
import { now } from '../general.utils.js';
import {
  downloadRecord,
  fileIndex,
  fileRegistry,
} from '../../database/schemas/file.schema.js';
import {
  createDirectory,
  createEmptyFile,
  fileExists,
  openFile,
} from '../system.utils.js';
import {
  getFileMetaHash,
  getFileMetaHashFromSource,
  getSpaceFilenameFromSource,
  getSpacePathFromSource,
} from './metadata.js';
import type { Database } from '../../types/database.js';
import type { SpaceWithWhitelists } from '../space.utils.js';

export type FileRegistryRecord = typeof fileRegistry.$inferSelect;
export type DownloadRecord = typeof downloadRecord.$inferSelect;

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

/** Input required to create a partial download record. */
export interface CreateDownloadRecordInput {
  tempFilePath: string;
  finalDestination: string;
  spaceId: number;
  spacePath: string;
  spaceFilename: string;
  rootHash: string;
  leafCount: number;
  height: number;
}

/** Input required to write one downloaded leaf. */
export interface UpdateDownloadRecordInput {
  registryId: number;
  leafIndex: number;
  leafContent: Buffer | Uint8Array;
  fileHandler: fs.FileHandle;
}

//mapping chokidar library events
export const WatchTypes = {
  ADD: 'add',
  CHANGE: 'change',
  DELETE: 'unlink',
} as const;

/**
 * Watches multiple files for change using chokidar.
 * @param paths - Array of file paths.
 * @returns The chokidar watcher instance.
 */
export function createWatcher(
  paths: string[],
): ReturnType<typeof chokidar.watch> {
  const watcher = chokidar.watch(paths, {
    persistent: true,
    ignoreInitial: true,
    awaitWriteFinish: true,
  });

  return watcher;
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
  return await db
    .select()
    .from(fileRegistry)
    .where(eq(fileRegistry.id, registryId))
    .get();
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
 * @returns An array of Drizzle equality conditions (`eq`) to be used in a `where()` clause.
 */
function createFileRegistryQueryFilters(filters: FileRegistryFilters): SQL[] {
  const conditions: SQL[] = [];

  if (filters.id !== undefined) {
    conditions.push(eq(fileRegistry.id, filters.id));
  }
  if (filters.fileSourcePath !== undefined) {
    conditions.push(eq(fileRegistry.fileSourcePath, filters.fileSourcePath));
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
  const conditions = createFileRegistryQueryFilters(filters);
  const query = db.select().from(fileRegistry);

  if (conditions.length > 0) {
    return await query.where(and(...conditions));
  }

  return await query;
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
 * Lists the registry IDs that still have an unfinished download record.
 *
 * The startup pass needs this for every registry; loading it as one set avoids
 * one query per registry.
 *
 * @param db - Drizzle database instance.
 * @returns The set of registry IDs that have a download record.
 */
export async function listDownloadRegistryIds(
  db: Database,
): Promise<Set<number>> {
  const rows = await db
    .select({ registryId: downloadRecord.registryId })
    .from(downloadRecord);

  return new Set(rows.map((row) => row.registryId));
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
): Promise<fs.FileHandle> {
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

/**
 * Creates a partial download record in database.
 * @param db - Drizzle database instance.
 * @param params - Input required to create a download record.
 * @param params.tempFilePath   - Path inside the temporary drive directory.
 * @param params.finalDestination - Real final path for the complete file.
 * @param params.spaceId - Space ID within database.
 * @param params.spacePath - Virtual file path within the space.
 * @param params.spaceFilename - Virtual file name within the space.
 * @param params.rootHash - The root hash of the remote Merkle tree.
 * @param params.leafCount - Total leaves in the tree.
 * @param params.height - Tree height.
 * @returns The ID of the created registry record.
 */
export async function createDownloadRecord(
  db: Database,
  params: CreateDownloadRecordInput,
): Promise<{ registryId: number }> {
  const {
    tempFilePath,
    finalDestination,
    spaceId,
    spacePath,
    spaceFilename,
    rootHash,
    leafCount,
    height,
  } = params;

  // initiate the local file internally
  await createDirectory(path.dirname(tempFilePath));
  await createEmptyFile(tempFilePath);

  const metaHash = await getFileMetaHashFromSource(tempFilePath);

  const { registryId } = await createfileRegistryRecord(db, {
    fileSourcePath: tempFilePath,
    spaceId,
    spacePath,
    spaceFilename,
    rootHash,
    metaHash,
    leafCount,
    height,
  });

  await db.insert(downloadRecord).values({
    registryId,
    lastPushedLeaf: -1,
    finalDestination,
  });

  return { registryId };
}

/**
 * Retrieves download record for a given file registry.
 * @param db - Drizzle database instance.
 * @param registryId - The file registry ID.
 * @returns Resolves with the download record instance is exists.
 */
export async function getDownloadRecord(
  db: Database,
  registryId: number,
): Promise<DownloadRecord | undefined> {
  const result = await db
    .select()
    .from(downloadRecord)
    .where(eq(downloadRecord.registryId, registryId))
    .get();

  return result;
}

/**
 * Finishes a completed download by moving the file to its final destination.
 * @param db - Drizzle database instance.
 * @param registryId - The file registry ID.
 */
export async function setDownloadAsComplete(
  db: Database,
  registryId: number,
): Promise<void> {
  const registry = await getFileRegistryRecord(db, registryId);
  if (!registry) {
    throw new Error(`File registry not found: ${registryId}`);
  }

  const download = await db
    .select()
    .from(downloadRecord)
    .where(eq(downloadRecord.registryId, registryId))
    .get();

  if (!download)
    throw new Error(`No download record for registry ${registryId}`);

  const tempFilePath = registry.fileSourcePath;
  const finalFilePath = download.finalDestination;

  await createDirectory(path.dirname(finalFilePath));
  await fs.rename(tempFilePath, finalFilePath);

  const metaHash = await getFileMetaHashFromSource(finalFilePath);

  await db
    .update(fileRegistry)
    .set({ fileSourcePath: finalFilePath, metaHash: metaHash })
    .where(eq(fileRegistry.id, registryId));

  await db
    .delete(downloadRecord)
    .where(eq(downloadRecord.registryId, registryId));
}

/**
 * Write a single leaf of chunk of file to the correct offset.
 * @param db - Drizzle database instance.
 * @param params - Input for writing one downloaded leaf.
 * @param params.registryId - The file registry ID.
 * @param params.leafIndex - The downloaded leaf index from the Merkle Tree.
 * @param params.leafContent - The raw bytes of the leaf to write.
 * @param params.fileHandler - The write file handler.
 */
export async function updateDownloadRecord(
  db: Database,
  params: UpdateDownloadRecordInput,
): Promise<void> {
  const { registryId, leafIndex, leafContent, fileHandler } = params;

  const offset = leafIndex * DEFAULT_CHUNK_SIZE;

  await fileHandler.write(leafContent, 0, leafContent.length, offset);

  await db
    .update(downloadRecord)
    .set({ lastPushedLeaf: leafIndex })
    .where(eq(downloadRecord.registryId, registryId));

  const metaHash = await getFileMetaHash(fileHandler);

  await db
    .update(fileRegistry)
    .set({ metaHash: metaHash })
    .where(eq(fileRegistry.id, registryId));
}

/**
 * Lists all download records from database.
 * @param db - Drizzle database instance.
 * @returns All download records.
 */
export async function listDownloadRecords(
  db: Database,
): Promise<DownloadRecord[]> {
  const query = await db.select().from(downloadRecord);
  return query;
}
