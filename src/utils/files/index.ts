/**
 * File registry, metadata and Merkle tree helpers.
 *
 * Modules:
 * - `indexing.js` — local file hashing and Merkle tree construction
 * - `local.js` — registry and download records, watcher, local file handlers
 * - `metadata.js` — metadata hashes and space path derivation/validation
 * - `space-file-list.js` — shared space file-list data shapes
 * - `tree.js` — Merkle tree persistence and leaf access
 *
 * Import from this barrel:
 *
 * @example
 * import { queryFileRegistryRecords, generateFileTreeRecord } from '@/utils/files';
 */

export * from '@/utils/files/indexing.js';
export * from '@/utils/files/local.js';
export * from '@/utils/files/metadata.js';
export * from '@/utils/files/space-file-list.js';
export * from '@/utils/files/tree.js';
