/**
 * The faults of files and paths (issue #54), and the test that keeps each
 * one closed. A fault that comes back should fail one of these by name.
 *
 * | The fault                                                  | Kept closed by |
 * | ---------------------------------------------------------- | -------------- |
 * | The data folder moved between two starts                   | utils/files/kept-path.test.ts; components/registry.test.ts "folder is not named" |
 * | A file of two at likely places taken for the moved one     | utils/files/kept-path.test.ts "takes the file the record describes" |
 * | A tree answered from another space                         | protocols/files/file.test.ts (tree request) |
 * | The same name shared again: the request cannot say which   | protocols/files/file.test.ts (content request, root hash) |
 * | The same version asked for twice: two downloads, one file  | components/download.test.ts "one download when the same version is asked for twice" |
 * | A download that finishes onto another volume               | utils/system.test.ts; utils/files.test.ts "destination is on another volume" |
 * | A file changed since it was shared is still served         | protocols/files/file.test.ts "changed since it was shared"; utils/files/locate.test.ts |
 * | A downloaded file cannot be handed on                      | components/download.test.ts "partial provider" (already closed on develop) |
 * | A download taken up again after a stop                     | components/download.test.ts "pause ... and resume"; components/registry.test.ts "fails to resume" |
 * | A wrong record found only when a peer asks                 | managers/files/prove.test.ts |
 *
 * Below: what is still open. Each needs a decision before it can be a test
 * that passes; they are listed here so that the list lives beside the code.
 */
import { describe, it } from 'vitest';

describe('files and paths: still open (issue #54)', () => {
  describe('piece 2: a record is one file in one space, known by its content', () => {
    it.todo(
      'one file on disk shared into two spaces, then changed: which spaces get the new version',
    );
    it.todo(
      'the same content under two names in one space is one held file, not two',
    );
    it.todo(
      'a file fetched twice into one space stays one record (the path is a label on the content)',
    );
  });

  describe('piece 5: a download is a record with one life', () => {
    it.todo(
      'a download whose temporary file is missing at start is asked for again, not dropped',
    );
    it.todo(
      'the same version asked for with a second destination: refused, or copied there when done',
    );
    it.todo(
      'a download that finishes where a file already stands: replaced, refused, or kept beside it',
    );
    it.todo(
      'the temporary file is kept under the content hash in a named folder, so it survives a moved folder',
    );
  });

  describe('piece 6: a check at start', () => {
    it.todo(
      'what changed or is gone at start is said to the application once, instead of the record being deleted',
    );
  });

  describe('pieces 7 and 8: both runtimes, one engine', () => {
    it.todo('this suite runs on Bare as it does on Node');
  });
});
