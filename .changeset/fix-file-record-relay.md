---
'pearcore': minor
---

Keep file records consistent between `add()` and `diff()` so stale records are not re-broadcast and relay storms cannot form. Consolidate file-record handling into the `FileRecords` component owned by `SpaceFileManager`, pass it directly to internal file components, and rename the shared `SpaceFile*` record types and module to `FileRecord*`.
