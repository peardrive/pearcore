import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import {
  FileCooldownTable,
  type FileCooldownOptions,
} from '../../../../../../src/managers/files/components/indexing/index.js';

const BASE_OPTIONS: FileCooldownOptions = {
  baseDelay: 100,
  maxDelay: 400,
  backoffIncrement: 50,
  resetAfterMs: 1000,
  maxAttempts: 3,
  idleTtlMs: 5000,
};

describe('FileCooldownTable', () => {
  let table: FileCooldownTable;

  beforeEach(() => {
    vi.useFakeTimers();
    table = new FileCooldownTable(BASE_OPTIONS);
  });

  afterEach(() => {
    table.stop();
    vi.useRealTimers();
  });

  it('escalates the delay for changes inside the same window', () => {
    expect(table.noteChange('/a').delayMs).toBe(100);
    expect(table.noteChange('/a').delayMs).toBe(150);
    expect(table.noteChange('/a').delayMs).toBe(200);
    expect(table.noteChange('/a').attempts).toBe(4);
  });

  it('caps the delay at maxDelay', () => {
    const delays = Array.from(
      { length: 8 },
      () => table.noteChange('/a').delayMs,
    );

    expect(delays).toEqual([100, 150, 200, 250, 300, 350, 400, 400]);
  });

  it('decays back to baseDelay after the quiet window', () => {
    table.noteChange('/a');
    table.noteChange('/a');

    vi.advanceTimersByTime(BASE_OPTIONS.resetAfterMs + 1);

    expect(table.noteChange('/a').delayMs).toBe(BASE_OPTIONS.baseDelay);
  });

  it('keeps the attempt count across a completed pass', () => {
    table.noteChange('/a');
    table.markIndexing('/a');
    table.markSettled('/a');

    expect(table.get('/a')?.status).toBe('idle');
    // a second change inside the window still escalates
    expect(table.noteChange('/a').delayMs).toBe(150);
  });

  it('defers retries after maxAttempts instead of scheduling again', () => {
    table.noteRetry('/a');
    table.noteRetry('/a');
    table.noteRetry('/a');

    const state = table.noteRetry('/a');
    expect(state.status).toBe('deferred');
    expect(table.schedule('/a', () => {})).toBeNull();
  });

  it('re-arms a deferred path when a real change event arrives', () => {
    for (let index = 0; index < 6; index++) table.noteRetry('/a');

    expect(table.get('/a')?.status).toBe('deferred');

    table.noteChange('/a');

    expect(table.get('/a')?.status).toBe('idle');
    expect(table.schedule('/a', () => {})).not.toBeNull();
  });

  it('does not track paths that were never triggered', () => {
    table.markIndexing('/untouched');
    table.markSettled('/untouched');

    expect(table.size).toBe(0);
    expect(table.get('/untouched')).toBeUndefined();
  });

  it('returns snapshots for specific paths only', () => {
    table.noteChange('/a');
    table.noteChange('/b');

    expect(table.getMany(['/a'])).toHaveLength(1);
    expect(table.getMany(['/a', '/missing'])).toHaveLength(1);
    expect(table.get('/b')?.filePath).toBe('/b');
  });

  it('never exposes the timer handle', () => {
    table.noteChange('/a');
    table.schedule('/a', () => {});

    const state = table.get('/a')!;
    expect(Object.keys(state)).not.toContain('timer');
  });

  it('arms one timer per path and replaces the previous one', () => {
    const runs: string[] = [];

    table.noteChange('/a');
    table.schedule('/a', () => runs.push('first'));

    table.noteChange('/a');
    table.schedule('/a', () => runs.push('second'));

    vi.advanceTimersByTime(BASE_OPTIONS.baseDelay);

    expect(runs).toEqual([]);

    vi.advanceTimersByTime(BASE_OPTIONS.backoffIncrement);

    expect(runs).toEqual(['second']);
  });

  it('clears a single path and everything on stop', () => {
    table.noteChange('/a');
    table.noteChange('/b');

    table.clear('/a');
    expect(table.size).toBe(1);

    table.stop();
    expect(table.size).toBe(0);
  });

  it('prunes idle entries after the TTL', () => {
    table.noteChange('/a');
    table.markSettled('/a');

    table.noteChange('/b');
    vi.advanceTimersByTime(BASE_OPTIONS.idleTtlMs * 2);
    table.noteChange('/b');

    expect(table.get('/a')).toBeUndefined();
    expect(table.get('/b')).toBeDefined();
  });
});
