---
'pearcore': minor
---

Store local file paths by a named folder (`@data/rooms/x/a.png`) instead of as absolute paths, so file records survive the data folder being moved (iOS relocates the application container on every install). `createCore()` takes a new `roots` option naming the application's folders; records stored with absolute paths are rewritten once at sign-in.
