# Using the Standalone Language Server

`titan-language-server` is a native stdio LSP router that supervises isolated
per-root worker processes. Use it directly from Neovim, Helix, Emacs, `omp`,
Codex, or custom tooling.

## Installing and compiler discovery

Build and install the executable from a checkout:

```sh
make -j2 server
make install-server INSTALL_PREFIX="$HOME/.local"
```

`install-server` installs `bin/titan-language-server` alongside the repository,
Titan, and third-party licenses under `share/doc/titan-language-server`. It
does not copy the Titan providers or any other SDK file.

### Why the compiler stays in the SDK

The native executable embeds Lua 5.5 and the Titan runtime and exports the Lua
C API. At run time it loads the SDK's standard-library provider (`titan.so`)
and compiler provider (`titan-compiler.so`; `.dll` on Windows) from
`lib/titan/0.7`, and the compiler runs the SDK's Clang query worker
(`libexec/titan/0.7/query`) for C imports. Only the TypeScript bindings
generator (`titan-compiler.dts`) and its LPegLabel dependency load through
Lua. Keeping the compiler in the SDK lets one executable serve multiple
installed Titan `0.7` SDKs across workspace roots without rebuilding the
server; C-header analysis needs LLVM/Clang 23 on `PATH` or in `TITAN_CLANG`.

### Environment variables and CLI options

Configure the server environment to point at an installed Titan `0.7` SDK:

```sh
export TITAN_ROOT="$HOME/.local/titan"
export TITAN_PATH_0_7="$TITAN_ROOT/lib/titan/0.7"
export TITAN_LS_LUA_PATH="$TITAN_ROOT/share/lua/5.5/?.lua;$TITAN_ROOT/share/lua/5.5/?/init.lua"
export TITAN_LS_LUA_CPATH="$TITAN_ROOT/lib/lua/5.5/?.so"
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `TITAN_ROOT` | found through `titanc --print-root` on `PATH` | Default Titan SDK prefix supplying the target packs (`lib/titan/0.7`, `lib/titan-browser/0.7`), their headers, and the C query worker |
| `TITAN_PATH_0_7` | `!;!/../lib/titan/0.7`, then `TITAN_ROOT/lib/titan/0.7` | Titan provider path from which the server loads `titan` and `titan-compiler`; set it to the SDK's `lib/titan/0.7` so no other installation's providers load |
| `TITAN_CLANG` | `clang` on `PATH` | LLVM/Clang 23 driver used for C-header analysis |
| `TITAN_LS_LUA_PATH` | `./?.lua` | Complete `package.path` template for the `titan-compiler.dts` Lua modules, used verbatim without `;;` expansion (ambient `LUA_PATH` is ignored) |
| `TITAN_LS_LUA_CPATH` | `./?.so` (`./?.dll` on Windows) | Complete `package.cpath` template for LPegLabel, used verbatim (ambient `LUA_CPATH` is ignored) |
| `TITAN_LANGUAGE_SERVER_LOG_LEVEL` | `info` | Structured stderr log level: `off`, `error`, `info`, `debug`, or `trace` (invalid values log `logging.invalid_level` and use `info`) |
| `TITAN_LS_TRUSTED_ROOTS` | empty | OS path-list (`:` on Unix, `;` on Windows) of absolute directories whose roots may honor `compiler_root` |
| `TITAN_LS_MAX_WORKERS` | `4` | Maximum concurrent worker processes (overridden by `initializationOptions.maxWorkers`) |

Supported command-line options (`parse_options` in
[`src/titan_language_server.titan`](../src/titan_language_server.titan)):

- **Default (`[--exclude-child-root PATH]...`):** Runs the multi-root LSP router
  over stdio. Optional repeatable `--exclude-child-root` arguments seed
  router-level child exclusions for strict descendant workspace folders.
- **`--print-paths` (`[--compiler-root PATH]`):** Prints resolved
  `package.path=...` and `package.cpath=...` to stdout and exits `0` without
  starting an LSP session.
- **`--worker --root PATH [--compiler-root PATH] [--target native|browser] [--exclude-child-root PATH]...`:**
  Internal single-root mode spawned by the router; clients always launch the
  default router mode. Repeatable `--exclude-child-root` arguments exclude
  strict descendant workspace folders from a parent worker's binding-generation
  ownership.

### Stdout framing and stderr logging

`stdout` is reserved exclusively for `Content-Length`-framed JSON-RPC 2.0
messages. All diagnostic output goes to `stderr` as newline-delimited JSON
records prefixed with `titan-language-server ` (`format` in
[`src/server/logging.titan`](../src/server/logging.titan)):

```text
titan-language-server {"level":"info","event":"server.start","root":"/path/to/project","log_level":"info"}
```

Unstructured native dependency errors also go to `stderr` without corrupting
the JSON-RPC stream.

## Connecting an LSP client

Launch `titan-language-server` over stdio with UTF-16 position encoding
(`positionEncoding: "utf-16"`). The server advertises definition, implementation
(`textDocument/implementation`), references, rename, hover, folding ranges,
unsaved-buffer completion (trigger characters `.` and `:`, full document sync
with `save.includeText: false`), pull diagnostics (unless disabled), and dynamic
workspace folders (`initialize_result` in
[`src/server/lifecycle.titan`](../src/server/lifecycle.titan)).

### `initializationOptions`

Pass optional session settings inside `initialize.params.initializationOptions`:

| Option | Type | Default | Meaning |
| --- | --- | --- | --- |
| `insertCallSnippets` | `boolean` | `true` | Emit parameter-name snippet placeholders for callable completions when the client advertises snippet support |
| `pullDiagnostics` | `boolean` | `true` | Advertise `diagnosticProvider` (`textDocument/diagnostic`); set `false` to use pushed `textDocument/publishDiagnostics` exclusively (the VS Code extension sets `false` because `vscode-languageclient` separates pulled and pushed collections) |
| `trustedRoots` | `string[]` | `[]` | Absolute directory paths whose roots may honor `compiler_root`, merged with `TITAN_LS_TRUSTED_ROOTS` |
| `maxWorkers` | `integer` | `4` (or `TITAN_LS_MAX_WORKERS`) | Positive cap on simultaneous live workers |
| `idleTimeoutSeconds` | `number` | `600` | Seconds of idleness before an idle worker is evicted (fractional values accepted) |
| `excludedChildRoots` | `string[]` | `[]` | Absolute directory paths of strict descendant workspace folders owned by separate LSP client sessions; forwarded as `--exclude-child-root` so an enclosing browser-target worker never writes or deletes generated binding outputs inside a child folder |

### Indexing progress and readiness

- **Standard LSP progress (`window/workDoneProgress`):** When the client
  advertises `window.workDoneProgress`, the router sends one
  `window/workDoneProgress/create` request per contiguous indexing period,
  followed by `$/progress` `begin`, `report` updates with saved-file workset
  counts, and exactly one `end`. `end` arrives after the completed generation
  and its diagnostics publish, so any semantic request sent after `end` observes
  that generation without polling. Coalesced follow-up passes keep the active
  token.
- **Custom status (`titan/indexingStatus`):** Every client also receives
  `titan/indexingStatus` notifications (`state`: `"indexing"`, `"ready"`, or
  `"failed"`, `initial`, monotonic `epoch`, optional `generation`, `message`,
  `completed_files`, `total_files`) summarizing all claimed roots.

### Pull diagnostics and freshness barriers

With `pullDiagnostics` enabled, `textDocument/diagnostic` answers from the same
published rows that `textDocument/publishDiagnostics` pushes. Every pull acts as
a freshness barrier: it triggers one coalesced saved-file refresh pass before
returning the report, revalidating dependencies and sibling folder-module
contributors first.

When nothing changed on disk, the barrier performs only a metadata scan,
reuses the existing `resultId`, and returns `unchanged` when
`previousResultId` matches. A cancelled pull returns cancellation; a pull after
a failed pass runs the barrier pass (recovering a repaired project) or reports
the active failure; a `.titan` file outside the project returns an empty report.
See [protocol boundary](server-data-flow.md#protocol-boundary) and
[Chapter 5: Semantic Features](semantic-features.md).

## Multi-root routing and dynamic workspaces

One router session owns the client transport and spawns one isolated `--worker`
child process per Titan root. Each worker keeps its own compiler, SQLite
index, watchers, and caches.

### Root discovery and document ownership

- **Initial roots:** Every `file:` entry in `workspaceFolders` registers a root
  (falling back to `rootUri`, `rootPath`, or the launch directory when
  `workspaceFolders` is absent or empty). Non-`file:` URIs are ignored. Paths
  are canonicalized so symlinked folders share one root.
- **Dynamic folders:** Clients can add and remove roots at any time via
  `workspace/didChangeWorkspaceFolders`. Initial roots activate up to
  `maxWorkers`; roots beyond the cap and newly added folders stay `inactive`
  until a routed message touches them.
- **Nearest-ancestor routing:** Each document belongs to the most specific owner
  among known roots containing it and its nearest ancestor directory with
  `titan-config.lua`. A nested project isolates into its own worker without
  restarting an outer workspace folder, and an outer container directory (such
  as a monorepo root) spawns no worker until it directly owns a document.
- **Ancestor exclusion handoff:** Before starting a worker for a newly added or
  discovered nested root, the router updates exclusion boundaries on every live
  ancestor worker so the parent finishes any in-flight refresh and relinquishes
  binding-generation authority for that subtree. An ancestor that fails to
  acknowledge or times out is stopped and marked failed before the child worker
  starts; see [ancestor exclusion handoff](server-data-flow.md#ancestor-exclusion-handoff).
- **Unowned documents:** A document with no containing root and no ancestor
  `titan-config.lua` has its notifications dropped and its requests rejected
  with an error naming the file.

### Warm retention, buffer replay, eviction, and crash backoff

- **Warm worker retention:** Removing a folder releases its root
  (`origin: "released"`) without terminating its worker. A released root serves
  only documents claimed by its own `titan-config.lua`. Re-adding the same
  folder reuses the warm worker without re-indexing and replays its diagnostics;
  an enclosing warm worker republishes when it regains documents from a released
  nested folder. Clients that temporarily add sibling checkouts pay cold
  indexing once.
- **Worker cap and idle eviction:** At most `maxWorkers` workers run at once. A
  worker is idle when its root has no open documents, no in-flight requests, and
  no active indexing pass. Idle workers stop after `idleTimeoutSeconds` or when
  capacity pressure requires a slot.
- **Editor buffer replay:** The router retains open unsaved buffers under the
  same size bounds as workers (oversized buffers are delivered as unavailable
  contributors rather than saved bytes). Buffers replay automatically across
  worker restarts, evictions, crashes, and root-ownership transfers, while stale
  diagnostics from any previous owner are cleared.
- **Crash recovery and automatic reloads:** A worker that exits unexpectedly
  fails its in-flight requests and clears its diagnostics until its replacement
  publishes an accepted generation. Three crashes of one root within 60 seconds
  halt automatic restarts until that root's settings change or the client sends
  `workspace/didChangeConfiguration`. Editing `titan-config.lua` without
  changing `compiler_root` or `target` rescans inside the live worker; changing
  `compiler_root`, `target`, or reinstalling the selected SDK restarts only that
  root's worker automatically.

## Per-root SDK selection and trust

Each root can select an installed Titan SDK independently through
`compiler_root` in `titan-config.lua` or in a gitignored
`titan-config.local.lua` beside it:

```lua
-- titan-config.local.lua (ignored by version control)
compiler_root = "/tmp/titan-314/slice-a/prefix"
```

`titan-config.local.lua` may assign only `compiler_root` and overrides any
tracked setting; any other key fails the root. Relative paths resolve from the
root. Native and browser (`target = "browser"`) roots run side-by-side inside
the same router session. See
[project configuration](vscode-extension.md#project-configuration) for all
`titan-config.lua` fields and browser-root requirements.

In standalone sessions, browser roots run the same automatic `.d.ts` binding
synchronization, watching, diagnostics, safe orphan cleanup, `.d.ts` definition
routing, and `.browser.titan` implementation routing as the VS Code extension;
binding generation is skipped when the SDK lacks the `titan-compiler.dts` Lua
modules from `titan-browser`. See [Browser roots](vscode-extension.md#browser-roots).

### Trust policy and SDK validation

Because loading a selected SDK executes its native providers and query worker, the router
honors `compiler_root` only for trusted roots—roots whose canonical path equals
or lies inside a directory from `initializationOptions.trustedRoots` or
`TITAN_LS_TRUSTED_ROOTS`.

An untrusted root declaring `compiler_root` starts no worker: the router
returns a root-scoped error naming the root, setting, and trust options, and
publishes a `configuration` diagnostic on the file that set `compiler_root`
(cleared once trust is granted). Roots without `compiler_root` require no trust
configuration.

Before launching a worker, the router verifies that `compiler_root` contains an
installed Titan `0.7` SDK (`lib/titan/0.7/target.tpk`,
`lib/titan/0.7/titan.so` and `titan-compiler.so` or their `.dll` forms, and
`libexec/titan/0.7/query`, plus `lib/titan-browser/0.7/{target.tpk,titan.a}`
for `target = "browser"`), then starts the worker with `TITAN_ROOT` and
`TITAN_PATH_0_7` naming that SDK so it loads the SDK's own providers. A missing
entry fails only that root with `compiler_root '<root>' is not an installed
Titan SDK: missing <entry>`; a worker that cannot load the SDK's providers
exits, and its root reports the exit. Replacing `target.tpk` or either
provider changes the SDK identity and restarts that root's worker. See
[compiler compatibility](server-data-flow.md#compiler-compatibility).

### Inspecting live workers (`titan/workspaceStatus`)

Send the custom request `titan/workspaceStatus` (no parameters) to inspect every
root known to the router. The response returns `{ "roots": [ ... ] }`, with one
object per root:

| Field | Value |
| --- | --- |
| `root` | Canonical root directory path |
| `origin` | `"folder"`, `"discovered"`, or `"released"` |
| `trusted` | Boolean indicating whether the root falls inside a trusted directory |
| `compilerRoot` | Resolved `compiler_root` path, or `null` |
| `target` | `"native"` or `"browser"` (present once root settings load) |
| `state` | `"inactive"`, `"starting"`, `"ready"`, `"failed"`, or `"evicted"` |
| `failure` | Failure message string (present when failed) |
| `workerPid` | Live worker process ID, or `null` |
| `generation` | Restart generation counter for this root |
| `titanRoot` | Actual `TITAN_ROOT` reported by the running worker, or `null` |

Because `titanRoot` originates from the running worker process itself, it
verifies live per-root SDK isolation directly. The router also logs every root
lifecycle transition to `stderr` with the root path.

## Agent harnesses

### `omp` multi-worktree configuration

Agent harnesses that share one language-server process across sibling checkouts
or compiler worktrees benefit from dynamic `workspace/didChangeWorkspaceFolders`
and warm worker retention. Configure `omp`'s `lsp` tool with `trustedRoots`
covering the parent directory that holds your worktrees:

```json
{
  "servers": {
    "titan": {
      "command": "/home/you/.local/bin/titan-language-server",
      "args": [],
      "fileTypes": [".titan"],
      "rootMarkers": ["titan-config.lua", ".git"],
      "initOptions": {
        "trustedRoots": ["/home/you/work"]
      }
    }
  }
}
```

`omp` inherits `TITAN_ROOT`, `TITAN_PATH_0_7`, `TITAN_LS_LUA_PATH`, and
`TITAN_LS_LUA_CPATH` from the process environment for roots without an override. Each slice under
`/home/you/work` selects its own prefix in gitignored `titan-config.local.lua`,
and `titan/workspaceStatus` confirms which worker and SDK serve each slice.

### Codex

For Codex, the repository includes the skills-only `titan-lsp` plugin and the
one-shot `titan-lsp-query.mjs` client, which handles server launch, readiness
waiting, querying, and clean shutdown. See
[Codex Plugin and Query Client](codex.md).

## Cache layout

Each root persists its SQLite index at `<root>/.titan-ls/index.sqlite3`. C-header
query answers are memoized in the worker process only; there is no persistent
probe cache, and `TITAN_PREFIX` has no effect on the server. See
[workspace storage](sqlite-backend-storage.md#location-and-opening) for cache
schema and invalidation rules.
