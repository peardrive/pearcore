---
'pearcore': minor
---

Add an `AccessPolicy` seam: an app can install a policy (`createCore({ accessPolicy })` or `setAccessPolicy`) that is asked before PearCore's own read and broadcast rules. A policy that answers `undefined` leaves a space to the existing rules, so v0 spaces behave as before.
