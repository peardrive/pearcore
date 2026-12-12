import chokidar from 'chokidar';

//mapping chokidar library events
export const WatchTypes = {
  ADD: 'add',
  CHANGE: 'change',
  DELETE: 'unlink',
} as const;

/**
 * Watches multiple files for change using chokidar.
 * @param paths - Array of file paths.
 * @returns The chokidar watcher instance.
 */
export function createWatcher(
  paths: string[],
): ReturnType<typeof chokidar.watch> {
  const watcher = chokidar.watch(paths, {
    persistent: true,
    ignoreInitial: true,
    awaitWriteFinish: true,
  });

  return watcher;
}