import path from 'path';
import * as EVENTS from '@/constants/events.js';
import { describe, expect, it, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { MockCoreFactory } from '../../../../../helpers/mock.js';
import { cleanup, generateRandomFile, makeTempDir } from '../../../../../helpers/general.js';
import { waitForEvent } from '../../../../../helpers/file.js';
import { createFileStream, getFileSize } from '@/utils/system.js';
import { generateMerkleTree } from '@/utils/merkletree.js';
import { hex, randomNonce } from '@/utils/crypto';
import { parseFilePath } from '@/utils/parsers.js';
import { FileEventBroadcaster } from '@/managers/files/components/events.js';
import { LocalFileRegistry } from '@/managers/files/components/registry.js';
import { ProviderList } from '@/managers/files/components/transfer/providers.js';
import { LeafDeliveryScheduler } from '@/managers/files/components/transfer/scheduler.js';

describe('LeafDeliveryScheduler', () => {
  let spaceFilePath = 'document.txt';
  let localFilePath = './file.bin';
  let rootHash: any;
  let factory: any;
  let primaryCore: any;
  let providerCore: any;
  let space: any;
  let tempDirectory: any;
  let scheduler: any;

  const setupCore = async (core: any, params: any) => {
    const { rootHash } = params;
    const fileRecords = core.managers.spaceFiles.fileRecords;

    core.managers.session.set('files.broadcastThrottleTime', 0);

    const fileEventBroadcaster = new FileEventBroadcaster(core.emitter, {
      sessionManager: core.managers.session,
      socketManager: core.managers.sockets,
      messageManager: core.managers.message,
    });

    const localFileRegistry = new LocalFileRegistry(core.emitter, {
      sessionManager: core.managers.session,
      fileRecords: fileRecords,
      fileEventBroadcaster: fileEventBroadcaster,
      pipelines: core.managers.spaceFiles.pipelines,
      fileWatcher: core.managers.spaceFiles.fileWatcher,
    });

    await localFileRegistry.init();

    const providerList = new ProviderList({
      publicKey: core.publicKey,
      fileRecords: fileRecords,
      topic: space.topicHash,
      spaceFilePath: spaceFilePath,
      rootHash: rootHash,
      onDrop: () => {}, // void
    });

    return {
      ...core,
      fileRecords,
      fileEventBroadcaster,
      localFileRegistry,
      providerList,
    };
  };

  beforeAll(async () => {
    factory = new MockCoreFactory();
    await factory.init();

    tempDirectory = await makeTempDir();
    localFilePath = path.join(tempDirectory, localFilePath);
    await generateRandomFile(localFilePath, 1); // 1MB - 4 chunks

    const tree = await generateMerkleTree({
      stream: createFileStream(localFilePath),
      size: await getFileSize(localFilePath),
    });

    rootHash = tree.rootHash;

    const core = await factory.createCore('primary');
    space = await core.space.create({ spaceName: 'deliveryApp' });
    primaryCore = await setupCore(core, { rootHash });

    const provider = await factory.createCore('provider');
    providerCore = await setupCore(provider, { rootHash });

    await new Promise<void>((resolve) => {
      providerCore.emitter.on(EVENTS.SpaceSync, () => {
        resolve();
      });
      providerCore.space.join(space.sharelink);
    });

    const parsed = parseFilePath(spaceFilePath);
    // index and broadcast the local file
    await providerCore.localFileRegistry.add({
      spaceId: space.id,
      spacePath: parsed.dir,
      spaceFilename: parsed.filename,
      fileSourcePath: localFilePath,
    });

    await waitForEvent(primaryCore, EVENTS.SpaceFileEvent);

    primaryCore.providerList.refresh();
    // manually pass the lastRequestableLeaf parameter for the providerList
    primaryCore.providerList.setAdvertisedLeaf(providerCore.publicKey, 4);
  });

  beforeEach(async () => {
    const downloadKey = hex(randomNonce());

    scheduler = new LeafDeliveryScheduler({
      sessionManager: primaryCore.managers.session,
      socketManager: primaryCore.managers.sockets,
      messageManager: primaryCore.managers.message,
      connectionManager: primaryCore.managers.connection,
      providerList: primaryCore.providerList,
      topic: space.topicHash,
      spaceFilePath: spaceFilePath,
      downloadKey: downloadKey,
    });
  });

  afterEach(() => {
    // beforeAll wires providerCore's advertised leaf to 4 once but some tests below bump it
    // or inject extra providers for isolation. therefore put it back so test order doesn't matter.
    primaryCore.providerList.setAdvertisedLeaf(providerCore.publicKey, 4);
    primaryCore.providerList.providers.delete(
      'injected-partial-coverage-provider',
    );
    primaryCore.providerList.providers.delete(
      'injected-full-coverage-provider',
    );
  });

  afterAll(async () => {
    await primaryCore.localFileRegistry.stop();
    await providerCore.localFileRegistry.stop();
    await factory.cleanup();
    await cleanup(tempDirectory);
  });

  describe('assign', () => {
    it('should assign a provider according to the advertised lastRequestableLeaf', async () => {
      scheduler.seed(0, 1000); // the range is 4 chunks (256KB each)
      scheduler.assign();

      const publicKey = providerCore.publicKey;
      const queue = scheduler.queue;
      const assignment = scheduler.assignments.get(publicKey);

      expect(queue.length).toBe(1);
      expect(queue[0]).toEqual([5, 1000]);
      expect(scheduler.assignments.size).toBe(1);
      expect(assignment.remaining.size).toBe(5); // couting from index 0 to 4
    });

    it('should leave the queue untouched when no known provider can currently serve it', () => {
      scheduler.seed(100, 200);
      scheduler.assign();

      expect(scheduler.queue).toEqual([[100, 200]]); // queue with single range in it
      expect(scheduler.assignments.size).toBe(0);
    });
  });

  describe('sendContentRequest', () => {
    const sentBy = async (rootHash?: string) => {
      const sent: any[] = [];
      const named = new LeafDeliveryScheduler({
        sessionManager: primaryCore.managers.session,
        socketManager: { getConnectedSockets: () => [{}] },
        messageManager: {
          sendMessageToSocket: async (message: any) => {
            sent.push(message);
          },
        },
        connectionManager: primaryCore.managers.connection,
        providerList: primaryCore.providerList,
        topic: space.topicHash,
        spaceFilePath: spaceFilePath,
        downloadKey: 'download-key',
        rootHash,
      } as any);

      await named.sendContentRequest(providerCore.publicKey, 0, 4);
      return sent;
    };

    it('should name the version being downloaded in the request', async () => {
      const sent = await sentBy('ab'.repeat(32));

      expect(sent).toHaveLength(1);
      expect(sent[0].payload.rootHash).toBe('ab'.repeat(32));
      expect(sent[0].payload.slice).toEqual([0, 4]);
    });

    it('should send the request as before when no version is known', async () => {
      const sent = await sentBy();

      expect(sent).toHaveLength(1);
      expect('rootHash' in sent[0].payload).toBe(false);
    });
  });

  describe('file request batch size', () => {
    const createBatchScheduler = (
      batchSize: number,
      lastLeaf: number,
    ): any => {
      const batchScheduler = new LeafDeliveryScheduler({
        sessionManager: {
          getCredentials: () => ({ publicKey: 'local', secretKey: 'secret' }),
          getDownloadConfig: () =>
            ({ assignedChunkSize: batchSize }) as any,
        },
        socketManager: {} as any,
        messageManager: {} as any,
        connectionManager: {} as any,
        providerList: new Map([
          ['peer', { lastRequestableLeaf: lastLeaf }],
        ]) as any,
        topic: 'topic',
        spaceFilePath: 'file',
        downloadKey: 'download-key',
      });
      batchScheduler.sendContentRequest = vi.fn(async () => {});
      return batchScheduler;
    };

    it.each([1, 2, 64])(
      'assigns at most %i inclusive leaves',
      (batchSize) => {
        const batchScheduler = createBatchScheduler(batchSize, 1000);
        batchScheduler.seed(7, 1000);
        batchScheduler.assign();

        const assignment = batchScheduler.assignments.get('peer')!;
        expect([assignment.start, assignment.end]).toEqual([
          7,
          7 + batchSize - 1,
        ]);
        expect(assignment.remaining.size).toBe(batchSize);
        expect(batchScheduler.queue).toEqual([[7 + batchSize, 1000]]);
      },
    );

    it('still respects the provider limit when it is smaller than the batch', () => {
      const batchScheduler = createBatchScheduler(64, 9);
      batchScheduler.seed(7, 12);
      batchScheduler.assign();

      expect(batchScheduler.assignments.get('peer')!.remaining).toEqual(
        new Set([7, 8, 9]),
      );
      expect(batchScheduler.queue).toEqual([[10, 12]]);
    });
  });

  describe('markDelivered', () => {
    it('should mark leavs for the provider and free it once every leaf has arrived', () => {
      scheduler.seed(0, 4);
      scheduler.assign();

      scheduler.markDelivered(0);
      scheduler.markDelivered(1);
      scheduler.markDelivered(2);
      scheduler.markDelivered(3);

      expect(scheduler.assignments.has(providerCore.publicKey)).toBe(true);

      scheduler.markDelivered(4);
      expect(scheduler.assignments.has(providerCore.publicKey)).toBe(false);
    });
  });

  describe('getProviderForLeaf', () => {
    it('should report the assigned provider for a leaf inside its range', () => {
      scheduler.seed(0, 4);
      scheduler.assign();

      expect(scheduler.getProviderForLeaf(2)).toBe(providerCore.publicKey);
    });

    it('should return null for a leaf that is not assigned to any provider', () => {
      expect(scheduler.getProviderForLeaf(999)).toBeNull();
    });
  });

  describe('releaseProvider', () => {
    it('should remove to assignment record and requeue the leaves', () => {
      scheduler.seed(0, 4);
      scheduler.assign();

      scheduler.markDelivered(0);
      scheduler.markDelivered(1); // 2, 3, 4 still remains

      scheduler.releaseProvider(providerCore.publicKey);

      expect(scheduler.assignments.has(providerCore.publicKey)).toBe(false);
      expect(scheduler.queue).toEqual([[2, 4]]);
    });
  });

  describe('cancelAll', () => {
    it('should cancel assigned providers, clear assignments, and requeue remaining leaves', async () => {
      const cancelSpy = vi
        .spyOn(scheduler, 'sendCancelRequest')
        .mockResolvedValue(undefined);

      scheduler.seed(0, 4);
      scheduler.assign();
      scheduler.markDelivered(0);

      await scheduler.cancelAll();

      expect(cancelSpy).toHaveBeenCalledOnce();
      expect(cancelSpy).toHaveBeenCalledWith(providerCore.publicKey);
      expect(scheduler.assignments.size).toBe(0);
      expect(scheduler.queue).toEqual([[1, 4]]);
    });

    it('should do nothing when no provider is assigned', async () => {
      const cancelSpy = vi
        .spyOn(scheduler, 'sendCancelRequest')
        .mockResolvedValue(undefined);

      await scheduler.cancelAll();

      expect(cancelSpy).not.toHaveBeenCalled();
    });
  });

  describe('reclaimStalled', () => {
    it('should not touch an assignment that is not yet stale', async () => {
      scheduler.seed(0, 4);
      scheduler.assign();

      // providerCore's assignment is fresh
      await expect(scheduler.reclaimStalled()).resolves.toBeUndefined();
      expect(scheduler.assignments.has(providerCore.publicKey)).toBe(true);
    });

    it('should not reclaim when the only provider alternative covers just part of the remaining range', async () => {
      // setting a fake provider with only half the required leaf range
      const fakeProvider = 'injected-partial-coverage-provider';
      primaryCore.providerList.providers.set(fakeProvider, {
        lastRequestableLeaf: 2,
      });

      scheduler.seed(0, 4);
      scheduler.assign();

      const assignment = scheduler.assignments.get(providerCore.publicKey);
      assignment.requestedAt = Date.now() - 999999; // force it stale

      await scheduler.reclaimStalled();

      // The reclaim should be ignored because the fake provider
      // doesn't carry the full leaf range coverage
      expect(scheduler.assignments.has(providerCore.publicKey)).toBe(true);
      expect(scheduler.assignments.has(fakeProvider)).toBe(false);
      expect(scheduler.queue).toEqual([]);
    });

    it('should reclaim and fully reassign a stalled assignment once an alternative covers the entire remaining range', async () => {
      primaryCore.providerList.providers.set(
        'injected-full-coverage-provider',
        { lastRequestableLeaf: 90 },
      );

      scheduler.seed(0, 4);
      scheduler.assign(); // providerCore takes [0, 4]

      const assignment = scheduler.assignments.get(providerCore.publicKey);
      assignment.requestedAt = Date.now() - 999999; // force it stale

      await scheduler.reclaimStalled();

      scheduler.assign();

      expect(scheduler.assignments.has(providerCore.publicKey)).toBe(false);
      const newAssignment = scheduler.assignments.get(
        'injected-full-coverage-provider',
      );
      expect(newAssignment).toBeDefined();
      expect([newAssignment.start, newAssignment.end]).toEqual([0, 4]); // whole range should be assigned to new provider
      expect(scheduler.queue).toEqual([]);
    });
  });
});
