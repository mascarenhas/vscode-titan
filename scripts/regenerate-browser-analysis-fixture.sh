#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 3 ]]; then
  echo 'usage: bash scripts/regenerate-browser-analysis-fixture.sh SDK BROWSER_SOURCE_ROCK TITAN_COMMIT' >&2
  exit 2
fi
sdk=$(realpath "$1")
rock=$(realpath "$2")
commit=$3
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo "TITAN_COMMIT must be a full 40-digit commit" >&2; exit 2; }
[[ "$(basename "$rock")" =~ ^titan-browser-0[.]7[.][0-9]+-[0-9]+[.]src[.]rock$ ]] ||
  { echo "BROWSER_SOURCE_ROCK must be a titan-browser 0.7 source rock" >&2; exit 2; }
wasi_sdk=$(realpath "${WASI_SDK_PATH:?set WASI_SDK_PATH to wasi-sdk 34 before regenerating}")
test "$(head -n 1 "$wasi_sdk/VERSION")" = 34.0
ar="$wasi_sdk/bin/llvm-ar"
objcopy="$wasi_sdk/bin/llvm-objcopy"
repo=$(cd "$(dirname "$0")/.." && pwd -P)
fixture="$repo/test/fixtures/browser-analysis"
layout=lib/titan-browser/0.7
pack="$sdk/$layout"
notices=("$sdk"/lib/luarocks/rocks-5.5/titan-browser/0.7.*)
test "${#notices[@]}" = 1 && test -f "${notices[0]}/LICENSE"
# A fixed neutral root keeps compiler-recorded source paths, and therefore the
# external archive bytes, independent of the machine and checkout.
scratch=/tmp/titan-browser-fixture
mkdir -m 700 "$scratch" || { echo "$scratch already exists; refusing to reuse it" >&2; exit 1; }
trap 'rm -rf -- "$scratch"' EXIT
staged="$scratch/fixture"
mkdir -p "$staged/sdk/$layout" "$staged/providers" "$scratch/members" "$scratch/src" "$scratch/provider-members"

unset TITAN_PATH TITAN_PATH_0_6 TITAN_PATH_0_7 TITAN_TARGET TITAN_TARGET_PACK TITAN_BROWSER_SDK
unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5
export TITAN_ROOT="$sdk"

# The subset keeps the browser-only module and one portable module from the
# installed standard provider, without DWARF, beside the pack's own manifest.
members=(titan_browser.o titan_gc.o)
(
  cd "$scratch/members"
  "$ar" x "$pack/titan.a" "${members[@]}"
  for member in "${members[@]}"; do "$objcopy" --strip-debug "$member"; done
  "$ar" rcsD "$staged/sdk/$layout/titan.a" "${members[@]}"
)
cp "$pack/target.tpk" "$pack/build-profile" "$staged/sdk/$layout/"

# A separately compiled browser library exercises project binary lookup.
cp "$fixture/source/browser_external.titan" "$scratch/src/"
"$sdk/bin/titanc" --target browser -q --tree "$scratch/src" --output "$scratch/provider" browser_external
(
  cd "$scratch/provider-members"
  "$ar" x "$scratch/provider/browser_external.a"
  mapfile -t provider_members < <("$ar" t "$scratch/provider/browser_external.a")
  for member in "${provider_members[@]}"; do "$objcopy" --strip-debug "$member"; done
  "$ar" rcsD "$staged/providers/browser_external.a" "${provider_members[@]}"
)

cp "${notices[0]}/LICENSE" "$staged/LICENSE"
cp "${notices[0]}/LICENSES/lua-LICENSE" "$staged/lua-LICENSE"
node --input-type=module - "$sdk" "$layout" "$rock" "$commit" "$staged" "${members[@]}" <<'NODE'
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
const [sdk, layout, rock, commit, output, ...members] = process.argv.slice(2);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const source = (name) => {
  const bytes = readFileSync(join(sdk, layout, name));
  return { path: `${layout}/${name}`, sha256: digest(bytes), size: bytes.length };
};
const provenance = {
  titan_commit: commit,
  wasi_sdk_version: "34",
  build_profile: readFileSync(join(sdk, layout, "build-profile"), "utf8").trim(),
  source_rock: { name: basename(rock), sha256: digest(readFileSync(rock)) },
  source_pack: ["target.tpk", "titan.a"].map(source),
  regeneration: {
    standard_subset: `wasi-sdk llvm-ar x ${layout}/titan.a ${members.join(" ")}; llvm-objcopy --strip-debug; llvm-ar rcsD`,
    external: "titanc --target browser --tree src --output provider browser_external; members stripped with llvm-objcopy --strip-debug and archived with llvm-ar rcsD",
    reproducibility: "target.tpk and build-profile are byte copies of the installed pack; the standard subset is its members without DWARF. The external archive is rebuilt under the neutral root /tmp/titan-browser-fixture and is reproducible for the same compiler, source and wasi-sdk."
  }
};
writeFileSync(join(output, "provenance.json"), JSON.stringify(provenance, null, 2) + "\n");
NODE
(
  cd "$staged"
  sha256sum LICENSE lua-LICENSE provenance.json providers/browser_external.a \
    "sdk/$layout/build-profile" "sdk/$layout/target.tpk" "sdk/$layout/titan.a"
  cd "$fixture"
  sha256sum source/browser_external.titan
) > "$staged/SHA256SUMS"
rm -rf -- "$fixture/sdk" "$fixture/providers"
cp -R "$staged/." "$fixture/"
