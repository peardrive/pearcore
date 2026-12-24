import type { FileRecords } from '@/managers/files/components/records.js';

export interface ProviderInfo {
  lastRequestableLeaf: number | undefined;
}

/** Managers and file identity required by {@link ProviderList}. */
export interface ProviderListDependencies {
  fileRecords: Pick<FileRecords, 'get'>;
  
  topic: string;
  spaceFilePath: string;
  rootHash: string;
  onDrop?: (publicKey: string) => void;
}

export class ProviderList {
  private fileRecords: ProviderListDependencies['fileRecords'];
  private topic: string;
  private spaceFilePath: string;
  private rootHash: string;
  private onDrop: ((publicKey: string) => void) | undefined;
  private providers: Map<string, ProviderInfo>;

  /**
   * Creates a provider list for one file variant, backed by the shared file
   * records store.
   *
   * @param params - Provider list dependencies.
   * @param params.fileRecords - File records store used to resolve providers.
   * @param params.topic - Space topic hash.
   * @param params.spaceFilePath - File path within the space.
   * @param params.rootHash - Root hash of the file variant.
   * @param params.onDrop - Optional callback invoked when a provider is removed.
   */
  constructor({
    fileRecords,
    topic,
    spaceFilePath,
    rootHash,
    onDrop,
  }: ProviderListDependencies) {
    this.fileRecords = fileRecords;
    this.topic = topic;
    this.spaceFilePath = spaceFilePath;
    this.rootHash = rootHash;
    this.onDrop = onDrop;

    this.providers = new Map();
  }

  /**
   * Sync against the space file manager for newely seen peers are added as provider.
   */
  refresh() {
    const spaceFiles = this.fileRecords.get(this.topic);
    const variant = spaceFiles?.[this.spaceFilePath]?.[this.rootHash];
    const currentProviders = new Set(variant ? Object.keys(variant.peers) : []);

    // insert new providers into the list
    for (const publicKey of currentProviders) {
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
