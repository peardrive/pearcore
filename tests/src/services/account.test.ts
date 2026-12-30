// @ts-nocheck
import { describe, it, beforeEach, afterEach, expect, vi } from 'vitest';
import { createCore } from '@/core';
import path from 'path';
import fs from 'fs/promises';
import { createAccount } from '@/utils/accounts.js';
import { createSpace } from '@/utils/space.js';
import { createfileRegistryRecord } from '@/utils/files';
import {
  makeTempDir,
  cleanup,
  buildTestSpacePayload,
} from '../../helpers/general.js';

describe('AccountService', () => {
  let core;
  let tempDir;

  beforeEach(async () => {
    tempDir = await makeTempDir();
    core = await createCore({
      rootPath: tempDir,
    });
  });

  afterEach(async () => {
    await cleanup(tempDir);
  });

  describe('initialization', () => {
    it('should create account service instance', (async) => {
      expect(core).toBeDefined();
      expect(core.accounts).toBeDefined();
    });
  });

  describe('listAccounts', () => {
    it('should return empty array when no account exists', async () => {
      const accounts = await core.accounts.list();
      expect(Array.isArray(accounts)).toBe(true);
      expect(accounts).toHaveLength(0);
    });

    it('should return account metadata', async () => {
      let username = 'me';
      let password = 'me';

      let initialAccount = await createAccount(username, password, tempDir);
      const accountList = await core.accounts.list();

      expect(accountList).toHaveLength(1);
      expect(accountList[0].publicKey).toBe(initialAccount.publicKey);
    });
  });

  describe('createAccount', () => {
    it('should throw if username is invalid', async () => {
      await expect(core.accounts.create(null, 'pass')).rejects.toThrow(
        /Invalid username parameter/,
      );
    });

    it('should throw is password is invalid', async () => {
      await expect(core.accounts.create('username', null)).rejects.toThrow(
        /Invalid password parameter/,
      );
    });

    it('should create account', async () => {
      const username = 'me';
      const password = 'me';

      const result = await core.accounts.create(username, password);
      expect(result.username).toBe(username);
      expect(result).toHaveProperty('publicKey');
      expect(result).toHaveProperty('mnemonic');
    });
  });

  describe('recover', () => {
    it('should recovery credentials from valid mnemonic', async () => {
      const info = await core.accounts.create('initialUser', '123');
      const recovery = await core.accounts.recover(
        'recovered',
        '123',
        info.mnemonic,
      );
      const list = await core.accounts.list();

      expect(recovery.publicKey).toBe(info.publicKey);
      expect(list.length).toBe(2);
    });
  });

  describe('logout', () => {
    it('should clear session data and stop throttling', async () => {
      const username = 'me';
      const password = 'me';
      await core.accounts.create(username, password);
      await core.accounts.authenticate(username, password);

      core.managers.throttle.updateByMessage({ nonce: 'nonce' });
      core.managers.throttle.addToQuarantine('peer-key');
      core.managers.spaceFiles.addFileRecord({
        topic: 'space-topic',
        path: '/file.txt',
        rootHash: 'hash',
        publicKey: 'peer-key',
        timestamp: 1,
        signature: 'sig',
      });
      const { sqlite } = core.managers.session.getDatabase();

      await core.accounts.logout();

      expect(core.accounts.getCurrentState().state).toBe(
        core.accounts.constructor.STATES.LOGIN_REQUIRED,
      );
      expect(core.managers.session.getCredentials()).toEqual({
        publicKey: undefined,
        secretKey: undefined,
      });
      expect(core.managers.session.getAccount()).toEqual({
        username: undefined,
        directory: undefined,
      });
      expect(core.managers.session.getBootstrapperEndpoint()).toBeUndefined();
      expect(core.managers.throttle.messageNonceRecord.size).toBe(0);
      expect(core.managers.throttle.frequencyRecord.size).toBe(0);
      expect(core.managers.throttle.quarantine.size).toBe(0);
      expect(core.managers.spaceFiles.getFileRecords('space-topic')).toEqual({});
      expect(sqlite.open).toBe(false);
    });
  });

  describe('authenticate', () => {
    it('should throw if username is invalid', async () => {
      await expect(core.accounts.authenticate('', 'pass')).rejects.toThrow();
      await expect(core.accounts.authenticate(null, 'pass')).rejects.toThrow();
      await expect(core.accounts.authenticate(123, 'pass')).rejects.toThrow();
    });

    it('should throw if password is invalid', async () => {
      await expect(core.accounts.authenticate('alice', '')).rejects.toThrow();
      await expect(core.accounts.authenticate('alice', null)).rejects.toThrow();
      await expect(core.accounts.authenticate('alice', 123)).rejects.toThrow();
    });

    it('should throw if password is wrong', async () => {
      let username = 'me';
      let password = 'me';

      await core.accounts.create(username, password);
      await expect(
        core.accounts.authenticate(username, 'notmypassoword'),
      ).rejects.toThrow(/Invalid password/);
    });

    it('should authentication with correct username and password', async () => {
      let username = 'me';
      let password = 'me';

      await core.accounts.create(username, password);
      const login = await core.accounts.authenticate(username, password);

      expect(login.username).toBe(username);
      expect(login.secretKey).toBeDefined();
      expect(login.publicKey).toBeDefined();

      await core.accounts.logout();
    });

    it('should start and stop managers through the lifecycle API', async () => {
      const username = 'me';
      const password = 'me';

      await core.accounts.create(username, password);

      const startSpies = [
        vi.spyOn(core.managers.connection, 'init'),
        vi.spyOn(core.managers.spaceFiles, 'init'),
        vi.spyOn(core.managers.sync, 'init'),
      ];

      await core.accounts.authenticate(username, password);

      for (const spy of startSpies) {
        expect(spy).toHaveBeenCalledTimes(1);
      }

      const stopSpies = [
        vi.spyOn(core.managers.connection, 'destroy'),
        vi.spyOn(core.managers.spaceFiles, 'stop'),
        vi.spyOn(core.managers.sync, 'stop'),
      ];

      await core.accounts.logout();

      for (const spy of stopSpies) {
        expect(spy).toHaveBeenCalledTimes(1);
      }
    });
  });

  describe('named folders (roots)', () => {
    const username = 'me';
    const password = 'me';

    const storedPath = (id) =>
      core.managers.session
        .getDatabase()
        .sqlite.prepare('select file_path as p from file_registry where id = ?')
        .get(id).p;

    async function register(source) {
      const { db } = core.managers.session.getDatabase();
      const space = await createSpace(
        db,
        await buildTestSpacePayload({ spaceName: path.basename(source) }),
      );
      await fs.mkdir(path.dirname(source), { recursive: true });
      await fs.writeFile(source, 'content');
      const { registryId } = await createfileRegistryRecord(db, {
        fileSourcePath: source,
        spaceId: space.spaceId,
        spacePath: '/',
        spaceFilename: path.basename(source),
        rootHash: 'a'.repeat(64),
        metaHash: 'meta',
        leafCount: 1,
        height: 1,
      });
      return registryId;
    }

    it('should name its own root when the application names no folder', async () => {
      await core.accounts.create(username, password);
      await core.accounts.authenticate(username, password);

      const id = await register(path.join(tempDir, username, 'drive', 'a.bin'));
      expect(storedPath(id)).toBe(`@core/${username}/drive/a.bin`);

      await core.accounts.logout();
    });

    it('should rewrite absolute paths at sign-in once the folder is named', async () => {
      const dataDir = await makeTempDir();
      const source = path.join(dataDir, 'rooms', 'x', 'a.bin');

      try {
        // stored while the application named no folder: an absolute path
        await core.accounts.create(username, password);
        await core.accounts.authenticate(username, password);
        const id = await register(source);
        expect(storedPath(id)).toBe(source);
        await core.accounts.logout();

        core = await createCore({ rootPath: tempDir, roots: { data: dataDir } });
        await core.accounts.authenticate(username, password);
        expect(storedPath(id)).toBe('@data/rooms/x/a.bin');
        await core.accounts.logout();
      } finally {
        await cleanup(dataDir);
      }
    });
  });
});
