---
name: vscode-titan-development
description: Build, test, review, and package the vscode-titan extension and its standalone Titan language server. Use for this repository's LSP protocol, compiler bridge, project cache, editor client, syntax grammar, packaging, or GitHub Project workflow.
---

# vscode-titan development

Treat [../../plans/bootstrap.md](../../plans/bootstrap.md) and
[Titan issue #91](https://github.com/mascarenhas/titan/issues/91) as the scope
contract. Use GitHub Project 2 as the live Kanban record.

## Establish the environment

Read the sibling `../titan/.agents/skills/titan-programmer/SKILL.md` before any
Titan source work. Add `titan-tester`, `titan-async`, `titan-ffi`, or
`titan-pegs` when their boundaries apply. Use the installed SDK selected by
`TITAN_PREFIX`, or by `titanc --print-root` on `PATH`. Consumer builds must not
bootstrap Titan or require its checkout, and never modify the SDK. Building and
C-header analysis also need LLVM/Clang 23. Keep test tools such as Busted out
of an SDK that will be packaged.

For packaging, provision the matching browser SDK (`luarocks install titan-browser`,
or the offline companion archive) in the packaging SDK before running the
consumer build. Follow
[native-build.md](../../../docs/native-build.md#the-browser-target-pack)
for exact verification, the scoped offline browser test and the pinned
`wasi-sdk` 34 lane. Never package the small checked-in protocol fixture.

Before changing code, identify the board issue that owns the work and its
acceptance criteria. If the unit is still broad, split it into board-sized
issues and record dependencies before implementation.

## Preserve the runtime boundary

The deliverable is one native language-server executable over stdio. It links
the SDK's `titan` and `titan-compiler` libraries dynamically and calls the
compiler through typed imports, so there is no Lua boundary between them. Keep
the boundary narrow all the same:

1. import `titan-compiler.*` only from `server.compiler_bridge` (tests may
   import it to check the bridge against the compiler);
2. convert compiler values to the bridge's own records before they leave it;
3. never persist a compiler value;
4. hold the `compiler_scheduler` permit while using the compiler.

A library's public interface is what the SDK exports. When the server needs
something the compiler does not export, ask for it in Titan instead of
reaching into its Lua modules or reimplementing it; toolchain discovery in
`loader.titan` is the one exception so far.

The `.d.ts` bindings generator is still Lua (`dts.titan` calls it). It is the
only code that needs `package.path`, `package.cpath` or `lua.require`.

Test missing and incompatible SDKs as root failures: the message names the
missing file and the other roots keep working.

## Keep the protocol reusable

- Put all language semantics in the Titan server; the Node extension is a thin
  launcher/client.
- Reserve stdout for `Content-Length` framed JSON-RPC. Log only to stderr.
- Treat JSON byte lengths, LSP UTF-16 positions, and URI/path conversion as
  explicit boundaries with focused tests.
- Advertise only implemented capabilities.
- Definition, references, rename, folding and diagnostics use disk files.
  Completion consumes immutable open/change captures. Hover continues private
  analysis after completion activates it, retaining mapped untouched occurrences
  during debounced refresh and save/watcher handoff. Use
  [completion.md](../../../docs/completion.md)
  for its input, preparation, TEMP and cancellation ownership contracts.
- Attach project generations to asynchronous work. Reject superseded captures
  and require exact inputs for fresh results. Completion may serve bounded
  provisional compiler candidates under the documented completion policy.

## Project and cache rules

Match `titanc --tree` module discovery, including folder modules. The compiler
bridge keeps the modules a worker has checked and rechecks only what changed:
an edit rechecks its own module, and its importers only if its public interface
changed. SQLite keeps the facts of unchanged modules; an incompatible cache is
discarded without migration, so raise `SCHEMA_VERSION` when a table changes.

Declaration identities are names, never byte positions, because an importer's
saved rows outlive edits to the file they refer to.

Project watchers cover `.titan` creation, changes, and deletion. They never
watch external trees. Revalidate an encountered external import from its exact
source/provider provenance, from where its name could now be found, and from
its C-header bytes and include-search candidates. Propagate invalidation
through immediate importers only when a module's public manifest changed.

Definition navigation stays inside project source and excludes foreign
declarations. Completion is a separate unsaved pipeline: preserve source-private
visibility, actual receiver/ffi lookup and the distinct foreign type namespace.
Read the sibling `titan-completion` skill when changing its compiler boundary.
Capture the completion baseline with semantic publication; never use mutable
graph work rows as a saved baseline. Selection reads indexed scalar facts under
one connection lease. Add deterministic held/free compiler-permit tests and
measure preparation separately from SQL selection. Keep other navigation and
diagnostics saved-file-only. Completion
callables retain declaration names and specialized types in scalar presentation;
keep identifiers as labels/filter text and honor snippet/label-details capabilities
and insertion preferences. Fresh hover publication requires exact session/version/contributor/generation
identity. Retained hover keeps its original provenance and maps untouched spans
conservatively through at most 64 edits per contributor, checking complete token
bytes and boundaries. Superseded requests, edited tokens and reopened sessions
are rejected. Keep the preceding accepted artifact through unusable rebuilds and
saved publication; queue a 200 ms debounced full-source refresh against the new
baseline. Never infer hover from provisional completion candidates or saved
coordinates against differing dirty text.

## Verification and delivery

Keep tests beside the layer they prove:

- Titan unit tests for JSON, framing, positions, compiler conversion, graph
  behavior, and feature queries;
- Titan transcript/integration tests for the compiled server;
- JavaScript unit tests for client options, executable resolution, and manifest
  wiring;
- extension-host smoke tests for activation and process lifecycle.

Use focused gates during development and the Makefile's complete gate before
delivery. For a direct focused `titanc` invocation, use `--tree src` with an
owned `--output` directory; objects must not go beside authored
Titan modules. Inspect the VSIX contents and
the executable's native dependencies.
Update Project status/priority/size with `gh`, then work in a focused branch,
stage exact paths, and open a PR only when the owned acceptance criteria are
satisfied. Leave the PR open for maintainer review. The direct-commit allowance
was limited to initial repository development and is retired; do not merge a PR
or commit or push directly to `main` unless the maintainer explicitly authorizes
that exact action.

If the compiler needs changes, work in a new branch under `../titan`, preserve
its existing compiler behavior for `titanc`, run its own focused and broad
tests, and defer its PR until the extension/server work is wrapped. Leave the
compiler PR open for maintainer review; opening it does not authorize merging
it.

## Compiler syntax updates and architecture review

Use the requested compiler release in CI; select a compatible installed
SDK for local development.
Treat source syntax, saved-source fixture strings, hover text, semantic spans,
TextMate scopes and editor bracket/indent rules as separate migration surfaces.
Assert scopes for each newly introduced identifier position, including contextual
keyword names in declarations and constructor labels. Test nested types, values,
comments and strings so delimiter state does not leak into subsequent code.
Do not rewrite SQL, embedded Lua or other string payloads as Titan syntax.
Compare production string payloads after automated migrations and validate the
result with the compiler parser and semantic/protocol tests.

Read the compiler's current `syntax`, `checker` and `types` modules before
changing the bridge. Foreign type names live in a distinct C namespace and do
not acquire ordinary Titan definition-navigation targets. Hover types come from
the checked expression, including the type arguments it was applied to; do not
infer missing ones from source text.

For multi-part unions, follow [semantic-features.md](../../../docs/semantic-features.md).
Keep part identity
qualified by its variant; a named-pattern alias is a separate local binding.
A shorthand pattern selects a part and declares a local at the same span: rename
must expand it to `alias = part` when either side changes. Preserve that dual
meaning in saved SQL facts and invalidate incompatible caches. Prefer direct
parts for variant-only wrapper data; retain records with independent APIs,
methods or shared mutable ownership, following
[Server data models](../../../docs/semantic-features.md#server-data-models).

Architecture reviews should examine the entire server. Configuration flow is
one example: trace environment inputs and project configuration to the compiler
owner, its resolver contexts and cache identity. Prefer one accepted normalized
snapshot and one production composition path. Remove repeated discovery,
parallel loader implementations, copying adapters and per-node allocations
where ownership permits. Preserve the deliberate rescan after watcher
registration, short SQL publication transactions, cancellation cleanup and
snapshot isolation. Prefer record-owned conversions over new forwarding layers.

For performance changes, retain a fixed executable and isolated saved-source
snapshots for both Titan and vscode-titan. Use the workspace-cache benchmark's
`--startup-only` mode for cold and unchanged-process-restart comparisons. Record
cache state, diagnostic success, warm work avoided, compiler/source revisions
and host-load limits. Keep failed runs as failed evidence.

GitHub-hosted CI runs one job each on Linux x64, macOS arm64, and Windows
x64; see [the platform gates](../../../docs/native-build.md#continuous-integration).
The jobs resolve the latest matching `0.7.x` `titan` and `titan-browser` rocks
from LuaRocks `manifest-5.5`, provision pinned `wasi-sdk` 34.0, Binaryen 133,
and Node 26 (`TITAN_NODE`), install a `validation` SDK, and verify both native
and browser semantics on every run. Key the SDK cache on resolved LuaRocks
versions, profile, OpenSSL mode, browser tool digests, platform toolchain, and
absolute prefix. Select the SDK with `TITAN_PREFIX`. PR/push CI builds
disposable packages for inspection and uploads no VSIX or server artifacts;
`.github/workflows/release.yml` builds and publishes 5-platform `production`
VSIXs plus `SHA256SUMS` on `v*` tags.
Unix native tests compile once and run in two shards. Maintain the module
inventory in `scripts/run-server-tests.mjs` when adding a test owner, and
inspect both shard outcomes and their selected counts. Windows uses the
unfiltered aggregate through `scripts/build-windows.mjs`.

## Native production line coverage

Use `make server-coverage`, or its `server-coverage-build` and
`server-coverage-run` phases, with the exact pinned Titan compiler. Follow
[coverage.md](../../../docs/coverage.md). `titanc --test --coverage` embeds its
source inventory; ordinary aggregate execution resets counters and reports after
successful tests and cleanup. The compiler writes the annotated, LCOV and
Cobertura reports itself; no gcov or gcovr is involved.

Discover project production roots from authored modules, including unused roots
and folder contributors. Reserve `tests`, `test_*` and `*_test` basenames for
test owners/support. The compiler automatically excludes source modules owning
top-level `test_` functions; prebuilt stdlib modules and native dependencies are
unmeasured. Check selected object metadata against discovered production roots
so a skipped production module cannot silently shrink the denominator. Do not
maintain a hardcoded list of production module names.

Compile in a separate source/build tree. Compiler-owned `.coverage` outputs are
separate from ordinary objects, so release builds need no artifact swapping or
coverage cleanup. Repeated direct runs reset their own counters; independent
concurrent sessions need separate trees. Preserve test exit status, run the
native aggregate unfiltered, and join test-owned children before reporting.
There is no separate seal/run/report coordinator or report merger. Measure
native tests; actual-server protocol, Extension Host and packaging gates remain
ordinary validation because automatic standalone reports write to stdout.
Local reporting never uploads. CI retains reports/logs without shipping
binaries. Add behavior tests for useful uncovered paths in their existing owner;
line coverage is not branch or behavior coverage and needs no arbitrary initial
percentage threshold.

## Incremental native builds

Read [native-build.md](../../../docs/native-build.md) before changing native
build commands. One `titanc --tree src --output ... --source-first --incremental`
invocation owns the requested module graph, object and link certification,
folder membership and parallel scheduling. Make owns test prerequisites,
packaging and test execution, not module dependencies or SDK/header/configuration
inventories. Native, protocol and coverage tests also require the framed Titan
router-worker peer: Titan owns its graph in a separate output tree under
`BUILD_ROOT`; its executable is never installed or packaged.

Use `make -j2 server server-test-build`; `TITAN_JOBS` or `TITAN_FLAGS=--jobs=N`
bounds the compiler, which joins supported parent Make jobservers.
`server-objects` and `server-test-objects` stop before linking. Test builds add
`--test --no-uv-bootstrap`. Use the ordinary
installed provider, including compiled `titan.test`, without installed test
sources or a special support module. Pass native C helpers with `--c-source`
and link-only policy through explicit compiler switches.

Keep server and test output trees separate, and keep test execution's two
shards independent of compilation. The small incremental application smoke
checks a no-op and leaf-body edit; exhaustive compiler certification contracts
belong in Titan. Run the smoke and complete application gate before delivery.
The selected SDK decides the build profile: use a validation SDK for tests and a
production SDK for releases. Independent Make processes need separate
`BUILD_ROOT` values and server destinations because packaging is outside
compiler locks.
