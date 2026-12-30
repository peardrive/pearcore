---
'pearcore': minor
---

An application can ask whether a file it holds is still the file of its record: `spaceFiles.locateLocalFile(registryId)` with one look at the file, `spaceFiles.proveLocalFile(registryId)` with its full hash. Until now a wrong record was found only when a peer asked for the file.
