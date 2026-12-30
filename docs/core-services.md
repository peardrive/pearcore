---
title: Core Services
description: Overview of PearCore services and the managers that coordinate networking, sessions, messaging, and file delivery.
---

# Core Services

PearCore is organized around a small set of public services backed by lower-level managers and protocols.

::: info In progress
This page is being expanded. The source tree is the best reference for now.
:::

<br>

## Service layers

- **Services** - `src/services/` exposes the public API for accounts, spaces, profiles, messages, and drives.
- **Managers** - `src/managers/` coordinates sessions, connections, multiplexing, messaging, file delivery, and negentropy sync.
- **Protocols** - `src/protocols/` defines the wire-level messages exchanged between peers.
- **Database** - `src/database/` contains the Drizzle schemas and local persistence layer.
- **Utils** - `src/utils/` contains shared parsing, crypto, networking, and file helpers.

<br>

## Entry point

The public API is assembled in `src/core.ts` and exposed through the `createCore()` factory.

`createCore()` accepts:

- `rootPath` - directory that holds account metadata and each account's database.
- `roots` - folders the application owns, by name (`{ data: '/where/it/is/now' }`). Local file paths inside them are stored by that name instead of as absolute paths, so file records survive the folder being moved. See [File Sharing](/files#where-a-local-file-is-stored). Defaults to `{ core: rootPath }`.
- `bootstrap` - DHT bootstrap nodes.
- `user` - credentials to authenticate with immediately.
- `peerNetworkFactory` - peer network used for discovery and connections; defaults to HyperDHT/Hyperswarm.

<br>

## Manager lifecycle

`initializeManagers()` returns the manager instances together with the lifecycle they own:

- `managers.start(session)` - installs the authenticated session (credentials, account and database handles), then starts peer discovery, space file management, and message-history reconciliation.
- `managers.stop()` - tears down the peer network, stops the managers started by `start()`, closes the account database, resets the session, and clears account-scoped state such as the space file list.

Account authentication and logout only delegate to these methods, so the startup and shutdown order lives in one place.

<br>

## Related documentation

- [Accounts](/accounts)
- [Spaces](/spaces)
- [Networking](/networking)
- [Messaging](/messages)
- [File Sharing](/files)
