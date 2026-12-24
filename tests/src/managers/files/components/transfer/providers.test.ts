import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { MockCoreFactory } from '../../../../../helpers/mock.js';
import { now } from '@/utils/general.js';
import { ProviderList } from '@/managers/files/components/transfer/providers.js';
import { FileRecords } from '@/managers/files/components/records.js';

describe('ProviderList', () => {
  const SPACE_FILE_PATH = '/doc.txt';
  const ROOT_HASH = 'hash01';
  const TOPIC = 'topic1';

  let factory: MockCoreFactory;
  let localPublicKey: string;
  let fileRecords: any;
  let onDrop: any;
  let providerList: any;

  beforeEach(async () => {
    factory = new MockCoreFactory();
    await factory.init();
    const core = await factory.createCore();

    onDrop = vi.fn();
    localPublicKey = core.publicKey!;
    fileRecords = new FileRecords(core.emitter, {
      sessionManager: core.managers.session,
    });
    providerList = new ProviderList({
      publicKey: localPublicKey,
      fileRecords: fileRecords,
      topic: TOPIC,
      spaceFilePath: SPACE_FILE_PATH,
      rootHash: ROOT_HASH,
      onDrop: onDrop,
    });
  });

  afterEach(async () => {
    await factory.cleanup();
  });

  it('should add a new provider with an unkown lastRequestableLeaf', () => {
    fileRecords.add({
      topic: TOPIC,
      path: SPACE_FILE_PATH,
      rootHash: ROOT_HASH,
      timestamp: now(),
      signature: 'abc',
      publicKey: 'A1',
    });

    providerList.refresh();
    expect(providerList.has('A1')).toBe(true);
    expect(providerList.get('A1')).toEqual({
      lastRequestableLeaf: undefined,
    });
  });

  it('should never list the local peer as a provider', () => {
    fileRecords.add({
      topic: TOPIC,
      path: SPACE_FILE_PATH,
      rootHash: ROOT_HASH,
      timestamp: now(),
      signature: 'abc',
      publicKey: localPublicKey,
    });

    providerList.refresh();

    expect(providerList.has(localPublicKey)).toBe(false);
    expect([...providerList.peers()]).toEqual([]);
    expect(onDrop).not.toHaveBeenCalled();
  });

  it('should not add provider from another file or rootHash', () => {
    fileRecords.add({
      topic: TOPIC,
      path: 'random1',
      rootHash: ROOT_HASH,
      timestamp: now(),
      signature: 'abc',
      publicKey: 'A1',
    });

    fileRecords.add({
      topic: TOPIC,
      path: SPACE_FILE_PATH,
      rootHash: 'random2',
      timestamp: now(),
      signature: 'abc',
      publicKey: 'A1',
    });

    providerList.refresh();

    expect([...providerList.peers()].length).toBe(0);
  });

  it('should add every peer listed for the space file', () => {
    fileRecords.add({
      topic: TOPIC,
      path: SPACE_FILE_PATH,
      rootHash: ROOT_HASH,
      timestamp: now(),
      signature: 'abc',
      publicKey: 'A1',
    });

    fileRecords.add({
      topic: TOPIC,
      path: SPACE_FILE_PATH,
      rootHash: ROOT_HASH,
      timestamp: now(),
      signature: 'abc',
      publicKey: 'A2',
    });

    providerList.refresh();
    providerList.setAdvertisedLeaf('A1', 10);

    expect([...providerList.peers()]).toEqual(['A1', 'A2']);
    expect(providerList.get('A1').lastRequestableLeaf).toBe(10);
  });

  it('should drop a provider that is no longer listed and call onDrop', () => {
    fileRecords.add({
      topic: TOPIC,
      path: SPACE_FILE_PATH,
      rootHash: ROOT_HASH,
      timestamp: now(),
      signature: 'abc',
      publicKey: 'A1',
    });

    providerList.refresh();

    fileRecords.remove({
      topic: TOPIC,
      path: SPACE_FILE_PATH,
      rootHash: ROOT_HASH,
      publicKey: 'A1',
    });

    providerList.refresh();
    expect(providerList.has('A1')).toBe(false);
    expect(onDrop).toHaveBeenCalledOnce();
  });

  it('should remove a provider locally and keep it excluded across refreshes', () => {
    fileRecords.add({
      topic: TOPIC,
      path: SPACE_FILE_PATH,
      rootHash: ROOT_HASH,
      timestamp: now(),
      signature: 'abc',
      publicKey: 'A1',
    });

    providerList.refresh();
    providerList.remove('A1');

    expect(providerList.has('A1')).toBe(false);
    expect(onDrop).toHaveBeenCalledOnce();

    // the file record still exists, but the peer is disconnected
    providerList.refresh();
    expect(providerList.has('A1')).toBe(false);

    providerList.restore('A1');
    providerList.refresh();
    expect(providerList.has('A1')).toBe(true);
  });
});
