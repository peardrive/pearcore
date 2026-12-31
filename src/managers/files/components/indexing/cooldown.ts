import type { FilesSession } from '@/managers/session.js';
import type { StatusResult } from '@/types/common.js';

/** Why a file entered the cooldown table. */
export type CooldownReason = 'change' | 'retry' | 'cancelled';

/**
 * Scheduling state of a tracked path.
 *
 * - `scheduled` — a timer is armed and the path will be re-indexed
 * - `indexing` — a pass is running right now
 * - `idle` — nothing pending; the delay is kept so a rapid re-change escalates
 * - `deferred` — the retry cap was reached; the path waits for the next event
 */
export type CooldownStatus = 'scheduled' | 'indexing' | 'idle' | 'deferred';

/** Public, serialisable view of a cooldown entry. Never contains the timer. */
export interface CooldownState
  extends StatusResult<CooldownStatus, CooldownReason> {
  filePath: string;
  reason: CooldownReason;
  /** Consecutive scheduling decisions in the current change window. */
  attempts: number;
  /** Delay applied to the next attempt, in milliseconds. */
  delayMs: number;
  /** Epoch ms when the next attempt may start. */
  nextAttemptAt: number;
  /** Epoch ms of the first change in the current window. */
  firstChangeAt: number;
  /** Epoch ms of the most recent change, retry or cancellation. */
  lastChangeAt: number;
  /** Change events observed in the current window. */
  changeCount: number;
}

export type FileCooldownOptions = FilesSession['localChangeBackoff'];

interface CooldownEntry extends CooldownState {
  timer: NodeJS.Timeout | null;
}

/**
 * Per-file cooldown table for local file indexing.
 *
 * Tracks the scheduling state of paths that received a watcher or indexing
 * event. Delay escalation is based on consecutive attempts within the active
 * change window, so an entry keeps its attempt count while a pass is running
 * and a file that keeps changing keeps backing off.
 *
 * Retries and cancellations share the same attempt counter: once
 * `maxAttempts` is exceeded the path is deferred until the next watcher event
 * restarts the cycle.
 *
 * Only files that actually received an event are tracked, so the table is never
 * populated from the registry. It is runtime state, not persisted: a restart
 * starts every file at `baseDelay`.
 */
export class FileCooldownTable {
  private entries: Map<string, CooldownEntry>;
  private lastPruneAt: number;
  private options: FileCooldownOptions;

  constructor(options: FileCooldownOptions) {
    this.options = { ...options };
    this.entries = new Map();
    this.lastPruneAt = Date.now();
  }

  /**
   * Applies session configuration. Called lazily before scheduling so a host
   * that changes `files.localChangeBackoff` after construction is honoured.
   *
   * @param options - Backoff configuration to merge over the current options.
   */
  configure(options: FileCooldownOptions): void {
    this.options = { ...this.options, ...options };
  }

  /**
   * @returns Number of tracked paths.
   */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Records a file-change event and escalates the delay when the previous
   * change is still inside the active window.
   *
   * @param filePath - Absolute path of the changed file.
   * @returns The updated scheduling state.
   */
  noteChange(filePath: string): CooldownState {
    return this.escalate(filePath, 'change');
  }

  /**
   * Records a mid-read change. Subject to the retry cap.
   *
   * @param filePath - Absolute path of the file that changed mid-read.
   * @returns The updated scheduling state.
   */
  noteRetry(filePath: string): CooldownState {
    return this.escalate(filePath, 'retry', true);
  }

  /**
   * Records a cancellation caused by a watcher event. Subject to the cap.
   *
   * @param filePath - Absolute path of the cancelled file.
   * @returns The updated scheduling state.
   */
  noteCancelled(filePath: string): CooldownState {
    return this.escalate(filePath, 'cancelled', true);
  }

  /**
   * Marks the path as currently being indexed.
   *
   * Never creates an entry: startup reconciliation indexes every registry, and
   * the table must only ever hold files that actually received an event.
   *
   * @param filePath - Absolute path of the file being indexed.
   */
  markIndexing(filePath: string): void {
    const entry = this.entries.get(filePath);

    if (!entry) return;

    entry.status = 'indexing';
    entry.nextAttemptAt = 0;
  }

  /**
   * Marks a pass as finished. The attempt count is deliberately kept: a file
   * that changes again shortly after stays escalated.
   *
   * @param filePath - Absolute path of the file whose pass finished.
   */
  markSettled(filePath: string): void {
    const entry = this.entries.get(filePath);

    if (!entry) return;

    if (entry.status !== 'deferred') {
      entry.status = 'idle';
    }

    entry.nextAttemptAt = 0;
  }

  /**
   * Arms the timer for a tracked path.
   *
   * @param filePath - Path to schedule.
   * @param run - Work to execute when the delay elapses.
   * @returns The scheduled state, or `null` when the entry is deferred.
   */
  schedule(filePath: string, run: () => void): CooldownState | null {
    const entry = this.ensure(filePath);

    if (entry.status === 'deferred') {
      return null;
    }

    this.clearTimer(entry);

    entry.status = 'scheduled';
    entry.nextAttemptAt = Date.now() + entry.delayMs;

    const timer = setTimeout(() => {
      entry.timer = null;
      run();
    }, entry.delayMs);

    entry.timer = timer;

    return this.toState(entry);
  }

  /**
   * @param filePath - Absolute path of the file.
   * @returns A snapshot of the path, or `undefined` when it is not tracked.
   */
  get(filePath: string): CooldownState | undefined {
    const entry = this.entries.get(filePath);
    return entry ? this.toState(entry) : undefined;
  }

  /**
   * @param filePaths - Paths to look up.
   * @returns Snapshots for the requested paths, in request order.
   */
  getMany(filePaths: string[]): CooldownState[] {
    const states: CooldownState[] = [];

    for (const filePath of filePaths) {
      const state = this.get(filePath);
      if (state) states.push(state);
    }

    return states;
  }

  /**
   * @returns A snapshot of every tracked path (only files with an event).
   */
  all(): CooldownState[] {
    return [...this.entries.values()].map((entry) => this.toState(entry));
  }

  /**
   * @param filePath - Absolute path of the file to drop.
   */
  clear(filePath: string): void {
    const entry = this.entries.get(filePath);

    if (!entry) return;

    this.clearTimer(entry);
    this.entries.delete(filePath);
  }

  /** Clears every entry and timer. */
  stop(): void {
    for (const entry of this.entries.values()) {
      this.clearTimer(entry);
    }

    this.entries.clear();
  }

  /**
   * Computes the next delay and applies the retry cap.
   *
   * `attempts` counts scheduling decisions inside the current window, so the
   * delay series for a repeatedly changing file is
   * `baseDelay → base+inc → base+2·inc → … → maxDelay`.
   *
   * @param filePath - Absolute path of the file to escalate.
   * @param reason - Why the entry is being escalated.
   * @param [capped=false] - Whether the retry cap applies to this decision.
   * @returns The updated scheduling state.
   */
  private escalate(
    filePath: string,
    reason: CooldownReason,
    capped = false,
  ): CooldownState {
    const timestamp = Date.now();

    // prune before creating this path's entry so a fresh entry is never swept
    this.maybePrune(timestamp);

    const entry = this.ensure(filePath);

    const windowExpired =
      entry.changeCount === 0 ||
      timestamp - entry.lastChangeAt > this.options.resetAfterMs;

    if (windowExpired) {
      entry.attempts = 0;
      entry.changeCount = 0;
      entry.firstChangeAt = timestamp;
    }

    entry.attempts += 1;
    entry.changeCount += 1;
    entry.reason = reason;
    entry.lastChangeAt = timestamp;
    entry.delayMs = Math.min(
      this.options.baseDelay +
        (entry.attempts - 1) * this.options.backoffIncrement,
      this.options.maxDelay,
    );

    if (capped && entry.attempts > this.options.maxAttempts) {
      // stop self-scheduling: the next watcher event restarts the cycle, and
      // any timer already armed is cancelled by `schedule()`
      this.clearTimer(entry);
      entry.status = 'deferred';
      entry.nextAttemptAt = 0;
    } else if (!capped && entry.status === 'deferred') {
      // a genuine change event re-arms a path that gave up retrying
      entry.status = 'idle';
    }

    return this.toState(entry);
  }

  private ensure(filePath: string): CooldownEntry {
    let entry = this.entries.get(filePath);

    if (!entry) {
      const timestamp = Date.now();

      entry = {
        filePath,
        reason: 'change',
        status: 'idle',
        attempts: 0,
        delayMs: this.options.baseDelay,
        nextAttemptAt: 0,
        firstChangeAt: timestamp,
        lastChangeAt: 0,
        changeCount: 0,
        timer: null,
      };

      this.entries.set(filePath, entry);
    }

    return entry;
  }

  /**
   * Prunes idle entries past `idleTtlMs`, at most once per TTL/2.
   *
   * Scheduled, indexing and deferred entries are never pruned.
   *
   * @param timestamp - Current epoch ms used for the TTL comparison.
   */
  private maybePrune(timestamp: number): void {
    if (timestamp - this.lastPruneAt < this.options.idleTtlMs / 2) return;

    this.lastPruneAt = timestamp;

    for (const [filePath, entry] of this.entries) {
      if (entry.status !== 'idle') continue;

      if (timestamp - entry.lastChangeAt > this.options.idleTtlMs) {
        this.entries.delete(filePath);
      }
    }
  }

  private clearTimer(entry: CooldownEntry): void {
    if (!entry.timer) return;

    clearTimeout(entry.timer);
    entry.timer = null;
  }

  /**
   * Strips the timer handle so callers cannot touch internal state.
   *
   * @param entry - Internal entry to project into the public shape.
   * @returns The public state snapshot.
   */
  private toState(entry: CooldownEntry): CooldownState {
    return {
      filePath: entry.filePath,
      reason: entry.reason,
      status: entry.status,
      attempts: entry.attempts,
      delayMs: entry.delayMs,
      nextAttemptAt: entry.nextAttemptAt,
      firstChangeAt: entry.firstChangeAt,
      lastChangeAt: entry.lastChangeAt,
      changeCount: entry.changeCount,
    };
  }
}
