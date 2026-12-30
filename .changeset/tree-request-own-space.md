---
'pearcore': patch
---

A file tree request is answered only from the space it names. Before, the registry was looked up by root hash and space path alone, so a reader of one space was given the tree of a file shared only in another space.
