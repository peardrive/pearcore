---
'pearcore': patch
---

One download per version of a file in a space: `download()` for a version that is already being downloaded returns the key of the running task instead of starting a second one. Two tasks for one version wrote the same temporary file and left two records. The destination of the first request holds.
