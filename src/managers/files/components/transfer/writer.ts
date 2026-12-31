import type { FileHandle } from 'node:fs/promises';
import { isNumber } from '@/utils/general.js';
import { updateDownloadRecordInBatch } from '@/utils/files';
import type { Database } from '@/types/database.js';
import type { StatusResult } from '@/types/common.js';

/** Construction input for {@link SequentialWriter}. */
export interface SequentialWriterOptions {
  db: Database;
  nextExpectedLeaf?: number;
  registryId?: number | null;
  fileHandler?: FileHandle | null;
  leafCount?: number | null;
}

/** State required before leaves can be written. */
export interface SequentialWriterOpenOptions {
  registryId: number;
  fileHandler: FileHandle;
  leafCount: number;
}

/** Outcome of flushing the staged leaf buffer. */
export type SequentialWriterFlushResult =
  | StatusResult<'complete'>
  | StatusResult<'progress'>
  | StatusResult<'idle'>;

export class SequentialWriter {
  private db: Database;
  private nextExpectedLeaf: number;
  private registryId: number | null;
  fileHandler: FileHandle | null;
  private leafCount: number | null;
  private buffer: Map<number, Buffer>;

  constructor({
    db,
    nextExpectedLeaf,
    registryId,
    fileHandler,
    leafCount,
  }: SequentialWriterOptions) {
    this.db = db;
    this.nextExpectedLeaf = nextExpectedLeaf || 0;
    this.registryId = registryId || null;
    this.fileHandler = fileHandler || null;
    this.leafCount = leafCount || null;

    this.buffer = new Map();
  }

  open({ registryId, fileHandler, leafCount }: SequentialWriterOpenOptions) {
    this.registryId = registryId;
    this.fileHandler = fileHandler;
    this.leafCount = leafCount;
  }

  isReady() {
    return (
      this.fileHandler !== null &&
      this.registryId !== null &&
      this.leafCount !== null
    );
  }

  /** Index of the next leaf the writer expects (one past the last written). */
  getNextExpectedLeaf() {
    return this.nextExpectedLeaf;
  }

  /**
   * Inserts the buffer into the Writer's queue
   * @param leafIndex - Index of the leaf within the file.
   * @param chunk - Raw chunk bytes for the leaf.
   * @returns `true` when the chunk was staged, `false` when it was rejected.
   */
  stage(leafIndex: number, chunk: Buffer) {
    if (!this.isReady()) return false;
    if (!isNumber(leafIndex) || leafIndex < 0 || leafIndex >= this.leafCount!)
      return false;

    if (leafIndex < this.nextExpectedLeaf) return false;
    if (this.buffer.has(leafIndex)) return false;
    this.buffer.set(leafIndex, chunk);

    return true;
  }

  /**
   * Write out any contiguous run starting at nextExpectedLeaf.
   *
   * @returns `complete` when the last leaf was written, `progress` when leaves
   * were written, or `idle` when nothing was ready.
   */
  async flush(): Promise<SequentialWriterFlushResult> {
    const chunks: Buffer[] = [];
    const startLeaf = this.nextExpectedLeaf;
    let cursor = startLeaf;

    while (this.buffer.has(cursor)) {
      chunks.push(this.buffer.get(cursor)!);
      cursor++;
    }

    if (chunks.length > 0) {
      const lastLeafIndex = cursor - 1;

      await updateDownloadRecordInBatch(this.db, {
        registryId: this.registryId!,
        chunks,
        lastLeafIndex,
        fileHandler: this.fileHandler!,
      });

      for (let leafIndex = startLeaf; leafIndex <= lastLeafIndex; leafIndex++) {
        this.buffer.delete(leafIndex);
      }
      this.nextExpectedLeaf = cursor;
    }

    if (this.nextExpectedLeaf >= this.leafCount!) return { status: 'complete' };
    return { status: chunks.length > 0 ? 'progress' : 'idle' };
  }

  async close(): Promise<void> {
    this.buffer.clear();
    this.fileHandler = null;
  }
}
