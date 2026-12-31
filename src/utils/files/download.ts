import path from 'path';
import fs from 'fs/promises';
import { eq } from 'drizzle-orm';
import { DEFAULT_CHUNK_SIZE } from '@/constants/global.js';
import { downloadRecord, fileRegistry } from '@/database/schemas/file.js';
import { createDirectory, createEmptyFile } from '@/utils/system.js';
import {
  getFileMetaHash,
  getFileMetaHashFromSource,
} from '@/utils/files/metadata.js';
import {
  createfileRegistryRecord,
  getFileRegistryRecord,
} from '@/utils/files/registry.js';
import type { Database } from '@/types/database.js';

export type DownloadRecord = typeof downloadRecord.$inferSelect;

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

/** Input required to write a contiguous batch of downloaded leaves. */
export interface UpdateDownloadRecordInBatchInput {
  registryId: number;
  chunks: Array<Buffer | Uint8Array>;
  /** Index of the final leaf in `chunks`. */
  lastLeafIndex: number;
  fileHandler: fs.FileHandle;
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

  await updateDownloadRecordInBatch(db, {
    registryId,
    chunks: [leafContent],
    lastLeafIndex: leafIndex,
    fileHandler,
  });
}

/**
 * Write a contiguous batch of downloaded leaves and update the download record
 * once for the whole batch.
 *
 * `chunks` are treated as consecutive leaves ending at `lastLeafIndex`, so the
 * final write always advances `lastPushedLeaf` to `lastLeafIndex`.
 *
 * @param db - Drizzle database instance.
 * @param params - Input for writing a batch of downloaded leaves.
 * @param params.registryId - The file registry ID.
 * @param params.chunks - Raw bytes for consecutive leaves, in leaf order.
 * @param params.lastLeafIndex - The leaf index of the final chunk.
 * @param params.fileHandler - The write file handler.
 */
export async function updateDownloadRecordInBatch(
  db: Database,
  params: UpdateDownloadRecordInBatchInput,
): Promise<void> {
  const { registryId, chunks, lastLeafIndex, fileHandler } = params;
  if (chunks.length === 0) return;

  const firstLeafIndex = lastLeafIndex - chunks.length + 1;

  for (const [index, chunk] of chunks.entries()) {
    const offset = (firstLeafIndex + index) * DEFAULT_CHUNK_SIZE;
    await fileHandler.write(chunk, 0, chunk.length, offset);
  }

  await db
    .update(downloadRecord)
    .set({ lastPushedLeaf: lastLeafIndex })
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
