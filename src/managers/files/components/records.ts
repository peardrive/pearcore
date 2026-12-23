import type { EventEmitter } from 'node:events';
import {
  type FileRecordAddInput,
  type FileRecordDiffInput,
  type FileRecordList,
  type FileRecordListInput,
  type FileRecordMap,
  type FileRecordPeer,
  type FileRecordQuery,
  type FileRecordTuple,
  type FileRecordRemoveInput,
  type FileRecordVariants,
} from '@/utils/files';
import { entries } from '@/utils/general.js';
import type { SessionManager } from '@/managers/session.js';

/** Managers required by {@link FileRecords}. */
export interface FileRecordsDependencies {
  sessionManager: Pick<SessionManager, 'getCredentials'>;
}

/** Provider record evaluated by the add policy. */
type FileRecordCandidate = Pick<
  FileRecordAddInput,
  'rootHash' | 'publicKey' | 'timestamp' | 'signature'
>;

/** Outcome of evaluating a candidate against one path's variants. */
type FileRecordAddDecision =
  | { accepted: false }
  | {
      accepted: true;
      previousRootHash?: string;
    };

/** Decides whether incoming provider records are accepted into a path. */
export class FileRecordPolicy {
  /**
   * Decide whether a provider record would be added to a path's variants.
   *
   * A provider holds only one root hash at a time for a path. A record is
   * accepted only when it is strictly newer than the provider's current
   * record, whether that record is under the same root hash or another one.
   *
   * `add()` and `diff()` both use this decision so a refused record is not
   * reported as news and relayed.
   *
   * @param variants - Variants of the path, if the path is already registered.
   * @param record - Candidate provider record.
   * @returns Whether the record is accepted and, if moving, from which variant.
   */
  add(
    variants: FileRecordVariants | undefined,
    record: FileRecordCandidate,
  ): FileRecordAddDecision {
    if (!variants) return { accepted: true };

    const { rootHash, publicKey, timestamp } = record;

    let previousRootHash: string | undefined;

    for (const [existingRootHash, variant] of entries(variants)) {
      if (existingRootHash === rootHash) continue;

      const existing = variant.peers?.[publicKey];
      if (!existing) continue;

      if (existing.timestamp >= timestamp) return { accepted: false };

      previousRootHash = existingRootHash;
      break;
    }

    const existingEntry = variants[rootHash]?.peers?.[publicKey];
    if (existingEntry && existingEntry.timestamp >= timestamp) {
      return { accepted: false };
    }

    if (previousRootHash) {
      return { accepted: true, previousRootHash };
    }

    return { accepted: true };
  }

  /**
   * Apply an accepted add decision to a path's variants.
   *
   * @param variants - Mutable variants of the path.
   * @param record - Candidate provider record.
   * @param decision - Decision from {@link FileRecordPolicy.add}.
   */
  apply(
    variants: FileRecordVariants,
    record: FileRecordCandidate,
    decision: FileRecordAddDecision,
  ): void {
    if (!decision.accepted) return;

    if (decision.previousRootHash) {
      const previousVariant = variants[decision.previousRootHash];
      if (previousVariant?.peers && record.publicKey in previousVariant.peers) {
        delete previousVariant.peers[record.publicKey];

        if (Object.keys(previousVariant.peers).length === 0) {
          delete variants[decision.previousRootHash];
        }
      }
    }

    const peerRecord: FileRecordPeer = {
      timestamp: record.timestamp,
      signature: record.signature,
    };

    const targetVariant = variants[record.rootHash];
    if (!targetVariant) {
      variants[record.rootHash] = {
        peers: { [record.publicKey]: peerRecord },
      };
      return;
    }

    targetVariant.peers[record.publicKey] = peerRecord;
  }
}

export class FileRecords {
  private sessionManager: FileRecordsDependencies['sessionManager'];
  private records: FileRecordMap;
  private fileRecordPolicy: FileRecordPolicy;

  constructor(
    _emitter: EventEmitter,
    managers: FileRecordsDependencies,
  ) {
    this.sessionManager = managers.sessionManager;
    this.fileRecordPolicy = new FileRecordPolicy();

    this.records = {};
  }

  /**
   * Get space's file list using space topic hash
   * @param topic - Space topic hash.
   * @returns The space file list, or an empty object when unknown.
   */
  get(topic: string): FileRecordList {
    return this.records[topic] || {};
  }

  clear() {
    this.records = {};
  }

  /**
   * Convert the list structure for into a stack (flat array).
   * @param spaceFiles - Space file list.
   * @returns Flat array of file entries.
   */
  convertListToStack(spaceFiles: FileRecordList): FileRecordTuple[] {
    const stack: FileRecordTuple[] = [];

    for (const [filepath, variants] of entries(spaceFiles)) {
      for (const [rootHash, variant] of entries(variants)) {
        const peers = variant.peers || {};
        for (const [publicKey, info] of entries(peers)) {
          const { timestamp, signature } = info;

          stack.push([filepath, publicKey, timestamp, rootHash, signature]);
        }
      }
    }

    return stack;
  }

  /**
   * Convert a stack (flat array) into a list structure for a given topic.
   * @param stack - File entries to convert.
   * @returns File list keyed by path and root hash.
   */
  convertStackToList(stack: FileRecordTuple[]): FileRecordList {
    const fileList: FileRecordList = {};

    for (const entry of stack) {
      const [filepath, publicKey, timestamp, rootHash, signature] = entry;

      if (!fileList[filepath]) fileList[filepath] = {};
      if (!fileList[filepath][rootHash]) {
        fileList[filepath][rootHash] = { peers: {} };
      }

      const variant = fileList[filepath][rootHash];
      const existing = variant.peers[publicKey];

      if (!existing || timestamp > existing.timestamp) {
        variant.peers[publicKey] = { timestamp, signature };
      }
    }

    return fileList;
  }

  /**
   * Returns a copy of the topic's file list containing only the entries
   * for which `filter` returns `true`. The returned structure matches
   * `get(topic)`.
   *
   * @param topic - Space topic hash.
   * @param filter - Predicate applied to each record.
   * @returns Filtered copy of the space file list.
   */
  query(
    topic: string,
    filter: (record: FileRecordQuery) => boolean,
  ): FileRecordList {
    const spaceFiles = this.records[topic];
    if (!spaceFiles) return {};

    const result: FileRecordList = {};

    for (const [path, variants] of entries(spaceFiles)) {
      for (const [rootHash, variant] of entries(variants)) {
        const peers = variant.peers || {};

        for (const [publicKey, info] of entries(peers)) {
          const record: FileRecordQuery = {
            topic,
            path,
            rootHash,
            publicKey,
            timestamp: info.timestamp,
            signature: info.signature,
          };

          if (!filter(record)) continue;

          if (!result[path]) {
            result[path] = {};
          }
          if (!result[path][rootHash]) {
            result[path][rootHash] = { peers: {} };
          }

          result[path][rootHash].peers[publicKey] = {
            timestamp: info.timestamp,
            signature: info.signature,
          };
        }
      }
    }

    return result;
  }

  /**
   * Add a new file registry to the space.
   * @param context - The record to add.
   * @param context.topic - Space topic hash
   * @param context.path - Space file path
   * @param context.rootHash - File's merkle tree root hash
   * @param context.publicKey - Peer publicKey
   * @param context.timestamp - File's action event timestamp
   */
  add(context: FileRecordAddInput) {
    const { topic, path, rootHash, publicKey, timestamp, signature } = context;

    // get space file list, create object map if not exists
    if (!this.records[topic]) {
      this.records[topic] = {};
    }
    const spaceFiles = this.records[topic];

    const record = { rootHash, publicKey, timestamp, signature };
    const decision = this.fileRecordPolicy.add(spaceFiles[path], record);
    if (!decision.accepted) return;

    if (!spaceFiles[path]) {
      spaceFiles[path] = {};
    }

    this.fileRecordPolicy.apply(spaceFiles[path], record, decision);
  }

  /**
   * Remove publicKey as a provider for file path.
   *
   * @param context - Removal context.
   * @param context.topic - Space topic hash.
   * @param context.path - Space file path.
   * @param context.publicKey - Peer publicKey.
   */
  remove(context: FileRecordRemoveInput) {
    const { topic, path, publicKey } = context;
    const spaceFiles = this.records[topic];
    if (!spaceFiles) return;

    const variants = spaceFiles[path];
    if (!variants) return;

    for (const [rootHash, variant] of entries(variants)) {
      if (publicKey in variant.peers) {
        delete variant.peers[publicKey];

        // delete the variant if no provider has left after delettion
        if (Object.keys(variant.peers).length === 0) {
          delete variants[rootHash];
        }

        break;
      }
    }

    // cleanup file path if no variant has been left
    if (Object.keys(variants).length === 0) {
      delete spaceFiles[path];
    }

    // remove topic from the map if left empty
    if (Object.keys(spaceFiles).length === 0) {
      delete this.records[topic];
    }
  }

  /**
   * Merge external space file list with the internal record.
   *
   * @param context - Merge context.
   * @param context.topic - Space topic hash.
   * @param context.fileList - External space file list for merge.
   */
  merge(context: FileRecordListInput) {
    const { topic, fileList } = context;
    const { publicKey: localPublicKey } = this.sessionManager.getCredentials();

    for (const [path, variants] of entries(fileList)) {
      for (const [rootHash, variant] of entries(variants)) {
        // skip if the provider list is empty
        if (!variant.peers) continue;

        for (const [publicKey, info] of entries(variant.peers)) {
          const { timestamp, signature } = info;
          // add the provider registry only if it's foreign publicKey
          if (publicKey !== localPublicKey) {
            this.add({
              topic,
              path,
              rootHash,
              publicKey,
              timestamp,
              signature,
            });
          }
        }
      }
    }
  }

  diff(context: FileRecordDiffInput): FileRecordList {
    const { topic, fileList, mode = 'add' } = context;
    const { publicKey: localPublicKey } = this.sessionManager.getCredentials();

    const localSpace = this.records[topic] || {};

    const diffResult: FileRecordList = {};
    // ADD candidates are judged sequentially against a lazy copy of the
    // touched paths, matching what applying `add()` for each record would do.
    const workingPaths = new Map<string, FileRecordVariants>();

    const getWorkingVariants = (
      path: string,
      localPath: FileRecordVariants | undefined,
    ): FileRecordVariants => {
      let working = workingPaths.get(path);
      if (!working) {
        working = localPath ? structuredClone(localPath) : {};
        workingPaths.set(path, working);
      }
      return working;
    };

    for (const [path, remoteVariants] of entries(fileList)) {
      const localPath = localSpace[path];

      for (const [rootHash, remoteVariant] of entries(remoteVariants)) {
        const localVariant = localPath?.[rootHash];
        const remotePeers = remoteVariant.peers || {};

        const relevantPeers: Record<string, FileRecordPeer> = {};

        for (const [publicKey, remoteInfo] of entries(remotePeers)) {
          if (publicKey === localPublicKey) continue;

          if (mode === 'add') {
            const record = {
              rootHash,
              publicKey,
              timestamp: remoteInfo.timestamp,
              signature: remoteInfo.signature,
            };
            const workingVariants = getWorkingVariants(path, localPath);
            const decision = this.fileRecordPolicy.add(workingVariants, record);

            if (decision.accepted) {
              this.fileRecordPolicy.apply(workingVariants, record, decision);
              relevantPeers[publicKey] = { ...remoteInfo };
            }
          }

          if (mode === 'remove') {
            const localPeerInfo = localVariant?.peers?.[publicKey];
            const localTimestamp = localPeerInfo?.timestamp ?? 0;

            if (localPeerInfo && remoteInfo.timestamp > localTimestamp) {
              relevantPeers[publicKey] = { ...remoteInfo };
            }
          }
        }

        if (Object.keys(relevantPeers).length > 0) {
          // create the file path object if not already exists
          if (!diffResult[path]) {
            diffResult[path] = {};
          }
          diffResult[path][rootHash] = { peers: relevantPeers };
        }
      }
    }

    return diffResult;
  }
}
