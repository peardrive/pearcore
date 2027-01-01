import { validateHexString } from '@/utils/general.js';
import { getSpaceTopicHash } from '@/utils/space.js';
import type { spaces } from '@/database/schemas/space.js';

type SpaceRow = typeof spaces.$inferSelect;

/**
 * The space fields permission checks depend on: the row plus its whitelists of public keys.
 * Permission flags are 0/1 in the database and booleans in protocol payloads, so both are accepted.
 */
export type SpacePolicy = Pick<SpaceRow, 'publicKey' | 'secret'> & {
  permissionRead: boolean | number;
  permissionBroadcast: boolean | number;
  readWhitelist: string[];
  broadcastWhitelist: string[];
};

/**
 * What a key may do in a space. `serve` is a backup host that relays ciphertext without reading; the others
 * build on each other: `owner` > `admin` > `write` > `contribute` > `read`.
 */
export type SpaceVerb = 'serve' | 'read' | 'contribute' | 'write' | 'admin' | 'owner';

/** What a check is about, when the answer depends on more than the key and the space. */
export interface AccessResource {
  /** Canonical space path. */
  path?: string;
  lane?: 'control' | 'content';
  /** Author of a relayed record, when it is not the peer that sent it. */
  recordAuthor?: string;
  /** For a companion file (thumbnail, poster, details): the file it describes. */
  subjectHash?: string;
}

/**
 * The one place an app decides who may do what in a space (the identity plan's `AccessPolicy` seam). PearCore knows
 * keys, topics and verbs; accounts, devices and grants stay in the app that installs the policy.
 *
 * `allows` is asked on every permission check, synchronously, so it must answer from memory. Returning `undefined`
 * means "not mine": the space is not under this policy (a v0 space) and PearCore's own rules answer, unchanged.
 */
export interface AccessPolicy {
  allows(
    publicKey: string,
    topicId: string,
    need: SpaceVerb,
    resource?: AccessResource,
  ): boolean | undefined;
  /** The account a signing key belongs to, or null if unknown or revoked. */
  accountOf?(publicKey: string, at?: { author: string; seq: number }): string | null;
  /** Lets PearCore drop peers when the policy changes (a ban, a revocation, an expiry). */
  onPolicyChange?(
    listener: (event: { topicId: string; dropPeers: string[] }) => void,
  ): () => void;
}

// One policy per process. The answers come from signed logs every device of an account holds, so they do not depend
// on which local core asks; a process runs one core in every app. Installed by createCore({ accessPolicy }).
let installed: AccessPolicy | null = null;

/**
 * Installs the app's access policy, or removes it with `null` (PearCore's own rules answer again).
 * @param policy - The policy to ask first.
 */
export function setAccessPolicy(policy: AccessPolicy | null): void {
  installed = policy;
}

/** @returns The installed access policy, if any. */
export function getAccessPolicy(): AccessPolicy | null {
  return installed;
}

type TopicFields = { spaceName?: string; publicKey?: string; nonce?: string | number };

// The topic of a space row, worked out once per row object.
const topics = new WeakMap<object, string | null>();
function topicOf(space: object): string | null {
  if (topics.has(space)) return topics.get(space)!;
  const s = space as TopicFields;
  let topic: string | null = null;
  try {
    if (s.spaceName && s.publicKey && s.nonce) {
      topic = getSpaceTopicHash({ spaceName: s.spaceName, publicKey: s.publicKey, nonce: String(s.nonce) });
    }
  } catch {
    topic = null;
  }
  topics.set(space, topic);
  return topic;
}

/**
 * Asks the installed policy. `undefined` when there is none, when it does not cover this space, or when the space
 * row carries too little to name its topic.
 */
export function askAccessPolicy(
  publicKey: string,
  space: object,
  need: SpaceVerb,
  resource?: AccessResource,
): boolean | undefined {
  if (!installed) return undefined;
  const topic = topicOf(space);
  if (!topic) return undefined;
  const answer = installed.allows(publicKey, topic, need, resource);
  return typeof answer === 'boolean' ? answer : undefined;
}

/**
 * Checks if the space has requirements for message encryption.
 * @param space - The space object
 * @returns True if the space object meets the criteria.
 */
export function spaceShouldEncryptMessages(
  space: Pick<SpacePolicy, 'permissionRead' | 'readWhitelist' | 'secret'>,
): boolean {
  return (
    !space.permissionRead &&
    space.readWhitelist.length > 0 &&
    typeof space.secret === 'string' &&
    validateHexString(space.secret)
  );
}

/**
 * Checks if a publicKey is allowed to read from a space
 * @param publicKey - The publicKey to check permission
 * @param space - The space object containing permission settings
 * @returns True if the publicKey is allowed to read, false otherwise
 */
export function publicKeyIsAllowedToRead(
  publicKey: string,
  space: Pick<SpacePolicy, 'publicKey' | 'permissionRead' | 'readWhitelist'>,
): boolean {
  const answer = askAccessPolicy(publicKey, space, 'read');
  if (answer !== undefined) return answer;

  if (space.publicKey === publicKey) return true;
  if (space.permissionRead) return true;
  if (space.readWhitelist.includes(publicKey)) return true;

  return false;
}

/**
 * Checks if a publicKey is allowed to broadcast into a space
 * @param publicKey - The publicKey to check permission
 * @param space - The space object containing permission settings
 * @returns True if the publicKey is allowed to broadcast message, false otherwise
 */
export function publicKeyIsAllowedToBroadcast(
  publicKey: string,
  space: Pick<
    SpacePolicy,
    'publicKey' | 'permissionBroadcast' | 'broadcastWhitelist'
  >,
): boolean {
  // the lowest verb that publishes anything; path ownership is decided by the file-op rules, not here
  const answer = askAccessPolicy(publicKey, space, 'contribute');
  if (answer !== undefined) return answer;

  if (space.publicKey === publicKey) return true;
  if (space.permissionBroadcast) return true;
  if (space.broadcastWhitelist.includes(publicKey)) return true;

  return false;
}
