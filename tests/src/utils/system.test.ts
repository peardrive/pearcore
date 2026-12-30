import path from 'path';
import fs from 'fs/promises';
import { describe, it, afterEach, beforeEach, expect, vi } from 'vitest';
import { cleanup, makeTempDir } from '../../helpers/general.js';
import { fileExists, moveFile } from '@/utils/system.js';

/**
 * Makes the first rename out of `from` fail as it does between two volumes.
 * @param from - Source path whose rename is refused.
 */
function refuseRenameAcrossVolumes(from: string) {
  const rename = fs.rename.bind(fs);
  return vi.spyOn(fs, 'rename').mockImplementation(async (a, b) => {
    if (a === from) {
      throw Object.assign(new Error('EXDEV: cross-device link not permitted'), {
        code: 'EXDEV',
      });
    }
    return rename(a, b);
  });
}

describe('moveFile', () => {
  let root: string;
  let from: string;
  let to: string;

  beforeEach(async () => {
    root = await makeTempDir();
    from = path.join(root, 'from.bin');
    to = path.join(root, 'to.bin');
    await fs.writeFile(from, 'the content');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanup(root);
  });

  it('should move a file on one volume', async () => {
    await moveFile(from, to);

    expect(await fs.readFile(to, 'utf8')).toBe('the content');
    expect(await fileExists(from)).toBe(false);
  });

  it('should move a file onto another volume', async () => {
    refuseRenameAcrossVolumes(from);

    await moveFile(from, to);

    expect(await fs.readFile(to, 'utf8')).toBe('the content');
    expect(await fileExists(from)).toBe(false);
    expect(await fileExists(`${to}.moving`)).toBe(false);
  });

  it('should keep the source when the copy fails', async () => {
    refuseRenameAcrossVolumes(from);
    vi.spyOn(fs, 'copyFile').mockRejectedValue(
      Object.assign(new Error('ENOSPC: no space left on device'), {
        code: 'ENOSPC',
      }),
    );

    await expect(moveFile(from, to)).rejects.toThrow('ENOSPC');

    expect(await fs.readFile(from, 'utf8')).toBe('the content');
    expect(await fileExists(to)).toBe(false);
    expect(await fileExists(`${to}.moving`)).toBe(false);
  });

  it('should pass on every other error', async () => {
    await expect(
      moveFile(path.join(root, 'missing.bin'), to),
    ).rejects.toThrow('ENOENT');
  });
});
