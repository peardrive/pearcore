import path from 'path';
import { createReadStream } from 'fs';
import * as EVENTS from '@/constants/events.js';
import { describe, expect, it, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { MockCoreFactory } from '../../../../helpers/mock.js';
import { cleanup, generateRandomFile, makeTempDir } from '../../../../helpers/general.js';
import { waitForEvent } from '../../../../helpers/file.js';
import {
  createFileStream,
  closeFile,
  getFileSize,
} from '@/utils/system.js';
import { generateMerkleTree } from '@/utils/merkletree.js';
import { parseFilePath } from '@/utils/parsers.js';
import { DEFAULT_CHUNK_SIZE } from '@/constants/global.js';
import {
  getDownloadRecord,
  getFileTreeRecord,
  queryFileRegistryRecords,
} from '@/utils/files';
import { DEFAULT_DOWNLOAD_ADVERTISEMENT } from '@/managers/session.js';

describe('SpaceDownloadTask', () => {
  const SPACE_FILE_PATH = '/document.txt';
  let factory: any;
  let providerCore: any, downloaderCore: any;
  let space: any;
  let temporaryDirectory: any;
  let providerFilePath: any, downloadFinalPath: any;
  let rootHash: any;
  let tree: any;

  beforeAll(async () => {
    factory = new MockCoreFactory();
    await factory.init();

    providerCore = await factory.createCore('provider');
    downloaderCore = await factory.createCore('downloader');

    space = await providerCore.space.create({ spaceName: 'download-space' });

    // let provider and the primary cores connect
    await new Promise((resolve) => {
      downloaderCore.emitter.once(EVENTS.SpaceSync, resolve);
      downloaderCore.space.join(space.sharelink);
    });

    temporaryDirectory = await makeTempDir();
    providerFilePath = path.join(temporaryDirectory, 'source.bin');
    downloadFinalPath = path.join(temporaryDirectory, 'downloaded.bin');

    await generateRandomFile(providerFilePath, 1); // 1MB

    // generate the original Merkle tree for the source file
    const size = await getFileSize(providerFilePath);
    const stream = createFileStream(providerFilePath);
    tree = await generateMerkleTree({ stream, size });
    rootHash = tree.rootHash;

    // create the local file registry for the provider
    const parsed = parseFilePath(SPACE_FILE_PATH);
    // index and broadcast the local file
    await providerCore.managers.spaceFiles.localFileRegistry.add({
      spaceId: space.id,
      spacePath: parsed.dir,
      spaceFilename: parsed.filename,
      fileSourcePath: providerFilePath,
    });

    await waitForEvent(downloaderCore, EVENTS.SpaceFileEvent);
  });

  afterAll(async () => {
    await factory.cleanup();
    await cleanup(temporaryDirectory);
  });

  beforeEach(async () => {
    const downloadTasks = downloaderCore.managers.spaceFiles.downloadTasks;
    for (const [key, task] of downloadTasks) {
      await task.stop();
    }
    downloadTasks.clear();

    const session = downloaderCore.managers.session;
    session.set('download.heartbeatInterval', 200);
    session.set('download.requestTimeout', 500);
    // small to force multiple requests
    session.set('download.assignedChunkSize', 2);
    session.set('files.broadcastThrottleTime', 0);
    session.set('download.advertisement', {
      ...DEFAULT_DOWNLOAD_ADVERTISEMENT,
    });
  });

  it('should throw if start is called before setTask or setRecord', async () => {
    const spaceFileManager = downloaderCore.managers.spaceFiles;
    const task = spaceFileManager.createDownloadTask();
    await expect(task.start()).rejects.toThrow(
      'Task initialization failed. Call setRecord() or setTask() first.',
    );
  });

  it('should successfully download a file from a provider', { timeout: 20000 }, async () => {
    const spaceFileManager = downloaderCore.managers.spaceFiles;

    const key = await spaceFileManager.download(
      space,
      SPACE_FILE_PATH,
      rootHash,
      downloadFinalPath,
    );
    const downloadTask = spaceFileManager.downloadTasks.get(key);

    await vi.waitFor(
      () => {
        expect(downloadTask.downloadComplete).toBe(true);
      },
      { timeout: 15000, interval: 100 },
    );

    const size = await getFileSize(downloadFinalPath);
    const handler = createFileStream(downloadFinalPath, DEFAULT_CHUNK_SIZE);
    const { rootHash: finalRootHash } = await generateMerkleTree({
      stream: handler,
      size,
    });

    await closeFile(handler as any);

    const progress = downloadTask.getProgress();
    expect(finalRootHash).toBe(rootHash);
    expect(progress.percent).toBe(100);
  });

  it('should run one download when the same version is asked for twice', { timeout: 20000 }, async () => {
    const spaceFileManager = downloaderCore.managers.spaceFiles;
    const db = downloaderCore.managers.session.getDatabase().db;
    const parsed = parseFilePath(SPACE_FILE_PATH);
    const twiceFinalPath = path.join(temporaryDirectory, 'twice.bin');

    const held = async () =>
      (
        await queryFileRegistryRecords(db, {
          spaceId: space.id,
          spacePath: parsed.dir,
          spaceFilename: parsed.filename,
          rootHash,
        })
      ).length;
    const before = await held();

    // asked for twice before the first has finished: a double click, or two
    // parts of an application that both want the file
    const [first, second] = await Promise.all([
      spaceFileManager.download(space, SPACE_FILE_PATH, rootHash, twiceFinalPath),
      spaceFileManager.download(space, SPACE_FILE_PATH, rootHash, twiceFinalPath),
    ]);

    expect(second).toBe(first);
    expect(spaceFileManager.downloadTasks.size).toBe(1);

    const downloadTask = spaceFileManager.downloadTasks.get(first);
    await vi.waitFor(
      () => {
        expect(downloadTask.downloadComplete).toBe(true);
      },
      { timeout: 15000, interval: 100 },
    );

    // one more record for this version, not two
    expect(await held()).toBe(before + 1);
    expect(await getFileSize(twiceFinalPath)).toBe(
      await getFileSize(providerFilePath),
    );

    // once it has finished, the task is gone and the version can be asked for again
    await vi.waitFor(() => {
      expect(
        spaceFileManager.findDownloadKey(space.id, SPACE_FILE_PATH, rootHash),
      ).toBeUndefined();
    });
  });

  it('should advertise the downloaded file as a full provider on completion and clean up the task', async () => {
    const spaceFileManager = downloaderCore.managers.spaceFiles;
    const downloaderSession = downloaderCore.managers.session;
    const { db } = downloaderSession.getDatabase();

    const destination = path.join(temporaryDirectory, 'advertised-full.bin');
    const key = await spaceFileManager.download(
      space,
      SPACE_FILE_PATH,
      rootHash,
      destination,
    );
    const downloadTask = spaceFileManager.downloadTasks.get(key);

    await vi.waitFor(
      () => {
        expect(downloadTask.downloadComplete).toBe(true);
      },
      { timeout: 15000, interval: 50 },
    );

    // the task is detached from the manager once it terminates
    expect(spaceFileManager.getDownloadTask(key)).toBeUndefined();

    // the registry now points at the final file and has a persisted tree
    const registries = await queryFileRegistryRecords(db, {
      fileSourcePath: destination,
    });
    const registry = registries[0];
    expect(registry).toBeDefined();
    expect(registry.fileSourcePath).toBe(destination);

    const storedTree = await getFileTreeRecord(db, registry.id);
    expect(storedTree).not.toBeNull();
    expect(storedTree!.rootHash).toBe(rootHash);
    expect(await getDownloadRecord(db, registry.id)).toBeUndefined();

    // the local provider record is present immediately
    const localFiles = downloaderCore.managers.spaceFiles.getFileRecords(
      space.topicHash,
    );
    expect(
      localFiles[SPACE_FILE_PATH][rootHash].peers[downloaderCore.publicKey],
    ).toBeDefined();

    // connected peers learn about the new full provider
    await vi.waitFor(
      () => {
        const providerFiles = providerCore.managers.spaceFiles.getFileRecords(
          space.topicHash,
        );
        expect(
          providerFiles[SPACE_FILE_PATH]?.[rootHash]?.peers[
            downloaderCore.publicKey
          ],
        ).toBeDefined();
      },
      { timeout: 5000, interval: 50 },
    );
  });

  it('should register the completed file with the local file watcher', async () => {
    const spaceFileManager = downloaderCore.managers.spaceFiles;
    const fileWatcher = spaceFileManager.fileWatcher;
    const destination = path.join(temporaryDirectory, 'watched-completion.bin');

    expect(fileWatcher.isWatching(destination)).toBe(false);
    const addSpy = vi.spyOn(fileWatcher, 'add');

    const key = await spaceFileManager.download(
      space,
      SPACE_FILE_PATH,
      rootHash,
      destination,
    );
    const downloadTask = spaceFileManager.downloadTasks.get(key);

    await vi.waitFor(
      () => {
        expect(downloadTask.downloadComplete).toBe(true);
      },
      { timeout: 15000, interval: 50 },
    );

    expect(addSpy).toHaveBeenCalledWith(destination);
    expect(fileWatcher.isWatching(destination)).toBe(true);
    expect(fileWatcher.watchedPaths).toContain(destination);
  });

  it('should advertise a large in-progress download once after crossing the partial threshold', async () => {
    const spaceFileManager = downloaderCore.managers.spaceFiles;
    const session = downloaderCore.managers.session;
    session.set('download.assignedChunkSize', 1);
    session.set('download.advertisement', {
      enabled: true,
      onComplete: true,
      partial: true,
      minFileSize: 512 * 1024,
      minDownloadedBytes: DEFAULT_CHUNK_SIZE,
      minProgress: 0.5,
    });

    const destination = path.join(temporaryDirectory, 'advertised-partial.bin');
    const fileRecords = downloaderCore.managers.spaceFiles.fileRecords;
    const originalAdd = fileRecords.add.bind(fileRecords);
    const progressAtAdd: number[] = [];
    let downloadTask: any;
    const addSpy = vi
      .spyOn(fileRecords, 'add')
      .mockImplementation((record: any) => {
        progressAtAdd.push(downloadTask.getProgress().percent);
        return originalAdd(record);
      });

    const key = await spaceFileManager.download(
      space,
      SPACE_FILE_PATH,
      rootHash,
      destination,
    );
    downloadTask = spaceFileManager.downloadTasks.get(key);

    await vi.waitFor(
      () => {
        expect(downloadTask.downloadComplete).toBe(true);
      },
      { timeout: 15000, interval: 50 },
    );

    // exactly one partial advertisement at 50% and one completion advertisement at 100%
    expect(progressAtAdd).toEqual([50, 100]);
    addSpy.mockRestore();
  });

  it('should skip partial advertisement when the file is below the configured size threshold', async () => {
    const spaceFileManager = downloaderCore.managers.spaceFiles;
    const session = downloaderCore.managers.session;
    session.set('download.assignedChunkSize', 1);
    session.set('download.advertisement', {
      enabled: true,
      onComplete: true,
      partial: true,
      minFileSize: 2 * 1024 * 1024,
      minDownloadedBytes: 0,
      minProgress: 0,
    });

    const destination = path.join(temporaryDirectory, 'advertised-small.bin');
    const addSpy = vi.spyOn(
      downloaderCore.managers.spaceFiles.fileRecords,
      'add',
    );

    const key = await spaceFileManager.download(
      space,
      SPACE_FILE_PATH,
      rootHash,
      destination,
    );
    const downloadTask = spaceFileManager.downloadTasks.get(key);

    await vi.waitFor(
      () => {
        expect(downloadTask.downloadComplete).toBe(true);
      },
      { timeout: 15000, interval: 50 },
    );

    const downloaderRecords = addSpy.mock.calls.filter(
      ([record]: any[]) =>
        record.publicKey === downloaderCore.publicKey &&
        record.rootHash === rootHash,
    );
    expect(downloaderRecords).toHaveLength(1);
    addSpy.mockRestore();
  });

  it(
    'should pause network activity and resume the download',
    { timeout: 20000 },
    async () => {
      const spaceFileManager = downloaderCore.managers.spaceFiles;
      const session = downloaderCore.managers.session;
      session.set('download.assignedChunkSize', 1);

      const pausedDestination = path.join(
        temporaryDirectory,
        'downloaded-paused.bin',
      );

      const downloadTask = spaceFileManager.createDownloadTask();
      const key = spaceFileManager.generateDownloadKey();
      spaceFileManager.downloadTasks.set(key, downloadTask);
      downloadTask.setKey(key);

      await downloadTask.setTask({
        space,
        spaceFilePath: SPACE_FILE_PATH,
        rootHash,
        finalDestination: pausedDestination,
      });

      let pausePromise: Promise<void> | null = null;
      let pausedAt: number | null = null;

      downloadTask.onProgress((snapshot: any) => {
        if (
          !pausePromise &&
          snapshot.percent !== null &&
          snapshot.percent > 0 &&
          snapshot.percent < 100
        ) {
          pausedAt = snapshot.percent;
          pausePromise = downloadTask.pause();
        }
      });

      await downloadTask.start();

      await vi.waitFor(
        () => {
          expect(pausePromise).not.toBeNull();
        },
        { timeout: 10000, interval: 50 },
      );

      expect(downloadTask.isPaused()).toBe(true);
      expect(downloadTask.downloadComplete).toBe(false);
      expect(downloadTask.heartbeatTimer).toBeNull();
      expect(downloadTask.scheduler.assignments.size).toBe(0);
      expect(downloadTask.puller.isSuspended()).toBe(true);

      const progressWhilePaused = downloadTask.getProgress().percent;
      expect(progressWhilePaused).toBe(pausedAt);

      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(downloadTask.getProgress().percent).toBe(progressWhilePaused);
      expect(downloadTask.downloadComplete).toBe(false);

      await downloadTask.resume();

      expect(downloadTask.isPaused()).toBe(false);
      expect(downloadTask.puller.isSuspended()).toBe(false);

      await vi.waitFor(
        () => {
          expect(downloadTask.downloadComplete).toBe(true);
        },
        { timeout: 15000, interval: 100 },
      );

      expect(downloadTask.getProgress().percent).toBe(100);
    },
  );

  it(
    'should drop a disconnected provider and resume after it reconnects',
    { timeout: 30000 },
    async () => {
      const spaceFileManager = downloaderCore.managers.spaceFiles;
      const session = downloaderCore.managers.session;
      session.set('download.assignedChunkSize', 1);

      const destination = path.join(
        temporaryDirectory,
        'disconnect-reconnect.bin',
      );
      const downloadTask = spaceFileManager.createDownloadTask();
      const key = spaceFileManager.generateDownloadKey();
      spaceFileManager.downloadTasks.set(key, downloadTask);
      downloadTask.setKey(key);

      await downloadTask.setTask({
        space,
        spaceFilePath: SPACE_FILE_PATH,
        rootHash,
        finalDestination: destination,
      });

      let disconnected = false;
      downloadTask.onProgress((snapshot: any) => {
        if (
          !disconnected &&
          snapshot.percent !== null &&
          snapshot.percent > 0 &&
          snapshot.percent < 100
        ) {
          disconnected = true;
          factory.disconnect(providerCore, downloaderCore);
        }
      });

      await downloadTask.start();
      await vi.waitFor(
        () => {
          expect(disconnected).toBe(true);
        },
        { timeout: 10000, interval: 10 },
      );

      const providerKey = providerCore.publicKey;
      expect(downloadTask.providerList.has(providerKey)).toBe(false);
      expect(downloadTask.scheduler.assignments.has(providerKey)).toBe(false);
      expect(downloadTask.scheduler.queue.length).toBeGreaterThan(0);
      expect(downloadTask.puller.isPending(providerKey)).toBe(false);

      // The stale file record still lists the peer, but refreshes keep it out
      // until a new connection is established.
      downloadTask.providerList.refresh();
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(downloadTask.providerList.has(providerKey)).toBe(false);
      expect(downloadTask.downloadComplete).toBe(false);

      // Reconnecting restores the provider and the task finishes without
      // staying attached to a dead peer.
      factory.connect(providerCore, downloaderCore);

      await vi.waitFor(
        () => {
          expect(downloadTask.downloadComplete).toBe(true);
        },
        { timeout: 20000, interval: 50 },
      );

      expect(downloadTask.getProgress().percent).toBe(100);
    },
  );
});

describe('Partial download provider', () => {
  const SPACE_FILE_PATH = '/partial-source.bin';

  let factory: MockCoreFactory;
  let source: any;
  let partial: any;
  let remotePeer: any;
  let space: any;
  let temporaryDirectory: string;
  let sourceFilePath: string;
  let rootHash: string;

  beforeEach(async () => {
    factory = new MockCoreFactory();
    await factory.init();

    source = await factory.createCore('source');
    partial = await factory.createCore('partial');
    remotePeer = await factory.createCore('remote-peer');

    // source and partial are connected; remote peer joins later.
    space = await source.space.create({ spaceName: 'partial-space' });
    await new Promise<void>((resolve) => {
      partial.emitter.once(EVENTS.SpaceSync, () => resolve());
      partial.space.join(space.sharelink);
    });

    temporaryDirectory = await makeTempDir();
    sourceFilePath = path.join(temporaryDirectory, 'source.bin');
    await generateRandomFile(sourceFilePath, 1); // 1MB => 4 leaves

    const size = await getFileSize(sourceFilePath);
    const tree = await generateMerkleTree({
      stream: createFileStream(sourceFilePath),
      size,
      chunkSize: DEFAULT_CHUNK_SIZE,
    });
    rootHash = tree.rootHash;

    const parsed = parseFilePath(SPACE_FILE_PATH);
    await source.managers.spaceFiles.addLocalFile(
      space,
      SPACE_FILE_PATH,
      sourceFilePath,
      {},
    );

    await vi.waitFor(
      () => {
        const files = partial.managers.spaceFiles.getFileRecords(
          space.topicHash,
        );
        expect(
          files[SPACE_FILE_PATH]?.[rootHash]?.peers[source.publicKey],
        ).toBeDefined();
      },
      { timeout: 5000, interval: 50 },
    );

    for (const core of [partial, remotePeer]) {
      core.managers.session.set('files.broadcastThrottleTime', 0);
      core.managers.session.set('download.heartbeatInterval', 100);
      core.managers.session.set('download.requestTimeout', 1000);
      core.managers.session.set('download.assignedChunkSize', 1);
    }

    // Remote peer should only use partial providers, never advertise itself.
    remotePeer.managers.session.set('download.advertisement', {
      enabled: false,
      onComplete: false,
      partial: false,
      minFileSize: 0,
      minDownloadedBytes: 0,
      minProgress: 0,
    });

    // Partial advertisement after half of this 1MB file is stored.
    partial.managers.session.set('download.advertisement', {
      enabled: true,
      onComplete: true,
      partial: true,
      minFileSize: 1,
      minDownloadedBytes: DEFAULT_CHUNK_SIZE,
      minProgress: 0.5,
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await factory.cleanup();
    await cleanup(temporaryDirectory);
  });

  const joinRemotePeerWithoutSource = async () => {
    // Join the remote peer before the partial advertisement, then detach it from
    // the original full provider so the partial peer is its only source.
    await new Promise<void>((resolve) => {
      remotePeer.emitter.once(EVENTS.SpaceSync, () => resolve());
      remotePeer.space.join(space.sharelink);
    });
    await factory.settle();

    remotePeer.managers.spaceFiles.removeFileRecord({
      topic: space.topicHash,
      path: SPACE_FILE_PATH,
      publicKey: source.publicKey,
    });
    factory.disconnect(source, remotePeer);
    await factory.settle();
  };

  it(
    'should advertise partial progress and let a peer connected only to it fetch available chunks',
    { timeout: 30000 },
    async () => {
      await joinRemotePeerWithoutSource();

      const spaceFileManager = partial.managers.spaceFiles;
      const partialDestination = path.join(
        temporaryDirectory,
        'partial-download.bin',
      );

      const partialTask = spaceFileManager.createDownloadTask();
      const partialKey = spaceFileManager.generateDownloadKey();
      spaceFileManager.downloadTasks.set(partialKey, partialTask);
      partialTask.setKey(partialKey);

      await partialTask.setTask({
        space,
        spaceFilePath: SPACE_FILE_PATH,
        rootHash,
        finalDestination: partialDestination,
      });

      // Pause as soon as the partial provider advertises so the test can
      // inspect serving of exactly the half that is already available.
      const fileRecords = partial.managers.spaceFiles.fileRecords;
      const originalAdd = fileRecords.add.bind(fileRecords);
      let pausePromise: Promise<void> | null = null;
      vi.spyOn(fileRecords, 'add').mockImplementation((record: any) => {
        if (
          !pausePromise &&
          record.publicKey === partial.publicKey &&
          record.rootHash === rootHash
        ) {
          pausePromise = partialTask.pause();
        }
        return originalAdd(record);
      });

      await partialTask.start();

      await vi.waitFor(
        () => {
          expect(pausePromise).not.toBeNull();
        },
        { timeout: 10000, interval: 20 },
      );
      await pausePromise;

      expect(partialTask.downloadComplete).toBe(false);
      expect(partialTask.isPaused()).toBe(true);
      expect(partialTask.getProgress().percent).toBe(50);

      const partialDB = partial.managers.session.getDatabase().db;
      const [partialRegistry] = await queryFileRegistryRecords(partialDB, {
        rootHash,
        spaceId: space.id,
      });
      const partialDownload = await getDownloadRecord(
        partialDB,
        partialRegistry.id,
      );
      expect(partialDownload?.lastPushedLeaf).toBe(1);

      // The partial advertisement is in the local space list.
      expect(
        fileRecords.get(space.topicHash)[SPACE_FILE_PATH][rootHash].peers[
          partial.publicKey
        ],
      ).toBeDefined();

      // The partial advertisement reached the connected remote peer.
      await vi.waitFor(
        () => {
          expect(
            remotePeer.managers.spaceFiles.getFileRecords(space.topicHash)[
              SPACE_FILE_PATH
            ]?.[rootHash]?.peers[partial.publicKey],
          ).toBeDefined();
        },
        { timeout: 5000, interval: 50 },
      );

      const remotePeerDestination = path.join(
        temporaryDirectory,
        'remote-peer-download.bin',
      );
      const remotePeerKey = await remotePeer.managers.spaceFiles.download(
        space,
        SPACE_FILE_PATH,
        rootHash,
        remotePeerDestination,
      );
      const remotePeerTask =
        remotePeer.managers.spaceFiles.downloadTasks.get(remotePeerKey);

      // The remotePeer can fetch the two leaves available on the paused partial
      // provider and then waits for more availability.
      await vi.waitFor(
        () => {
          expect(remotePeerTask.getProgress().percent).toBe(50);
        },
        { timeout: 10000, interval: 50 },
      );
      expect(remotePeerTask.downloadComplete).toBe(false);
      expect(remotePeerTask.getProgress().contributions).toEqual([
        { source: partial.publicKey, percent: 50 },
      ]);

      // Resume the intermediate download. As it progresses, the remote peer
      // observes the growing availability from the same partial provider and
      // finishes the transfer without ever talking to the source.
      await partialTask.resume();

      await vi.waitFor(
        () => {
          expect(partialTask.downloadComplete).toBe(true);
          expect(remotePeerTask.downloadComplete).toBe(true);
        },
        { timeout: 15000, interval: 50 },
      );

      expect(remotePeerTask.getProgress().percent).toBe(100);
      expect(
        remotePeerTask
          .getProgress()
          .contributions.every(
            (entry: any) => entry.source === partial.publicKey,
          ),
      ).toBe(true);

      const remotePeerSize = await getFileSize(remotePeerDestination);
      const remotePeerTree = await generateMerkleTree({
        stream: createFileStream(remotePeerDestination),
        size: remotePeerSize,
        chunkSize: DEFAULT_CHUNK_SIZE,
      });
      expect(remotePeerTree.rootHash).toBe(rootHash);
    },
  );

  it(
    'should complete both downloads as a partial provider exposes newly written leaves',
    { timeout: 30000 },
    async () => {
      await joinRemotePeerWithoutSource();

      const partialManager = partial.managers.spaceFiles;
      const partialDestination = path.join(
        temporaryDirectory,
        'partial-source-download.bin',
      );
      const partialTask = partialManager.createDownloadTask();
      const partialKey = partialManager.generateDownloadKey();
      partialManager.downloadTasks.set(partialKey, partialTask);
      partialTask.setKey(partialKey);
      await partialTask.setTask({
        space,
        spaceFilePath: SPACE_FILE_PATH,
        rootHash,
        finalDestination: partialDestination,
      });

      // The first download fetches from the full source. Pause it when it
      // publishes its partial advertisement at 50%.
      const fileRecords = partialManager.fileRecords;
      const originalAdd = fileRecords.add.bind(fileRecords);
      let pausedAtHalf: Promise<void> | null = null;
      const addSpy = vi
        .spyOn(fileRecords, 'add')
        .mockImplementation((record: any) => {
          if (
            !pausedAtHalf &&
            record.publicKey === partial.publicKey &&
            record.rootHash === rootHash
          ) {
            pausedAtHalf = partialTask.pause();
          }
          return originalAdd(record);
        });

      await partialTask.start();

      await vi.waitFor(
        () => {
          expect(pausedAtHalf).not.toBeNull();
        },
        { timeout: 10000, interval: 20 },
      );
      await pausedAtHalf;
      addSpy.mockRestore();

      expect(partialTask.getProgress().percent).toBe(50);
      expect(partialTask.downloadComplete).toBe(false);

      // Wait for the partial advertisement to reach the remote peer.
      const remotePeerRecords = remotePeer.managers.spaceFiles.fileRecords;
      await vi.waitFor(
        () => {
          expect(
            remotePeerRecords.get(space.topicHash)[SPACE_FILE_PATH]?.[rootHash]
              ?.peers[partial.publicKey],
          ).toBeDefined();
        },
        { timeout: 5000, interval: 50 },
      );

      const remotePeerManager = remotePeer.managers.spaceFiles;
      const remotePeerDestination = path.join(
        temporaryDirectory,
        'remote-peer-from-partial.bin',
      );
      const remotePeerTask = remotePeerManager.createDownloadTask();
      const remotePeerKey = remotePeerManager.generateDownloadKey();
      remotePeerManager.downloadTasks.set(remotePeerKey, remotePeerTask);
      remotePeerTask.setKey(remotePeerKey);
      await remotePeerTask.setTask({
        space,
        spaceFilePath: SPACE_FILE_PATH,
        rootHash,
        finalDestination: remotePeerDestination,
      });

      // Track how the remote peer's view of the partial provider's
      // lastRequestableLeaf and its leaf assignments advance.
      const providerList = remotePeerTask.providerList!;
      const advertisedLeaves: number[] = [];
      const originalSetAdvertisedLeaf =
        providerList.setAdvertisedLeaf.bind(providerList);
      vi.spyOn(providerList, 'setAdvertisedLeaf').mockImplementation(
        (publicKey: any, lastRequestableLeaf: any) => {
          if (publicKey === partial.publicKey) {
            advertisedLeaves.push(lastRequestableLeaf);
          }
          originalSetAdvertisedLeaf(publicKey, lastRequestableLeaf);
        },
      );

      const scheduler = remotePeerTask.scheduler!;
      const assignedRanges: Array<[string, number, number]> = [];
      const originalAssignRange = scheduler.assignRange.bind(scheduler);
      vi.spyOn(scheduler, 'assignRange').mockImplementation(
        (publicKey: any, start: any, end: any) => {
          assignedRanges.push([publicKey, start, end]);
          return originalAssignRange(publicKey, start, end);
        },
      );

      await remotePeerTask.start();

      // The remotePeer fetches the two available leaves and then waits.
      await vi.waitFor(
        () => {
          expect(remotePeerTask.getProgress().percent).toBe(50);
        },
        { timeout: 10000, interval: 50 },
      );
      expect(remotePeerTask.downloadComplete).toBe(false);
      expect(providerList.get(partial.publicKey)?.lastRequestableLeaf).toBe(1);
      expect(advertisedLeaves).toContain(1);
      expect(assignedRanges).toEqual([
        [partial.publicKey, 0, 0],
        [partial.publicKey, 1, 1],
      ]);

      // Pause the source download right after it writes the third leaf
      // (75%), so the remote peer can observe the intermediate availability while
      // the first download is still in progress.
      const writer = partialTask.writer!;
      const originalFlush = writer.flush.bind(writer);
      let pausedAtThreeQuarters: Promise<void> | null = null;
      vi.spyOn(writer, 'flush').mockImplementation(async () => {
        const result = await originalFlush();
        if (
          !pausedAtThreeQuarters &&
          result.status === 'progress' &&
          writer.getNextExpectedLeaf() === 3
        ) {
          pausedAtThreeQuarters = partialTask.pause();
        }
        return result;
      });

      await partialTask.resume();
      await vi.waitFor(
        () => {
          expect(pausedAtThreeQuarters).not.toBeNull();
        },
        { timeout: 10000, interval: 20 },
      );
      await pausedAtThreeQuarters;

      expect(partialTask.getProgress().percent).toBe(75);
      expect(partialTask.downloadComplete).toBe(false);

      const partialDB = partial.managers.session.getDatabase().db;
      const [partialRegistry] = await queryFileRegistryRecords(partialDB, {
        rootHash,
        spaceId: space.id,
      });
      const partialDownload = await getDownloadRecord(
        partialDB,
        partialRegistry.id,
      );
      expect(partialDownload?.lastPushedLeaf).toBe(2);

      // The remotePeer sees leaf 2 become requestable and fetches it while the
      // first download is still paused at 75%.
      await vi.waitFor(
        () => {
          expect(
            providerList.get(partial.publicKey)?.lastRequestableLeaf,
          ).toBe(2);
          expect(remotePeerTask.getProgress().percent).toBe(75);
        },
        { timeout: 5000, interval: 50 },
      );
      expect(partialTask.downloadComplete).toBe(false);
      expect(remotePeerTask.downloadComplete).toBe(false);
      expect(advertisedLeaves).toContain(2);
      expect(assignedRanges).toEqual([
        [partial.publicKey, 0, 0],
        [partial.publicKey, 1, 1],
        [partial.publicKey, 2, 2],
      ]);

      // Resume the first download to completion; the remote peer fetches the last
      // leaf and both downloads finish.
      await partialTask.resume();

      await vi.waitFor(
        () => {
          expect(partialTask.downloadComplete).toBe(true);
          expect(remotePeerTask.downloadComplete).toBe(true);
        },
        { timeout: 15000, interval: 50 },
      );

      expect(providerList.get(partial.publicKey)?.lastRequestableLeaf).toBe(3);
      expect(advertisedLeaves).toContain(3);
      expect(assignedRanges).toEqual([
        [partial.publicKey, 0, 0],
        [partial.publicKey, 1, 1],
        [partial.publicKey, 2, 2],
        [partial.publicKey, 3, 3],
      ]);
      expect(remotePeerTask.getProgress().percent).toBe(100);
      expect(remotePeerTask.getProgress().contributions).toEqual([
        { source: partial.publicKey, percent: 100 },
      ]);

      for (const destination of [partialDestination, remotePeerDestination]) {
        const size = await getFileSize(destination);
        const handler = createFileStream(destination);
        const downloadedTree = await generateMerkleTree({
          stream: handler,
          size,
          chunkSize: DEFAULT_CHUNK_SIZE,
        });
        await closeFile(handler as any);
        expect(downloadedTree.rootHash).toBe(rootHash);
      }
    },
  );
});
