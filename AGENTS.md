# Local file indexing and content delivery

This document describes the local file indexing subsystem under
`src/managers/files/`. It covers how a file is registered, hashed, re-indexed
after changes, and when its bytes may be served to peers.

---

## 1. Architecture

```
src/managers/files/components/indexing/
├── index.ts      barrel (types, queue, pool, cooldown)
├── queue.ts      bounded, path-deduplicated priority queue
├── pool.ts       worker-thread pool, batching and inline fallback
├── types.ts      task/result types and worker protocol
├── worker.ts     indexing worker thread entry point
└── cooldown.ts   per-file re-index scheduling state

src/utils/files/indexing.ts   per-file hashing and Merkle tree construction
src/utils/worker.ts     generic worker thread lifecycle helpers
```

- **Workers** own file I/O, hashing and Merkle tree construction.
- **Main thread** owns the database, signing and broadcasting.
- Priority order is `add` > `change` > `reconcile`.
- Tasks are deduplicated by source path: a second `run()` for a path that is
  already queued or in flight shares the same promise.
- Queue capacity is bounded by `maxPending`; `reserve()` applies backpressure
  when producers outrun the workers.
- A worker message carries up to `batchSize` files.
- The pool resolves its worker script on first use. When the compiled script is
  unavailable (for example, tests importing from `src/`), it runs tasks inline.
- `init()` starts reconciliation in the background and returns; hosts await
  `SpaceFileManager.whenIndexed()` when they need the pass to finish.

---

## 2. Hashing one file

`src/utils/files/indexing.ts` contains the single hashing implementation used by
worker threads and the inline fallback.

### 2.1 Read loop

```ts
const leavesPerBlock = Math.max(1, Math.floor(blockSizeTarget / chunkSize));
const blockSize = Math.min(size, leavesPerBlock * chunkSize);
const buffer = Buffer.allocUnsafe(blockSize);
```

For each block:

1. `blockStart = leaf * chunkSize`
2. `blockBytes = min(blockSize, size - blockStart)`
3. one `handler.read()` of `blockBytes`
4. hash each leaf from `buffer.subarray(...)`
5. advance `leaf` by `leavesPerBlock`; a short final block uses
   `leavesInBlock = max(1, ceil(blockBytes / chunkSize))`

### 2.2 Invariants

| Invariant | Reason |
|---|---|
| Blocks start on a leaf boundary | Otherwise a leaf straddles two reads and needs a carry buffer. Guaranteed by `leavesPerBlock * chunkSize`, clamped to the file size. |
| `blockSize = min(size, …)` | Small files allocate only their own size instead of the full block target. |
| `bytesRead !== blockBytes` ⇒ `retry` | A short read means the file shrank. Continuing would leave holes in the leaf array and build a tree that cannot match the file. |
| The buffer is allocated once per task and reused | Avoids a large zeroed allocation per block. |
| Zero-byte files still produce one leaf | `getLeafCount(0) === 1`; `leavesInBlock` is clamped to at least one so the empty-hash leaf is produced. |

### 2.3 Cancellation

Hashing is synchronous, so a cancel message cannot be delivered while the leaf
loop is running. The indexer yields with `setImmediate`:

```ts
await yieldToEventLoop();
if (shouldAbort?.()) return { status: 'cancelled' };
```

`shouldAbort` is polled before each block and every `abortCheckEveryLeaves`
leaves. The same mechanism makes inline execution cancellable, because it
returns control to the main thread where the watcher listener sets the flag.

### 2.4 Consistency checks

`verifyBlocks` (default `true`) re-stats the file after every block. This catches
change events the OS watcher coalesced or dropped.

The final guarantee is the post-read `fstat`:

```ts
const after = await handler.stat();
if (getFileMetaHashFromStat(after) !== metaHash) {
  return { status: 'retry', reason: 'file changed while indexing' };
}
```

`getFileMetaHashFromStat` hashes `{ size, mtime }` only. Widening that payload
would invalidate every stored `metaHash` across peers, so it is a protocol
decision rather than a local change. A rewrite that preserves both size and
mtime can still pass the check.

---

## 3. Queue and worker protocol

### 3.1 Cancellation protocol

```ts
interface WorkerCancelRequest { type: 'cancel'; taskIds: number[]; }
type WorkerRequest = WorkerIndexRequest | WorkerCancelRequest;
```

- The worker keeps a `cancelled: Set<number>`, checks it before each item and
  passes `shouldAbort: () => cancelled.has(item.taskId)`. Ids are cleared after
  each batch.
- A `busy` guard answers a second `index` message with per-item errors instead
  of dropping it, so the pool slot is always released.
- `QueuedIndexTask` carries `workerTaskId` and `cancelRequested`.

### 3.2 Pool surface

```ts
cancel(filePath: string): boolean   // true when a running task was signalled
isIndexing(filePath: string): boolean
```

- Only in-flight tasks are signalled. Queued tasks read the file fresh when
  dispatched, so cancelling them would only add a race.
- `cancel()` does not remove the path from `inFlightByPath`. The task stays
  there until the worker reports `cancelled`, so a concurrent `run()` cannot
  start a second task for the same path.
- `dispatch()` assigns worker task ids before calling `onTaskStart`, so a cancel
  issued from an observability hook can post a cancel for the batch it is about
  to send.
- `MAX_ATTEMPTS = 2` in the pool covers worker crashes and thrown errors. It is
  separate from the cooldown `maxAttempts`.

---

## 4. Cooldown scheduling

`FileCooldownTable` tracks paths that received a change, retry or cancellation
event. It is in-memory runtime state; a restart starts every file at
`baseDelay`.

```ts
type CooldownReason = 'change' | 'retry' | 'cancelled';
type CooldownStatus = 'scheduled' | 'indexing' | 'idle' | 'deferred';
```

`CooldownState` is the public, serialisable view: `filePath`, `reason`,
`status`, `attempts`, `delayMs`, `nextAttemptAt`, `firstChangeAt`,
`lastChangeAt` and `changeCount`. The timer handle stays private.

### 4.1 Delay rule

```
windowExpired = changeCount === 0 || now - lastChangeAt > resetAfterMs
delay = min(baseDelay + (attempts - 1) * backoffIncrement, maxDelay)
```

A file that keeps changing follows `500 → 2500 → 4500 → … → 30000` ms.

- `resetAfterMs` decays the delay back to `baseDelay` after a quiet window.
  Decay is time-based, not "reset on success", so a file written every two
  seconds stays escalated.
- `markSettled` keeps `attempts`; the escalation survives the pass.
- `retry` and `cancelled` are capped at `maxAttempts`. Beyond the cap the entry
  becomes `deferred` and `schedule()` returns `null`; a genuine `change` event
  re-arms it.
- `markIndexing` never creates an entry. Startup reconciliation indexes every
  registry, and creating entries there would block delivery for files that have
  not changed.
- `maybePrune` drops idle entries older than `idleTtlMs`, at most once per
  `idleTtlMs / 2`, and runs before `ensure()` so a new entry is not swept.
- `configure()` merges session configuration lazily, so a host that changes
  `files.localChangeBackoff` after construction is honoured.

### 4.2 Registry wiring

`LocalFileRegistry` owns a `FileCooldownTable` plus:

```ts
cooldowns: FileCooldownTable;
indexingInProgress: Map<string, boolean>;
pendingAfterIndex: Map<string, CooldownReason>;
```

| Helper | Responsibility |
|---|---|
| `beginIndexing(filePath)` | Sets `indexingInProgress` and calls `markIndexing`; returns `false` and defers a `change` when a pass is already running. |
| `endIndexing(filePath)` | Clears the flag, then schedules a deferred follow-up with its original reason. |
| `deferIndexing(filePath, reason)` | Records a follow-up while a pass is running; a real `change` wins over `retry` and `cancelled`. |
| `scheduleCooldown(filePath, reason)` | Defers when a pass is running; otherwise configures the table, records the reason, and arms the timer. |

`processFileIndex` result handling:

```
missing    → onDeleteEvent
cancelled  → scheduleCooldown(path, 'cancelled')   // no DB write, no broadcast
retry      → scheduleCooldown(path, 'retry')       // no DB write, no broadcast
unchanged  → return
indexed    → updateFileTreeRecords(...) then sign and broadcast per registry
finally    → markSettled + endIndexing
```

`reconcileSourcePath` uses the same `beginIndexing`/`endIndexing` pair, so a
change during startup cannot start a second pass for the same path.

`onChangeEvent` runs: existence check → registry lookup → skip pending
downloads → compare metadata hash → emit `LocalFileChange` →
`indexing.cancel(filePath)` → `scheduleFileIndexing(filePath)`.

`onDeleteEvent` starts with `indexing.cancel(filePath)` and
`cooldowns.clear(filePath)`.

### 4.3 Observability

`LocalFileRegistry` exposes:

```ts
getCooldownState(filePath): CooldownState | undefined
getCooldownStates(filePaths: string[]): CooldownState[]
listCooldownStates({ status? }): CooldownState[]
getFileIndexingState(filePath): 'idle' | 'indexing' | 'pending' | 'deferred'
isFileIndexing(filePath): boolean
```

`SpaceFileManager` mirrors the cooldown accessors. There is deliberately no
method that enumerates registry records; the table only holds paths that
received an event.

---

## 5. Delivery gate

Delivery must not serve a file whose indexing state is not `idle`. The Merkle
tree peers know about describes the previous content, so a stream started now
would not match the advertised root hash.

`getFileIndexingState` mapping:

| State | Condition |
|---|---|
| `indexing` | The pool has dispatched the path (worker or inline). |
| `pending` | A cooldown timer is armed, or the path is waiting behind other tasks. |
| `deferred` | The retry cap was reached; waiting for the next change event. |
| `idle` | Servable. |

Startup reconciliation only reports `indexing` once a path has been dispatched
to the pool, not while it waits in the queue, so a boot pass does not make every
file unservable.

`FileContentDeliveryManager.createTask()` checks twice:

1. Before registering the task, opening a descriptor, or writing anything.
2. After acquiring the read pipeline, because the state can change while the
   handler is opening. On a hit the acquired pipeline is released and the
   request is rejected with `MESSAGES.FILE_INDEXING_IN_PROGRESS_MESSAGE`.

The dependency is injected:

```ts
isFileBusy?: (filePath: string) => boolean;
```

`SpaceFileManager` wires it lazily because `localFileRegistry` is constructed
after `deliveryManager`:

```ts
isFileBusy: (filePath) => this.localFileRegistry?.isFileIndexing(filePath) ?? false,
```

`createTask` uses a private `removeTask(...)` so acquire failure, post-acquire
busy and stream settlement share one cleanup path.

Tree requests are not gated. They are keyed by `rootHash` and return the stored
tree for that hash, so they stay consistent while a file is re-indexed. Only the
byte stream is gated.

---

## 6. Path normalisation

`LocalFileRegistry.add()` resolves the source path once:

```ts
const source = path.resolve(fileSourcePath);
```

Everything downstream uses that value: existence check, registry query,
`getFileSize`, `progressTrackers`, `indexing.run`, `generateFileTreeRecord` and
`fileWatcher.add`.

The registry stores the resolved path, and the watcher, indexing pool and
cooldown table all key on it. A relative path would produce a watcher key that
never matches the pool or cooldown key, silently defeating cancellation and the
delivery gate.

---

## 7. End-to-end flow

```
chokidar 'change' (awaitWriteFinish provides a stability window)
  → LocalFileWatcher emits 'change'
  → LocalFileRegistry.onChangeEvent
      · fileExists, queryFileRegistryRecords, skip if a download is pending
      · compare metadata hash with the stored record; return if equal
      · emit LocalFileChange
      · indexing.cancel(filePath)
      · scheduleFileIndexing(filePath)
  → timer fires → processFileIndex
      · beginIndexing (indexingInProgress + cooldown.markIndexing)
      · indexing.run → queue.reserve → enqueue (dedupe by path) → pump → batch
      · worker → indexLocalFile (block reads, abort checks, verifyBlocks, final fstat)
      · result: unchanged | cancelled | retry | missing | indexed
      · indexed → updateFileTreeRecords → sign and broadcast per registry
      · finally → cooldown.markSettled + endIndexing

peer content request
  → contentRequest: registry lookup, slice validation
  → createDeliveryTask
      · isFileBusy? → reject FILE_INDEXING_IN_PROGRESS_MESSAGE
      · pipelines.acquire(read)
      · isFileBusy? → release + reject
      · stream leaves; a watcher change aborts the stream and invalidates the pipeline
```

---

## 8. Operational notes

1. **`MAX_ATTEMPTS` (pool, 2) and `maxAttempts` (cooldown, 5) are different.**
   The first is crash retry; the second is the re-index cap.
2. **`markIndexing` must not create entries.** Otherwise startup would track
   every registry and block delivery for unchanged files.
3. **A `deferred` entry is re-armed by `change`.** Without that, a file that hit
   the retry cap would ignore later change events.
4. **`cancel()` does not remove `inFlightByPath`.** The task is still running
   until the worker replies.
5. **`onTaskStart` fires after worker task ids are assigned.** Reordering
   dispatch would break cancellation from observability hooks.
6. **`verifyBlocks` is defence-in-depth.** The final `fstat` is the guarantee.
7. **Watcher lag remains.** `awaitWriteFinish` means a change can be served for
   a short window before the event fires. The delivery gate narrows it but does
   not close it; closing it would need a metadata-hash check at stream start.
8. **Cooldowns are in memory.** No migration or persistence; a restart resets
   all delays.
9. **`blockSize` is per session.** Peak memory is roughly
   `workers × blockSize`. A module-level scratch buffer would keep that memory
   allocated for the process lifetime.

---

## 9. Tests

Run:

```
npm run typecheck
npm run build
npx vitest run
```

Coverage:

- `tests/src/utils/files/indexing.test.ts` — multi-block root-hash equality,
  unaligned block rounding, no oversized allocation, cancellation, final-check
  retry, short-read retry.
- `tests/src/managers/files/components/indexing/pool.test.ts` — cancel in-flight
  (worker and inline), cancel unknown path, re-index after cancel.
- `tests/src/managers/files/components/indexing/cooldown.test.ts` — escalation
  series, `maxDelay` cap, decay, `markSettled` keeps attempts, retry cap →
  `deferred`, change re-arms deferred, untracked paths stay untracked,
  path-scoped `getMany`, timer cleanup, clear/stop, idle pruning.
- `tests/src/managers/files/components/registry.test.ts` — cooldown tracking only
  for triggered files, reconciliation leaves the table empty, cancel on change,
  delete clears cooldown, `pending` → `idle` transition.
- `tests/src/managers/files/components/delivery.test.ts` — reject while
  indexing (no task registered, nothing written), reject when a file becomes
  busy during acquire (pipeline released).

---

## 10. Quick reference

| Setting | Value | Where |
|---|---|---|
| Block size | 32 MB | `INDEX_BLOCK_SIZE` / `files.indexing.blockSize` |
| Leaf size | 256 KB | `DEFAULT_CHUNK_SIZE` |
| Workers | 2 | `files.indexing.workers` |
| Batch per message | 8 | `files.indexing.batchSize` |
| Queue capacity | 20 000 | `files.indexing.maxPending` |
| DB rows per INSERT | 100 | `files.indexing.dbBatchSize` |
| Abort check interval | every leaf | `files.indexing.abortCheckEveryLeaves` |
| Block re-stat | on | `files.indexing.verifyBlocks` |
| Cooldown base / max | 500 ms / 30 s | `files.localChangeBackoff` |
| Cooldown increment | 2 000 ms | `files.localChangeBackoff` |
| Cooldown decay window | 60 s | `files.localChangeBackoff.resetAfterMs` |
| Retry cap | 5 | `files.localChangeBackoff.maxAttempts` |
| Idle prune TTL | 10 min | `files.localChangeBackoff.idleTtlMs` |
| Worker crash retries | 2 | `MAX_ATTEMPTS` in `pool.ts` |
