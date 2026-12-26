import type { FileRecords } from '@/managers/files/components/records.js';

export interface ProviderInfo {
  lastRequestableLeaf: number | undefined;
}

/** File records and identity required by {@link ProviderList}. */
export interface ProviderListDependencies {
  /** Public key of the local peer, excluded from the provider list. */
  publicKey?: string;
  fileRecords: Pick<FileRecords, 'get'>;
  topic: string;
  spaceFilePath: string;
  rootHash: string;
  onDrop?: (publicKey: string) => void;
}

export class ProviderList {
  private publicKey: string | undefined;
  private fileRecords: ProviderListDependencies['fileRecords'];
  private topic: string;
  private spaceFilePath: string;
  private rootHash: string;
  private onDrop: ((publicKey: string) => void) | undefined;
  private providers: Map<string, ProviderInfo>;
  /** Peers removed locally (for example on disconnect) until they reconnect. */
  private excluded: Set<string>;

  /**
   * Creates a provider list for one file variant, backed by the shared file
   * records store.
   *
   * @param params - Provider list dependencies.
   * @param params.publicKey - Public key of the local peer, never listed as a provider.
   * @param params.fileRecords - File records store used to resolve providers.
   * @param params.topic - Space topic hash.
   * @param params.spaceFilePath - File path within the space.
   * @param params.rootHash - Root hash of the file variant.
   * @param params.onDrop - Optional callback invoked when a provider is removed.
   */
  constructor({
    publicKey,
    fileRecords,
    topic,
    spaceFilePath,
    rootHash,
    onDrop,
  }: ProviderListDependencies) {
    this.publicKey = publicKey;
    this.fileRecords = fileRecords;
    this.topic = topic;
    this.spaceFilePath = spaceFilePath;
    this.rootHash = rootHash;
    this.onDrop = onDrop;

    this.providers = new Map();
    this.excluded = new Set();
  }

  /**
   * Sync against the space file manager for newely seen peers are added as provider.
   */
  refresh() {
    const spaceFiles = this.fileRecords.get(this.topic);
    const variant = spaceFiles?.[this.spaceFilePath]?.[this.rootHash];
    const currentProviders = new Set(variant ? Object.keys(variant.peers) : []);

    // never list this peer as its own provider
    if (this.publicKey) {
      currentProviders.delete(this.publicKey);
    }

    // forget exclusions for peers that no longer have a file record so a
    // later re-advertisement can list them again
    for (const publicKey of this.excluded) {
      if (!currentProviders.has(publicKey)) {
        this.excluded.delete(publicKey);
      }
    }

    // insert new providers into the list
    for (const publicKey of currentProviders) {
      if (this.excluded.has(publicKey)) continue;
      if (!this.providers.has(publicKey)) {
        this.providers.set(publicKey, { lastRequestableLeaf: undefined });
      }
    }

    // clear list from removed providers
    for (const publicKey of this.providers.keys()) {
      if (!currentProviders.has(publicKey)) {
        this.providers.delete(publicKey);
        this.onDrop?.(publicKey);
      }
    }
  }

  /**
   * Remove a provider locally and keep it out of the list across refreshes
   * until it reconnects. Used when a peer disconnects while its file record
   * still exists in the shared records.
   *
   * @param publicKey - Peer's publicKey.
   */
  remove(publicKey: string) {
    this.excluded.add(publicKey);
    if (!this.providers.delete(publicKey)) return;
    this.onDrop?.(publicKey);
  }

  /**
   * Allow a previously removed provider to be listed again after reconnecting.
   *
   * @param publicKey - Peer's publicKey.
   */
  restore(publicKey: string) {
    this.excluded.delete(publicKey);
  }

  /**
   * Checks if the provider is in the list
   * @param publicKey - Peer's publicKey
   */
  has(publicKey: string): boolean {
    return this.providers.has(publicKey);
  }

  /**
   * Get provider's maximum requestable leaf.
   * @param publicKey - Peer's publicKey
   */
  get(publicKey: string): ProviderInfo | undefined {
    return this.providers.get(publicKey);
  }

  /**
   * Returns list of all provider publicKeys.
   */
  peers(): IterableIterator<string> {
    return this.providers.keys();
  }

  /**
   * Returns iterator over provider map entries.
   */
  entries(): IterableIterator<[string, ProviderInfo]> {
    return this.providers.entries();
  }

  /**
   * set lastRequestableLeaf parameter for the provider
   * @param publicKey - Peer's publicKey
   * @param lastRequestableLeaf - The last leaf index the provider maintains.
   */
  setAdvertisedLeaf(publicKey: string, lastRequestableLeaf: number) {
    if (!this.providers.has(publicKey)) return;
    this.providers.set(publicKey, { lastRequestableLeaf });
  }
}
