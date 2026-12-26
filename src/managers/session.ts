import type BetterSqlite3 from 'better-sqlite3';
import type { Database } from '@/types/database.js';
import { INDEX_BLOCK_SIZE } from '@/constants/global.js';

export interface AccountSession {
  username?: string;
  directory?: string;
  [key: string]: unknown;
}

export interface CredentialsSession {
  publicKey?: string;
  secretKey?: string;
}

export interface DatabaseSession {
  db?: Database;
  sqlite?: BetterSqlite3.Database;
}

export interface ConnectionSession {
  enableHandshake: boolean;
  [key: string]: unknown;
}

export interface ReconciliationSession {
  idListThreshold: number;
  bucketCount: number;
  maxRanges: number;
  maxRounds: number;
  maxIdListSize: number;
  sessionTimeout: number;
  heartbeatInterval: number;
  requestBatchSize: number;
  requestTimeout: number;
}

export interface MessagingSession {
  rawLimitSize: number;
  frequencyThrottle: number;
  maxQuarantineTime: number;
  allowThrottleRejection: boolean;
  recordMessagesForEvents: string[];
  reconciliation: ReconciliationSession;
  [key: string]: unknown;
}

export interface FilesIndexingSession {
  /** Number of worker threads used to hash files and build Merkle trees. */
  workers: number;
  /** Maximum number of queued indexing tasks before enqueue applies backpressure. */
  maxPending: number;
  /** Files handed to a worker per message. Amortises thread round-trips. */
  batchSize: number;
  /** Rows written per INSERT statement when persisting a Merkle tree. */
  dbBatchSize: number;
  /** Emit an indexing progress update every N leaves. */
  progressEveryLeaves: number;
  /**
   * Target read block size in bytes. Rounded down to a whole number of leaves
   * and clamped to the file size. Peak memory is roughly `workers * blockSize`.
   */
  blockSize: number;
  /** Re-check file metadata after every block. */
  verifyBlocks: boolean;
  /** Leaves hashed between cancellation checks. */
  abortCheckEveryLeaves: number;
  /** When true, `init()` resolves only after the startup indexing pass finishes. */
  waitForInit: boolean;
}

export interface FilesSession {
  localChangeBackoff: {
    baseDelay: number;
    maxDelay: number;
    backoffIncrement: number;
    /** Quiet time after which the delay decays back to `baseDelay`. */
    resetAfterMs: number;
    /** Retry/cancel attempts before deferring to the next watcher event. */
    maxAttempts: number;
    /** How long an idle cooldown entry is kept before it is pruned. */
    idleTtlMs: number;
  };
  broadcastThrottleTime: number;
  indexing: FilesIndexingSession;
  [key: string]: unknown;
}

/** Defaults for `files.localChangeBackoff`. */
export const DEFAULT_FILES_LOCAL_CHANGE_BACKOFF: FilesSession['localChangeBackoff'] =
  {
    // minimum delay before hashing a changed file; escalation starts here and
    // returns to it after resetAfterMs.
    baseDelay: 500, // 500ms
    // maximum backoff cap. No matter how frantic the writes, we wait at most this long.
    maxDelay: 30000, // 30 seconds
    // added to baseDelay per rapid change (500ms -> 2.5s -> 4.5s ... up to maxDelay).
    backoffIncrement: 2000, // 2 seconds
    // a file quiet for this long starts again at baseDelay instead of the
    // escalated delay; keeps the cooldown for frequent changes only.
    resetAfterMs: 60000, // 60 seconds
    // retry/cancel attempts before the file defers to the next watcher
    // event, so a file rewritten faster than it can be read cannot spin.
    maxAttempts: 5,
    // idle cooldown entries are pruned after this long.
    idleTtlMs: 600000, // 10 minutes
  };

/** Defaults for `files.indexing`, also used when a session omits the section. */
export const DEFAULT_FILES_INDEXING: FilesIndexingSession = {
  // indexing is CPU + I/O bound per file; two workers keep the main thread free
  // while avoiding read amplification on small files.
  workers: 2,
  // bounded queue so a large startup cannot grow the heap without limit.
  maxPending: 20000,
  // eight small files per thread message: one round-trip instead of eight.
  batchSize: 8,
  // one transaction per registry group, batched INSERTs inside it.
  dbBatchSize: 100,
  // one progress event per leaf keeps existing progress semantics; large
  // files can raise this through `files.indexing.progressEveryLeaves`.
  progressEveryLeaves: 1,
  // one block read per 32MB, rounded down to whole leaves and clamped to the
  // file size. Bounds peak memory to ~workers * 32MB.
  blockSize: INDEX_BLOCK_SIZE,
  // one fstat per block catches changes the OS watcher coalesced or dropped.
  verifyBlocks: true,
  // yield every leaf so a queued cancel message is delivered promptly.
  abortCheckEveryLeaves: 1,
  // startup indexing runs in the background; hosts can await `whenIndexed()`.
  waitForInit: false,
};

export interface DownloadAdvertisementSession {
  /** Master switch for advertising this peer as a file provider. */
  enabled: boolean;
  /** Broadcast an `add` file event once a download has fully completed. */
  onComplete: boolean;
  /** Allow advertising before completion when the file is large enough. */
  partial: boolean;
  /**
   * Minimum full file size in bytes eligible for partial advertisement.
   * Smaller files are not worth the network overhead of a partial provider.
   */
  minFileSize: number;
  /** Minimum number of downloaded bytes before partial advertisement. */
  minDownloadedBytes: number;
  /** Minimum download progress ratio (`0`..`1`) before partial advertisement. */
  minProgress: number;
}

/** Defaults for `download.advertisement`, also used when omitted. */
export const DEFAULT_DOWNLOAD_ADVERTISEMENT: DownloadAdvertisementSession = {
  enabled: true,
  onComplete: true,
  partial: true,
  // only large files benefit enough from off-loading to justify the overhead
  minFileSize: 100 * 1024 * 1024, // 100MB
  minDownloadedBytes: 20 * 1024 * 1024, // 20MB
  minProgress: 0.2, // 20%
};

export interface DownloadSession {
  heatbeatInterval: number;
  /** Correctly-spelled alias for `heatbeatInterval`; takes precedence when set. */
  heartbeatInterval?: number;
  requestTimeout: number;
  assignedChunkSize: number;
  advertisement: DownloadAdvertisementSession;
  [key: string]: unknown;
}

export interface SessionState {
  account: AccountSession;
  credentials: CredentialsSession;
  database: DatabaseSession;
  bootstrap?: string;
  connection: ConnectionSession;
  messaging: MessagingSession;
  files: FilesSession;
  download: DownloadSession;
  [key: string]: unknown;
}

export interface SessionFacade extends SessionState {
  get<T = unknown>(path: string): T | undefined;
  set(path: string, value: unknown): void;
  update(section: string, updates: Record<string, unknown>): void;
}

export interface DatabaseSessionInput {
  db?: Database;
  sqlite?: BetterSqlite3.Database;
}

export interface CredentialsSessionInput {
  publicKey?: string;
  secretKey?: string;
}

export type AccountSessionInput = Partial<AccountSession>;
export type MessagingSessionInput = Partial<MessagingSession>;

/** Builds a fresh copy of the default session configuration. */
function createDefaultSession(): SessionState {
  return {
    account: {
      username: undefined,
      directory: undefined, // account's file directory
    },

    // these parameter will be updated after successful account login (accountService.authenticate())
    credentials: {
      publicKey: undefined,
      secretKey: undefined,
    },

    // these parameter will be updated after successful account login (accountService.authenticate())
    database: {
      db: undefined,
      sqlite: undefined,
    },

    // optional parameter to use custom DHT node for peer discovery
    // format (IPv4:Port) - example: 192.168.100.23:8000
    bootstrap: undefined,

    connection: {
      // early handshake with the connected peer for space hash list and profile update.
      // if false, the connection would have limited functinality without additional manual handshake
      enableHandshake: true,
    },

    // all static variables related to p2p messaging
    messaging: {
      // maximum allowed buffer size for incoming json payload to be processed
      rawLimitSize: 10 * 1024 * 1024, // 10MB as default
      // number of messages in on minute to hit the throttling point for connected peer
      frequencyThrottle: 256,
      // the quarantine time that throttled peer is not allowed to any new send message.
      maxQuarantineTime: 500,
      /**
       * send rejection message to quarantine peer as a form of notification.
       * set to `false` to avoid potential abuse in un-trusted enviroment.
       */
      allowThrottleRejection: true,

      // limit the number of messages that are stored per event type to prevent
      // excessive disk consumption and maintain system performance.
      recordMessagesForEvents: [],

      reconciliation: {
        //  ranges holding fewer messages than this value are sent as id list instead of range splits.
        idListThreshold: 32,
        // number of sub-ranges a mismatch range is split into.
        bucketCount: 16,
        // mixumum ranges allowed within single message
        maxRanges: 1024,
        // maximum number of exchanges rounds for single session
        maxRounds: 64,
        // maximum number of message ids accepted within a single range
        maxIdListSize: 4096,
        // a session without any exchange for this long is dropped
        sessionTimeout: 30000, // 30 seconds
        // interval of the reconciliation manager housekeeping (timeouts, assignments)
        heartbeatInterval: 5000, // 5 seconds
        // number of message ids requested from a single peer at once
        requestBatchSize: 128,
        // maximum time for a peer to deliver a requested batch before it is reassigned
        requestTimeout: 15000, // 15 seconds
      },
    },

    files: {
      localChangeBackoff: { ...DEFAULT_FILES_LOCAL_CHANGE_BACKOFF },
      broadcastThrottleTime: 1000, // 1-second,
      indexing: { ...DEFAULT_FILES_INDEXING },
    },

    download: {
      heatbeatInterval: 5000,
      // The maximum time in miliseconds for provider to finish assigments
      requestTimeout: 64000, // 64-seconds - 100KB/s for 16MB chunk assigned for delivery
      // number of leaves assigned to provider each cycle
      assignedChunkSize: 64, // 64 x 256KB => 16MB
      advertisement: { ...DEFAULT_DOWNLOAD_ADVERTISEMENT },
    },
  };
}

export class SessionManager {
  STATIC_SESSION: SessionState;
  session: SessionFacade;
  private readonly createDefaultSession: () => SessionState;

  constructor(defaultSession?: SessionState | Record<string, unknown>) {
    this.createDefaultSession = defaultSession
      ? () => structuredClone(defaultSession) as SessionState
      : createDefaultSession;
      
    this.STATIC_SESSION = this.createDefaultSession();

    this.session = this.STATIC_SESSION as SessionFacade;
    this._createProxyInterface();
  }

  set(path: string, value: unknown): void {
    this.session.set(path, value);
  }

  get<T = unknown>(path: string): T | undefined {
    return this.session.get<T>(path);
  }

  /**
   * Restores the session to a fresh copy of its default configuration,
   * dropping account data, credentials and database references.
   */
  reset(): void {
    this.STATIC_SESSION = this.createDefaultSession();
    this.session = this.STATIC_SESSION as SessionFacade;
    this._createProxyInterface();
  }

  setBootstrapperEndpoint(bootstrapper: string): void {
    this.session.set('bootstrap', bootstrapper);
  }

  getBootstrapperEndpoint(): string | undefined {
    return this.session.get<string>('bootstrap');
  }

  setDatabase({ db, sqlite }: DatabaseSessionInput): void {
    this.session.set('database.db', db);
    this.session.set('database.sqlite', sqlite);
  }

  getDatabase(): DatabaseSession {
    return {
      db: this.session.get<Database>('database.db'),
      sqlite: this.session.get<BetterSqlite3.Database>('database.sqlite'),
    };
  }

  getCredentials(): CredentialsSession {
    return {
      publicKey: this.session.get<string>('credentials.publicKey'),
      secretKey: this.session.get<string>('credentials.secretKey'),
    };
  }

  setCredentials({ publicKey, secretKey }: CredentialsSessionInput): void {
    this.session.set('credentials.publicKey', publicKey);
    this.session.set('credentials.secretKey', secretKey);
  }

  getAccount(): AccountSession | undefined {
    return this.session.get<AccountSession>('account');
  }

  setAccount(params: AccountSessionInput): void {
    const setting = this.session.get<AccountSession>('account') ?? {};
    this.session.set('account', { ...setting, ...params });
  }

  getConnectionConfig(): ConnectionSession {
    return { ...this.session.connection };
  }

  getMessageConfig(): MessagingSession {
    return { ...this.session.messaging };
  }

  setMessageConfig(params: MessagingSessionInput): void {
    const config = this.getMessageConfig();
    this.session.set('messaging', { ...config, ...params });
  }

  getDownloadConfig(): DownloadSession {
    return this.session.download;
  }

  _createProxyInterface(): void {
    const sessionProxy = new Proxy(this.session, {
      get: (target, prop: string | symbol, receiver) => {
        if (prop === 'get') return this._getProperty.bind(this);
        if (prop === 'set') return this._setProperty.bind(this);
        if (prop === 'update') return this._updateSection.bind(this);
        return Reflect.get(target, prop, receiver);
      },
    });

    this.session = sessionProxy as SessionFacade;
  }

  _getProperty<T = unknown>(path: string): T | undefined {
    const keys = path.split('.');
    let current = this.session as unknown as Record<string, unknown>;

    for (let i = 0; i < keys.length - 1; i++) {
      const value = current[keys[i]!];
      if (!value) return undefined;
      current = value as Record<string, unknown>;
    }

    return current[keys[keys.length - 1]!] as T | undefined;
  }

  _setProperty(path: string, value: unknown): void {
    const keys = path.split('.');
    let current = this.session as unknown as Record<string, unknown>;

    for (let i = 0; i < keys.length - 1; i++) {
      const key = keys[i]!;
      if (!current[key]) {
        current[key] = {};
      }
      current = current[key] as Record<string, unknown>;
    }

    current[keys[keys.length - 1]!] = value;
  }

  _updateSection(section: string, updates: Record<string, unknown>): void {
    const current = this.session[section];
    if (current) {
      Object.assign(current, updates);
    } else {
      this.session[section] = updates;
    }
  }
}
