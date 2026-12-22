# Appendix B: Executable Line Coverage

Line coverage is opt-in. `titanc --coverage` compiles an instrumented native test aggregate with Titan's built-in LLVM line counters; the executable runs the test suite and, when it exits successfully, writes reports covering executable lines in production Titan sources. Line coverage records statement execution only, not branch, expression, function, or behavioral coverage. It needs no `gcov`, `gcovr`, Python or GCC.

Only the native test aggregate is instrumented; protocol, workspace-cache, completion, Extension Host, Codex, and packaging suites run under the ordinary gate. An instrumented standalone stdio server would reset counters on each launch and print its summary to stdout, colliding with LSP framing, and the compiler provides no external counter-merge command.

## Prepare and run

Coverage requires an installed Titan `0.7` SDK and the same LLVM/Clang 23 toolchain as an ordinary build (see [SDK selection](native-build.md#sdk-selection)). [`scripts/server-coverage.mjs`](../scripts/server-coverage.mjs) supports Linux and macOS (use GNU Make on macOS):

```sh
make -j2 server-coverage BUILD_ROOT=.build/coverage-native \
  TITAN_PREFIX="$HOME/.local/titan"
```

Build and execution also run as separate steps:

```sh
make -j2 server-coverage-build BUILD_ROOT=.build/coverage-native
make server-coverage-run
```

Coverage follows the selected SDK's [build profile](native-build.md#build-profiles), like every compiler-owned build. A `validation` SDK compiles without optimization and attributes every executed line exactly; a `production` SDK still reports line coverage, but optimization can merge or remove lines. CI measures with a validation SDK.

`buildCoverage` copies authored `.titan`, `.c`, and `.h` files into `SERVER_COVERAGE_BUILD_DIR/src` for stable report attribution and compiles that snapshot once (`coverageArguments`):

```sh
titanc --tree DIR/src --source-first --incremental -I DIR/src/server \
  --output DIR/out --exe DIR/server/tests --c-source DIR/src/server/compiler_io_clock.c \
  --test --no-uv-bootstrap --coverage --coverage-root DIR --coverage-output REPORT \
  --coverage-format lcov --coverage-format cobertura \
  --coverage-module MODULE... server.tests MODULE...
```

The default directory `DIR` is `.build/coverage/direct`; it must be fresh for every build, so choose a new directory after editing inputs and keep concurrent sessions in separate directories. Titan writes instrumented objects under `.coverage` subdirectories of `DIR/out`, apart from ordinary objects. The router fixture comes from `BUILD_ROOT`. `coverage-build.json` records the build for the run step.

### Automatic production and folder-module discovery

`discoverProductionModules` in [`scripts/server-coverage.mjs`](../scripts/server-coverage.mjs) scans `src/` to build the exact production module list without maintaining a manual inventory:

- Directories containing a folder-module main (`basename(dir) == basename(file, ".titan")`) group the main file and every sibling contributor under one logical module name (`server.<name>`), matching the compiler's folder-main precedence and skipping any flat `.titan` file shadowed by a folder.
- Modules whose leaf name is `tests`, starts with `test_`, or ends with `_test` are excluded as test harness or test-owner modules; the compiler also excludes any module owning a top-level `test_` function.
- Every discovered production module is passed explicitly via `--coverage-module` and included on the `titanc` module list, ensuring even unimported production modules remain in the denominator with zero hit counts.

`runCoverage` (`make server-coverage-run`) runs the aggregate unfiltered under `SERVER_COVERAGE_TIMEOUT` seconds (default 1200) with the [test run-time environment](native-build.md#test-execution), confirms through `validateNativeOwners` that every test owner in `serverTestShards` executed, validates the printed `Titan executable lines:` totals, checks through `validateReportSources` that the report measured every discovered production source, and rejects any child process surviving in the runner's process group. Logs live under `logs/`.

## Reports

A passing run prints the executable-line summary and writes `report/coverage.gcov` (override with `SERVER_COVERAGE_REPORT_DIR` at build time). `SERVER_COVERAGE_FORMATS` (default `lcov cobertura`; `html` is also available) selects the companion reports, which the compiler embeds in the test binary at build time:

```sh
make -j2 server-coverage BUILD_ROOT=.build/coverage-native-rich \
  SERVER_COVERAGE_BUILD_DIR=.build/coverage/direct-rich \
  SERVER_COVERAGE_FORMATS='html lcov cobertura'
```

The executable then writes `coverage.info` (LCOV), `coverage.xml` (Cobertura), and `coverage.html` with `src/...` paths relative to the coverage build directory. Reports appear only after the test run exits with status 0; a failed rerun first removes the previous reports. Keep captures from different revisions or toolchains in separate directories. Local reporting uploads nothing; [CI](native-build.md#continuous-integration) requests all three formats and uploads the reports and logs as a workflow artifact without enforcing a percentage gate.

The recorded Linux baseline covered roughly 89% of executable Titan lines, with the largest gaps in `compiler_bridge`, `project_service`, `application`, and `compiler_io` across Windows branches, defensive metadata checks, cancellation/failure paths, stale-view fences, and some Linux edge cases. Close gaps by adding behavioral tests in the corresponding module's `*_test.titan` owner; see the [retired coverage record](benchmarks.md#retired-evidence-records).

---

← Previous: [Appendix A](native-build.md) | [Table of Contents](index.md) | Next: [Appendix C: Performance Measurement and Retired Evidence](benchmarks.md) →
