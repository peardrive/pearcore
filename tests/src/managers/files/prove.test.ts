import path from 'path';
import fs from 'fs/promises';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { MockCoreFactory } from '../../../helpers/mock.js';
import {
  cleanup,
  generateRandomFile,
  makeTempDir,
} from '../../../helpers/general.js';

describe('SpaceFileManager: is a held file still what its record says', () => {
  let factory: any;
  let core: any;
  let directory: string;
  let filePath: string;
  let registryId: number;

  beforeAll(async () => {
    factory = new MockCoreFactory();
    await factory.init();
    core = await factory.createCore('holder');

    const space = await core.space.create({ spaceName: 'prove-space' });

    directory = await makeTempDir();
    filePath = path.join(directory, 'held.bin');
    await generateRandomFile(filePath, 1); // 1MB

    const files = core.managers.spaceFiles;
    // the watcher would index a changed file again; here the record must stay
    // as it was made, so that the answers are about that record
    registryId = await files.addLocalFile(space, '/held.bin', filePath, {});
    await files.localFileRegistry.whenIdle();
    files.fileWatcher.remove(filePath);
  });

  afterAll(async () => {
    await factory.cleanup();
    await cleanup(directory);
  });

  it('should find and prove a file that was not touched', async () => {
    const files = core.managers.spaceFiles;

    expect(await files.locateLocalFile(registryId)).toEqual({
      state: 'here',
      path: filePath,
    });
    expect(await files.proveLocalFile(registryId)).toEqual({
      state: 'here',
      path: filePath,
    });
  });

  it('should prove a touched file whose bytes are the same', async () => {
    const files = core.managers.spaceFiles;
    const later = new Date(Date.now() + 60_000);
    await fs.utimes(filePath, later, later);

    expect((await files.locateLocalFile(registryId)).state).toBe('changed');
    expect((await files.proveLocalFile(registryId)).state).toBe('here');
  });

  it('should say when the bytes are no longer the record\'s', async () => {
    const files = core.managers.spaceFiles;
    await generateRandomFile(filePath, 1);

    expect((await files.proveLocalFile(registryId)).state).toBe('changed');
  });

  it('should say when the file is gone', async () => {
    const files = core.managers.spaceFiles;
    await fs.rm(filePath);

    expect((await files.locateLocalFile(registryId)).state).toBe('gone');
    expect((await files.proveLocalFile(registryId)).state).toBe('gone');
  });

  it('should answer nothing for a record that does not exist', async () => {
    const files = core.managers.spaceFiles;

    expect(await files.locateLocalFile(987654)).toBeUndefined();
    expect(await files.proveLocalFile(987654)).toBeUndefined();
  });
});
