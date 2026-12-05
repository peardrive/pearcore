import type { FileHandle } from 'fs/promises';
import { closeFile, openFile, readFile } from '../../../utils/system.utils.js';

/** Access direction of a file pipeline. */
export type FilePipelineMode = 'read' | 'write';

/**
 * State for one direction of a file pipeline.
 *
 * A lane owns at most one open handle, counts the leases referencing it, and
 * keeps the in-flight open promise so concurrent acquisitions share one
 * `open()` call.
 */
type FilePipelineLane = {
  /** Open handle, or `null` while opening or after being closed. */
  handle: FileHandle | null;
  /** Number of leases currently holding this lane. */
  refs: number;
  /** Shared in-flight open operation, if an open is in progress. */
  opening: Promise<FileHandle> | null;
};

/**
 * Per-file pipeline entry with one lane per direction.
 *
 * Read and write lanes are tracked separately because they use different file
 * descriptors and can be held by different leases at the same time.
 */
type FilePipelineEntry = {
  read: FilePipelineLane;
  write: FilePipelineLane;
};

/** A lease: which file and direction an owner is holding. */
type PipelineLease = {
  filePath: string;
  mode: FilePipelineMode;
};

/**
 * Read/write pipeline manager for local source files.
 *
 * Every file component that needs to read or write a local source file goes
 * through this manager instead of opening descriptors itself. For each file it
 * keeps one read pipeline and one write pipeline; a pipeline is opened once,
 * shared by every lease, and closed when the last lease is released.
 *
 * This gives the file manager a single place to:
 * - coalesce concurrent opens of the same file into one descriptor
 * - keep reads and writes independent for the same path
 * - invalidate both pipelines when the underlying file changes or disappears
 *
 * @example
 * const pipelines = new FilePipelineManager();
 * const handle = await pipelines.acquire(filePath, owner);
 * try { ... } finally { await pipelines.release(owner); }
 */
export class FilePipelineManager {
  /** filePath -> open pipelines. */
  pipelines: Map<string, FilePipelineEntry>;
  /** owner -> the pipeline lease it holds. */
  leases: Map<string, PipelineLease>;

  constructor() {
    this.pipelines = new Map();
    this.leases = new Map();
  }

  /**
   * Checks whether the manager currently holds a pipeline for the file path.
   * @param filePath - path to the file
   * @returns `true` when a pipeline exists for the path.
   */
  has(filePath: string): boolean {
    return this.pipelines.has(filePath);
  }

  /**
   * Number of files currently tracked by the manager.
   *
   * @returns Number of tracked file paths.
   */
  get size(): number {
    return this.pipelines.size;
  }

  /**
   * Opens (or joins) the pipeline for the given path and direction.
   *
   * @param filePath - path to the file
   * @param owner - unique lease token for the acquisition
   * @param options - Acquisition options.
   * @param options.mode - read or write pipeline (defaults to read)
   * @returns The open file handle for the requested pipeline.
   */
  async acquire(
    filePath: string,
    owner: string,
    options: {
      mode?: FilePipelineMode;
    } = {},
  ): Promise<FileHandle> {
    const mode = options.mode ?? 'read';

    if (this.leases.has(owner)) {
      throw new Error(`Owner "${owner}" already holds a file pipeline`);
    }

    let entry = this.pipelines.get(filePath);
    if (!entry) {
      entry = {
        read: { handle: null, refs: 0, opening: null },
        write: { handle: null, refs: 0, opening: null },
      };

      this.pipelines.set(filePath, entry);
    }

    const lane = entry[mode];

    // increment the number of leases assigned to this lane
    lane.refs++;
    this.leases.set(owner, { filePath, mode });

    if (lane.handle) {
      return lane.handle;
    }

    // reuse an in-flight open so concurrent acquisitions share one descriptor
    if (!lane.opening) {
      if (mode == 'read') {
        // open in read-only mode
        lane.opening = readFile(filePath);
      } else {
        // open with write privilage
        lane.opening = openFile(filePath);
      }
    }

    const opening = lane.opening;

    try {
      const handler = await opening;

      if (lane.opening === opening) {
        lane.opening = null;
      }

      // the pipeline may have been invalidated while the file was opening
      if (this.pipelines.get(filePath) !== entry) {
        try {
          await closeFile(handler);
        } catch (error) {} // the pipeline may already be closed

        throw new Error(`File pipeline for "${filePath}" was invalidated`);
      }

      // another open may have won the race; keep the established handle
      if (lane.handle) {
        if (lane.handle !== handler) {
          try {
            await closeFile(handler);
          } catch (error) {}
        }

        return lane.handle;
      }

      lane.handle = handler;
      return handler;
    } catch (error) {
      if (lane.opening === opening) {
        lane.opening = null;
      }

      lane.refs = Math.max(0, lane.refs - 1);
      this.leases.delete(owner);

      await this.cleanupPipeline(filePath, entry);
      throw error;
    }
  }

  /**
   * Releases the pipeline lease held by the given owner.
   * @param owner - unique lease token used for the acquisition
   */
  async release(owner: string): Promise<void> {
    const lease = this.leases.get(owner);
    if (!lease) return;

    this.leases.delete(owner);

    const entry = this.pipelines.get(lease.filePath);
    if (!entry) return;

    const lane = entry[lease.mode];
    lane.refs = Math.max(0, lane.refs - 1);

    await this.cleanupPipeline(lease.filePath, entry);
  }

  /**
   * Invalidates a file pipeline: force-closes both lanes and drops their
   * leases. Used when the underlying file changed or was deleted, because
   * existing handles describe the previous content.
   *
   * @param filePath - path to the file
   */
  async invalidate(filePath: string): Promise<void> {
    const entry = this.pipelines.get(filePath);
    if (!entry) return;

    this.pipelines.delete(filePath);

    for (const [owner, lease] of this.leases.entries()) {
      if (lease.filePath === filePath) {
        this.leases.delete(owner);
      }
    }

    await this.closePipeline(filePath, entry);
  }

  /** Closes every pipeline and drops every lease. */
  async stop(): Promise<void> {
    const entries = [...this.pipelines.entries()];

    this.pipelines.clear();
    this.leases.clear();

    for (const [filePath, entry] of entries) {
      await this.closePipeline(filePath, entry);
    }
  }

  private async cleanupPipeline(
    filePath: string,
    entry: FilePipelineEntry,
  ): Promise<void> {
    if (entry.read.refs > 0 || entry.write.refs > 0) return;

    if (this.pipelines.get(filePath) === entry) {
      this.pipelines.delete(filePath);
    }

    await this.closePipeline(filePath, entry);
  }

  private async closePipeline(
    filePath: string,
    entry: FilePipelineEntry,
  ): Promise<void> {
    const handles = [entry.read.handle, entry.write.handle].filter(
      (handle): handle is FileHandle => handle !== null,
    );

    // clear synchronously so a concurrent close sees nothing left to do
    entry.read.handle = null;
    entry.write.handle = null;

    if (handles.length === 0) return;

    let failure: unknown = null;

    for (const handle of handles) {
      try {
        await closeFile(handle);
      } catch (error) {
        failure ??= error;
      }
    }

    if (failure) {
      throw new Error(`Error closing file ${filePath}`);
    }
  }
}
