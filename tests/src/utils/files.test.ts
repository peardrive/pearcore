import path from 'path';
import { createReadStream } from 'fs';
import { DEFAULT_CHUNK_SIZE } from '@/constants/global.js';
import { describe, it, afterEach, beforeEach, expect, vi } from 'vitest';
import { createSpace } from '@/utils/space.js';
import {
  generateMerkleTree,
  getLeafCount,
  validateMerkleTree,
  verifyMerkleTree,
} from '@/utils/merkletree.js';
import {
  cleanup,
  makeTempDir,
  generateRandomFile,
  createTempDatabase,
  buildTestSpacePayload,
  createNestedFiles,
} from '../../helpers/general.js';
import {
  createFileStream,
  fileExists,
  getFileSize,
  openFile,
  closeFile,
} from '@/utils/system.js';
import { validateHexString } from '@/utils/general.js';
import { hex, hash } from '@/utils/crypto';
import {
  createfileRegistryRecord,
  createDownloadRecord,
  generateFileTreeRecord,
  getDownloadRecord,
  getFileChunk,
  getFileMetaHash,
  getFileRegistryRecord,
  getFileTreeRecord,
  getFileTreeLeafs,
  openFileFromRegistry,
  updateDownloadRecord,
  updateDownloadRecordInBatch,
  setDownloadAsComplete,
  getFileMetaHashFromSource,
  updateFileTreeRecord,
} from '@/utils/files';
import type { Database } from '@/types/database.js';
import type { FileTreeRecord } from '@/utils/files';
import type { MerkleTree } from '@/utils/merkletree.js';

describe('File Utils', () => {
  let filePath: string;
  let fileSize = 1; // MBs
  let spaceId: number;
  let root: string;
  let db: Database;

  beforeEach(async () => {
    root = await makeTempDir();
    const { db: dbInstance } = await createTempDatabase();
    db = dbInstance;

    filePath = path.join(root, 'tempfile');
    await generateRandomFile(filePath, fileSize);

    const spacePayload = await buildTestSpacePayload({ spaceName: 'test' });
    const space = await createSpace(db, spacePayload);
    spaceId = space.spaceId;
  });

  afterEach(async () => {
    await cleanup(root);
  });

  describe('getFileMetaHash', () => {
    it('should generate valid hash for local file', async () => {
      const handler = await openFile(filePath);
      const result = await getFileMetaHash(handler);
      expect(result.length).toBe(64);
      expect(validateHexString(result)).toBe(true);

      await closeFile(handler);
    });
  });

  describe('getFileChunk', () => {
    it('should retrieve each chunk by index and match the leaf hash', async () => {
      const stream = createFileStream(filePath);
      const size = await getFileSize(filePath);
      const tree = await generateMerkleTree({
        stream,
        size,
        chunkSize: DEFAULT_CHUNK_SIZE,
      });

      const leafCount = getLeafCount(size, DEFAULT_CHUNK_SIZE);
      const handler = await openFile(filePath);

      for (let i = 0; i < leafCount; i++) {
        const chunk = await getFileChunk(handler, size, i, DEFAULT_CHUNK_SIZE);
        const chunkHash = hex(hash(chunk));
        const expectedHash = tree.levels[tree.height][i].hash;
        expect(chunkHash).toBe(expectedHash);
      }

      await closeFile(handler);
    });

    it('should throw an erro when the leafIndex is out of bounds', async () => {
      const size = await getFileSize(filePath);
      const handler = await openFile(filePath);

      await expect(
        getFileChunk(handler, size, 100000000, DEFAULT_CHUNK_SIZE),
      ).rejects.toThrow('out of bounds');

      await closeFile(handler);
    });
  });

  describe('generateFileTreeRecord', () => {
    it('should successfully insert Merkle Tree record of file into database', async () => {
      const { registryId } = await generateFileTreeRecord(db, {
        fileSourcePath: filePath,
        spaceId: spaceId,
      });

      const registry = (await getFileRegistryRecord(db, registryId))!;
      expect(registry.id).toBe(registryId);
      expect(registry.fileSourcePath).toBe(filePath);
      expect(registry.spaceId).toBe(spaceId);

      const leafs = await getFileTreeLeafs(db, registryId);
      const fileSize = await getFileSize(filePath);

      const expectedLeafCount = Math.ceil(fileSize / DEFAULT_CHUNK_SIZE);
      expect(leafs.length).toBe(expectedLeafCount);

      const rootHash = registry.rootHash;
      leafs.forEach((leaf, index) => {
        expect(leaf.registryId).toBe(registryId);
        expect(leaf.rootHash).toBe(rootHash);
        expect(validateHexString(leaf.hash)).toBe(true);
        expect(validateHexString(leaf.parentHash!)).toBe(true);
        expect(leaf.leftChildHash).toBeNull();
        expect(leaf.rightChildHash).toBeNull();
        expect(leaf.nodeIndex).toBe(index);
        expect(leaf.leafIndex).toBe(index);
      });
    });
  });

  describe('updateFileTreeRecord', async () => {
    let registryId: number;
    let oldTree: FileTreeRecord;
    let oldMetaHash: string;

    beforeEach(async () => {
      const result = await generateFileTreeRecord(db, {
        fileSourcePath: filePath,
        spaceId: spaceId,
      });

      registryId = result.registryId;

      oldTree = (await getFileTreeRecord(db, registryId))!;
      const registery = (await getFileRegistryRecord(db, registryId))!;
      oldMetaHash = registery.metaHash;
    });

    it('should update all tree fields and delete old indexes when the file content changes', async () => {
      const newFilePath = path.join(root, 'newfile.dat');
      await generateRandomFile(newFilePath, 2); // 2 MB vs original 1 MB

      const stream = createFileStream(newFilePath);
      const size = await getFileSize(newFilePath);
      const newTree = await generateMerkleTree({
        stream,
        size,
        chunkSize: DEFAULT_CHUNK_SIZE,
      });

      const newMetaHash = await getFileMetaHashFromSource(newFilePath);

      await createDownloadRecord(db, {
        tempFilePath: path.join(root, 'temp'),
        finalDestination: path.join(root, 'final'),
        spaceId: spaceId,
        spacePath: '/',
        spaceFilename: 'old.dat',
        rootHash: oldTree.rootHash,
        leafCount: oldTree.leafCount,
        height: oldTree.height,
      });

      await updateFileTreeRecord(db, {
        registryId,
        metaHash: newMetaHash,
        tree: newTree,
      });

      const updatedRegistry = (await getFileRegistryRecord(db, registryId))!;
      expect(updatedRegistry.rootHash).toBe(newTree.rootHash);
      expect(updatedRegistry.metaHash).toBe(newMetaHash);
      expect(updatedRegistry.height).toBe(newTree.levels.length - 1);
      expect(updatedRegistry.leafCount).toBe(
        getLeafCount(size, DEFAULT_CHUNK_SIZE),
      );

      const leafs = await getFileTreeLeafs(db, registryId);
      expect(leafs.length).toBe(updatedRegistry.leafCount);

      const rootHash = updatedRegistry.rootHash;
      leafs.forEach((leaf, index) => {
        expect(leaf.registryId).toBe(registryId);
        expect(leaf.rootHash).toBe(rootHash);
        expect(leaf.leafIndex).toBe(index);
        expect(leaf.nodeIndex).toBe(index);
        expect(validateHexString(leaf.hash)).toBe(true);
      });

      const download = await getDownloadRecord(db, registryId);
      expect(download).not.toBeDefined();
    });
  });

  describe('getFileFromRegistry', () => {
    it('should return valid file handler', async () => {
      const { registryId } = await generateFileTreeRecord(db, {
        fileSourcePath: filePath,
        spaceId: spaceId,
      });

      const handler = await openFileFromRegistry(db, registryId);
      expect(handler).toBeDefined();

      await closeFile(handler);
    });

    it('should throw error when the file does not exists', async () => {
      const nonExistentPath = path.join(root, 'does-not-exist.dat');
      const spacePayload2 = await buildTestSpacePayload({
        spaceName: 'missing',
      });
      const space2 = await createSpace(db, spacePayload2);
      const metaHash2 = 'a'.repeat(32); // dummy
      const { registryId: missingId } = await createfileRegistryRecord(db, {
        fileSourcePath: nonExistentPath,
        spaceId: space2.spaceId,
        spacePath: '/',
        spaceFilename: 'missing.dat',
        rootHash: '0'.repeat(64),
        metaHash: metaHash2,
        leafCount: 1,
        height: 0,
      });
      // Ensure the file doesn't exist
      expect(await fileExists(nonExistentPath)).toBe(false);

      await expect(openFileFromRegistry(db, missingId)).rejects.toThrow(
        /file source is not available for registry/,
      );
    });
  });

  describe('getFileTreeRecord', () => {
    let registryId: number;

    beforeEach(async () => {
      const result = await generateFileTreeRecord(db, {
        fileSourcePath: filePath,
        spaceId: spaceId,
      });

      registryId = result.registryId;
    });

    it('should retrieve the Merkle tree and pass validation and verification', async () => {
      const tree = (await getFileTreeRecord(db, registryId))!;

      const validationResult = validateMerkleTree(tree);
      expect(validationResult.isValid).toBe(true);

      const verificationResult = verifyMerkleTree(tree);
      expect(verificationResult.isValid).toBe(true);
    });

    it('should return null if no records exist for the registryId', async () => {
      const nonExistentId = 999999;
      const tree = await getFileTreeRecord(db, nonExistentId);
      expect(tree).toBeNull();
    });

    it('should correctly handle an empty file (size 0)', async () => {
      const emptyFilePath = path.join(root, 'emptyfile');
      await generateRandomFile(emptyFilePath, 0);

      const result = await generateFileTreeRecord(db, {
        fileSourcePath: emptyFilePath,
        spaceId: spaceId,
      });

      const tree = (await getFileTreeRecord(db, result.registryId))!;
      expect(tree).not.toBeNull();
      expect(tree.height).toBe(0);
      expect(tree.leafCount).toBe(1);
      expect(tree.levels.length).toBe(1);
      expect(tree.levels[0].length).toBe(1);

      const validationResult = validateMerkleTree(tree);
      expect(validationResult.isValid).toBe(true);

      const verificationResult = verifyMerkleTree(tree);
      expect(verificationResult.isValid).toBe(true);
    });
  });

  describe('Download Utils', () => {
    let tree: MerkleTree;
    let tempFilePath: string;
    let destinationFilePath: string;
    const spaceDirectoryPath = '/space';
    const spaceFilename = 'foo.mp4';

    beforeEach(async () => {
      const stream = createFileStream(filePath);
      const size = await getFileSize(filePath);
      tree = await generateMerkleTree({
        stream: stream,
        size: size,
        chunkSize: DEFAULT_CHUNK_SIZE,
      });

      tempFilePath = path.join(root, 'download.temp.file');
      destinationFilePath = path.join(root, 'final.file');
    });

    describe('createDownloadRecord', () => {
      it('should create file registry and downlaod record', async () => {
        const { registryId } = await createDownloadRecord(db, {
          tempFilePath: tempFilePath,
          finalDestination: destinationFilePath,
          spaceId: spaceId,
          spacePath: spaceDirectoryPath,
          spaceFilename: spaceFilename,
          rootHash: tree.rootHash,
          leafCount: getLeafCount(fileSize, DEFAULT_CHUNK_SIZE),
          height: tree.levels.length - 1,
        });

        await expect(fileExists(tempFilePath)).resolves.toBe(true);
        await expect(getFileSize(tempFilePath)).resolves.toBe(0);

        const registry = (await getFileRegistryRecord(db, registryId))!;
        expect(registry).toBeDefined();
        expect(registry.fileSourcePath).toBe(tempFilePath);
        expect(registry.rootHash).toBe(tree.rootHash);
        expect(registry.spaceId).toBe(spaceId);

        const download = (await getDownloadRecord(db, registryId))!;
        expect(download).toBeDefined();
        expect(download.registryId).toBe(registryId);
        expect(download.lastPushedLeaf).toBe(-1);
        expect(download.finalDestination).toBe(destinationFilePath);
      });
    });

    describe('updateDownloadRecord', () => {
      it('should write leaf chunk at correct offset and update record', async () => {
        const { registryId } = await createDownloadRecord(db, {
          tempFilePath: tempFilePath,
          finalDestination: destinationFilePath,
          spaceId: spaceId,
          spacePath: spaceDirectoryPath,
          spaceFilename: spaceFilename,
          rootHash: tree.rootHash,
          leafCount: getLeafCount(fileSize, DEFAULT_CHUNK_SIZE),
          height: tree.levels.length - 1,
        });

        const registry = (await getFileRegistryRecord(db, registryId))!;
        const metaHash = registry.metaHash;

        const sourceHandler = await openFile(filePath);
        const size = await getFileSize(filePath);

        const leafIndex = 0;
        const writeHandler = await openFile(tempFilePath);
        const leafContent = await getFileChunk(
          sourceHandler,
          size,
          leafIndex,
          DEFAULT_CHUNK_SIZE,
        );

        await updateDownloadRecord(db, {
          registryId,
          leafIndex,
          leafContent,
          fileHandler: writeHandler,
        });

        const tempFileSize = await getFileSize(tempFilePath);
        const buffer = await getFileChunk(
          writeHandler,
          tempFileSize,
          0,
          DEFAULT_CHUNK_SIZE,
        );
        const bufferHash = hex(hash(buffer));

        // ensure locally written buffer has same hash as the tree's leaf
        expect(bufferHash).toEqual(tree.levels[tree.height][leafIndex].hash);

        // ensure download record has been updated
        const download = (await getDownloadRecord(db, registryId))!;
        expect(download.lastPushedLeaf).toBe(leafIndex);

        // ensure file registy has been updated
        const updatedMetaHash = await getFileMetaHash(writeHandler);
        const updatedRegistry = (await getFileRegistryRecord(db, registryId))!;
        expect(updatedRegistry.metaHash).toEqual(updatedMetaHash);

        // close file handlers
        await closeFile(writeHandler);
        await closeFile(sourceHandler);
      });
    });

    describe('updateDownloadRecordInBatch', () => {
      it('should write a contiguous batch of leaves and update records once', async () => {
        const leafCount = getLeafCount(fileSize, DEFAULT_CHUNK_SIZE);
        const { registryId } = await createDownloadRecord(db, {
          tempFilePath: tempFilePath,
          finalDestination: destinationFilePath,
          spaceId: spaceId,
          spacePath: spaceDirectoryPath,
          spaceFilename: spaceFilename,
          rootHash: tree.rootHash,
          leafCount,
          height: tree.levels.length - 1,
        });

        const sourceHandler = await openFile(filePath);
        const size = await getFileSize(filePath);
        const writeHandler = await openFile(tempFilePath);

        // Use a non-zero starting leaf so offsets are derived from
        // lastLeafIndex and the batch length rather than assuming index 0.
        const leafIndexes = [1, 2, 3];
        const chunks = await Promise.all(
          leafIndexes.map((leafIndex) =>
            getFileChunk(sourceHandler, size, leafIndex, DEFAULT_CHUNK_SIZE),
          ),
        );
        const lastLeafIndex = leafIndexes[leafIndexes.length - 1];

        const updateSpy = vi.spyOn(db, 'update');
        await updateDownloadRecordInBatch(db, {
          registryId,
          chunks,
          lastLeafIndex,
          fileHandler: writeHandler,
        });

        // One update for downloadRecord.lastPushedLeaf and one for the
        // registry metaHash, regardless of the number of chunks in the batch.
        expect(updateSpy).toHaveBeenCalledTimes(2);
        updateSpy.mockRestore();

        const tempFileSize = await getFileSize(tempFilePath);
        for (const leafIndex of leafIndexes) {
          const written = await getFileChunk(
            writeHandler,
            tempFileSize,
            leafIndex,
            DEFAULT_CHUNK_SIZE,
          );
          expect(hex(hash(written))).toEqual(
            tree.levels[tree.height][leafIndex].hash,
          );
        }

        const download = (await getDownloadRecord(db, registryId))!;
        expect(download.lastPushedLeaf).toBe(lastLeafIndex);

        const updatedMetaHash = await getFileMetaHash(writeHandler);
        const updatedRegistry = (await getFileRegistryRecord(db, registryId))!;
        expect(updatedRegistry.metaHash).toEqual(updatedMetaHash);

        await closeFile(writeHandler);
        await closeFile(sourceHandler);
      });

      it('should do nothing for an empty batch', async () => {
        const { registryId } = await createDownloadRecord(db, {
          tempFilePath: tempFilePath,
          finalDestination: destinationFilePath,
          spaceId: spaceId,
          spacePath: spaceDirectoryPath,
          spaceFilename: spaceFilename,
          rootHash: tree.rootHash,
          leafCount: getLeafCount(fileSize, DEFAULT_CHUNK_SIZE),
          height: tree.levels.length - 1,
        });
        const writeHandler = await openFile(tempFilePath);
        const writeSpy = vi.spyOn(writeHandler, 'write');
        const updateSpy = vi.spyOn(db, 'update');

        await updateDownloadRecordInBatch(db, {
          registryId,
          chunks: [],
          lastLeafIndex: 0,
          fileHandler: writeHandler,
        });

        expect(writeSpy).not.toHaveBeenCalled();
        expect(updateSpy).not.toHaveBeenCalled();
        writeSpy.mockRestore();
        updateSpy.mockRestore();

        const download = (await getDownloadRecord(db, registryId))!;
        expect(download.lastPushedLeaf).toBe(-1);

        await closeFile(writeHandler);
      });
    });

    describe('setDownloadAsComplete', () => {
      it('should sucessfully move download record into final completion stage', async () => {
        const { registryId } = await createDownloadRecord(db, {
          tempFilePath: tempFilePath,
          finalDestination: destinationFilePath,
          spaceId: spaceId,
          spacePath: spaceDirectoryPath,
          spaceFilename: spaceFilename,
          rootHash: tree.rootHash,
          leafCount: getLeafCount(fileSize, DEFAULT_CHUNK_SIZE),
          height: tree.levels.length - 1,
        });

        // read handler for the source file
        const sourceHandler = await openFile(filePath);
        const sourceFileSize = await getFileSize(filePath);

        // write handler for the download
        const writeHandler = await openFile(tempFilePath);

        const leafs = tree.levels[tree.height];

        // update the download record through all the leafs from the original file.
        for (const leafNode of leafs) {
          const leafIndex = leafNode.leafIndex!;
          const leafContent = await getFileChunk(
            sourceHandler,
            sourceFileSize,
            leafIndex,
            DEFAULT_CHUNK_SIZE,
          );

          await updateDownloadRecord(db, {
            registryId,
            leafIndex,
            leafContent,
            fileHandler: writeHandler,
          });
        }

        await setDownloadAsComplete(db, registryId);
        // ensure file sucessfully has moved to correct destination
        await expect(fileExists(tempFilePath)).resolves.toBe(false);

        await closeFile(writeHandler);
        await closeFile(sourceHandler);

        const destinationFileHandler = await openFile(destinationFilePath);
        const destinationfileSize = await getFileSize(destinationFilePath);

        const finalMetaHash = await getFileMetaHash(destinationFileHandler);
        const completedFileRegistry = (await getFileRegistryRecord(
          db,
          registryId,
        ))!;

        // ensure metadata hash stays consistent witht the file registry
        expect(completedFileRegistry.metaHash).toEqual(finalMetaHash);
        expect(destinationfileSize).toEqual(sourceFileSize);

        const stream = await createReadStream(
          completedFileRegistry.fileSourcePath,
        );
        const destinationTree = await generateMerkleTree({
          stream: stream,
          size: destinationfileSize,
          chunkSize: DEFAULT_CHUNK_SIZE,
        });

        // ensure the file root hash is consistent with the registry
        expect(destinationTree.rootHash).toEqual(
          completedFileRegistry.rootHash,
        );

        await closeFile(destinationFileHandler);
      });
    });
  });
});
