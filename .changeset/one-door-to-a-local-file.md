---
'pearcore': minor
---

One place answers whether a record's file is still what the record says: `locateFile(record)` returns `here`, `changed`, `gone` or `unavailable` from one look at the file, and `proveFile(record)` answers the same with the file's full hash. A content request for a file that changed since it was indexed is rejected instead of being served bytes its tree does not describe. A file looked for after its folder moved is the one with the size and time its record holds, when several stand at likely places.
