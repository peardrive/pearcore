import path from 'path';
import fs from 'fs/promises';
import { describe, it, afterEach, beforeEach, expect } from 'vitest';
import { loadDatabase } from '@/database/database.js';
import { DRIZZLE_MIGRATIONS_PATH } from '@/constants/database.js';
import { createSpace } from '@/utils/space.js';
import {
  createDownloadRecord,
  createfileRegistryRecord,
  findPath,
  getDownloadRecord,
  getFileMetaHashFromSource,
  getFileRegistryRecord,
  isKeptPath,
  keepPath,
  keepRegistryPaths,
  listDownloadRecords,
  queryFileRegistryRecords,
  rebaseCandidates,
  rebasePath,
  setDownloadAsComplete,
  setKeptRoots,
  updateFileRegistryRecord,
} from '@/utils/files';
import {
  buildTestSpacePayload,
  cleanup,
  makeTempDir,
} from '../../../helpers/general.js';
import type { Database } from '@/types/database.js';
import type { DatabaseConnection } from '@/database/database.js';

describe('kept paths', () => {
  describe('keepPath / findPath', () => {
    const roots = { data: '/srv/app', room: '/srv/app/rooms/x' };

    it('stores a path inside a named folder by the folder name', () => {
      expect(keepPath('/srv/app/files/a.png', roots)).toBe('@data/files/a.png');
      expect(keepPath('/srv/app', roots)).toBe('@data');
    });

    it('prefers the deepest named folder', () => {
      expect(keepPath('/srv/app/rooms/x/a.png', roots)).toBe('@room/a.png');
    });

    it('leaves a path outside every named folder unchanged', () => {
      expect(keepPath('/home/me/Documents/a.pdf', roots)).toBe(
        '/home/me/Documents/a.pdf',
      );
      // a sibling that only shares a prefix is not inside the folder
      expect(keepPath('/srv/application/a.png', roots)).toBe(
        '/srv/application/a.png',
      );
    });

    it('returns a kept path unchanged and ignores unusable folder names', () => {
      expect(keepPath('@data/a.png', roots)).toBe('@data/a.png');
      expect(keepPath('/srv/app/a.png', { 'Bad Name': '/srv/app' })).toBe(
        '/srv/app/a.png',
      );
    });

    it('treats /var and /private/var as one folder', () => {
      const ios = { data: '/var/mobile/Containers/Data/Application/A1/Documents' };
      expect(
        keepPath(
          '/private/var/mobile/Containers/Data/Application/A1/Documents/a.png',
          ios,
        ),
      ).toBe('@data/a.png');
    });

    it('stores `/` separators for a Windows folder and resolves them back', () => {
      const win = { data: 'C:\\Users\\me\\AppData\\app' };
      const kept = keepPath('C:\\Users\\me\\AppData\\app\\rooms\\a.png', win);
      expect(kept).toBe('@data/rooms/a.png');
      expect(findPath(kept, win)).toBe(
        'C:\\Users\\me\\AppData\\app\\rooms\\a.png',
      );
    });

    it('resolves a kept path against the folder as it is in this run', () => {
      expect(findPath('@data/files/a.png', { data: '/new/place' })).toBe(
        '/new/place/files/a.png',
      );
      expect(findPath('@data', { data: '/new/place/' })).toBe('/new/place');
      expect(findPath('/abs/a.png', roots)).toBe('/abs/a.png');
    });

    it('does not resolve an unnamed folder or a way that leaves the folder', () => {
      expect(findPath('@other/a.png', roots)).toBeNull();
      expect(findPath('@data/../../etc/passwd', roots)).toBeNull();
    });

    it('recognizes the kept form', () => {
      expect(isKeptPath('@data/a.png')).toBe(true);
      expect(isKeptPath('@data')).toBe(true);
      expect(isKeptPath('/abs/@data/a.png')).toBe(false);
      expect(isKeptPath(undefined)).toBe(false);
    });
  });

  describe('rebaseCandidates / rebasePath', () => {
    const was = '/var/C/EE17/Documents/app/rooms/x/a.png';
    const root = '/var/C/9B02/Documents/app';

    it('lists every suffix of two segments or more, longest first', () => {
      const list = rebaseCandidates(was, root);
      expect(list[0]).toBe(`${root}/C/EE17/Documents/app/rooms/x/a.png`);
      expect(list).toContain(`${root}/rooms/x/a.png`);
      expect(list.at(-1)).toBe(`${root}/x/a.png`);
      expect(list).not.toContain(`${root}/a.png`);
    });

    it('yields nothing for a path that is already under the folder', () => {
      expect(rebaseCandidates(`${root}/rooms/x/a.png`, root)).toEqual([]);
    });

    it('takes the first candidate that exists', () => {
      const here = `${root}/rooms/x/a.png`;
      expect(rebasePath(was, root, (p) => p === here)).toBe(here);
      expect(rebasePath(was, root, () => false)).toBeNull();
    });
  });

  describe('file records', () => {
    let base: string;
    let connections: DatabaseConnection[];

    const WAY = path.join('rooms', 'f512', 'files', 'incoming', 'IMG_7903.png');
    const KEPT = '@data/rooms/f512/files/incoming/IMG_7903.png';

    /** Opens (or creates) the database kept inside a data folder. */
    async function open(dataDir: string): Promise<DatabaseConnection> {
      const dbPath = path.join(dataDir, 'account', 'db.sqlite');
      await fs.mkdir(path.dirname(dbPath), { recursive: true });
      await fs.appendFile(dbPath, '');
      const connection = await loadDatabase(dbPath, DRIZZLE_MIGRATIONS_PATH);
      connections.push(connection);
      return connection;
    }

    async function makeSpace(db: Database): Promise<number> {
      const payload = await buildTestSpacePayload({ spaceName: 'test' });
      const space = await createSpace(db, payload);
      return space.spaceId;
    }

    async function put(filePath: string): Promise<void> {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, 'x'.repeat(500));
    }

    function record(db: Database, spaceId: number, source: string, n: number) {
      return createfileRegistryRecord(db, {
        fileSourcePath: source,
        spaceId,
        spacePath: '/chat',
        spaceFilename: path.basename(source),
        rootHash: String(n).repeat(64),
        metaHash: 'meta',
        leafCount: 1,
        height: 1,
      });
    }

    function storedPath(connection: DatabaseConnection, id: number): string {
      const row = connection.sqlite
        .prepare('select file_path as p from file_registry where id = ?')
        .get(id) as { p: string };
      return row.p;
    }

    function storedDestination(
      connection: DatabaseConnection,
      registryId: number,
    ): string {
      const row = connection.sqlite
        .prepare(
          'select final_destination as p from partial_download_record where registry_id = ?',
        )
        .get(registryId) as { p: string };
      return row.p;
    }

    /** Closes the database and renames the container, as an iOS install does. */
    async function moveContainer(
      connection: DatabaseConnection,
      from: string,
      to: string,
    ): Promise<void> {
      connection.sqlite.close();
      await fs.rename(path.join(base, from), path.join(base, to));
    }

    beforeEach(async () => {
      base = await makeTempDir();
      connections = [];
    });

    afterEach(async () => {
      for (const { sqlite } of connections) {
        if (sqlite.open) sqlite.close();
      }
      await cleanup(base);
    });

    it('stores the folder name and returns the absolute path', async () => {
      const data = path.join(base, 'AAAA0001', 'Documents', 'app');
      const connection = await open(data);
      const { db } = connection;
      setKeptRoots(db, { data });
      const spaceId = await makeSpace(db);

      const source = path.join(data, WAY);
      await put(source);
      const { registryId } = await record(db, spaceId, source, 1);

      expect(storedPath(connection, registryId)).toBe(KEPT);
      expect((await getFileRegistryRecord(db, registryId))?.fileSourcePath).toBe(
        source,
      );

      const byPath = await queryFileRegistryRecords(db, {
        fileSourcePath: source,
      });
      expect(byPath).toHaveLength(1);
      expect(byPath[0].fileSourcePath).toBe(source);
    });

    it('keeps the stored form when a record is updated', async () => {
      const data = path.join(base, 'AAAA0001', 'Documents', 'app');
      const connection = await open(data);
      const { db } = connection;
      setKeptRoots(db, { data });
      const spaceId = await makeSpace(db);

      const { registryId } = await record(db, spaceId, path.join(data, WAY), 1);
      const moved = path.join(data, 'rooms', 'f512', 'files', 'b.png');
      await updateFileRegistryRecord(db, registryId, {
        fileSourcePath: moved,
        spaceId,
        spacePath: '/chat',
        spaceFilename: 'b.png',
        rootHash: '2'.repeat(64),
        metaHash: 'meta',
        leafCount: 1,
        height: 1,
      });

      expect(storedPath(connection, registryId)).toBe(
        '@data/rooms/f512/files/b.png',
      );
      expect((await getFileRegistryRecord(db, registryId))?.fileSourcePath).toBe(
        moved,
      );
    });

    it('stores an absolute path when no folder is named, as before', async () => {
      const data = path.join(base, 'AAAA0001', 'Documents', 'app');
      const connection = await open(data);
      const { db } = connection;
      const spaceId = await makeSpace(db);

      const source = path.join(data, WAY);
      const { registryId } = await record(db, spaceId, source, 1);

      expect(storedPath(connection, registryId)).toBe(source);
      expect(await keepRegistryPaths(db)).toEqual({ kept: 0, found: 0 });
    });

    it('leaves a file outside every named folder with its absolute path', async () => {
      const data = path.join(base, 'AAAA0001', 'Documents', 'app');
      const outside = path.join(base, 'Desktop', 'report.pdf');
      const connection = await open(data);
      const { db } = connection;
      setKeptRoots(db, { data });
      const spaceId = await makeSpace(db);

      await put(outside);
      const { registryId } = await record(db, spaceId, outside, 1);

      expect(storedPath(connection, registryId)).toBe(outside);
      expect(await keepRegistryPaths(db)).toEqual({ kept: 0, found: 0 });
    });

    it('finds the file after the folder moved, with nothing to repair', async () => {
      const was = path.join(base, 'AAAA0001', 'Documents', 'app');
      let connection = await open(was);
      setKeptRoots(connection.db, { data: was });
      const spaceId = await makeSpace(connection.db);
      await put(path.join(was, WAY));
      const { registryId } = await record(
        connection.db,
        spaceId,
        path.join(was, WAY),
        1,
      );

      await moveContainer(connection, 'AAAA0001', 'AAAA0002');
      const now = path.join(base, 'AAAA0002', 'Documents', 'app');
      connection = await open(now);
      setKeptRoots(connection.db, { data: now });

      expect(await keepRegistryPaths(connection.db)).toEqual({
        kept: 0,
        found: 0,
      });
      const here = (await getFileRegistryRecord(connection.db, registryId))
        ?.fileSourcePath;
      expect(here).toBe(path.join(now, WAY));
      await expect(fs.access(here!)).resolves.toBeUndefined();
    });

    it('brings records stored with absolute paths along, once', async () => {
      // written by a version that stored absolute paths ...
      const was = path.join(base, 'BBBB0001', 'Documents', 'app');
      let connection = await open(was);
      const spaceId = await makeSpace(connection.db);
      await put(path.join(was, WAY));
      const old = await record(connection.db, spaceId, path.join(was, WAY), 2);
      const goneSource = path.join(was, 'rooms', 'f512', 'files', 'gone.bin');
      const gone = await record(connection.db, spaceId, goneSource, 3);
      expect(storedPath(connection, old.registryId)).toBe(path.join(was, WAY));

      // ... and the folder moved with the install that brings the rule
      await moveContainer(connection, 'BBBB0001', 'BBBB0002');
      const now = path.join(base, 'BBBB0002', 'Documents', 'app');
      connection = await open(now);
      setKeptRoots(connection.db, { data: now });

      expect(await keepRegistryPaths(connection.db)).toEqual({
        kept: 1,
        found: 1,
      });
      expect(storedPath(connection, old.registryId)).toBe(KEPT);
      expect(
        (await getFileRegistryRecord(connection.db, old.registryId))
          ?.fileSourcePath,
      ).toBe(path.join(now, WAY));

      // a file that is nowhere is not given a made-up place
      expect(storedPath(connection, gone.registryId)).toBe(goneSource);

      expect(await keepRegistryPaths(connection.db)).toEqual({
        kept: 0,
        found: 0,
      });
    });

    it('takes the file the record describes when two stand at likely places', async () => {
      const was = path.join(base, 'DDDD0001', 'Documents', 'app');
      let connection = await open(was);
      const spaceId = await makeSpace(connection.db);
      await put(path.join(was, WAY));
      // the record holds the size and time of its file
      const old = await createfileRegistryRecord(connection.db, {
        fileSourcePath: path.join(was, WAY),
        spaceId,
        spacePath: '/chat',
        spaceFilename: 'IMG_7903.png',
        rootHash: '4'.repeat(64),
        metaHash: await getFileMetaHashFromSource(path.join(was, WAY)),
        leafCount: 1,
        height: 1,
      });

      await moveContainer(connection, 'DDDD0001', 'DDDD0002');
      const now = path.join(base, 'DDDD0002', 'Documents', 'app');

      // another file of the same name, at a place the longer end of the old
      // path leads to: <data>/app/rooms/... is tried before <data>/rooms/...
      const decoy = path.join(now, 'app', WAY);
      await fs.mkdir(path.dirname(decoy), { recursive: true });
      await fs.writeFile(decoy, 'y'.repeat(900));

      connection = await open(now);
      setKeptRoots(connection.db, { data: now });

      expect(await keepRegistryPaths(connection.db)).toEqual({
        kept: 1,
        found: 1,
      });
      expect(storedPath(connection, old.registryId)).toBe(KEPT);
    });

    it('rewrites an absolute path that is still valid without counting it as found', async () => {
      const data = path.join(base, 'CCCC0001', 'Documents', 'app');
      const connection = await open(data);
      const { db } = connection;
      const spaceId = await makeSpace(db);
      await put(path.join(data, WAY));
      const { registryId } = await record(db, spaceId, path.join(data, WAY), 4);

      setKeptRoots(db, { data });
      expect(await keepRegistryPaths(db)).toEqual({ kept: 1, found: 0 });
      expect(storedPath(connection, registryId)).toBe(KEPT);
    });

    it('stores a download destination by the folder name and completes there', async () => {
      const data = path.join(base, 'DDDD0001', 'Documents', 'app');
      const connection = await open(data);
      const { db } = connection;
      setKeptRoots(db, { data });
      const spaceId = await makeSpace(db);

      const tempFilePath = path.join(data, 'drive', 'topic', 'r1', 'a.bin');
      const finalDestination = path.join(data, 'rooms', 'f512', 'a.bin');
      const { registryId } = await createDownloadRecord(db, {
        tempFilePath,
        finalDestination,
        spaceId,
        spacePath: '/chat',
        spaceFilename: 'a.bin',
        rootHash: '5'.repeat(64),
        leafCount: 1,
        height: 1,
      });

      expect(storedPath(connection, registryId)).toBe(
        '@data/drive/topic/r1/a.bin',
      );
      expect(storedDestination(connection, registryId)).toBe(
        '@data/rooms/f512/a.bin',
      );
      expect((await getDownloadRecord(db, registryId))?.finalDestination).toBe(
        finalDestination,
      );
      expect((await listDownloadRecords(db))[0].finalDestination).toBe(
        finalDestination,
      );

      await setDownloadAsComplete(db, registryId);

      expect(storedPath(connection, registryId)).toBe('@data/rooms/f512/a.bin');
      await expect(fs.access(finalDestination)).resolves.toBeUndefined();
    });

    it('resumes an unfinished download under the folder as it is now', async () => {
      const was = path.join(base, 'EEEE0001', 'Documents', 'app');
      let connection = await open(was);
      setKeptRoots(connection.db, { data: was });
      const spaceId = await makeSpace(connection.db);

      const { registryId } = await createDownloadRecord(connection.db, {
        tempFilePath: path.join(was, 'drive', 'topic', 'r1', 'a.bin'),
        finalDestination: path.join(was, 'rooms', 'f512', 'a.bin'),
        spaceId,
        spacePath: '/chat',
        spaceFilename: 'a.bin',
        rootHash: '6'.repeat(64),
        leafCount: 1,
        height: 1,
      });

      await moveContainer(connection, 'EEEE0001', 'EEEE0002');
      const now = path.join(base, 'EEEE0002', 'Documents', 'app');
      connection = await open(now);
      setKeptRoots(connection.db, { data: now });

      const registry = await getFileRegistryRecord(connection.db, registryId);
      expect(registry?.fileSourcePath).toBe(
        path.join(now, 'drive', 'topic', 'r1', 'a.bin'),
      );
      await expect(fs.access(registry!.fileSourcePath)).resolves.toBeUndefined();

      await setDownloadAsComplete(connection.db, registryId);
      await expect(
        fs.access(path.join(now, 'rooms', 'f512', 'a.bin')),
      ).resolves.toBeUndefined();
    });
  });
});
