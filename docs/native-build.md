# Appendix A: Build System, Dynamic Providers, Testing, and Packaging

`Makefile` and [`scripts/build-windows.mjs`](../scripts/build-windows.mjs) own SDK selection, compiler-owned native builds, build profiles, test execution, packaging inputs, continuous integration, and the experimental Windows build. For quick-start commands, see the [README](../README.md); run `make help` for the complete target list.

## SDK selection

The build consumes an installed Titan `0.7` SDK selected by `TITAN_PREFIX`. When `TITAN_PREFIX` is unset, [`scripts/titan-sdk.mjs`](../scripts/titan-sdk.mjs) runs `titanc --print-root` from `PATH`. No Titan checkout or local compiler build is required:

```sh
make -j2 server TITAN_PREFIX="$HOME/.local/titan"
```

The SDK is the `titan` LuaRocks rock (plus `titan-browser` for browser analysis) installed into a Lua 5.5.1 prefix. The build and the server use these parts of it:

| Path | Role |
| --- | --- |
| `bin/titanc` | Native compiler launcher (`bin/titanc.exe` on Windows) |
| `lib/titan/0.7/target.tpk`, `build-profile` | Sealed native target pack and its build profile |
| `lib/titan/0.7/titan.so`, `titan-compiler.so` | Standard-library and compiler providers (`.dll` on Windows), loaded by the server at run time |
| `lib/titan/0.7/include/` | Lua, runtime and dependency headers for C imports |
| `libexec/titan/0.7/query` | Clang C-header query worker the compiler runs for `foreign import` |
| `lib/titan-browser/0.7/` | Browser target pack from `titan-browser` (see [The browser target pack](#the-browser-target-pack)) |
| `share/lua/5.5/titan-compiler/dts.lua`, `lib/lua/5.5/titan_dts_lpeglabel.so` | Self-contained TypeScript bindings generator and Titan's vendored LPegLabel module (zero external Lua rocks) |
| `lib/luarocks/rocks-5.5/titan/<version>/` | Titan's `LICENSE`, `THIRD_PARTY_NOTICES.md` and `LICENSES/` |

The SDK stays read-only during consumer builds. Titan `0.7` compiles through LLVM, so the host needs LLVM/Clang 23 and LLD: `titanc` and the server's C-header analysis find `clang` through `TITAN_CLANG` or `PATH`, and `titanc` finds `ld.lld` and `llvm-ar` through `TITAN_LLD`, `TITAN_AR` or `PATH`. Neither the build nor the server needs OpenSSL flags: the standard-library provider owns OpenSSL, and on Linux and macOS it links the host's OpenSSL 3.

[`Makefile`](../Makefile) requires GNU Make 4.2 or newer because SDK discovery reads `.SHELLSTATUS` and guards the Make version before running discovery. Ubuntu 24.04 ships 4.3; on macOS, install Homebrew Make to replace `/usr/bin/make` 3.81 and place it first on `PATH`:

```sh
export PATH="$(brew --prefix make)/libexec/gnubin:$PATH"
```

macOS validation runs natively on Apple Silicon, including arm64 VSIX packaging and Extension Host smoke tests, using a host-architecture SDK.

## Object and link ownership

Authored Titan sources reside under `src/`. Every compiler invocation passes `--tree` on those sources and `--output` on a dedicated generated tree (`BUILD_ROOT/server` or `BUILD_ROOT/tests`, defaulting `BUILD_ROOT` to `.build`), without source mirrors, generated Make includes, module-plan files, or Make configuration stamps.

`make server` invokes `titanc` once on `titan_language_server`:

```sh
titanc --tree src --source-first --incremental -I src/server \
  --output .build/server --exe bin/titan-language-server \
  --c-source src/server/compiler_io_clock.c titan_language_server
```

The executable is dynamic. It embeds Lua and the Titan runtime, exports the Lua C API itself, and loads `titan.so` and `titan-compiler.so` along the Titan path at run time: `TITAN_PATH_0_7` when set, otherwise `!;!/../lib/titan/0.7` and then `TITAN_ROOT/lib/titan/0.7`. Make runs `titanc` under `COMPILER_ENV` ([`Makefile`](../Makefile)), which sets `TITAN_ROOT` to the selected SDK and removes ambient Lua paths, Titan provider paths, `TITAN_PREFIX`, `TITAN_TARGET` and `TITAN_TARGET_PACK`. It also removes `LIBRARY_PATH`, `COMPILER_PATH`, `LD_RUN_PATH` and `GCC_EXEC_PREFIX`, because `titanc` relinks on every invocation while any of them is set. Override `SERVER` to place the executable at another path, and pass `TITAN_FLAGS=-v` to see `compiled`, `reused` and `published` events.

### Folder-module C header resolution

The server organizes its largest subsystems into multi-file folder modules whose files sit one level below `src/server/`, and modules at both depths import shared local C headers. Native builds supply `-I src/server` in `TITAN_COMPILE_OPTIONS` ([`Makefile`](../Makefile)), while [`titan-config.lua`](../titan-config.lua) declares the matching `extra_ffi_include_dirs = { "./src/server" }` so self-hosted language-server indexing resolves the same headers.

### Test aggregate and white-box seams

`make server-test-build` invokes `titanc` once on [`src/server/tests.titan`](../src/server/tests.titan) with `--test --no-uv-bootstrap --exe .build/tests/server/tests`. Its explicit imports select every test owner. `server-objects` and `server-test-objects` run the matching compile-only `-c` step. Tests link the installed standard provider, including compiled `titan.test`, without special test-support builds.

Module boundaries follow a strict split between production code and tests:

- **Production modules** (`src/titan_language_server.titan` and all non-test modules under `src/server/`) import peer modules strictly through compiled public interfaces (`import "server.<name>"`).
- **Native test owners** (`src/server/*_test.titan`) selectively use white-box source imports (`import "server.<name>.titan"`) when testing `local` helpers, private constructors, or `*_for_testing` hooks without exposing test seams on the public module interface.

Titan discovers and schedules the full import closure and certifies objects, the C helper, and linked executables. `TITAN_JOBS` or `--jobs` in `TITAN_FLAGS` bounds compiler parallelism inside one invocation; `titanc` does not take slots from a parent Make jobserver. Production and test output trees remain disjoint. Make itself only runs npm, packaging, installation, and test drivers.

## Build profiles

The selected SDK's target pack seals the build profile of every compiler-owned build; `lib/titan/0.7/build-profile` names it. A `validation` SDK compiles server modules, tests and `--c-source` helpers at `-O0` with full line information, and a `production` SDK compiles them at `-O2`. Neither the project nor `TITAN_BUILD_PROFILE` changes the profile of a consumer build; `TITAN_BUILD_PROFILE` selects the profile only when the SDK itself is installed. Keep validation and production SDKs in separate prefixes and select one with `TITAN_PREFIX`:

```sh
TITAN_BUILD_PROFILE=validation "$VALIDATION_PREFIX/bin/luarocks" install titan
make -j2 server-test-build TITAN_PREFIX="$VALIDATION_PREFIX"
```

CI tests with a validation SDK and releases with a production SDK.

## Test execution

The linked server, the native test aggregate and the router fixture load the SDK's providers at run time. `RUNTIME_ENV` ([`Makefile`](../Makefile)) gives every native test, protocol script and Codex adapter run the same view of the SDK:

- `TITAN_ROOT` and `TITAN_PATH_0_7` (`<sdk>/lib/titan/0.7`) select the providers, target packs, headers and query worker;
- `TITAN_LS_LUA_PATH` (`<sdk>/share/lua/5.5/?.lua;<sdk>/share/lua/5.5/?/init.lua`) and `TITAN_LS_LUA_CPATH` (`<sdk>/lib/lua/5.5/?.so`) reach the TypeScript bindings generator;
- `TITAN_ROUTER_WORKER_FIXTURE` names the router fixture;
- `TITAN_PREFIX`, `TITAN_PATH` and `TITAN_PATH_0_6` are removed.

Because the test binary embeds no SDK path, invoke it through Make or supply the same environment manually.

### Two-shard native runner

`make server-test` runs the native aggregate serially; `make server-test-run` runs the current executable without rebuilding. `make server-test-sharded` drives the same executable in two parallel processes via [`scripts/run-server-tests.mjs`](../scripts/run-server-tests.mjs):

- `serverTestShards` partitions the test modules into two balanced shards (keeping heavy compiler-backed owners separated) and passes per-module `--filter` patterns to each child.
- `validateShards` parses [`src/server/tests.titan`](../src/server/tests.titan) before launch and fails if any imported test module is omitted or assigned to both shards.
- Each shard executes in its own fresh temporary working directory so compiler fixtures cannot collide; stdout/stderr logs (`shard-1.log`, `shard-2.log`) and `summary.json` are written to `.build/test-shards`, and teardown signals each shard's entire process group.

### Extension Host and router fixtures

Before VS Code launches, [`.vscode-test.js`](../.vscode-test.js) calls `prepareExtensionHostWorkspace` in [`scripts/extension-host-workspace.mjs`](../scripts/extension-host-workspace.mjs) (shared by `make extension-host-test`, direct `vscode-test`, and [`scripts/run-extension-host-tests.mjs`](../scripts/run-extension-host-tests.mjs)). Folder settings, markers, `.titan-ls` caches, VS Code user data, and installed test extensions are isolated per invocation and cleaned up after VS Code exits. Run Electron gates serially; set `TITAN_LSP_TEST_CODE` to an installed VS Code binary to avoid downloading VS Code. Lifecycle tests identify fake servers via a private loopback listener and per-process token rather than OS PIDs, and the native-server test awaits the proxy's joined child-close receipt.

Router lifecycle tests spawn [`test/fixtures/router_worker_fixture.titan`](../test/fixtures/router_worker_fixture.titan), a framed peer built with the server's `framing` and `wire` modules via `--tree 'src;test/fixtures' --source-first --incremental` into `BUILD_ROOT/router-worker` with executable `BUILD_ROOT/native/router_worker_fixture`. Native, protocol, and coverage runs supply its path in `TITAN_ROUTER_WORKER_FIXTURE`; the peer always imports this checkout's server sources regardless of `SOURCE_ROOT`. The final path component of `--root` selects its test scenario — accepting or rejecting `initialize`, exiting before or during lifecycle transitions, withholding indexing or shutdown, failing or exiting during overlay replay, keeping alive past EOF, advancing counted passes via hover barriers (`progress-controlled`), or holding a pull diagnostic until an outer-root hover (`refresh-blocked`). Passing `--router` serves the production router against this fixture. The fixture is strictly a test build artifact and is never installed or packaged.

The protocol suite also verifies the [browser analysis fixture](../test/fixtures/browser-analysis/README.md), analyzing browser code against a two-module browser pack in a disposable installation root without `wasi-sdk`; this fixture is excluded from VSIX packages.

## Rebuild behavior

Unchanged invocations certify and reuse module objects, C helper objects, and final executables without rewriting them. An implementation-only edit recompiles only that module while preserving consumers whose imported interfaces are unchanged; public interface or C helper edits invalidate affected consumers. C header edits invalidate only targets whose certified inputs changed. Titan tracks folder membership, import closures, target-pack and tool identities, and final-link recovery. Inspect exact misses with `TITAN_FLAGS=-v`.

## Concurrent builds and packaging

Titan serializes concurrent `titanc` invocations sharing an output tree or executable path using OS-backed locks. Electron runs and packaging remain separate domains: independent Make invocations in one checkout require distinct `BUILD_ROOT` and `SERVER` values, and packaging jobs run serially.

When running `make verify` as a single command, parallelize compilation with `TITAN_FLAGS="-jN"` (or `TITAN_JOBS=N`) rather than top-level `make -j`:

```sh
xvfb-run -a make verify TITAN_FLAGS="-j4"
```

Top-level `make -j` would overlap `package` (which stages `dist/` and temporarily swaps `bin/titan-language-server`), `extension-test`, `extension-host-test` (which launches Electron), and `inspect-server` / `install-server-test` in the same checkout. Pure build goals such as `make -j2 server server-test-build` safely run with `-j2`.

`make package` temporarily places `SERVER` at `bin/titan-language-server` while `vsce` builds the VSIX and restores the previous file in its exit trap. `make clean` removes `BUILD_ROOT`, `SERVER`, `dist`, and `dist-test`.

`npm run compile` (invoked by `extension` and `package`) runs [`scripts/stage-sdk.mjs`](../scripts/stage-sdk.mjs), which copies the server's run-time view of the SDK into `dist/titan/` and verifies it byte for byte (`sdkSelections`):

- `lib/titan/0.7/{target.tpk,build-profile,titan.so,titan-compiler.so,include/}` (`.dll` providers on Windows);
- `libexec/titan/0.7/query` (`query.exe` on Windows);
- `lib/titan-browser/0.7/{target.tpk,build-profile,titan.a,include/,sysroot/include/}` when the browser pack is installed, never a partial pack;
- `share/lua/5.5/titan-compiler/dts.lua` and `lib/lua/5.5/titan_dts_lpeglabel.so` (`.dll` on Windows).

Every selected member must be a regular file or a real directory in the SDK; links and unrelated installed files are never staged. The extension launches the server with `TITAN_ROOT` and `TITAN_PATH_0_7` naming this payload. No compiler driver, LLVM worker, static archive besides the browser `titan.a`, Lua interpreter or `wasi-sdk` tool is staged. The query worker links the host's LLVM/Clang 23 shared libraries, which the VSIX does not bundle.

[`scripts/stage-notices.mjs`](../scripts/stage-notices.mjs) stages Titan's notices (including Titan's vendored `LICENSES/lpeglabel-LICENSE`) from the installed `titan` rock, verified against its LuaRocks `rock_manifest` checksums ([`scripts/bundled-rocks.mjs`](../scripts/bundled-rocks.mjs)). [`scripts/inspect-vsix.sh`](../scripts/inspect-vsix.sh) and [`scripts/inspect-server.sh`](../scripts/inspect-server.sh) validate the package contents against the selected SDK, the browser pack, the notices, target architecture (`readelf -h` on Linux, `lipo -archs` on macOS), offline extracted-server execution, and native linkage: the server links no Lua, Titan, libuv, llhttp, SQLite or OpenSSL library and exports the Lua C API; `titan.so` may link only the host OpenSSL; the query worker may link only the host LLVM/Clang libraries; and `TITAN_MAX_GLIBC_VERSION` applies when set.

### The browser target pack

The `titan-browser` rock installs the browser target pack beside the native SDK; installing it needs `wasi-sdk` 34 (`WASI_SDK_PATH`), Binaryen `version_134.a` (`BINARYEN_ROOT`; auto-fetched by `titan-browser` `>= 0.7.4` if absent), and Node.js 26+ (`TITAN_NODE`):

```sh
luarocks install titan
luarocks install titan-browser
```

Browser analysis reads the pack's `target.tpk` and its standard provider `titan.a`; C imports in browser roots also read its `include/` and `sysroot/include/` headers. It needs no `wasi-sdk`. [`scripts/browser-pack.mjs`](../scripts/browser-pack.mjs) `--check-prefix [SDK [ROOT]]` verifies a pack: the required files and trees, a browser profile equal to the native profile, and a browser analysis of a probe importing `browser` and `gc` with `TITAN_ROOT=ROOT`. Packaging (`vscode:prepublish`) runs it, so a VSIX always carries a complete browser pack; `make package` never downloads or repairs inputs.

The checked-in smaller browser fixture serves only source-tree protocol tests. `inspect-vsix` analyzes the extracted package twice: pure browser code with no toolchain at all, and a browser C import with the host's Clang and no `wasi-sdk`.

## Build regressions

`make incremental-build-test` ([`scripts/test-incremental-build.mjs`](../scripts/test-incremental-build.mjs)) smoke-tests this Makefile in an isolated source/output tree, verifying initial build and run, unchanged reuse, and object preservation across an implementation-only leaf edit, keeping verbose logs under `.build/incremental-smoke-*`. Exhaustive compiler certification contracts live in Titan's own test suite.

`make completion-protocol-test` exercises unsaved folder members, saved-dependency isolation, UTF-16 edits, saved navigation, and a competing saved refresh against an 800-field dirty module over framed stdio. `make server-protocol-test` runs it as a prerequisite alongside [`scripts/test-server-protocol.mjs`](../scripts/test-server-protocol.mjs), [`scripts/test-workspace-cache.mjs`](../scripts/test-workspace-cache.mjs), and [`scripts/test-multi-root.mjs`](../scripts/test-multi-root.mjs). Pass matching `BUILD_ROOT` and `SERVER` to test an alternate build.

## Continuous integration

Three GitHub-hosted workflows run on pull requests, pushes to `main`, and
manual dispatch, with one job per platform:

| Workflow | Runner and toolchain | Verification |
| --- | --- | --- |
| [Linux](../.github/workflows/ci.yml) | `ubuntu-24.04` x64, LLVM/Clang 23 and LLD from `apt.llvm.org`, system OpenSSL | Native server, both test shards, incremental-build smoke, all protocol and Codex adapter regressions, extension and launcher unit tests, Extension Host under `xvfb-run`, VSIX and installed-server inspection, plugin validation, and [native line coverage](coverage.md). |
| [macOS](../.github/workflows/macos.yml) | `macos-15` arm64, Homebrew GNU Make, readline, `llvm`, `lld` and `openssl@3` | The complete Unix application gate (`make verify`'s targets), including both test shards, the arm64 Extension Host, and VSIX, Mach-O linkage, and standalone server inspection. |
| [Windows](../.github/workflows/windows.yml) | `windows-2025-vs2026` x64 with MSYS2 CLANG64 (Clang, LLD, LLVM, OpenSSL) and local NTFS | Native server and full test aggregate via `build-windows.mjs`, all stdio protocol and workspace cache suites, the Codex adapter, extension and portable helper unit tests, native Extension Host, and PE/DLL and extracted-VSIX inspection. |

All three run the same Node helper test inventory, with explicit skip reasons
for platform-specific cases. Windows runs the native aggregate in place of
the POSIX shard launcher and uses PE/DLL and extracted-VSIX inspection in
place of `install-server-test`, `inspect-vsix` and `inspect-server`. The
Makefile-driven incremental smoke and coverage gate do not run on Windows.

[`scripts/ci-titan-sdk.sh`](../scripts/ci-titan-sdk.sh) provisions the SDK for
all CI and release workflows without downloading Titan releases directly from
`mascarenhas/titan`. It queries LuaRocks `manifest-5.5` for the latest matching
`0.7.x` `titan` and `titan-browser` pair (or installs local release-candidate
source rocks named by `TITAN_ROCK_SOURCE` and `TITAN_BROWSER_ROCK_SOURCE`),
provisions checksum-verified `wasi-sdk` 34.0 and Binaryen `version_134.a` plus
Node.js 26 (`TITAN_NODE`), and on a cache miss bootstraps Lua `v5.5.1-1` and
LuaRocks `3.13.0` (on Windows, building `lua55.dll` with the UTF-8 manifest and
configuring standalone `luarocks.exe` to match Titan's `Makefile.win`), and runs
`luarocks install titan` and `luarocks install titan-browser` (with zero external
Lua rock dependencies since Titan `0.7.4`). The source rocks
build Titan's LLVM and Clang query workers against the host's LLVM 23. Both
`TITAN_BUILD_PROFILE=validation` (PR/push CI) and
`TITAN_BUILD_PROFILE=production` (release builds) are supported across `x86_64`
and `arm64`. Each platform caches the browser tools and the installed SDK under
exact keys covering the resolved rock versions, profile, tool digests,
toolchain identities (Clang, LLD and the LLVM development packages), and
absolute prefix, and `inspect` validates the 0.7 layout and runs
`browser-pack.mjs --check-prefix` on every run.

PR and push CI workflows require no Titan checkout or deploy key; they build
disposable packages for inspection and publish no VSIX binaries. Linux uploads
coverage reports and logs for 7 days.

### Release workflow

[`.github/workflows/release.yml`](../.github/workflows/release.yml) runs on
version tag pushes (`v*`, asserting the tag matches `package.json` and
`package-lock.json`) and manual dispatch (`workflow_dispatch`). It resolves one
`titan`/`titan-browser` pair for all targets, provisions a separate
`production` Titan SDK on each platform, builds and inspects VSIXs across all
three hosts Titan `0.7` supports (`linux-x64` on `ubuntu-24.04` with
`TITAN_MAX_GLIBC_VERSION=2.39`, `darwin-arm64` on `macos-15`, and `win32-x64` on
`windows-2025-vs2026`), and runs a final `publish` job (`permissions: contents:
write`) that verifies the exact 3-VSIX inventory, generates `SHA256SUMS`,
uploads the bundle artifact, and creates or updates the GitHub Release on tag
pushes.

## Experimental Windows build

Windows x64 builds use native Node.js 24, MSYS2 CLANG64 tools with LLVM/Clang 23 and LLD, and a Windows Titan `0.7` SDK installed from the `titan` and `titan-browser` source rocks (see Titan's [Windows build guide](https://github.com/mascarenhas/titan/blob/master/doc/language/windows-build.md)). Install `node_modules` with native Windows npm rather than reusing a Linux tree.

[`scripts/build-windows.mjs`](../scripts/build-windows.mjs) drives `server`, `server-test-build`, `server-test-run`, `stage`, and `package` directly from PowerShell without Unix Make:

```powershell
$sdk = 'C:\TitanSDK'
$clang = 'C:\CLANG64\bin\clang.exe'
node scripts/build-windows.mjs server --sdk $sdk --clang $clang
node scripts/build-windows.mjs server-test-build --sdk $sdk --clang $clang
node scripts/build-windows.mjs server-test-run --sdk $sdk --clang $clang
node scripts/build-windows.mjs package --sdk $sdk --clang $clang
```

`--sdk` or `TITAN_PREFIX` overrides `titanc` discovery on `PATH`, supporting prefixes with spaces or Unicode characters. `--clang` names the CLANG64 `clang.exe`; the driver passes it to `titanc` as `TITAN_CLANG`, puts its directory on the child `PATH` for LLD and `llvm-ar`, and finds `llvm-dlltool.exe` and `llvm-readobj.exe` beside it. The driver also accepts `--build-root` (default `.build\windows`) and `--source-root`, and supports `server-test-run --filter PATTERN`.

Each compiler invocation launches `bin/titanc.exe` directly without a shell (`windowsCompilerCommand`), under `compilerEnvironment`, which removes ambient Lua paths, Titan provider paths, `TITAN_PREFIX`, `TITAN_TARGET` and `TITAN_TARGET_PACK` from the child only. `titanc` runs once per target with `--tree`, `--output`, `--source-first`, `--incremental`, `--exe` and the clock helper as `--c-source`. The driver also compiles [`titan-language-server.rc`](../src/server/titan-language-server.rc) with `llvm-rc.exe` and links it through `--ldflag`: its manifest selects the UTF-8 code page, without which a program receives non-ASCII command-line paths in the machine's legacy code page. `server-test-build` adds `--test --no-uv-bootstrap --ldflag=-Wl,--stack,8388608` (an 8 MiB stack reserve for deep JSON round-trip tests). Titan owns module discovery, certification, scheduling, and output locks; `build.lock` protects the driver's copying and packaging steps. As on Unix, the SDK's pack profile owns the build profile. `server-test-run` uses `runtimeEnvironment`, the Windows equivalent of `RUNTIME_ENV` with `lib/lua/5.5/?.dll`.

A Windows program is a single EXE with every application module linked in. The Windows application ships `bin/titan-language-server.exe` (renameable within `bin`) beside `lua55.dll` and the runtime DLLs `libuv-1.dll`, `libllhttp-9.4.dll`, `libsqlite3-0.dll` and the SDK's matched OpenSSL pair (`libssl-4-x64.dll` and `libcrypto-4-x64.dll`, or `libssl-3-x64.dll` and `libcrypto-3-x64.dll`, identified via `llvm-dlltool --identify-strict`); the driver copies them into each EXE's directory because the SDK's `titan.dll` and `titan-compiler.dll` resolve their imports there. The providers themselves ship in `dist/titan/lib/titan/0.7` with `query.exe` and `titan_dts_lpeglabel.dll`, exactly as `stage-sdk.mjs` selects them.

### Windows packaging

[`scripts/inspect-windows-package.mjs`](../scripts/inspect-windows-package.mjs) validates the `win32-x64` VSIX target, the exact EXE/DLL inventory, the staged SDK payload and notices byte for byte, the server's UTF-8 code page, PE imports against `systemDlls` (including libuv's `api-ms-win-core-synch-l1-2-0.dll` per [Microsoft's WaitOnAddress reference](https://learn.microsoft.com/en-us/windows/win32/api/synchapi/nf-synchapi-waitonaddress)) and the selected runtime DLLs, with the host LLVM/Clang DLLs allowed only for `query.exe`, and an extracted-ZIP browser analysis smoke. Signing and publishing remain separate steps.

### Windows validation gates

Native tests, SQLite cache reopen tests, stdio protocol suites, package
inspection, and Extension Host smoke tests run on local NTFS in CI. Symlink
fixtures run when the account can create and traverse the links; cases with a
known platform limitation print their skip reason. Interactive F5 is a
separate local check.

[`scripts/test-server-protocol.mjs`](../scripts/test-server-protocol.mjs), [`scripts/test-workspace-cache.mjs`](../scripts/test-workspace-cache.mjs), [`scripts/test-multi-root.mjs`](../scripts/test-multi-root.mjs), and [`scripts/test-completion-protocol.mjs`](../scripts/test-completion-protocol.mjs) take the server executable as their first argument and require the [test run-time environment](#test-execution) with `TITAN_LS_LUA_CPATH` set to `<sdk>/lib/lua/5.5/?.dll`, `TITAN_ROUTER_WORKER_FIXTURE` set to `.build/windows/tests/native/router-worker/bin/router_worker_fixture.exe`, `TITAN_CLANG` naming the CLANG64 `clang.exe`, and an unset `TITAN_PREFIX`. `test-multi-root.mjs` accepts an optional group name as its second argument to rerun one group.

Run `npm run test:vscode` serially with native Node and CLANG64 tools on `PATH`,
`TITAN_PREFIX` set for staging, and `TITAN_LSP_TEST_SERVER` pointing to
`titan-language-server.exe`. Use `TITAN_LSP_TEST_CODE` to select a local
`Code.exe`; otherwise the test launcher downloads the configured VS Code
release, as it does on CI.

For interactive F5 debugging, give the interactive account read/execute access to the SDK and tools alongside its own writable workspace, build tree, `node_modules`, VS Code state, and analysis cache on local NTFS. Set `TITAN_PREFIX`, `TITAN_CLANG` and `PATH` (with the CLANG64 `bin` directory) before launching VS Code. The `npm: compile` pre-launch task stages the SDK payload, and `.vscode/launch.json` clears `TITAN_PREFIX` inside the Extension Host. Filesystem watcher validation applies only to guest-local NTFS; shared folders may require an explicit refresh.

---

← Previous: [Chapter 6](completion.md) | [Table of Contents](index.md) | Next: [Appendix B: Executable Line Coverage](coverage.md) →
