/**
 * File registry, metadata and Merkle tree helpers.
 *
 * Modules:
 * - `download.js` — download records and leaf writes
 * - `indexing.js` — local file hashing and Merkle tree construction
 * - `metadata.js` — metadata hashes and space path derivation/validation
 * - `registry.js` — file registry records
 * - `space-file-list.js` — shared space file-list data shapes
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
export * from './metadata.js';
export * from './registry.js';
export * from './space-file-list.js';
export * from './tree.js';
export * from './watcher.js';