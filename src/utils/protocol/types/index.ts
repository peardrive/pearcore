/**
 * Protocol message types, split by category.
 *
 * - `base.ts` — signed wire message, validation shape and signing fields
 * - `files.ts` — file events, records, tree and content messages
 * - `message.ts` — space messages and Negentropy reconciliation messages
 * - `profile.ts` — profile update messages
 * - `rejection.ts` — rejection messages
 * - `space.ts` — space sync and hash list messages
 */
export * from './base.js';
export * from './files.js';
export * from './message.js';
export * from './profile.js';
export * from './rejection.js';
export * from './space.js';
