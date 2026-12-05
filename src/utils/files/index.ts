/**
 * File registry, metadata and Merkle tree helpers.
 *
 * Modules:
 * - `indexing.js` — local file hashing and Merkle tree construction
 * - `local.js` — registry and download records, watcher, local file handlers
 * - `metadata.js` — metadata hashes and space path derivation/validation
 * - `tree.js` — Merkle tree persistence and leaf access
 *
 * Import from this barrel:
 *
 * @example
 * import { queryFileRegistryRecords, generateFileTreeRecord } from './files/index.js';
 */

export * from './indexing.js';
export * from './local.js';
export * from './metadata.js';
export * from './tree.js';
