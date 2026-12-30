---
'pearcore': patch
---

A finished download is moved to a destination on another volume: when the rename is refused (`EXDEV`), the file is copied beside its destination, renamed into place and the temporary file removed. Before, such a download failed at its last step and stayed unfinished.
