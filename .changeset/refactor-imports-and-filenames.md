---
'pearcore': minor
---

Standardize module paths across the package: source and tests import through the `@/` alias, directories are imported without an explicit `index.js`, and filenames no longer carry role suffixes (`.manager`, `.utils`, `.handler`, …). Protocol helpers are split into `messages/` and `validators/` categories, and all validators share a single `ValidationResult` type.
