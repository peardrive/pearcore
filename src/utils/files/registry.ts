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
  getSpaceFilenameFromSource,
  getSpacePathFromSource,
} from '@/utils/files/metadata.js';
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