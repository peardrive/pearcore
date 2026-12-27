---
'pearcore': minor
---

A content request names the version it downloads: `SpaceFileContentRequest` carries an optional `rootHash`, sent by every download. A peer that holds more than one version under one space path (a file shared again under the same name) serves the version asked for instead of the first record. A request without `rootHash` is served as before, so peers on earlier versions keep working.
