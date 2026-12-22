# Browser analysis protocol fixture

The `sdk` directory is a minimal installation root for browser analysis: the
browser target pack manifest `target.tpk`, its sealed `build-profile`, and a
`titan.a` holding only `titan.browser` and `titan.gc` from the installed
browser standard provider, without DWARF. The separate `browser_external`
archive exercises project binary lookup. Browser analysis needs no
`wasi-sdk`; the fixture source imports no C headers, so the pack's `include`
and `sysroot` trees are omitted.

`provenance.json` pins the Titan source commit, the `titan-browser` source
rock, and the digests of the installed pack files the subset came from.
`SHA256SUMS` covers the bytes accepted by the test suite. `LICENSE` and
`lua-LICENSE` come from the installed `titan-browser` rock's notices.

To regenerate, use an SDK with the matching `titan` and `titan-browser` rocks
installed and `wasi-sdk` 34 (`WASI_SDK_PATH`), which supplies `llvm-ar` and
`llvm-objcopy` and compiles the external archive. From the repository root:

```sh
bash scripts/regenerate-browser-analysis-fixture.sh \
  "$SDK" "$BROWSER_SOURCE_ROCK" "$TITAN_COMMIT"
TITAN_ROOT="$SDK" node --test scripts/browser-analysis-fixture.test.mjs
```

The regenerator builds under the fixed neutral root `/tmp/titan-browser-fixture`
and refuses to reuse it, so the external archive is byte-reproducible for the
same compiler, source and `wasi-sdk`. The test needs only the matching native
compiler. CI checks the checked-in assets against the checked-in `SHA256SUMS`.

Only disposable protocol-test roots use this subset. The VSIX stages the full
installed browser target pack.
