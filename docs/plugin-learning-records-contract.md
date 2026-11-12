# Learning records and desktop lifecycle — plugin API v1

Draft contract. Exact public types are in `src/core/plugin-learning-records.ts`; the
host side is in `src/server/learning-records/`. Implemented so far: `learningRecords`
with the `chat` and `graph` kinds and durable receipts. `source` and `lifecycle` follow;
`flashcard` and `learningRecordProviders` are reserved.

## Boundary

The host offers general, versioned access to native learning data and to the regular
desktop close, and nothing more. It knows no remote services, credentials, conflict
rules or sync journals. Plugins that use these capabilities own their transport,
bookkeeping and conflict policy.

## Opt-in

```json
{ "capabilities": ["learning-records", "desktop-lifecycle"] }
```

| Capability | Context field | Granted when |
| --- | --- | --- |
| `learning-records` | `ctx.learningRecords` | the host supports version 1 |
| `learning-records:provide` | `ctx.learningRecordProviders` | the plugin is a core plugin |
| `desktop-lifecycle` | `ctx.lifecycle` | running in the desktop app (not browser-only mode) |

Capabilities require a `backend` entry. Unknown or duplicate names make the manifest
invalid. A declared capability is a request, so a plugin checks for the field and its
`version` and fails closed when either is missing. The plugin overview should list the
capabilities that a community plugin declares before it is enabled.

## Records

A record is `{ content, editedAt? }` under a stable key `<kind>:<id>`. The key is the same
on every device. `content` is the provider's canonical UTF-8 serialization. Consumers
store and transfer it byte-exactly and compare by its SHA-256 digest (lowercase hex).
`editedAt` is the time of the last persisted edit on the originating device. Only chats
track it in v1.

| Kind | Key ids (v1) | Content |
| --- | --- | --- |
| `chat` | `<chatId>` | complete chat file including side questions and image snapshots |
| `graph` | `node:<id>`, `chain:<sha256(chainKey)>`, `checkpoint:<chatId>`, `coverage:<chatId>:<fp>` | JSON array of the ledger entries with that id |
| `source` | `<sourceId>` (metadata), `<sourceId>:original` | source entry, or `{ name, base64 }` of the imported file |
| `flashcard` | reserved | no provider in v1; the kind reads as unavailable |

Flashcards keeps its data in its own plugin store. The kind is reserved for a later
provider registered by that plugin (`learningRecordProviders`); v1 grants none.

## Reading

`read(kinds)` returns a snapshot per kind. If a kind is `unavailable` because its
provider is missing, disabled, not ready or failing, its records are **unknown**. A
consumer must never treat them as deleted. `whenReady(kinds)` resolves once the host
has started and the listed providers are registered and ready.

## Conditional writes

```ts
apply([{ key, expected, next, requestId }]) → [{ key, requestId, outcome, … }]
```

- `expected` is the digest the consumer last saw, or `null` for "no record". `next: null`
  deletes the record.
- Immediately before writing, inside the store's own write step, the provider checks
  that the record is not busy and still has `expected`. Otherwise the result is
  `deferred` with `busy` or `stale`. Nothing is overwritten.
- `rejected` covers invalid content, unknown keys and anything over `maxContentBytes`.
  It does not throw. Other changes in the same call proceed.
- Providers document the keys that only change together, for example a graph chain
  and the nodes it references. Such a group is applied completely or not at all.
- After writing, the host emits the same app events as a native edit, so open views
  refresh.
- A missing original file is supplied the same way: `source:<id>:original` with
  `expected: null`. The host validates name and size as it does for an import.

`isBusy(key)` is a hint for skipping work early. It covers running turns, side
questions, compaction, graph extraction and open Flashcards reviews.

## Receipts

Every change carries a consumer-chosen UUID `requestId`. The host stores the receipt
durably, together with the record write, and keeps it until `forgetReceipts`.
`receipts(ids)` reports `applied`, `not-applied` or `unknown`. The answer stays
correct after a crash and after the user later edits or deletes the record. Consumers
need no hook into native writes: they journal their request ids and ask after a restart.

## Active stores

The host itself provides the kinds `chat`, `graph` and `source`. The Flashcards core
plugin keeps its snapshot in memory and would overwrite external file changes on its
next save. It therefore registers the `flashcard` kind itself:

```ts
ctx.learningRecordProviders?.provide("flashcard", { read, isBusy, apply })
```

The provider applies changes through its own `change()` step. Deactivating the plugin
makes the kind unavailable.

## Desktop close

```ts
ctx.lifecycle.beforeClose(async (signal) => { … }) → unregister
```

On a regular close, Electron asks the local server to run all handlers before it stops
the server. All handlers share one deadline of 30 seconds. When it expires, the host
aborts `signal` and continues closing. Handlers keep their state so they can resume on
the next start. Crashes and forced exits call no handlers. `platform` lets a plugin
limit itself to particular operating systems.
