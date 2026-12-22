---
name: titan-lsp-query
description: Query saved Titan project files for definitions, references, hover, folding, and rename previews through the standalone Titan language server. Use for read-only Titan code intelligence; do not use it to modify source files.
---

# Titan LSP query

Use the deterministic client at
`scripts/titan-lsp-query.mjs`, resolved relative to this `SKILL.md`. It launches
`titan-language-server` from `PATH`, waits for its initial saved-file index,
performs one query, shuts the server down, and writes one JSON object to stdout.
Server and client diagnostics remain on stderr.

The server loads the Titan compiler and standard library from an installed
Titan `0.7` SDK, and its TypeScript bindings generator from that SDK's Lua
trees; the skill carries neither. Name the SDK in the query process
environment, for example:

```sh
export TITAN_ROOT='/opt/titan'
export TITAN_PATH_0_7='/opt/titan/lib/titan/0.7'
export TITAN_LS_LUA_PATH='/opt/titan/share/lua/5.5/?.lua;/opt/titan/share/lua/5.5/?/init.lua'
export TITAN_LS_LUA_CPATH='/opt/titan/lib/lua/5.5/?.so'
```

Use the actual installation prefix; do not append `;;` or rely on ambient
`LUA_PATH` and `LUA_CPATH` expansion. Keep these variables in the
environment used for every query command. C imports also need LLVM/Clang 23 on
`PATH` or in `TITAN_CLANG`.

Run it with an absolute project root and a project `.titan` file:

```sh
node <this-skill-directory>/scripts/titan-lsp-query.mjs definition \
  --root /absolute/project --file src/main.titan --line 12 --character 8
```

On managed Codex hosts, run this read-only client with
`sandbox_permissions: "require_escalated"` on the first attempt. Node exposes
child stdio as Unix socket pairs, while the workspace sandbox blocks the
socket-kind inspection required by libuv; the server would otherwise fail with
`stdio.parent.kind` before LSP startup. Do not retry inside the sandbox. This
escalation authorizes only the query command and does not authorize source
changes.

The operations are:

- `definition`, `references`, and `hover`: require zero-based LSP `--line` and
  UTF-16 `--character` values.
- `folding`: requires only `--root` and `--file`.
- `rename-preview`: also requires `--new-name`; it returns the server's
  `WorkspaceEdit` with `applied: false` and never changes files.

Titan V1 semantics always come from disk. Ask the user to save relevant files
before querying. Treat a returned rename edit as a preview; apply it only in a
separate, explicitly authorized source-editing step.

One server executable serves every Titan `0.7` SDK: a root's `compiler_root`
selects the prefix whose providers its worker loads, and an incomplete SDK
fails that root with a clear error. Loading a selected SDK executes its code, so export
`TITAN_LS_TRUSTED_ROOTS` (an OS path list) when the queried slice sets
`compiler_root`: this client sends no `initializationOptions`, and an untrusted
selection is refused rather than replaced by another SDK.

Derive the UTF-16 `--line` and `--character` values from the saved text before
each query; never reuse positions computed against an earlier revision of the
file. Foreign type metadata can contribute hover information, but FFI definition
navigation remains outside V1's scope.

The server keeps each root's SQLite index under `<workspace>/.titan-ls` and
memoizes C-header query answers only in memory; `TITAN_PREFIX` has no effect on
it. Use a fresh copy of the workspace only for a deliberately isolated
measurement.
