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

## Is the file still what its record says

A record says where a file was when it was registered. `locateFile(record)` (`src/utils/files/locate.ts`) is the one place that answers whether it still is, with one `stat` and no hashing:

| Answer | Meaning |
| --- | --- |
| `here` | A file is at the path, with the size and time the record holds. |
| `changed` | A file is at the path, but its size or time differ. Its bytes may no longer be the ones the record's tree describes. |
| `gone` | There is no file at the path. |
| `unavailable` | The record is stored under a folder that is not named in this run. The file is not lost; it cannot be reached from here. |

It is asked before a file's content is sent (a file that is gone, unavailable or changed is rejected with "the requested file is not accessible locally"; a download in progress is exempt from `changed`, because its file grows), before a download is taken up again, and when a file is looked for after its folder moved (of several files at likely places, the one the record describes is taken).

`proveFile(record)` answers the same question with the full hash of the file, compared with the record's root hash. A touched file with the same bytes is `here`; other bytes under the same size and time are `changed`. It reads the whole file, so it is run on demand and never at start.

An application asks by registry id: `spaceFiles.locateLocalFile(registryId)` and `spaceFiles.proveLocalFile(registryId)`. Both answer `undefined` for an id without a record.

Not behind this door yet: the check of every record at start (`LocalFileRegistry.init()`, which hashes in the indexing pool and compares the same size and time) and the delivery pipeline's own open.

<br>

## Which file a request names

Two requests fetch a file from a peer, and both are answered from the space of the message's topic and from no other.

- A tree request (`SpaceFileTreeRequest`) names the space path and the root hash. A file shared under the same path in another space is not found.
- A content request (`SpaceFileContentRequest`) names the space path and a slice of leaves, and since this version the root hash of the version it downloads (`rootHash`, optional). One space path can hold more than one version on a device: a file shared again under the same name, or a newer version downloading beside the one held. With `rootHash` the peer serves that version or rejects the request with "space file not found"; without it (a peer on an earlier version) it serves the first record under the path, as before.

<br>

## Related documentation

- [Core Services](/core-services)
- [Spaces](/spaces)
- [Networking](/networking)
