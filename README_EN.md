# @lakersoul/dsh-session-archive

A DSH Web plugin for **session archive management** — restore archived sessions, delete sessions into a **recoverable trash**, and manage that trash by hand.

> Status: **complete and in real use.** Verified on DSH `0.1.5-rc.2` → `0.3.0-rc.1`;
> 13 suites (12 self-contained unit/regression + 1 host assembly) plus a 54-check real-runtime e2e pass.

**English** · [中文](./README.md)

---

## Why this plugin exists

Three prior plugins of this kind were installed on this machine, and all three failed the same way:

| Plugin | Outcome |
|---|---|
| `dsh-session-xc` | Feature-complete, but its delete path never drove the host lifecycle → **ghost sessions**; every DSH upgrade needed a fresh local patch |
| `dsh-session-manager` | Its host half was written against an old contract (`list()` returning a header array), so on current hosts it **silently did nothing**: delete only hid rows without removing files, restore always returned 404, and both reported `200 ok` |
| `@michengai/dsh-archive-manager` | **Took over** the official `workspace` and `session-projection-cache` rows and replaced their implementations → a half-installed/half-removed state meant "native row disabled + replacement not mounted = nothing works" → **DSH refused to boot**; it also shipped a self-updater that rewrote profile configuration |

This plugin turns those three lessons into design constraints.

## Hard design constraints

1. **Consume native services; never replace them.** It never `disabled`s a native row and never takes over `workspace` / `session-projection-cache` / `ui-workspace`. The worst case is a **missing feature**, never a DSH that will not boot. `install.mjs` re-checks this on every run and refuses to write when violated.
2. **No self-updater.** Upgrades are performed by the user, so cooling-off periods and code review stay in human hands.
3. **No DOM injection.** The client half only uses the official `settings.section` slot (an additive slot with `replaceRisk: none`).
4. **Fail-soft and fail-loud are separated.** A single cleanup failure does not block the main flow; but "delete" either really deletes or returns an explicit error — **"looks deleted but is not" is never acceptable**.
5. **`stat`-verify before deleting.** Path derivation lives in `lib/paths.js`, the only code with a real risk of deleting the wrong thing.
6. **Never silently discard trash entries.** Capacity and retention are only measured and reported; eviction requires explicit human confirmation.

## A key decision: the trash must live **outside** `sessions/`

The host scanners do not filter dot-directories:

```js
listProjectDirs: entries.filter(e => e.isDirectory())   // no dot filter
listSessionDirs: entries.filter(e => e.isDirectory())   // no dot filter
```

And `listArtifacts` contains:

```js
if (ids.has(header.id)) throw new Error(`duplicate JSONL session id ... appears in multiple project directories`)
```

The consequence is concrete: **if the trash keeps a copy of some id while that id also exists elsewhere (not yet deleted in place, or left in a historical directory), DSH fails to start.** `checkRootEncoding()` also walks every project/session directory under the root for encoding validation, so trash leftovers get swept into that too.

The trash therefore lives **outside** the `sessions` root but on the **same device** (under `~/.dsh`), so `rename` takes the atomic fast path with zero copying:

```
~/.dsh/session-archive/
├── index.json                             # cache / human inspection only; each entry is its own source of truth
└── trash/
    └── <epochMillis>-<sessionId>/          # timestamp prefix = deletion order, sorted for free
        ├── session.v<N>.jsonl[.zstd]       # the whole original session directory moved in
        ├── session.lock
        └── .dsh-archive-meta.json          # per-entry metadata travels with the directory
```

## Trash management policy

| Dimension | Default | Behaviour when exceeded |
|---|---|---|
| Entries | 100 | **No automatic deletion**; marked "needs cleanup", the UI explains and offers one-click cleanup of the oldest N |
| Total size | 2 GB | Same |
| Retention | 30 days | Same |
| Single entry | 200 MB | Refuses the move; offers an explicit hard delete instead |

**No automatic eviction.** The whole point of a trash is "I can still get it back if I deleted it by mistake"; silently dropping the oldest entries would turn a recovery guarantee into a lottery.

- **Check before deleting**: crossing a limit returns `trash-full`, and the UI proposes which entries to clear first (with title/time/size).
- **After each delete / at startup**: expired entries are only **counted**, never deleted; a badge appears at the trash entry point.
- **Low disk space**: the delete is refused up front rather than performed and regretted.

## Operation semantics

- **Delete** (archived view → Delete) ⇒ files move into the trash; the session is removed from the archive set **and from workspace accounting**
  (accounting must be detached, otherwise the file is gone but the accounting remains, leaving a ghost row).
- **Restore** (trash → Restore) ⇒ files move back to their **original path** and the session is **re-attached to its original workspace**;
  it returns **unarchived**, so it appears in the normal sidebar (not the archive list).
  If the id has been reused or `createdAt` does not match, the restore is **refused** and never overwrites anything.

## Restore semantics (three cases)

| Case | Test | Action |
|---|---|---|
| Normal | `original.sessionDir` exists and is empty; no log with the same id exists | Move the directory back → clear the archive mark |
| Original directory gone | The parent (project) directory does not exist | Recreate the project directory from `header.cwd` and move it back |
| **Id already reused** | The existing log's `createdAt` ≠ the recorded value | **Refuse to restore** (`id-reused`), never overwrite existing data |

## Directory layout

```
patches/@lakersoul/dsh-session-archive/
├── package.json              # includes icon / exports (locale, icon) / files
├── cordis.patch.yml          # inserts only its own row, disables nothing native
├── install.mjs               # idempotent install/uninstall (enforces the "no native row disabled" invariant)
├── icon.svg                  # 36×36 plugin icon (marketplace / Settings display)
├── locale/{en,zh}.json       # meta.title / meta.description / meta.detail
├── docs/
│   ├── DETAIL.md             # detail document (a single image line)
│   ├── DETAIL.zh.md
│   └── preview.svg           # 640×300 feature preview (text-free, light/dark safe)
├── lib/
│   ├── index.js              # host: 8 /api routes + the delete pipeline
│   ├── paths.js              # ★ path derivation (the only code that can delete the wrong thing)
│   ├── archive-list.js       # archive list assembly (including title backfill)
│   ├── unarchive.js          # unarchive (native-first, with fallback)
│   ├── trash.js              # trash pure logic (capacity / metadata / identity checks)
│   ├── trash-io.js           # trash file operations (per-file rename + reverse rollback)
│   └── client.js             # client: the settings.section page
└── test/                     # unit/host suites + e2e (see "Tests")
```

## Development phases

| Phase | Scope | Status |
|---|---|---|
| **P0** | Package skeleton, composition layer, `install.mjs`, `lib/paths.js` + unit tests, host apply skeleton | ✅ done |
| **P1** | Host read-only: archive list (`lib/archive-list.js` + `list` route) | ✅ done |
| **P2** | Host restore: `unarchive` (`lib/unarchive.js` + route, including stale marks) | ✅ done |
| **P3** | Host delete: the full trash soft-delete chain (`lib/trash.js` + `lib/trash-io.js` + routes + ghost regression tests) | ✅ done |
| **P4** | Client UI: the `settings.section` page (three tabs + two-step confirmation + capacity hints) | ✅ done |
| **P5** | Hardening: configurable capacity, manual batch cleanup, content-integrity tests, documentation | ✅ done |

## Verified / unverified boundary (honest list)

**Verified against real mechanisms** (no DSH restart required):

| Area | How |
|---|---|
| Path encoding matches the host | Literal-directory fixture test (`paths.disk.test.mjs`) plus an e2e check of the host-created session directory |
| Disk effects of the delete pipeline, failure rollback | Real temporary directories (`trash-io.test.mjs`, `ghost-regression.test.mjs`) |
| The id is entirely gone from the sessions tree after deletion | Recursive scan of real directories (`ghost-regression.test.mjs`) |
| Content integrity (delete → restore byte-identical) | Real file I/O (`hardening.test.mjs`) |
| **The profile configuration that install/uninstall rewrites** | Full lifecycle in a sandboxed profile (`install.test.mjs`) |
| **The real `dsh` loader composes the plugin row** | Isolated `DSH_HOME` + `dsh --dump-config` (`composition.test.mjs`) |
| Client bundle format and slot contract | Real client code executed under a mock environment in Node (`client.test.mjs`) |

**Verified in a real DSH runtime** (`npm run e2e`) — a real web instance is started in a **fully isolated `DSH_HOME`** (on a different port; the running instance is never touched), the plugin's `/api` routes are called for real using the `dsh` launch token exchanged for a browser session cookie:

| Check | Result |
|---|---|
| Plugin mounts in a real runtime, all 10 routes register | ✅ |
| `workspaceRegistry.state.archivedSessionIds` readable at runtime | ✅ |
| All dependent services available (connection / registry / persistence / sessions / projectionCache / agents) | ✅ |
| launch token → cookie authentication chain | ✅ |
| Cross-site `Origin` rejected by the official auth fence (403) | ✅ |
| Unauthenticated / missing-parameter requests fail loud (400 / 404), never fake success | ✅ |
| **Full round trip**: a real session artifact deleted → trashed → restored, **byte-identical** | ✅ |
| Client half: registered in the boot manifest, `client.js` in a preload batch, delivered bundle contains the plugin code in `__ModuleLoader__` form with the settings section id | ✅ |
| **Live session path** (deleted after being opened, via `detachEntered`): no longer live afterwards, restorable, byte-identical | ✅ |
| Restore re-attaches to the original workspace (`reattached: true`, covering `createCanonical` / `attachSession`) | ✅ |
| Projection-cache residue scan reaches the real storage domain; permanent purge removes the matching cache record | ✅ |

**Browser rendering** has been confirmed by the user on a real page (the tabs appear; archive / delete / restore / purge all work).

### Known limits unrelated to the implementation

- Session artifacts must use the **canonical layout** `session.v<N>.jsonl[.zstd]`. The legacy flat layout `session.jsonl.zstd`
  is rejected by the host's own backend (`legacyLayout`), and this plugin does not handle it either.
- **DSH 0.3 agent-owned sessions**: when `sessionData` is present, ownership is checked first. If `agents` is unreadable or throws,
  deletion fails closed with `session-ownership-unknown` (503); if `agents` still holds the session (including idle handles), it
  returns `session-agent-owned` (409) before any filesystem operation. Release the owner or restart DSH, then delete as a cold session.
  In the legacy path only a running session returns `session-running` (409), but an `agents.get()` failure is also fail-closed.
  The list response marks such archived sessions with `agentOwned`, and the settings page pre-disables their delete button.
- **Projection-cache residue**: DSH's `session_projcache` has no built-in eviction/retention API. Deleting into the trash and
  restoring keep the cache (restoring needs its `title` and other projections). Only a successful permanent purge tries to
  clear the matching cache record by id. The settings page's Cache residue tab scans orphan records (no persisted body,
  no live session, and no trash entry), shows estimated size, and requires explicit user confirmation; each requested id
  is re-validated as an orphan before deletion.
- Archived session **titles** come from log backfill: live sessions use `sessionTitle` (zero cost), cold sessions use
  `sessionQuery.observeSession()` (the host caches by revision). To bound the cost, **at most 24 cold sessions are
  backfilled per list call**; the rest fill in on later calls, and the UI falls back to the sessionId when a title is unavailable.

## Host interfaces depended on (for upgrade triage)

`lib/paths.js` replicates **internal** (non-exported) functions from `@deepseek-ai/dsh-session-persistence-jsonl`:
`encodeSegment` / `projectKey` / `projectDir` / `sessionDir` / `logPath`. `paths.disk.test.mjs` self-checks them against
a literal temporary fixture; `npm run e2e` creates a real session in an isolated `DSH_HOME` and verifies the host-created directory.

The remaining interfaces are **internal fields, not public API** — the main risk surface of this project:

| Purpose | Interface | Risk |
|---|---|---|
| Read/write the archive set | `workspaceRegistry.state.archivedSessionIds`, `.setState()`, `.enqueueOperation()` | medium |
| Detach workspace accounting | `WorkspaceEntity.detachSession(id)` | low (public) |
| Projection-cache residue cleanup | `storageDomain.get('session_projcache').table('sessions')` (preferred; `keys/get/delete`); falls back to `sessionProjectionCache.table` when unavailable | **high** (internal diagnostic surface; DSH 0.3 exposes no public delete API) |
| Publish removal | `sessions.get/flush/liveEntryFor/detachEntered` (live)<br>`sessionPersistence.open` → prepare/enter/announce (cold) | low |
| Locate a session directory | `sessionPersistence.locate()` (**not exported**) → falls back to computing the path | **high** |

## Environment variables

| Variable | Effect |
|---|---|
| `DSH_HOME` | DSH home (auto-detected, consistent with `dsh` itself) |
| `DSH_SESSION_ARCHIVE_ROOT` | Overrides the trash root (default `<DSH_HOME>/session-archive`). Used for test isolation or to move the trash to another disk. |
| `DSH_SESSION_ARCHIVE_LIMITS` | JSON override of the capacity policy, e.g. `{"maxEntries":50,"maxBytes":1073741824,"retentionDays":14,"maxSingleBytes":104857600}`. Invalid values fall back to the defaults — **a typo in configuration must never damage data**. |

## API endpoints

All live behind the official `/api` fence (`isTrustedApiRequest` + cookie auth) and accept `POST` only:

| Endpoint | Purpose |
|---|---|
| `sessionArchive.list` | List archived sessions (including stale marks as `state:'missing'`) |
| `sessionArchive.unarchive` | Unarchive (stale marks are only cleared with `allowStale:true`) |
| `sessionArchive.delete` | Delete into the trash (running / agent-owned: 409; ownership unknown: 503) |
| `sessionArchive.trash` | List the trash (including a `broken` entry report) |
| `sessionArchive.restore` | Restore from the trash to the original location |
| `sessionArchive.purge` | Permanently remove one entry (irreversible) |
| `sessionArchive.purgeExpired` | Batch cleanup; requires an explicit `sessionIds` / `oldestCount` / `onlyExpired` |
| `sessionArchive.cacheResidue` | Read-only projection-cache residue scan: no body, live session, or trash protection; returns count, estimated bytes, and sessionId list |
| `sessionArchive.purgeCacheResidue` | Explicitly clear selected cache residue (`sessionIds`; each id is re-validated as an orphan before cache-only deletion) |
| `sessionArchive.repairOrphans` | Re-attach sessions that exist on disk but are accounted by no workspace (idempotent) |

## Install

From npmjs (package name `@lakersoul/dsh-session-archive`; the unscoped `dsh-session-archive` is owned by another maintainer):

```bash
dsh plugin --profile web add @lakersoul/dsh-session-archive
```

Source / local-link installation:

```bash
node install.mjs --dry-run     # preflight: print the changes only
node install.mjs               # the regular bundle channel (automatic backups)
node install.mjs --remove      # uninstall
```

**Restart DSH** afterwards (bundles are read at startup). Defaults to `${DSH_HOME:-~/.dsh}/profiles/web` (override with `--profile <dir>`; uses directory junctions on Windows and symlinks on POSIX).
An existing unscoped local installation (`dsh-session-archive`) is migrated to the new package name on the next `node install.mjs` run; the old dependency, bundle entry, link, and manual insert block are removed.

## Version compatibility

**Fully verified on DSH 0.3.0-rc.1** (previously 0.2.2-rc.5 / 0.2.0-rc.2 / 0.1.7-rc.2 / 0.1.5-rc.2).

Host interfaces depended on (each was checked to exist with an unchanged shape):

| Service / interface | Purpose |
|---|---|
| `connection.fetch.register({path, methods, requestBody, fetch})` | Register `/api` routes (paths must match `ENDPOINT_SEGMENT_PATTERN`) |
| `workspaceRegistry.{list,get,resolveByPath,state,setState,enqueueOperation}` | Archive set read/write (through the serial queue) |
| `workspace.{record.sessionIds,record.path,attachSession,detachSession}` | Accounting for delete/restore |
| `registry.unarchiveSession()` | Unarchive (**preferred**, it emits `workspace/session-unarchiving`) |
| `sessionPersistence.{list,root,stat}` | Session enumeration and path derivation |
| `sessionData` (existence probe only) | Detect the DSH 0.3 ownership model: when present, deletion requires readable `agents` and refuses agent-owned sessions |
| `sessions.{get,detachEntered}` / `agents.get(id)` | Running-state / ownership detection and detaching |
| `sessionTitle.get(session)` / `sessionQuery.observeSession(id)` | Title resolution (live / cold) |
| events `session/disposed` → `api-session/removed` | Tell the browser to drop a row |
| `sessions.{prepare,enter,announce,liveEntryFor,detachEntered}` | Detaching live sessions (deleting a session you opened) |
| `registry.createCanonical` / `workspace.attachSession` | Re-attach on restore |
| client `ctx.get('sessions').refresh()` | Re-list core sessions after a restore |
| client slot `settings.section` | Render the settings page |

### DSH version requirement (`engines.dsh`)

The top-level `engines` in `package.json` declares both:

```json
"engines": {
  "node": ">=20",
  "dsh": ">=0.1.5-rc.2 <0.4.0-0"
}
```

- DSH 0.3.0-rc.1's app-boot reads **top-level** `engines.dsh` before installation, profile startup,
  and recomposition (not an `engines` object inside `dsh`; `dsh` keeps only `bundle` and `client`).
  When present, this range alone decides compatibility and DSH peer dependencies are ignored;
  empty or invalid ranges are incompatible.
- DSH evaluates it with `semver.satisfies(runtimeVersion, range, { includePrerelease: true })`,
  so prerelease versions participate. The earlier claim that no static range could express
  "any rc" applied to node-semver without `includePrerelease` and is no longer true for this check.
- The lower bound is the oldest verified version, `0.1.5-rc.2`; `<0.4.0-0` blocks 0.4 and its
  prereleases until that series is validated. Extend the range after validating a new DSH series.
- `engines.node` is this package's own Node floor (`>=20`); DSH 0.3.0-rc.1 itself requires
  `^24.22.3 || >=26.13.1`, and the DSH requirement governs actual execution.

## Tests

```bash
npm test                 # 12 self-contained unit/regression suites (DSH installation not needed)
npm run test:host        # 1 host assembly suite (needs an installed DSH, isolated DSH_HOME)
npm run test:all         # unit + host (does not include e2e)
npm run coverage         # unit-tier coverage (Node's built-in V8 coverage)
npm run e2e              # real DSH runtime end-to-end (54 checks, isolated instance, ~1–2 min)
```

The default `npm test` runs only suites that do not need a local DSH installation and requires no session-fixture environment variables. `npm run test:host` needs an installed DSH: it assembles the plugin with the real loader in a temporary `DSH_HOME`; when `DSH_BIN` is unset, it resolves from PATH or the default path.
`npm run e2e` additionally starts a real web instance, so it is separate from the two tiers above. It creates its own session inside the isolated `DSH_HOME` through the test harness and does not read external session samples; it still needs DSH and the `node_modules` of a usable profile, and it does not modify the real profile or a running instance.

All 13 default suites now use Node's built-in test runner (`node:test`) and are invoked directly with `node --test`; `test/support/` holds shared temp-dir, DSH CLI, and mock-context helpers.

Test environment variables:

| Variable | Used by | Description |
|---|---|---|
| `DSH_BIN` | `composition.test.mjs` / e2e | Optional DSH CLI entrypoint. On Windows, point it at the `lib/bin.js` from the DSH package; otherwise it is resolved from PATH (non-`.js` commands go through the shell on Windows). |
| `SA_REAL_PROFILE` | e2e | Optional real web profile whose `node_modules` is linked; defaults to `~/.dsh/profiles/web`. |
| `SA_E2E_PORT` | e2e | Optional port for the isolated instance; defaults to `4092`. |

## Cleaning up runtime data after uninstalling

```bash
rm -rf ~/.dsh/session-archive      # trash + index (permanently discards trash contents)
```

Archive state lives in `~/.dsh/storages/workspace.json` under `archivedSessionIds` (owned by the host; uninstalling this
plugin does not affect it).

## License

MIT
