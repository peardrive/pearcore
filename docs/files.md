---
title: File Sharing
description: Upload, download, and monitor file transfers across PearCore spaces.
---

# File Sharing

PearCore's file layer is built around content-addressed trees, provider discovery, chunk scheduling, and resumable downloads.

::: info In progress
The file sharing API reference is being expanded. In the meantime, start from the source:
:::

- `src/services/drive/drive.ts` - public drive and file operations
- `src/managers/files/files.ts` - file transfer orchestration
- `src/managers/files/components/` - downloads, delivery, watching, providers, scheduling, progress, and local storage
- `src/protocols/files.protocol.ts` - peer-to-peer file protocol

<br>

## Where a local file is stored

A file record names where its file is on this device. Absolute paths do not last: iOS gives an application's container a new path on every install, a restored backup lands under another home directory, and a data folder can be moved to another disk. A record that stores `/var/mobile/Containers/Data/Application/EE17.../Documents/app/a.png` then points at a place that no longer exists, while the file sits untouched in the folder that moved.

PearCore therefore stores a path inside a folder the application owns as the folder's name and the way from there:

```text
@data/rooms/x/a.png
```

The application names its folders when it creates the core:

```js
const core = await createCore({
  rootPath: path.join(dataDir, 'pearcore'),
  roots: { data: dataDir },
});
```

- Names are lowercase letters, digits and `-`. Without `roots`, PearCore names its own root: `{ core: rootPath }`.
- The stored form exists only in the database (`file_registry.file_path` and `partial_download_record.final_destination`). It is translated in `src/utils/files/registry.ts` and `src/utils/files/download.ts`; every caller above them passes and receives absolute paths.
- A file outside every named folder (a person's own folder, an external disk) keeps its absolute path.
- A stored path whose folder is not named in the current run resolves to no file. It never resolves to another place, and its record is kept: in that run it is not indexed, watched, resumed or deleted.
- At sign-in, `keepRegistryPaths()` rewrites records stored with absolute paths, once. A record whose folder moved before the rewrite is looked for under each named folder as it is now, and is left unchanged when its file is not found.

The rule itself is `src/utils/files/kept-path.ts`. It has no imports, so it runs on Node and Bare, and an application can use `keepPath()` and `findPath()` for its own records.

<br>

## Related documentation

- [Core Services](/core-services)
- [Spaces](/spaces)
- [Networking](/networking)
