#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: $0 PATH-TO-VSIX TARGET-PLATFORM" >&2
  exit 2
fi

vsix=$1
target=$2
repository_root=$(CDPATH= cd "$(dirname "$0")/.." && pwd -P)
titan_prefix=$(node "$repository_root/scripts/titan-sdk.mjs" --print-root)
if [[ ! -f "$vsix" ]]; then
  echo "VSIX is missing: $vsix" >&2
  exit 1
fi
notice_dirs=("$titan_prefix"/lib/luarocks/rocks-5.5/titan/0.7.*)
if [[ ${#notice_dirs[@]} -ne 1 || ! -d "${notice_dirs[0]}" ]]; then
  echo "expected one installed titan 0.7 rock in $titan_prefix" >&2
  exit 1
fi
titan_notices=${notice_dirs[0]}

unzip -tqq "$vsix"
contents=$(unzip -Z1 "$vsix")
if [[ -n "$(LC_ALL=C sort <<<"$contents" | uniq -d)" ]] ||
   grep -Eq '(^/|(^|/)\.\.(/|$)|\\)' <<<"$contents" ||
   unzip -Z -l "$vsix" | grep -E '^l[rwx-]{9} ' >/dev/null; then
  echo "VSIX contains a duplicate, unsafe or symbolic-link entry" >&2
  exit 1
fi

payload=extension/dist/titan
for required in \
  extension/bin/titan-language-server \
  extension/dist/extension.js \
  extension/language-configuration.json \
  extension/syntaxes/titan.tmLanguage.json \
  extension/package.json \
  extension/readme.md \
  extension/LICENSE.txt \
  extension/dist/notices/README.md \
  extension/dist/notices/titan/LICENSE \
  extension/dist/notices/titan/THIRD_PARTY_NOTICES.md \
  extension/dist/notices/titan/LICENSES/libuv-LICENSE \
  extension/dist/notices/titan/LICENSES/llhttp-LICENSE \
  extension/dist/notices/titan/LICENSES/sqlite3-LICENSE \
  extension/dist/notices/titan/LICENSES/openssl-LICENSE \
  extension/dist/notices/titan/LICENSES/lpeglabel-LICENSE \
  extension/dist/notices/titan/LICENSES/lua-LICENSE \
  extension/dist/notices/lua/lpeglabel/LICENSE \
  extension/dist/notices/javascript/semver/LICENSE \
  extension/dist/notices/javascript/vscode-languageclient/License.txt \
  "$payload/lib/titan/0.7/target.tpk" \
  "$payload/lib/titan/0.7/build-profile" \
  "$payload/lib/titan/0.7/titan.so" \
  "$payload/lib/titan/0.7/titan-compiler.so" \
  "$payload/lib/titan/0.7/include/lua/lua.h" \
  "$payload/lib/titan/0.7/include/lua/lobject.h" \
  "$payload/libexec/titan/0.7/query" \
  "$payload/lib/titan-browser/0.7/target.tpk" \
  "$payload/lib/titan-browser/0.7/build-profile" \
  "$payload/lib/titan-browser/0.7/titan.a" \
  "$payload/share/lua/5.5/relabel.lua" \
  "$payload/share/lua/5.5/titan-compiler/dts.lua" \
  "$payload/lib/lua/5.5/lpeglabel.so"; do
  if ! grep -Fxq "$required" <<<"$contents"; then
    echo "VSIX is missing $required" >&2
    exit 1
  fi
done

if grep -Eq '^extension/(\.agents|\.build|\.titan(-(validation|production))?|\.titan-ls|\.wasi-sdk|\.binaryen|node_modules|plugins|src|test)/' \
    <<<"$contents"; then
  echo "VSIX contains a development-only directory" >&2
  exit 1
fi

if grep -Eq '(^|/)\.titan-ls(/|$)' <<<"$contents"; then
  echo "VSIX contains a workspace analysis cache" >&2
  exit 1
fi

if grep -Eq '[.]map$' <<<"$contents"; then
  echo "VSIX contains a source map" >&2
  exit 1
fi

if grep -Fxv "$payload/lib/titan-browser/0.7/titan.a" <<<"$contents" |
    grep -E '^extension/.*([.]a|[.]so[.][^/]*)$' >/dev/null; then
  echo "VSIX contains an unexpected archive or versioned native library" >&2
  exit 1
fi

expected_native_modules=$(
  printf '%s\n' \
    "$payload/lib/lua/5.5/lpeglabel.so" \
    "$payload/lib/titan/0.7/titan-compiler.so" \
    "$payload/lib/titan/0.7/titan.so" |
    LC_ALL=C sort
)
actual_native_modules=$(
  grep -E '^extension/.*[.]so$' <<<"$contents" | LC_ALL=C sort || true
)
if [[ "$actual_native_modules" != "$expected_native_modules" ]]; then
  echo "VSIX native-module inventory does not match the reviewed SDK payload" >&2
  diff -u \
    <(printf '%s\n' "$expected_native_modules") \
    <(printf '%s\n' "$actual_native_modules") || true
  exit 1
fi

# Every staged file is checked byte-for-byte against the selected SDK below;
# this rejects any tree outside the reviewed selection first.
unexpected_titan_payload=$(
  grep -E '^extension/dist/titan(/|$)' <<<"$contents" |
    grep -Ev '^extension/dist/titan/?$' |
    grep -Ev '^extension/dist/titan/(lib|libexec|share)/?$' |
    grep -Ev '^extension/dist/titan/lib/titan(/0[.]7)?/?$|^extension/dist/titan/lib/titan/0[.]7/(target[.]tpk|build-profile|titan[.]so|titan-compiler[.]so|include(/.*)?)$' |
    grep -Ev '^extension/dist/titan/libexec/titan(/0[.]7)?/?$|^extension/dist/titan/libexec/titan/0[.]7/query$' |
    grep -Ev '^extension/dist/titan/lib/titan-browser(/0[.]7)?/?$|^extension/dist/titan/lib/titan-browser/0[.]7/(target[.]tpk|build-profile|titan[.]a|include(/.*)?|sysroot/?|sysroot/include(/.*)?)$' |
    grep -Ev '^extension/dist/titan/(share|lib)/lua(/5[.]5)?/?$|^extension/dist/titan/share/lua/5[.]5/(relabel[.]lua|titan-compiler/?|titan-compiler/dts[.]lua|titan-compiler/dts(/.*)?)$|^extension/dist/titan/lib/lua/5[.]5/lpeglabel[.]so$' \
    || true
)
if [[ -n "$unexpected_titan_payload" ]]; then
  echo "VSIX contains content outside the reviewed SDK payload:" >&2
  printf '%s\n' "$unexpected_titan_payload" >&2
  exit 1
fi

extract_root=$(mktemp -d)
trap 'rm -rf -- "$extract_root"' EXIT
unzip -qq "$vsix" \
  extension/bin/titan-language-server \
  'extension/dist/titan/*' \
  'extension/dist/notices/titan/*' \
  -d "$extract_root"
for executable in extension/bin/titan-language-server extension/dist/titan/libexec/titan/0.7/query; do
  if [[ ! -x "$extract_root/$executable" ]]; then
    echo "VSIX did not preserve the executable mode of $executable" >&2
    exit 1
  fi
done

node "$repository_root/scripts/stage-sdk.mjs" --check-payload \
  "$titan_prefix" "$extract_root/extension/dist/titan"
node "$repository_root/scripts/browser-pack.mjs" --check-prefix \
  "$titan_prefix" "$extract_root/extension/dist/titan"
packaged_notices="$extract_root/extension/dist/notices/titan"
if ! diff <(cd "$titan_notices" && find LICENSE THIRD_PARTY_NOTICES.md LICENSES -type f | LC_ALL=C sort) \
    <(cd "$packaged_notices" && find . -type f | sed 's|^[.]/||' | LC_ALL=C sort) >/dev/null; then
  echo "packaged Titan notices do not match the installed titan rock: $titan_notices" >&2
  exit 1
fi
while IFS= read -r notice; do
  if ! cmp -s "$titan_notices/$notice" "$packaged_notices/$notice"; then
    echo "packaged Titan notice differs from the installed titan rock: $notice" >&2
    exit 1
  fi
done < <(cd "$titan_notices" && find LICENSE THIRD_PARTY_NOTICES.md LICENSES -type f)

inspect_target_arch() {
  local binary=$1
  case "$target" in
    linux-x64)
      test "$(uname -s)" = Linux && test "$(uname -m)" = x86_64
      local machine
      machine=$(readelf -h "$binary" | sed -n 's/^[[:space:]]*Machine:[[:space:]]*//p')
      if [[ "$machine" != 'Advanced Micro Devices X86-64' ]]; then
        echo "packaged binary architecture mismatch for $target ($binary): ${machine:-unknown}" >&2
        exit 1
      fi
      ;;
    linux-arm64)
      test "$(uname -s)" = Linux
      case "$(uname -m)" in aarch64|arm64) ;; *) echo "host architecture mismatch for $target" >&2; exit 1 ;; esac
      local machine
      machine=$(readelf -h "$binary" | sed -n 's/^[[:space:]]*Machine:[[:space:]]*//p')
      if [[ "$machine" != 'AArch64' ]]; then
        echo "packaged binary architecture mismatch for $target ($binary): ${machine:-unknown}" >&2
        exit 1
      fi
      ;;
    linux-armhf)
      test "$(uname -s)" = Linux && test "$(uname -m)" = armv7l
      local machine
      machine=$(readelf -h "$binary" | sed -n 's/^[[:space:]]*Machine:[[:space:]]*//p')
      if [[ "$machine" != 'ARM' ]]; then
        echo "packaged binary architecture mismatch for $target ($binary): ${machine:-unknown}" >&2
        exit 1
      fi
      ;;
    darwin-arm64)
      test "$(uname -s)" = Darwin && test "$(uname -m)" = arm64
      local archs
      archs=$(lipo -archs "$binary")
      if [[ "$archs" != arm64 ]]; then
        echo "packaged binary architecture mismatch for $target ($binary): ${archs:-unknown}" >&2
        exit 1
      fi
      ;;
    darwin-x64)
      test "$(uname -s)" = Darwin && test "$(uname -m)" = x86_64
      local archs
      archs=$(lipo -archs "$binary")
      if [[ "$archs" != x86_64 ]]; then
        echo "packaged binary architecture mismatch for $target ($binary): ${archs:-unknown}" >&2
        exit 1
      fi
      ;;
    *)
      echo "unsupported VSIX target for Unix inspection: $target" >&2
      exit 1
      ;;
  esac
}

inspect_target_arch "$extract_root/extension/bin/titan-language-server"

# Linux dynamic dependencies allowed per packaged binary. The runtime provider
# may use the host's OpenSSL (system mode); the query worker uses the host's
# LLVM/Clang 23 libraries, which the extension does not bundle.
allowed_dependencies() {
  case "$(basename "$1")" in
    titan.so) printf '%s' 'lib(ssl|crypto)[.]' ;;
    query) printf '%s' 'lib(clang-cpp|LLVM)[.-]|libc[+][+]|libstdc[+][+]' ;;
    *) printf '%s' '^$' ;;
  esac
}

check_glibc() {
  local module=$1 required_glibc newest_glibc
  required_glibc=$(
    objdump -T "$module" |
      sed -n 's/.*(GLIBC_\([0-9][0-9.]*\)).*/\1/p' |
      sort -Vu |
      tail -n 1
  )
  if [[ -n "$required_glibc" ]]; then
    echo "maximum required GLIBC symbol version: $required_glibc"
  fi
  if [[ -n "${TITAN_MAX_GLIBC_VERSION:-}" ]]; then
    if [[ ! "$TITAN_MAX_GLIBC_VERSION" =~ ^[0-9]+([.][0-9]+)*$ ]]; then
      echo "invalid TITAN_MAX_GLIBC_VERSION: $TITAN_MAX_GLIBC_VERSION" >&2
      exit 2
    fi
    newest_glibc=$(
      printf '%s\n' "$required_glibc" "$TITAN_MAX_GLIBC_VERSION" |
        sort -Vu |
        tail -n 1
    )
    if [[ -n "$required_glibc" &&
          "$newest_glibc" != "$TITAN_MAX_GLIBC_VERSION" ]]; then
      echo "$module requires GLIBC_$required_glibc, newer than the allowed GLIBC_$TITAN_MAX_GLIBC_VERSION baseline" >&2
      exit 1
    fi
  fi
}

inspect_native_module() {
  local module=$1 dependencies allowed
  file "$module"
  inspect_target_arch "$module"
  allowed=$(allowed_dependencies "$module")
  case "$(uname -s)" in
    Linux)
      dependencies=$(ldd "$module")
      printf '%s\n' "$dependencies"
      if grep -Fq 'not found' <<<"$dependencies"; then
        echo "packaged binary has an unresolved dynamic dependency on this host: $module" >&2
        exit 1
      fi
      if grep -Ev "$allowed" <<<"$dependencies" |
          grep -Eiq 'lib(lua|titan|uv|llhttp|sqlite|ssl|crypto|lpeg|pcre|clang|LLVM)'; then
        echo "packaged binary has an unexpected runtime dependency: $module" >&2
        exit 1
      fi
      check_glibc "$module"
      ;;
    Darwin)
      dependencies=$(otool -L "$module" | tail -n +2)
      printf '%s\n' "$dependencies"
      if grep -Ev "$allowed" <<<"$dependencies" |
          grep -Eiq 'lib(lua|titan|uv|llhttp|sqlite|ssl|crypto|lpeg|pcre|clang|LLVM)'; then
        echo "packaged binary has an unexpected runtime dependency: $module" >&2
        exit 1
      fi
      if grep -Ev "$allowed" <<<"$dependencies" |
          grep -Eiq '^[[:space:]]+(/opt/homebrew|/usr/local)/'; then
        echo "packaged binary has a non-system Homebrew dynamic dependency: $module" >&2
        exit 1
      fi
      ;;
    *)
      echo "native dependency inspection is unsupported on $(uname -s)" >&2
      exit 1
      ;;
  esac
}

for module in \
  lib/titan/0.7/titan.so \
  lib/titan/0.7/titan-compiler.so \
  libexec/titan/0.7/query \
  lib/lua/5.5/lpeglabel.so; do
  inspect_native_module "$extract_root/extension/dist/titan/$module"
done

# Run the extracted server exactly as the extension launches it: the payload is
# its whole installation root and every ambient Titan or Lua path is hostile.
node_executable=$(command -v node)
packaged_root="$extract_root/extension/dist/titan"
protocol_root="$extract_root/unrelated-working-directory"
hostile_titan_root="$extract_root/ambient-titan-must-not-be-used"
mkdir -p "$protocol_root" "$hostile_titan_root/lib/titan/0.7"
(
  cd "$protocol_root"
  export LUA_PATH=/ambient/must-not-be-used/?.lua
  export LUA_CPATH=/ambient/must-not-be-used/?.so
  export TITAN_PATH="$hostile_titan_root/lib/titan/0.7"
  unset TITAN_PREFIX
  export TITAN_ROOT="$packaged_root"
  export TITAN_PATH_0_7="$packaged_root/lib/titan/0.7"
  export TITAN_LS_LUA_PATH="$packaged_root/share/lua/5.5/?.lua;$packaged_root/share/lua/5.5/?/init.lua"
  export TITAN_LS_LUA_CPATH="$packaged_root/lib/lua/5.5/?.so"

  # Interfaces come from the packaged providers. Some standard modules expose
  # Lua C types, whose headers need the host Clang's builtin headers.
  "$node_executable" "$repository_root/scripts/test-server-protocol.mjs" \
    "$extract_root/extension/bin/titan-language-server" \
    --self-contained-smoke

  # This group also analyzes pure browser code with no toolchain at all.
  TITAN_TEST_HOST_SDK="$titan_prefix" "$node_executable" \
    "$repository_root/scripts/test-multi-root.mjs" \
    "$extract_root/extension/bin/titan-language-server" browser-packaged

  # The complete packaged native header surface.
  "$node_executable" "$repository_root/scripts/test-server-protocol.mjs" \
    "$extract_root/extension/bin/titan-language-server" \
    --sdk-smoke
)

manifest=$(unzip -p "$vsix" extension.vsixmanifest)
if ! grep -Fq "TargetPlatform=\"$target\"" <<<"$manifest"; then
  echo "VSIX manifest does not declare TargetPlatform=$target" >&2
  exit 1
fi

echo "validated target-specific VSIX: $vsix ($target)"
