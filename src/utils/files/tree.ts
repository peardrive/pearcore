import path from 'path';
import { eq, and, asc, isNotNull } from 'drizzle-orm';
import {
  DEFAULT_CHUNK_SIZE,
  DEFAULT_INDEX_DB_BATCH_SIZE,
} from '../../constants/global.constants.js';
import { generateMerkleTree, getLeafCount } from '../merkletree.utils.js';
import { isNumber } from '../general.utils.js';
import {
  downloadRecord,
  fileIndex,
  fileRegistry,
} from '../../database/schemas/file.schema.js';
import {
  createFileStream,
  fileExists,
  getFileSize,
} from '../system.utils.js';
import { createfileRegistryRecord } from './local.js';
import {
  getFileMetaHashFromSource,
  getSpaceFilenameFromSource,
  getSpacePathFromSource,
} from './metadata.js';
import type { FileHandle } from 'node:fs/promises';
import type { MerkleNode, MerkleTree } from '../merkletree.utils.js';
import type { Database } from '../../types/database.js';

export type FileIndexRecord = typeof fileIndex.$inferSelect;

/** A `file_index` row without the registry reference it will be attached to. */
export type FileIndexRow = Omit<typeof fileIndex.$inferInsert, 'registryId'>;

/** Input required to build a single `file_index` payload. */
export interface FileIndexInput {
  registryId: number;
  rootHash: string;
  level: number;
  hash: string;
  parentHash?: string | null;
  leftChildHash?: string | null;
  rightChildHash?: string | null;
  leafIndex?: number | null;
  nodeIndex: number;
}

/** Input for {@link generateFileTreeRecord}. */
export interface GenerateFileTreeRecordInput {
  fileSourcePath: string;
  spacePath?: string;
  spaceFilename?: string;
  spaceId: number;
  onLeaf?: (leafHash: Uint8Array, leafIndex: number) => void;
  tree?: MerkleTree;
  metaHash?: string;
  /**
   * Number of leaves in `tree`. Only used when a tree is supplied; avoids
   * re-deriving it from the file size.
   */
  leafCount?: number;
}

/** A persisted Merkle tree, rebuilt from `file_index` rows. */
export interface FileTreeRecord {
  rootHash: string;
  levels: MerkleNode[][];
  height: number;
  leafCount: number;
}

/**
 * Builds a normalized payload for inserting a Merkle tree node into the file index table.
 *
 * @param params - Input parameters for a single Merkle node.
 * @param params.registryId - Foreign key referencing the file registry entry.
 * @param params.rootHash - Root hash of the Merkle tree this node belongs to.
 * @param params.level - Depth level of the node in the Merkle tree (0 = root).
 * @param params.hash - Hash of the current node.
 * @param params.parentHash - Hash of the parent node (if applicable).
 * @param params.leftChildHash - Hash of the left child node (if applicable).
 * @param params.rightChildHash - Hash of the right child node (if applicable).
 * @param params.leafIndex - Index of the leaf node within the leaf level (only defined for leaves).
 * @param params.nodeIndex - Index of the tree-position within the level.
 * @returns The insert payload for a single `file_index` row.
 */
export function buildFileIndexPayload(
  params: FileIndexInput,
): typeof fileIndex.$inferInsert {
  return {
    registryId: params.registryId,
    rootHash: params.rootHash,
    level: params.level,
    hash: params.hash,
    parentHash: params.parentHash || null,
    leftChildHash: params.leftChildHash || null,
    rightChildHash: params.rightChildHash || null,
    leafIndex: params.leafIndex || null,
    nodeIndex: params.nodeIndex,
  };
}

/**
 * Flattens a Merkle tree into insert-ready `file_index` rows.
 * @param tree - Generated Merkle tree.
 * @returns The flattened index rows.
 */
export function buildFileIndexRows(tree: MerkleTree): FileIndexRow[] {
  const rootHash = tree.rootHash;
  const rows: FileIndexRow[] = [];

  for (const level of tree.levels) {
    if (!level) continue;

    for (const node of level) {
      rows.push({
        rootHash,
        level: node.level,
        nodeIndex: node.nodeIndex,
        hash: node.hash,
        parentHash: node.parentHash ?? null,
        leftChildHash: node.leftChildHash ?? null,
        rightChildHash: node.rightChildHash ?? null,
        leafIndex: node.leafIndex ?? null,
      });
    }
  }

  return rows;
}

/**
 * Writes flattened tree rows for one registry inside an open transaction.
 *
 * Rows are inserted in batches of `batchSize` so a large tree never produces a
 * single statement with too many bound variables.
 *
 * @param tx - Open drizzle transaction.
 * @param registryId - Registry the rows belong to.
 * @param rows - Rows produced by {@link buildFileIndexRows}.
 * @param batchSize - Rows per INSERT statement.
 */
function insertFileIndexRows(
  tx: Pick<Database, 'insert'>,
  registryId: number,
  rows: FileIndexRow[],
  batchSize: number,
): void {
  for (let start = 0; start < rows.length; start += batchSize) {
    const batch = rows
      .slice(start, start + batchSize)
      .map((row) => ({ ...row, registryId }));

    tx.insert(fileIndex).values(batch).run();
  }
}

/**
 * Creates index records into database from Merkle Tree.
 *
 * All rows are written inside one transaction: a tree with `n` nodes costs one
 * commit instead of `n` autocommitted statements.
 *
 * @param db - Drizzle database instance.
 * @param registryId - The file registry ID.
 * @param tree - Generated Merkle Tree.
 * @param [options] - Optional tuning.
 * @param [options.batchSize] - Rows per INSERT statement.
 */
export async function createFileIndexRecord(
  db: Database,
  registryId: number,
  tree: MerkleTree,
  options: { batchSize?: number } = {},
): Promise<void> {
  const rows = buildFileIndexRows(tree);
  const batchSize = Math.max(
    1,
    options.batchSize ?? DEFAULT_INDEX_DB_BATCH_SIZE,
  );

  db.transaction((tx) => {
    insertFileIndexRows(tx, registryId, rows, batchSize);
  });
}

/**
 * Fetch Merkle Tree leaf nodes for a file registry.
 * @param db - Drizzle database instace.
 * @param registryId - File registry ID.
 * @returns The registry's leaf index records, ordered by leaf index.
 */
export async function getFileTreeLeafs(
  db: Database,
  registryId: number,
): Promise<FileIndexRecord[]> {
  if (!isNumber(registryId)) {
    throw new Error('registryId is invalid');
  }

  const conditions = [
    eq(fileIndex.registryId, registryId),
    isNotNull(fileIndex.leafIndex),
  ];

  return await db
    .select()
    .from(fileIndex)
    .where(and(...conditions))
    .orderBy(asc(fileIndex.leafIndex));
}

/**
 * Get file content by the leaf index offset.
 * @param handler - The file handler.
 * @param fileSize - File size in bytes.
 * @param leafIndex - Merkle tree leaf index.
 * @param chunkSize - Merkle tree chunk size.
 * @returns The leaf's raw bytes.
 */
export async function getFileChunk(
  handler: FileHandle,
  fileSize: number,
  leafIndex: number,
  chunkSize: number = DEFAULT_CHUNK_SIZE,
): Promise<Buffer> {
  const offset = leafIndex * chunkSize;

  if (offset >= fileSize) {
    throw new Error(`Leaf index ${leafIndex} out of bounds`);
  }

  const readLength = Math.min(chunkSize, fileSize - offset);
  const buffer = Buffer.alloc(readLength);

  const { bytesRead } = await handler.read(buffer, 0, readLength, offset);
  return buffer.subarray(0, bytesRead);
}

/**
 * Create and insert file tree into database.
 * @param db - Database instace.
 * @param [params] - Tree generation input.
 * @param [params.fileSourcePath] - Local file path.
 * @param [params.spacePath] - Virtual directory path for space.
 * @param [params.spaceFilename] - Virtual file name for space.
 * @param [params.spaceId] - ID of space for reference.
 * @param [params.onLeaf] - optional callback to track sequential progress of leaf generation (only if params.tree has not passed).
 * @param [params.tree] - optional, pass generated Merkle tree if you already obtain it.
 * @param [params.tree.rootHash] - root hash of the generated Merkle tree.
 * @param [params.tree.levels] - Levels of the generated merkle tree (check documentation for generateMerkleTree).
 * @param [params.metaHash] - optional metadata hash for the source file.
 * @param [params.leafCount] - optional leaf count when a tree is supplied.
 * @returns The new registry ID, root hash and leaf count.
 */
export async function generateFileTreeRecord(
  db: Database,
  params: GenerateFileTreeRecordInput,
): Promise<{ registryId: number; rootHash: string; leafCount: number }> {
  const {
    fileSourcePath,
    spacePath,
    spaceFilename,
    spaceId,
    onLeaf,
    metaHash: providedMetaHash,
  } = params;
  const source = path.resolve(fileSourcePath);

  let tree: MerkleTree;
  let leafCount: number;
  let metaHash: string;

  if (params.tree) {
    // Fast path: the tree was produced by an indexing worker, so the file has
    // already been opened, stat'ed and read. Avoid repeating that work.
    tree = params.tree;
    const height = tree.levels.length - 1;
    leafCount = params.leafCount ?? tree.levels[height]?.length ?? 0;
    metaHash = providedMetaHash ?? (await getFileMetaHashFromSource(source));
  } else {
    const exists = await fileExists(source);

    if (!exists) {
      throw new Error(`${fileSourcePath} does not exists on disk`);
    }

    const size = await getFileSize(source);
    let stream: ReturnType<typeof createFileStream> | undefined;

    try {
      stream = createFileStream(source);
      tree = await generateMerkleTree({
        stream,
        size,
        chunkSize: DEFAULT_CHUNK_SIZE,
        onLeaf: onLeaf,
      });
    } catch (error) {
      throw new Error(`Generating Merkle tree failed for ${fileSourcePath}`, {
        cause: error,
      });
    } finally {
      if (stream && !stream.destroyed) {
        await stream.destroy();
      }
    }

    leafCount = getLeafCount(size, DEFAULT_CHUNK_SIZE);
    metaHash = providedMetaHash ?? (await getFileMetaHashFromSource(source));
  }

  const { registryId } = await createfileRegistryRecord(db, {
    fileSourcePath: source,
    spacePath: spacePath || getSpacePathFromSource(source),
    spaceFilename: spaceFilename || getSpaceFilenameFromSource(source),
    spaceId,
    leafCount,
    height: tree.levels.length - 1,
    rootHash: tree.rootHash,
    metaHash,
  });

  await createFileIndexRecord(db, registryId, tree);

  return {
    registryId,
    rootHash: tree.rootHash,
    leafCount,
  };
}

/**
 * Updates existing file registry records with a new Merkle tree and metadata hash.
 *
 * Every registry that shares the new tree is updated inside a single
 * transaction: stale index rows are deleted, the registry row is updated and
 * the new tree is inserted in batches.
 *
 * @param db - Drizzle database instance.
 * @param params - Update parameters.
 * @param params.registryIds - Registry records that share this source file.
 * @param params.metaHash - The new metadata hash (e.g., from the updated file).
 * @param params.tree - The new Merkle tree object.
 * @param [params.batchSize] - Rows per INSERT statement.
 */
export async function updateFileTreeRecords(
  db: Database,
  params: {
    registryIds: number[];
    metaHash: string;
    tree: MerkleTree;
    batchSize?: number;
  },
): Promise<void> {
  const { registryIds, metaHash, tree } = params;

  if (registryIds.length === 0) return;

  const height = tree.levels.length - 1;
  const leafCount = tree.levels[height]?.length ?? 0;
  const rows = buildFileIndexRows(tree);
  const batchSize = Math.max(
    1,
    params.batchSize ?? DEFAULT_INDEX_DB_BATCH_SIZE,
  );

  db.transaction((tx) => {
    for (const registryId of registryIds) {
      tx.delete(fileIndex).where(eq(fileIndex.registryId, registryId)).run();
      tx.delete(downloadRecord)
        .where(eq(downloadRecord.registryId, registryId))
        .run();

      const result = tx
        .update(fileRegistry)
        .set({
          metaHash: metaHash,
          rootHash: tree.rootHash,
          height: height,
          leafCount: leafCount,
        })
        .where(eq(fileRegistry.id, registryId))
        .run();

      if (result.changes === 0) {
        throw new Error('Registry record does not exists');
      }

      insertFileIndexRows(tx, registryId, rows, batchSize);
    }
  });
}

/**
 * Updates a single file registry record with a new Merkle tree and metadata hash.
 * @param db - Drizzle database instance.
 * @param params - Update parameters.
 * @param params.registryId - The unique identifier of the file registry record to update.
 * @param params.metaHash - The new metadata hash (e.g., from the updated file).
 * @param params.tree - The new Merkle tree object.
 */
export async function updateFileTreeRecord(
  db: Database,
  params: {
    registryId: number;
    metaHash: string;
    tree: MerkleTree;
  },
): Promise<void> {
  await updateFileTreeRecords(db, {
    registryIds: [params.registryId],
    metaHash: params.metaHash,
    tree: params.tree,
  });
}

/**
 * Get the Merkle Tree from the local file index records.
 * @param db - Drizzle database instance.
 * @param registryId - The file registry ID.
 * @returns The rebuilt tree, or `null` when the registry has no index rows.
 */
export async function getFileTreeRecord(
  db: Database,
  registryId: number,
): Promise<FileTreeRecord | null> {
  const rows = await db
    .select()
    .from(fileIndex)
    .where(eq(fileIndex.registryId, registryId));

  if (rows.length === 0) return null;

  const rootHash = rows[0].rootHash;
  const levelsMap = new Map<number, MerkleNode[]>();

  for (const row of rows) {
    const level = row.level;
    // create the level if not already exists
    if (!levelsMap.has(level)) {
      levelsMap.set(level, []);
    }

    const node = {
      level: row.level,
      nodeIndex: row.nodeIndex,
      hash: row.hash,
      parentHash: row.parentHash,
      leftChildHash: row.leftChildHash,
      rightChildHash: row.rightChildHash,
      leafIndex: row.leafIndex,
    };

    levelsMap.get(level)!.push(node);
  }

  // sort nodes by the nodeIndex
  const levels = Array.from(levelsMap.entries())
    .sort(([levelA], [levelB]) => levelA - levelB)
    .map(([, nodes]) => {
      nodes.sort((a, b) => a.nodeIndex - b.nodeIndex);
      return nodes;
    });

  const leafCount = levels[levels.length - 1]?.length ?? 0;

  return {
    rootHash,
    levels,
    height: levels.length - 1,
    leafCount: leafCount,
  };
}
