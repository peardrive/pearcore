/**
 * Kept paths: a local path as it is stored, named by a folder the application
 * knows instead of by where that folder is today.
 *
 * iOS gives an application's container a new absolute path on every install,
 * a restored backup lands under another home directory, and a data folder can
 * be moved to another disk. A record that stores an absolute path
 * (`/var/mobile/Containers/Data/Application/EE17.../Documents/app/a.png`) then
 * names a place that no longer exists, while the file sits untouched in the
 * folder that moved.
 *
 * So a path inside a folder the application owns is stored as the folder's
 * name and the way from there:
 *
 *     @data/rooms/x/a.png
 *
 * The application says where each named folder is when it starts
 * (`roots: { data: '/where/it/is/now' }`), and a kept path becomes an absolute
 * one again only for the run. A file outside every named folder (a person's
 * own folder, an external disk) keeps its absolute path.
 *
 * This module has no imports on purpose: it runs unchanged on Node and on
 * Bare, and applications can use it for their own records.
 */

/** Named folders of one run: folder name -> absolute directory. */
export type KeptRoots = Record<string, string>;

const NAME = /^[a-z][a-z0-9-]*$/;
const KEPT = /^@([a-z][a-z0-9-]*)(?:\/(.*))?$/;

/**
 * Returns the separator an absolute path is written with.
 * @param p - Absolute path.
 * @returns `\` for a Windows-style path, `/` otherwise.
 */
function separatorOf(p: string): string {
  return p.includes('\\') && !p.includes('/') ? '\\' : '/';
}

/**
 * Removes trailing separators from a directory path.
 * @param dir - Directory path.
 * @returns The directory without trailing separators.
 */
function trimDirectory(dir: string): string {
  let d = String(dir);
  while (d.length > 1 && (d.endsWith('/') || d.endsWith('\\'))) {
    d = d.slice(0, -1);
  }
  return d;
}

/**
 * Normalizes the two spellings macOS and iOS use for one directory
 * (`/var/...` and `/private/var/...`, likewise `/tmp` and `/etc`).
 * @param p - Absolute path.
 * @returns The path without the `/private` prefix.
 */
function normalizePrivate(p: string): string {
  return /^\/private\/(var|tmp|etc)(\/|$)/.test(p)
    ? p.slice('/private'.length)
    : p;
}

/**
 * Lists the usable named folders, deepest first.
 * @param roots - Named folders.
 * @returns Entries with a valid name and a non-empty directory.
 */
function listRoots(
  roots: KeptRoots | null | undefined,
): { name: string; dir: string }[] {
  const out: { name: string; dir: string }[] = [];
  for (const [name, dir] of Object.entries(roots ?? {})) {
    if (!NAME.test(name) || typeof dir !== 'string' || !dir) continue;
    out.push({ name, dir: trimDirectory(dir) });
  }
  return out.sort((a, b) => b.dir.length - a.dir.length);
}

/**
 * Checks whether a value is in the kept form (`@name` or `@name/way`).
 * @param p - Value to check.
 * @returns `true` when `p` is a kept path.
 */
export function isKeptPath(p: unknown): boolean {
  return typeof p === 'string' && KEPT.test(p);
}

/**
 * Converts an absolute path into the form to store.
 *
 * A path that is a named folder, or inside one (the deepest wins), becomes
 * `@name/the/way/from/there` with `/` separators. Any other path, and a path
 * already in the kept form, is returned unchanged.
 *
 * @param whole - Absolute path.
 * @param roots - Named folders of this run.
 * @returns The value to store.
 */
export function keepPath(
  whole: string,
  roots: KeptRoots | null | undefined,
): string {
  if (typeof whole !== 'string' || !whole || isKeptPath(whole)) return whole;

  const p = normalizePrivate(whole);
  for (const { name, dir } of listRoots(roots)) {
    const d = normalizePrivate(dir);
    const sep = separatorOf(d);
    if (p === d) return `@${name}`;
    if (p.startsWith(d + sep)) {
      return `@${name}/${p.slice(d.length + 1).split(sep).join('/')}`;
    }
  }

  return whole;
}

/**
 * Resolves a stored path for this run.
 *
 * An absolute path is returned unchanged. A kept path resolves against its
 * named folder. The result is `null` when the folder is not named in this run,
 * or when the way would leave the folder (`..`): a record never resolves to
 * somewhere else.
 *
 * @param kept - Stored path.
 * @param roots - Named folders of this run.
 * @returns The absolute path, or `null` when it cannot be resolved here.
 */
export function findPath(
  kept: string,
  roots: KeptRoots | null | undefined,
): string | null {
  if (typeof kept !== 'string' || !kept) return null;

  const match = KEPT.exec(kept);
  if (!match) return kept;

  const root = listRoots(roots).find((r) => r.name === match[1]);
  if (!root) return null;

  const way = (match[2] ?? '').split('/').filter(Boolean);
  if (way.some((segment) => segment === '..' || segment === '.')) return null;

  const sep = separatorOf(root.dir);
  return way.length ? root.dir + sep + way.join(sep) : root.dir;
}

/**
 * Lists where a file could be now, for an absolute path that was stored
 * before its folder moved.
 *
 * The end of such a path still says the way from the folder; the only unknown
 * is where the folder's part stops. Every suffix of two segments or more is
 * therefore a candidate under `root` as it is now, longest first:
 * `/var/C/EE17/Documents/app/rooms/x/a.png` under `<root>` yields
 * `<root>/C/EE17/Documents/app/rooms/x/a.png` down to `<root>/x/a.png`.
 * A path that is already under `root` yields none: it did not move.
 *
 * The caller takes the first candidate where the file exists. No part of the
 * old path is assumed to keep its name.
 *
 * @param whole - Absolute path as it was stored.
 * @param root - The named folder as it is now.
 * @returns Candidate absolute paths, longest first.
 */
export function rebaseCandidates(whole: string, root: string): string[] {
  if (
    typeof whole !== 'string' ||
    !whole ||
    isKeptPath(whole) ||
    typeof root !== 'string' ||
    !root
  ) {
    return [];
  }

  const dir = trimDirectory(root);
  const sep = separatorOf(dir);
  const p = normalizePrivate(whole);
  const d = normalizePrivate(dir);
  if (p === d || p.startsWith(d + sep)) return [];

  const names = whole.split(sep).filter(Boolean);
  const out: string[] = [];
  for (let from = 1; from <= names.length - 2; from++) {
    out.push(dir + sep + names.slice(from).join(sep));
  }
  return out;
}

/**
 * Finds where a file stored under a moved folder is now.
 * @param whole - Absolute path as it was stored.
 * @param root - The named folder as it is now.
 * @param exists - Synchronous existence check.
 * @returns The first existing candidate, or `null`.
 */
export function rebasePath(
  whole: string,
  root: string,
  exists: (candidate: string) => boolean,
): string | null {
  return rebaseCandidates(whole, root).find((here) => exists(here)) ?? null;
}

// Named folders per open database handle: every stored path of a file goes
// through the database it is kept in.
const ROOTS = new WeakMap<object, KeptRoots>();

/**
 * Sets the named folders for everything stored in `db`.
 * @param db - Database handle.
 * @param roots - Named folders of this run.
 */
export function setKeptRoots(
  db: object,
  roots: KeptRoots | null | undefined,
): void {
  if (db && typeof db === 'object') ROOTS.set(db, { ...(roots ?? {}) });
}

/**
 * Returns the named folders of `db`.
 * @param db - Database handle.
 * @returns The named folders, or an empty object when none were set.
 */
export function keptRootsOf(db: object): KeptRoots {
  return (db && typeof db === 'object' && ROOTS.get(db)) || {};
}

/**
 * Converts a local path into the form stored in `db`.
 * @param db - Database handle.
 * @param whole - Absolute path.
 * @returns The value to store.
 */
export function toStoredPath(db: object, whole: string): string {
  return keepPath(whole, keptRootsOf(db));
}

/**
 * Converts a path stored in `db` into the local path of this run.
 *
 * A kept path whose folder is not named in this run is returned as stored: it
 * leads to no file, so the record reads as "not available here" instead of
 * pointing at a wrong place.
 *
 * @param db - Database handle.
 * @param stored - Stored path.
 * @returns The local path.
 */
export function toLocalPath(db: object, stored: string): string {
  if (typeof stored !== 'string') return stored;
  return findPath(stored, keptRootsOf(db)) ?? stored;
}
