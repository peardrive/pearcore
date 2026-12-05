---
'pearcore': patch
---

Move the space-file record payload types out of the local file registry into `protocol.utils.ts`, next to the record signing helpers, as `SpaceFileRecordPayload` and `SignedSpaceFileRecord`. The signed record no longer carries the author's secret key, which is only used to produce the signature.
