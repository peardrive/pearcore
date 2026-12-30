import path from 'path';
import * as EVENTS from '@/constants/events.js';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { MockCoreFactory } from '../../../../helpers/mock.js';
import { cleanup, generateRandomFile, makeTempDir } from '../../../../helpers/general.js';
import {
  generateFileTreeRecord,
  queryFileRegistryRecords,
  createDownloadRecord,
  listDownloadRecords,
  getTemporarySourcePathForSpaceFile,
  getFileRegistryRecord,
  keepRegistryPaths,
  keptRootsOf,
  setKeptRoots,
} from '@/utils/files';
import {
  deleteFile,
  getFileSize,
  createFileStream,
} from '@/utils/system.js';
import { generateMerkleTree } from '@/utils/merkletree.js';
import { FileEventBroadcaster } from '@/managers/files/components/events.js';
import { LocalFileRegistry } from '@/managers/files/components/registry.js';
import { FilePipelineManager } from '@/managers/files/components/pipelines.js';
import { SpaceDownloadTask } from '@/managers/files/components/download.js';
import { LocalFileWatcher } from '@/managers/files/components/watcher.js';
import { FileRecords } from '@/managers/files/components/records.js';
import type {
  ProgressSnapshot,
  ProgressTracker,
} from '@/managers/files/components/progress.js';

describe('LocalFileRegistry', () => {
  let factory: any;
  let core: any = null;
  let broadcaster: any = null;
  let localFileRegistry: any = null;
  let temporaryDirectory: any = null;
  let filePath: any = null;
  let space: any = null;
  let db: any = null;
  let fileWatcher: any = null;
  let fileRecords: any = null;

  beforeEach(async () => {
    factory = new MockCoreFactory();
    await factory.init();

    core = await factory.createCore();
    temporaryDirectory = await makeTempDir();

    filePath = path.join(temporaryDirectory, 'test.txt');
    await generateRandomFile(filePath, 1); // 1MB

    space = await core.space.create({ spaceName: 'testspace' });
    db = core.managers.session.getDatabase().db;
    fileRecords = new FileRecords(core.emitter, {
      sessionManager: core.managers.session,
    });

    broadcaster = new FileEventBroadcaster(core.emitter, {
      sessionManager: core.managers.session,
      socketManager: core.managers.sockets,
      messageManager: core.managers.message,
    });

    fileWatcher = new LocalFileWatcher();

    localFileRegistry = new LocalFileRegistry(core.emitter, {
      sessionManager: core.managers.session,
      fileRecords: fileRecords,
      fileEventBroadcaster: broadcaster,
      pipelines: new FilePipelineManager(),
      fileWatcher: fileWatcher,
    });
  });

  afterEach(async () => {
    await localFileRegistry.stop();
    await fileWatcher.close();
    await localFileRegistry.pipelines.stop();
    await broadcaster.flush();
    await cleanup(temporaryDirectory);
    await factory.cleanup();
  });

  describe('init', () => {
    it('should load existing registries and add them to file records and broadcast to network', async () => {
      const { registryId } = await generateFileTreeRecord(db, {
        fileSourcePath: filePath,
        spacePath: '/',
        spaceFilename: 'file.txt',
        spaceId: 1,
      });

      const addSpy = vi.spyOn(fileRecords, 'add');
      const broadcastSpy = vi.spyOn(
        localFileRegistry.fileEventBroadcaster,
        'add',
      );

      await localFileRegistry.init();
      await localFileRegistry.whenIdle();

      expect(addSpy).toHaveBeenCalledTimes(1);

      const addedRecord: any = addSpy.mock.calls[0][0];
      expect(addedRecord.path).toBe('/file.txt');
      expect(addedRecord.rootHash).toBeDefined();

      expect(broadcastSpy).toHaveBeenCalledTimes(1);
      expect(broadcastSpy).toHaveBeenCalledWith(
        EVENTS.SpaceFileEventOptions.ADD,
        expect.objectContaining({ path: '/file.txt' }),
      );
    });

    it('should delete registry if the source file does not exist', async () => {
      const { registryId } = await generateFileTreeRecord(db, {
        fileSourcePath: filePath,
        spacePath: '/',
        spaceFilename: 'file.txt',
        spaceId: 1,
      });

      await deleteFile(filePath);
      await localFileRegistry.init();
      await localFileRegistry.whenIdle();

      const list = await queryFileRegistryRecords(db, {});
      expect(list.length).toBe(0);
    });

    it('should keep a registry whose folder is not named in this run', async () => {
      const { registryId } = await generateFileTreeRecord(db, {
        fileSourcePath: filePath,
        spacePath: '/',
        spaceFilename: 'file.txt',
        spaceId: 1,
      });

      // stored by a run that named `data`; this run does not name it
      const roots = keptRootsOf(db);
      setKeptRoots(db, { data: temporaryDirectory });
      await keepRegistryPaths(db);
      setKeptRoots(db, {});

      const addSpy = vi.spyOn(fileRecords, 'add');
      await localFileRegistry.init();
      await localFileRegistry.whenIdle();

      const registry = await getFileRegistryRecord(db, registryId);
      expect(registry?.fileSourcePath).toBe('@data/test.txt');
      expect(addSpy).not.toHaveBeenCalled();

      // the run that names the folder again finds the file
      setKeptRoots(db, { data: temporaryDirectory });
      expect((await getFileRegistryRecord(db, registryId))?.fileSourcePath).toBe(
        filePath,
      );
      setKeptRoots(db, roots);
    });

    it('should keep a download whose folder is not named in this run', async () => {
      const roots = keptRootsOf(db);
      setKeptRoots(db, { data: temporaryDirectory });
      const { registryId } = await createDownloadRecord(db, {
        tempFilePath: path.join(temporaryDirectory, 'partial', 'icon.png'),
        finalDestination: path.join(temporaryDirectory, 'final.icon.png'),
        spaceId: 1,
        spacePath: '/',
        spaceFilename: 'icon.png',
        rootHash: 'd'.repeat(64),
        leafCount: 1,
        height: 0,
      });
      setKeptRoots(db, {});

      await expect(core.managers.spaceFiles.init()).resolves.toBeUndefined();

      expect(await listDownloadRecords(db)).toHaveLength(1);
      expect(await getFileRegistryRecord(db, registryId)).toBeTruthy();
      setKeptRoots(db, roots);
    });

    // A download cut off by an app reinstall left a record whose half-written file was gone. Resuming it threw
    // inside SpaceFileManager.init, and opening the account failed at every start.
    it('should drop a download whose temporary file is gone and keep opening', async () => {
      const tempFilePath = path.join(temporaryDirectory, 'gone', 'icon.png');
      const { registryId } = await createDownloadRecord(db, {
        tempFilePath,
        finalDestination: path.join(temporaryDirectory, 'final.icon.png'),
        spaceId: 1,
        spacePath: '/',
        spaceFilename: 'icon.png',
        rootHash: 'c'.repeat(64),
        leafCount: 1,
        height: 0,
      });
      await deleteFile(tempFilePath);

      await expect(core.managers.spaceFiles.init()).resolves.toBeUndefined();

      expect(await listDownloadRecords(db)).toEqual([]);
      expect(await getFileRegistryRecord(db, registryId)).toBeFalsy();
    });

    // Whatever makes one resume fail, it is that download that is dropped: the others resume, and the account opens.
    it('should drop only the download that fails to resume and resume the others', async () => {
      const make = (name: string) =>
        createDownloadRecord(db, {
          tempFilePath: path.join(temporaryDirectory, 'partial', name),
          finalDestination: path.join(temporaryDirectory, `final.${name}`),
          spaceId: 1,
          spacePath: '/',
          spaceFilename: name,
          rootHash: name[0].repeat(64),
          leafCount: 1,
          height: 0,
        });
      const broken = await make('a.md');
      const fine = await make('b.md');
      const setRecord = vi
        .spyOn(SpaceDownloadTask.prototype, 'setRecord')
        .mockImplementationOnce(async () => {
          throw new Error('cannot resume');
        });
      const start = vi.spyOn(SpaceDownloadTask.prototype, 'start').mockResolvedValue(undefined as any);

      await expect(core.managers.spaceFiles.init()).resolves.toBeUndefined();

      expect(setRecord).toHaveBeenCalledTimes(2);
      expect(start).toHaveBeenCalledTimes(1);
      expect((await listDownloadRecords(db)).map((r: any) => r.registryId)).toEqual([fine.registryId]);
      expect(await getFileRegistryRecord(db, broken.registryId)).toBeFalsy();
      setRecord.mockRestore();
      start.mockRestore();
    });

    it('should skip registry if download record exists', async () => {
      const topic = 'a'.repeat(64);

      const { directory, username } = core.managers.session.getAccount();
      const temporaryPath = getTemporarySourcePathForSpaceFile({
        root: directory,
        username,
        topic: topic,
        spaceFilePath: '/file.txt',
        rootHash: 'b'.repeat(64),
      });

      const size = await getFileSize(filePath);
      const stream = createFileStream(filePath);
      const tree = await generateMerkleTree({ stream, size });

      const { registryId } = await createDownloadRecord(db, {
        tempFilePath: temporaryPath,
        finalDestination: path.join(temporaryDirectory, 'final.file.txt'),
        spaceId: 1,
        spacePath: '/',
        spaceFilename: 'file.txt',
        rootHash: tree.rootHash,
        leafCount: tree.levels[tree.height].length,
        height: tree.height,
      });

      const addSpy = vi.spyOn(fileRecords, 'add');

      await localFileRegistry.init();
      await localFileRegistry.whenIdle();

      expect(addSpy).not.toHaveBeenCalled();

      const fileList = fileRecords.get(topic);
      expect(Object.keys(fileList).length).toBe(0);
    });
  });

  describe('onChangeEvent', () => {
    it('should update registry if the file content has been changed', async () => {
      const { registryId } = await generateFileTreeRecord(db, {
        fileSourcePath: filePath,
        spacePath: '/',
        spaceFilename: 'file.txt',
        spaceId: 1,
      });

      // retrieve the original metaHash
      const originalRegistry = await getFileRegistryRecord(db, registryId);
      const addSpy = vi.spyOn(localFileRegistry.fileEventBroadcaster, 'add');

      // set short backoff for testing
      const session = core.managers.session;
      session.set('files.localChangeBackoff', {
        baseDelay: 10,
        maxDelay: 15,
        backoffIncrement: 1,
      });

      // change the file content (from 1MB size to 2MB)
      await generateRandomFile(filePath, 2);

      await localFileRegistry.init();
      await localFileRegistry.whenIdle();
      await localFileRegistry.onChangeEvent(filePath);

      // wait until the file-indexing settles
      await new Promise((resolve) => setTimeout(resolve, 100));

      // check file records to be updated with new registry record
      const updatedRegistry = (await getFileRegistryRecord(db, registryId))!;
      const spaceFile = fileRecords.get(
        space.topicHash,
      )['/file.txt'];
      const finalRootHash = Object.keys(spaceFile)[0];
      expect(finalRootHash).toBe(updatedRegistry.rootHash);

      expect(addSpy).toHaveBeenCalled();
    });

    it('should increase delay on rapid changes and only run indexing once after last change', async () => {
      vi.useFakeTimers();

      const session = core.managers.session;
      session.set('files.localChangeBackoff', {
        baseDelay: 100,
        maxDelay: 500,
        backoffIncrement: 150,
      });

      await generateFileTreeRecord(db, {
        fileSourcePath: filePath,
        spacePath: '/',
        spaceFilename: 'file.txt',
        spaceId: 1,
      });
      await localFileRegistry.init();
      await localFileRegistry.whenIdle();

      const processSpy = vi.spyOn(localFileRegistry, 'processFileIndex');

      for (let i = 0; i < 3; i++) {
        await generateRandomFile(filePath, 2 + i);
        await localFileRegistry.onChangeEvent(filePath);
        vi.advanceTimersByTime(50); // less than baseDelay
      }

      expect(processSpy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(400);
      expect(processSpy).toHaveBeenCalledTimes(1);

      vi.useRealTimers();
    });

    it('should run one follow-up index when a change occurs during active indexing', async () => {
      vi.useFakeTimers();

      const session = core.managers.session;
      session.set('files.localChangeBackoff', {
        baseDelay: 100,
        maxDelay: 500,
        backoffIncrement: 150,
      });

      await generateFileTreeRecord(db, {
        fileSourcePath: filePath,
        spacePath: '/',
        spaceFilename: 'file.txt',
        spaceId: 1,
      });
      await localFileRegistry.init();
      await localFileRegistry.whenIdle();

      const originalProcess = localFileRegistry.processFileIndex;
      const processSpy = vi
        .spyOn(localFileRegistry, 'processFileIndex')
        .mockImplementation(async function (...args) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          return originalProcess.apply(this, args);
        });

      await generateRandomFile(filePath, 2);
      await localFileRegistry.onChangeEvent(filePath);

      // this will trigger initial indexing
      vi.advanceTimersByTime(100);

      await generateRandomFile(filePath, 3);
      await localFileRegistry.onChangeEvent(filePath);

      // finish the indexing and allow a follow-up
      vi.advanceTimersByTime(300);
      expect(processSpy).toHaveBeenCalledTimes(2);
      expect(localFileRegistry.pendingAfterIndex.get(filePath)).toBeUndefined();

      vi.useRealTimers();
    });
  });

  describe('cooldown tracking', () => {
    it('tracks only files that received a change event', async () => {
      await generateFileTreeRecord(db, {
        fileSourcePath: filePath,
        spacePath: '/',
        spaceFilename: 'file.txt',
        spaceId: 1,
      });

      await localFileRegistry.init();
      await localFileRegistry.whenIdle();

      // startup reconciliation indexes every registry; it must not create
      // cooldown entries for files that never changed
      expect(localFileRegistry.listCooldownStates()).toHaveLength(0);

      const session = core.managers.session;
      session.set('files.localChangeBackoff', {
        baseDelay: 10,
        maxDelay: 15,
        backoffIncrement: 1,
      });

      await generateRandomFile(filePath, 2);
      await localFileRegistry.onChangeEvent(filePath);

      const state = localFileRegistry.getCooldownState(filePath);
      expect(state).toBeDefined();
      expect(state!.status).toBe('scheduled');
      expect(state!.changeCount).toBe(1);

      // path-scoped queries never enumerate other files
      expect(localFileRegistry.getCooldownStates([filePath])).toHaveLength(1);
      expect(
        localFileRegistry.getCooldownStates(['/not-tracked']),
      ).toHaveLength(0);

      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    it('cancels an in-flight pass when a change arrives', async () => {
      await generateFileTreeRecord(db, {
        fileSourcePath: filePath,
        spacePath: '/',
        spaceFilename: 'file.txt',
        spaceId: 1,
      });

      await localFileRegistry.init();
      await localFileRegistry.whenIdle();

      const cancelSpy = vi.spyOn(localFileRegistry.indexing, 'cancel');

      await generateRandomFile(filePath, 2);
      await localFileRegistry.onChangeEvent(filePath);

      expect(cancelSpy).toHaveBeenCalledWith(filePath);

      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    it('reports pending until a changed file has been re-indexed', async () => {
      await generateFileTreeRecord(db, {
        fileSourcePath: filePath,
        spacePath: '/',
        spaceFilename: 'file.txt',
        spaceId: 1,
      });

      await localFileRegistry.init();
      await localFileRegistry.whenIdle();

      expect(localFileRegistry.getFileIndexingState(filePath)).toBe('idle');

      const session = core.managers.session;
      session.set('files.localChangeBackoff', {
        baseDelay: 10,
        maxDelay: 15,
        backoffIncrement: 1,
      });

      await generateRandomFile(filePath, 2);
      await localFileRegistry.onChangeEvent(filePath);

      expect(localFileRegistry.getFileIndexingState(filePath)).toBe('pending');
      expect(localFileRegistry.isFileIndexing(filePath)).toBe(true);

      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(localFileRegistry.getFileIndexingState(filePath)).toBe('idle');
      expect(localFileRegistry.isFileIndexing(filePath)).toBe(false);
    });

    it('clears cooldown state when the file is deleted', async () => {      await generateFileTreeRecord(db, {
        fileSourcePath: filePath,
        spacePath: '/',
        spaceFilename: 'file.txt',
        spaceId: 1,
      });

      await localFileRegistry.init();
      await localFileRegistry.whenIdle();

      const session = core.managers.session;
      session.set('files.localChangeBackoff', {
        baseDelay: 10,
        maxDelay: 15,
        backoffIncrement: 1,
      });

      await generateRandomFile(filePath, 2);
      await localFileRegistry.onChangeEvent(filePath);

      expect(localFileRegistry.getCooldownState(filePath)).toBeDefined();

      await deleteFile(filePath);
      await localFileRegistry.onDeleteEvent(filePath);

      expect(localFileRegistry.getCooldownState(filePath)).toBeUndefined();
    });
  });

  describe('onDeleteEvent', () => {
    it('should remove registry if the file has been deleted', async () => {
      const { registryId } = await generateFileTreeRecord(db, {
        fileSourcePath: filePath,
        spacePath: '/',
        spaceFilename: 'file.txt',
        spaceId: 1,
      });

      const addSpy = vi.spyOn(localFileRegistry.fileEventBroadcaster, 'add');
      const fileListRemoveSpy = vi.spyOn(
        fileRecords,
        'remove',
      );

      await localFileRegistry.init();
      await localFileRegistry.whenIdle();
      await deleteFile(filePath);
      await localFileRegistry.onDeleteEvent(filePath);

      const registryList = await queryFileRegistryRecords(db, {});
      expect(registryList.length).toBe(0);
      expect(addSpy).toHaveBeenCalled();
      expect(fileListRemoveSpy).toHaveBeenCalled();
    });
  });

  describe('add', () => {
    it('should create new registry and broadcast to the space', async () => {
      const addSpy = vi.spyOn(fileRecords, 'add');
      const broadcastSpy = vi.spyOn(
        localFileRegistry.fileEventBroadcaster,
        'add',
      );

      await localFileRegistry.init();
      await localFileRegistry.whenIdle();

      const registryId = await localFileRegistry.add({
        spaceId: 1,
        spacePath: '/docs',
        spaceFilename: 'file.txt',
        fileSourcePath: filePath,
      });

      const registry = (await getFileRegistryRecord(db, registryId))!;
      expect(registry).toBeDefined();
      expect(registry.fileSourcePath).toBe(filePath);
      expect(registry.spaceId).toBe(1);
      expect(registry.spacePath).toBe('/docs');
      expect(registry.spaceFilename).toBe('file.txt');

      expect(addSpy).toHaveBeenCalledTimes(1);
      const addedRecord: any = addSpy.mock.calls[0][0];
      expect(addedRecord.path).toBe('/docs/file.txt');
      expect(addedRecord.rootHash).toBe(registry.rootHash);

      expect(broadcastSpy).toHaveBeenCalledWith(
        EVENTS.SpaceFileEventOptions.ADD,
        expect.objectContaining({
          path: '/docs/file.txt',
          rootHash: registry.rootHash,
        }),
      );
    });
  });

  describe('remove', () => {
    it('should delete the registry and broadcast to the space', async () => {
      await localFileRegistry.init();
      await localFileRegistry.whenIdle();

      const removeSpy = vi.spyOn(
        fileRecords,
        'remove',
      );
      const broadcastSpy = vi.spyOn(
        localFileRegistry.fileEventBroadcaster,
        'add',
      );

      const registryId = await localFileRegistry.add({
        spaceId: 1,
        spacePath: '/docs/',
        spaceFilename: 'to-delete.txt',
        fileSourcePath: filePath,
      });

      const { rootHash } = (await getFileRegistryRecord(db, registryId))!;

      await localFileRegistry.delete({ registryId });

      const registry = (await getFileRegistryRecord(db, registryId))!;
      expect(registry).toBeUndefined();

      expect(removeSpy).toHaveBeenCalledTimes(1);
      const removeRecord: any = removeSpy.mock.calls[0][0];
      expect(removeRecord.path).toBe('/docs/to-delete.txt');
      expect(removeRecord.rootHash).toBe(rootHash);

      expect(broadcastSpy).toHaveBeenCalledWith(
        EVENTS.SpaceFileEventOptions.REMOVE,
        expect.objectContaining({
          path: '/docs/to-delete.txt',
          rootHash: rootHash,
        }),
      );
    });
  });

  describe('progress tracking', () => {
    it('should have no active trackers when idle', async () => {
      await localFileRegistry.init();
      await localFileRegistry.whenIdle();
      expect(localFileRegistry.progressTrackers.size).toBe(0);
      expect(localFileRegistry.getProgressTracker(filePath)).not.toBeDefined();
    });

    it('should track progress while add() is indexing', async () => {
      await localFileRegistry.init();
      await localFileRegistry.whenIdle();

      const snapshots: ProgressSnapshot[] = [];
      let trackerWasRegistered = false;

      const addPromise = localFileRegistry.add({
        spaceId: 1,
        spacePath: '/docs',
        spaceFilename: 'file.txt',
        fileSourcePath: filePath,
        onIndexingStart: (tracker: ProgressTracker) => {
          // Indexing can finish faster than a poll interval, so capture the
          // registration while the callback is still inside add().
          trackerWasRegistered =
            localFileRegistry.getProgressTracker(filePath) === tracker;
          tracker.on('progress', (snapshot: ProgressSnapshot) =>
            snapshots.push(snapshot),
          );
        },
      });

      await addPromise;

      expect(trackerWasRegistered).toBe(true);

      expect(localFileRegistry.progressTrackers.has(filePath)).toBe(false);
      expect(localFileRegistry.getProgressTracker(filePath)).not.toBeDefined();

      expect(snapshots.length).toBeGreaterThan(0);

      const last = snapshots[snapshots.length - 1];
      expect(last.percent).toBe(100);
      expect(last.contributions).toEqual([{ source: 'local', percent: 100 }]);
    });

    it('should track progress during scheduled re-indexing after a file change, and dispose it after', async () => {
      await generateFileTreeRecord(db, {
        fileSourcePath: filePath,
        spacePath: '/',
        spaceFilename: 'file.txt',
        spaceId: 1,
      });

      const session = core.managers.session;
      session.set('files.localChangeBackoff', {
        baseDelay: 10,
        maxDelay: 15,
        backoffIncrement: 1,
      });

      await localFileRegistry.init();
      await localFileRegistry.whenIdle();

      await generateRandomFile(filePath, 2);

      // Indexing can finish faster than the poll interval. A spy on `set`
      // records the registration permanently, so the assertion cannot miss it.
      const trackerSet = vi.spyOn(localFileRegistry.progressTrackers, 'set');

      await localFileRegistry.onChangeEvent(filePath);

      await vi.waitFor(
        () => {
          expect(trackerSet).toHaveBeenCalledWith(filePath, expect.anything());
        },
        { timeout: 3000, interval: 10 },
      );

      await vi.waitFor(
        () => {
          expect(localFileRegistry.progressTrackers.has(filePath)).toBe(false);
        },
        { timeout: 3000, interval: 10 },
      );

      trackerSet.mockRestore();
      expect(localFileRegistry.getProgressTracker(filePath)).not.toBeDefined();
    });
  });

  describe('re-initialization', () => {
    it('keeps the indexing slots and can reconcile again after stop', async () => {
      await generateFileTreeRecord(db, {
        fileSourcePath: filePath,
        spacePath: '/',
        spaceFilename: 'file.txt',
        spaceId: 1,
      });

      await localFileRegistry.init();
      await localFileRegistry.whenIdle();

      const indexing = localFileRegistry.indexing;
      const slots = (indexing as any).slots;

      await localFileRegistry.stop();

      expect(indexing.pending).toBe(0);
      expect(indexing.active).toBe(0);
      expect((indexing as any).slots).toBe(slots);
      expect(localFileRegistry.cooldowns.size).toBe(0);
      expect(localFileRegistry.indexingInProgress.size).toBe(0);
      expect(localFileRegistry.pendingAfterIndex.size).toBe(0);
      expect(localFileRegistry.progressTrackers.size).toBe(0);

      const addSpy = vi.spyOn(fileRecords, 'add');

      await localFileRegistry.init();
      await localFileRegistry.whenIdle();

      expect(addSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('watcher lifecycle', () => {
    it('should wait for in-flight watcher handlers before stop resolves', async () => {
      await localFileRegistry.init();
      await localFileRegistry.whenIdle();

      let releaseHandler!: () => void;
      const handler = new Promise<void>((resolve) => {
        releaseHandler = resolve;
      });
      localFileRegistry.onChangeEvent = vi.fn(() => handler);

      fileWatcher.emit('change', filePath);

      let stopped = false;
      const stopPromise = localFileRegistry.stop().then(() => {
        stopped = true;
      });

      await new Promise((resolve) => setImmediate(resolve));
      expect(stopped).toBe(false);

      releaseHandler();
      await stopPromise;

      expect(stopped).toBe(true);
      expect(localFileRegistry.pendingWatcherOperations.size).toBe(0);
    });

    it('should not surface rejected watcher handlers as unhandled rejections', async () => {
      await localFileRegistry.init();
      await localFileRegistry.whenIdle();

      localFileRegistry.onChangeEvent = vi.fn(async () => {
        throw new Error('handler failed');
      });

      fileWatcher.emit('change', filePath);

      await expect(localFileRegistry.stop()).resolves.toBeUndefined();
      expect(localFileRegistry.pendingWatcherOperations.size).toBe(0);
    });
  });
});
