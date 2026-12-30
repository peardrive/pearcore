/**
 * File registry, metadata and Merkle tree helpers.
 *
 * Modules:
 * - `download.js` — download records and leaf writes
 * - `indexing.js` — local file hashing and Merkle tree construction
 * - `kept-path.js` — stored form of local paths (`@name/way`) and its resolution
 * - `locate.js` — where a record's file is in this run: here, changed, gone, unavailable
 * - `metadata.js` — metadata hashes and space path derivation/validation
 * - `registry.js` — file registry records
 * - `file-records.js` — shared file-record data shapes
 * - `tree.js` — Merkle tree persistence and leaf access
 * - `watcher.js` — chokidar watcher helpers
 *
 * Import from this barrel:
 *
 * @example
 * import { queryFileRegistryRecords, generateFileTreeRecord } from '@/utils/files';
 */

export * from './download.js';
export * from './indexing.js';
export * from './kept-path.js';
export * from './locate.js';
export * from './metadata.js';
export * from './registry.js';
export * from './file-records.js';
export * from './tree.js';
export * from './watcher.js';