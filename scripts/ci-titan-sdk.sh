#!/usr/bin/env bash
set -euo pipefail

# Provision a Titan 0.7 native + browser SDK from LuaRocks (titan + titan-browser)
# together with pinned wasi-sdk 34.0, Binaryen version_134.a, and Node 26. The
# source rocks build with the host's LLVM/Clang 23 and LLD. Set
# TITAN_ROCK_SOURCE and TITAN_BROWSER_ROCK_SOURCE to local .src.rock files to
# install a release candidate instead of the published pair.
TITAN_WASI_SDK_VERSION="34.0"
TITAN_BINARYEN_VERSION="134.a"
TITAN_BINARYEN_MAJOR="${TITAN_BINARYEN_VERSION%%.*}"
LUA_RELEASE=${LUA_RELEASE:-v5.5.1-1}
LUAROCKS_VERSION=${LUAROCKS_VERSION:-3.13.0}
TITAN_LUAROCKS_MANIFEST_URL=${TITAN_LUAROCKS_MANIFEST_URL:-https://luarocks.org/manifest-5.5.json}

to_shell_path() {
  if [[ "$RUNNER_OS" == Windows ]]; then
    cygpath -u "$1"
  else
    printf '%s\n' "$1"
  fi
}

to_node_path() {
  if [[ "$RUNNER_OS" == Windows ]]; then
    cygpath -m "$1"
  else
    printf '%s\n' "$1"
  fi
}

checksum() {
  if [[ "$RUNNER_OS" == macOS ]]; then shasum -a 256 "$@"; else sha256sum "$@"; fi
}

verify_checksum() {
  local expected=$1 file=$2
  if [[ "$RUNNER_OS" == macOS ]]; then
    printf '%s  %s\n' "$expected" "$file" | shasum -a 256 -c -
  else
    printf '%s  %s\n' "$expected" "$file" | sha256sum -c --strict -
  fi
}

clean_luarocks_env() {
  env -u LUA_PATH -u LUA_CPATH -u LUA_PATH_5_5 -u LUA_CPATH_5_5 \
    -u LUA_INIT -u LUA_INIT_5_5 -u TITAN_PATH -u TITAN_PATH_0_6 -u TITAN_PATH_0_7 \
    -u TITAN_ROOT -u TITAN_TARGET -u TITAN_TARGET_PACK "$@"
}

resolve_browser_tools_spec() {
  local arch
  arch=$(uname -m)
  case "$RUNNER_OS:$arch" in
    Linux:x86_64)
      WASI_SDK_ASSET="wasi-sdk-${TITAN_WASI_SDK_VERSION}-x86_64-linux.tar.gz"
      WASI_SDK_SHA256="b761e3a0721dbae9c09a0059e5fdb2bf917d1b4a8a7b430fb3b5aafb0984b2c4"
      BINARYEN_ASSET="binaryen-version_${TITAN_BINARYEN_VERSION}-x86_64-linux.tar.gz"
      BINARYEN_SHA256="1d36402f83ccef82f7d53ed5cc4a1f55b73b4e9e141e469397cdcdc33d46f6dd"
      ;;
    Linux:aarch64|Linux:arm64)
      WASI_SDK_ASSET="wasi-sdk-${TITAN_WASI_SDK_VERSION}-arm64-linux.tar.gz"
      WASI_SDK_SHA256="f7e243dff54d60bcc576e94d6166b69f410f2500ae4a9ceef34315be10e77971"
      BINARYEN_ASSET="binaryen-version_${TITAN_BINARYEN_VERSION}-aarch64-linux.tar.gz"
      BINARYEN_SHA256="9dee1c7735f4aaff2a18bd62b6087147f49dff66e709de436ffa7560a208c4df"
      ;;
    macOS:arm64)
      WASI_SDK_ASSET="wasi-sdk-${TITAN_WASI_SDK_VERSION}-arm64-macos.tar.gz"
      WASI_SDK_SHA256="9c59398106b417f8f14913380fdf0097a8cc0ff4af9eb3ce0065a859e88d49e9"
      BINARYEN_ASSET="binaryen-version_${TITAN_BINARYEN_VERSION}-arm64-macos.tar.gz"
      BINARYEN_SHA256="59b85a599916ea2956cf2cd83d7daf26911b3aa695c2102bb1daf39b818d732c"
      ;;
    macOS:x86_64)
      WASI_SDK_ASSET="wasi-sdk-${TITAN_WASI_SDK_VERSION}-x86_64-macos.tar.gz"
      WASI_SDK_SHA256="87d27fa8adc68dee59bfbf2e22a6d34ef717c34d6bf1d8af2a56fc929d9ce0eb"
      BINARYEN_ASSET="binaryen-version_${TITAN_BINARYEN_VERSION}-x86_64-macos.tar.gz"
      BINARYEN_SHA256="d79456af91d338282f04bce729445c84da569442b91fb1f0eab2c94175ed99ac"
      ;;
    Windows:x86_64)
      WASI_SDK_ASSET="wasi-sdk-${TITAN_WASI_SDK_VERSION}-x86_64-windows.tar.gz"
      WASI_SDK_SHA256="cccb5c323a9b34f0349a9b09e8804a0a7632c68c3310f4b5f437ed57d7e71d8f"
      BINARYEN_ASSET="binaryen-version_${TITAN_BINARYEN_VERSION}-x86_64-windows.tar.gz"
      BINARYEN_SHA256="ef0abc38c2ff255e767709ee8796597bfb728f3eb5715eed9041b6398ac7ed16"
      ;;
    *)
      echo "unsupported runner OS/architecture for browser tools: $RUNNER_OS/$arch" >&2
      exit 1
      ;;
  esac
}

# Print "<release>\t<titan rock version>\t<titan-browser rock version>".
resolve_luarocks_versions() {
  local manifest_file manifest_node resolved
  if [[ -n "${TITAN_ROCK_SOURCE:-}" || -n "${TITAN_BROWSER_ROCK_SOURCE:-}" ]]; then
    if [[ -z "${TITAN_ROCK_SOURCE:-}" || -z "${TITAN_BROWSER_ROCK_SOURCE:-}" ]]; then
      echo "set both TITAN_ROCK_SOURCE and TITAN_BROWSER_ROCK_SOURCE or neither" >&2
      exit 1
    fi
    TITAN_ROCK_VERSION=$(basename "$TITAN_ROCK_SOURCE" | sed -n 's/^titan-\(.*\)[.]src[.]rock$/\1/p')
    TITAN_BROWSER_ROCK_VERSION=$(basename "$TITAN_BROWSER_ROCK_SOURCE" | sed -n 's/^titan-browser-\(.*\)[.]src[.]rock$/\1/p')
  fi
  if [[ -n "${TITAN_ROCK_VERSION:-}" || -n "${TITAN_BROWSER_ROCK_VERSION:-}" ]]; then
    if [[ -z "${TITAN_ROCK_VERSION:-}" || -z "${TITAN_BROWSER_ROCK_VERSION:-}" ]]; then
      echo "set both TITAN_ROCK_VERSION and TITAN_BROWSER_ROCK_VERSION or neither" >&2
      exit 1
    fi
    resolved=$(node --input-type=module - "$TITAN_ROCK_VERSION" "$TITAN_BROWSER_ROCK_VERSION" <<'NODE'
const [titanVer, browserVer] = process.argv.slice(2);
const pattern = /^(0\.7\.(?:0|[1-9][0-9]*))-(?:0|[1-9][0-9]*)$/;
const titanMatch = pattern.exec(titanVer);
const browserMatch = pattern.exec(browserVer);
if (!titanMatch || !browserMatch) {
  throw new Error(`invalid 0.7.x rock versions: titan=${titanVer} titan-browser=${browserVer}`);
}
if (titanMatch[1] !== browserMatch[1]) {
  throw new Error(`titan (${titanVer}) and titan-browser (${browserVer}) releases must match`);
}
console.log(`${titanMatch[1]}\t${titanVer}\t${browserVer}`);
NODE
    )
    printf '%s\n' "$resolved"
    return
  fi

  (
    manifest_file=$(mktemp)
    trap 'rm -f -- "$manifest_file"' EXIT
    curl -fsSL --retry 3 -o "$manifest_file" "$TITAN_LUAROCKS_MANIFEST_URL"
    manifest_node=$(to_node_path "$manifest_file")
  node --input-type=module - "$manifest_node" <<'NODE'
import { readFileSync } from "node:fs";
const manifest = JSON.parse(readFileSync(process.argv[2], "utf8"));
const repo = manifest?.repository;
if (!repo || typeof repo !== "object") {
  throw new Error("LuaRocks manifest-5.5.json is missing repository table");
}
const pattern = /^0\.7\.(0|[1-9][0-9]*)-(0|[1-9][0-9]*)$/;
function latestByPatch(packageName) {
  const entries = repo[packageName];
  const patches = new Map();
  if (!entries || typeof entries !== "object") return patches;
  for (const [version, items] of Object.entries(entries)) {
    const match = pattern.exec(version);
    if (!match || !Array.isArray(items)) continue;
    if (!items.some((item) => item && (item.arch === "src" || item.arch === "rockspec"))) continue;
    const patch = Number(match[1]);
    const rev = Number(match[2]);
    const prev = patches.get(patch);
    if (!prev || rev > prev.rev) patches.set(patch, { patch, rev, version });
  }
  return patches;
}
const titan = latestByPatch("titan");
const browser = latestByPatch("titan-browser");
const shared = [...titan.keys()].filter((patch) => browser.has(patch)).sort((a, b) => b - a);
if (shared.length === 0) {
  throw new Error(
    `no matching 0.7.x pair for titan (${[...titan.values()].map((v) => v.version).join(", ") || "none"}) ` +
    `and titan-browser (${[...browser.values()].map((v) => v.version).join(", ") || "none"}) in LuaRocks manifest-5.5`
  );
}
const patch = shared[0];
console.log(`0.7.${patch}\t${titan.get(patch).version}\t${browser.get(patch).version}`);
NODE
  )
}

identify() {
  local profile prefix source_dir wasi_root binaryen_root identity temp_dir
  local resolved titan_version titan_rock_version titan_browser_rock_version workspace_root exe=""

  profile=${TITAN_BUILD_PROFILE:-validation}
  if [[ "$profile" != validation && "$profile" != production ]]; then
    echo "TITAN_BUILD_PROFILE must be validation or production (got '$profile')" >&2
    exit 1
  fi
  TITAN_BUILD_PROFILE=$profile

  resolve_browser_tools_spec

  # LuaRocks configuration stores the absolute installation path. Keep the
  # Windows build and all fixtures on short local NTFS paths, not runner D:.
  if [[ "$RUNNER_OS" == Windows ]]; then
    prefix="C:/titan-sdk-$profile"
    source_dir="C:/titan-src"
    wasi_root="C:/titan-wasi-sdk"
    binaryen_root="C:/titan-binaryen"
    exe=.exe
    GITHUB_ENV=$(cygpath -u "$GITHUB_ENV")
    GITHUB_OUTPUT=$(cygpath -u "$GITHUB_OUTPUT")
  else
    prefix="$(pwd -P)/.titan-$profile"
    source_dir="$RUNNER_TEMP/titan-sdk-sources"
    workspace_root=${GITHUB_WORKSPACE:-$(dirname "$(pwd -P)")}
    wasi_root="$workspace_root/.wasi-sdk"
    binaryen_root="$workspace_root/.binaryen"
  fi

  resolved=$(resolve_luarocks_versions | tr -d '\r')
  IFS=$'\t' read -r titan_version titan_rock_version titan_browser_rock_version <<< "$resolved"

  printf '%s\n' \
    "TITAN_BUILD_PROFILE=$profile" \
    "TITAN_VERSION=$titan_version" \
    "TITAN_ROCK_VERSION=$titan_rock_version" \
    "TITAN_BROWSER_ROCK_VERSION=$titan_browser_rock_version" \
    "TITAN_PREFIX=$prefix" \
    "TITAN_SDK_SOURCES=$source_dir" \
    "WASI_SDK_PATH=$wasi_root" \
    "BINARYEN_ROOT=$binaryen_root" \
    "WASM_OPT=$binaryen_root/bin/wasm-opt$exe" >> "$GITHUB_ENV"

  printf '%s\n' \
    "titan_version=$titan_version" \
    "titan_rock_version=$titan_rock_version" \
    "titan_browser_rock_version=$titan_browser_rock_version" \
    "wasi_sdk_version=$TITAN_WASI_SDK_VERSION" \
    "wasi_sdk_sha256=$WASI_SDK_SHA256" \
    "wasi_sdk_root=$wasi_root" \
    "binaryen_version=$TITAN_BINARYEN_VERSION" \
    "binaryen_sha256=$BINARYEN_SHA256" \
    "binaryen_root=$binaryen_root" >> "$GITHUB_OUTPUT"

  temp_dir=$(to_shell_path "$RUNNER_TEMP")
  identity=$({
    toolchain_inputs "$prefix" "$source_dir" "$wasi_root" "$binaryen_root"
  } | tee "$temp_dir/titan-toolchain" | checksum | cut -d' ' -f1)
  cat "$temp_dir/titan-toolchain"
  printf 'Resolved LuaRocks pair: titan %s, titan-browser %s (profile=%s)\n' \
    "$titan_rock_version" "$titan_browser_rock_version" "$profile"
  printf 'toolchain=%s\n' "$identity" >> "$GITHUB_OUTPUT"
}

toolchain_inputs() {
  local arch
  arch=$(uname -m)
  printf '%s\n' "$1" "$2" "$3" "$4" "$TITAN_BUILD_PROFILE" \
    "$RUNNER_OS" "$arch" "$LUA_RELEASE" "$LUAROCKS_VERSION" \
    "$WASI_SDK_ASSET" "$WASI_SDK_SHA256" "$BINARYEN_ASSET" "$BINARYEN_SHA256"
  for source in "${TITAN_ROCK_SOURCE:-}" "${TITAN_BROWSER_ROCK_SOURCE:-}"; do
    if [[ -n "$source" ]]; then checksum "$(to_shell_path "$source")"; fi
  done
  make --version
  cmake --version
  case "$RUNNER_OS" in
    Linux)
      case "$arch" in x86_64|aarch64|arm64) ;; *) echo "unsupported Linux arch: $arch" >&2; exit 1 ;; esac
      clang --version
      ld.lld --version
      dpkg-query -W libc6-dev libreadline-dev libssl-dev clang-23 lld-23 llvm-23-dev libclang-cpp23-dev
      ;;
    macOS)
      case "$arch" in arm64|x86_64) ;; *) echo "unsupported macOS arch: $arch" >&2; exit 1 ;; esac
      sw_vers
      clang --version
      xcrun --show-sdk-path
      brew --prefix
      brew list --versions readline llvm lld openssl@3
      ;;
    Windows)
      test "$MSYSTEM" = CLANG64
      test "$arch" = x86_64
      cygpath -m /clang64
      pacman -Q
      ;;
    *)
      echo "unsupported runner OS: $RUNNER_OS" >&2
      exit 1
      ;;
  esac
}

verify_browser_tools() {
  local exe="" wasi_dir binaryen_dir node_bin
  if [[ "$RUNNER_OS" == Windows ]]; then exe=".exe"; fi
  wasi_dir=$(to_shell_path "$WASI_SDK_PATH")
  binaryen_dir=$(to_shell_path "$BINARYEN_ROOT")

  test -x "$wasi_dir/bin/clang$exe"
  test "$(head -n 1 "$wasi_dir/VERSION" | tr -d '\r')" = "$TITAN_WASI_SDK_VERSION"
  "$wasi_dir/bin/clang$exe" --version | head -n 1
  test -x "$binaryen_dir/bin/wasm-opt$exe"
  [[ "$("$binaryen_dir/bin/wasm-opt$exe" --version | tr -d '\r')" =~ ^wasm-opt\ version\ ${TITAN_BINARYEN_MAJOR}([[:space:]]|$) ]]

  if [[ -z "${TITAN_NODE:-}" ]]; then
    echo "TITAN_NODE must point to a Node 26+ runtime with unflagged JSPI" >&2
    exit 1
  fi
  node_bin=$(to_shell_path "$TITAN_NODE")
  test -x "$node_bin"
  "$node_bin" -e '
    const major = Number(process.versions.node.split(".")[0]);
    if (major < 26) throw new Error(`expected Node 26+, found ${process.version}`);
    if (typeof WebAssembly.promising !== "function" || typeof WebAssembly.Suspending !== "function") {
      throw new Error("Node 26+ with unflagged JSPI is required");
    }
  '
  printf 'TITAN_NODE=%s (%s)\n' "$TITAN_NODE" "$("$node_bin" --version | tr -d '\r')"
}

provision_browser_tools() {
  local exe="" wasi_dir binaryen_dir temp_dir archive
  if [[ "$RUNNER_OS" == Windows ]]; then exe=".exe"; fi
  resolve_browser_tools_spec
  wasi_dir=$(to_shell_path "$WASI_SDK_PATH")
  binaryen_dir=$(to_shell_path "$BINARYEN_ROOT")
  temp_dir=$(to_shell_path "$RUNNER_TEMP")

  if [[ ! -x "$wasi_dir/bin/clang$exe" ]] ||
     [[ "$(head -n 1 "$wasi_dir/VERSION" 2>/dev/null | tr -d '\r')" != "$TITAN_WASI_SDK_VERSION" ]]; then
    archive="$temp_dir/$WASI_SDK_ASSET"
    curl -fsSL --retry 3 -o "$archive" \
      "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-${TITAN_WASI_SDK_VERSION%%.*}/$WASI_SDK_ASSET"
    verify_checksum "$WASI_SDK_SHA256" "$archive"
    rm -rf -- "$wasi_dir"
    mkdir -p "$wasi_dir"
    tar -xzf "$archive" -C "$wasi_dir" --strip-components=1
    rm -f -- "$archive"
  fi

  if [[ ! -x "$binaryen_dir/bin/wasm-opt$exe" ]] ||
     ! [[ "$("$binaryen_dir/bin/wasm-opt$exe" --version 2>/dev/null | tr -d '\r')" =~ ^wasm-opt\ version\ ${TITAN_BINARYEN_MAJOR}([[:space:]]|$) ]]; then
    archive="$temp_dir/$BINARYEN_ASSET"
    curl -fsSL --retry 3 -o "$archive" \
      "https://github.com/WebAssembly/binaryen/releases/download/version_${TITAN_BINARYEN_VERSION}/$BINARYEN_ASSET"
    verify_checksum "$BINARYEN_SHA256" "$archive"
    rm -rf -- "$binaryen_dir"
    mkdir -p "$binaryen_dir"
    if [[ "$RUNNER_OS" == macOS ]]; then
      tar -xzf "$archive" -C "$binaryen_dir" --strip-components=1 \
        "binaryen-version_${TITAN_BINARYEN_VERSION}/bin/wasm-opt" \
        "binaryen-version_${TITAN_BINARYEN_VERSION}/lib"
    else
      tar -xzf "$archive" -C "$binaryen_dir" --strip-components=1 \
        "binaryen-version_${TITAN_BINARYEN_VERSION}/bin/wasm-opt$exe"
    fi
    rm -f -- "$archive"
  fi

  verify_browser_tools
}

install_unix_bootstrap() (
  mkdir -p "$TITAN_SDK_SOURCES"
  cd "$TITAN_SDK_SOURCES"
  rm -rf lua "luarocks-$LUAROCKS_VERSION"
  mkdir lua
  curl -fsSL --retry 3 -o lua.tar.gz \
    "https://github.com/mascarenhas/lua-5.5.1/archive/refs/tags/$LUA_RELEASE.tar.gz"
  tar -xzf lua.tar.gz --strip-components=1 -C lua
  local flags='-O2' platform=linux-readline readline_prefix
  if [[ "$TITAN_BUILD_PROFILE" == validation ]]; then
    flags='-O2 -fno-lto'
  fi
  if [[ "$RUNNER_OS" == macOS ]]; then
    platform=macosx
    readline_prefix=$(brew --prefix readline)
    make -C lua -j"$TITAN_JOBS" "$platform" PREFIX="$TITAN_PREFIX" CC=clang \
      MYCFLAGS="$flags -I$readline_prefix/include" MYLDFLAGS="$flags -L$readline_prefix/lib"
  else
    make -C lua -j"$TITAN_JOBS" "$platform" PREFIX="$TITAN_PREFIX" CC=clang \
      MYCFLAGS="$flags" MYLDFLAGS="$flags"
  fi
  make -C lua install PREFIX="$TITAN_PREFIX"

  curl -fsSL --retry 3 -o luarocks.tar.gz \
    "https://luarocks.github.io/luarocks/releases/luarocks-$LUAROCKS_VERSION.tar.gz"
  tar -xzf luarocks.tar.gz
  cd "luarocks-$LUAROCKS_VERSION"
  ./configure --prefix="$TITAN_PREFIX" --rocks-tree="$TITAN_PREFIX" \
    --with-lua="$TITAN_PREFIX" --force-config
  make LUA_DIR="$TITAN_PREFIX"
  make install LUA_DIR="$TITAN_PREFIX"
)

install_windows_bootstrap() (
  test "$MSYSTEM" = CLANG64
  test "$(clang.exe -dumpmachine)" = x86_64-w64-windows-gnu
  unset LD

  local source_shell prefix_shell lua_cflags lua_ldflags deps_cflags deps_ldflags
  source_shell=$(to_shell_path "$TITAN_SDK_SOURCES")
  prefix_shell=$(to_shell_path "$TITAN_PREFIX")
  mkdir -p "$source_shell" "$prefix_shell/etc/luarocks"
  cd "$source_shell"
  rm -rf lua "luarocks-$LUAROCKS_VERSION-windows-64"
  mkdir lua

  curl -fsSL --retry 3 -o lua.tar.gz \
    "https://github.com/mascarenhas/lua-5.5.1/archive/refs/tags/$LUA_RELEASE.tar.gz"
  tar -xzf lua.tar.gz --strip-components=1 -C lua

  # Match Titan's Makefile.win lua-build manifest (UTF-8 activeCodePage + longPathAware).
  cat > lua/src/lua-5.5.1-windows.manifest <<'XML'
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity name="Titan.Lua" version="5.5.1.0"
                    processorArchitecture="amd64" type="win32"/>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <activeCodePage xmlns="http://schemas.microsoft.com/SMI/2019/WindowsSettings">UTF-8</activeCodePage>
      <longPathAware xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">true</longPathAware>
    </windowsSettings>
  </application>
</assembly>
XML
  printf '1 24 "lua-5.5.1-windows.manifest"\n' > lua/src/lua-5.5.1-windows.rc
  llvm-rc -FO lua/src/lua-windows.res lua/src/lua-5.5.1-windows.rc

  lua_cflags='-O2 -Wall -Wextra'
  lua_ldflags=''
  deps_cflags='-O2'
  deps_ldflags=''
  if [[ "$TITAN_BUILD_PROFILE" == validation ]]; then
    lua_cflags='-O2 -fno-lto -Wall -Wextra'
    lua_ldflags='-O2 -fno-lto'
    deps_cflags='-O2 -fno-lto'
    deps_ldflags='-O2 -fno-lto'
  fi

  mingw32-make -j1 -C lua/src mingw \
    PREFIX="$TITAN_PREFIX" \
    CC="clang.exe -std=c99" \
    CFLAGS="$lua_cflags -DLUA_BUILD_AS_DLL" \
    MYLDFLAGS="$lua_ldflags -Xlinker --no-insert-timestamp" \
    MYDLLFLAGS="$lua_ldflags -Xlinker --no-insert-timestamp" \
    LUA_IMPLIB=liblua55.a MYLUAOBJS=lua-windows.res MINGW_STRIP=
  make -C lua install PREFIX="$prefix_shell"

  test -x "$prefix_shell/bin/lua.exe"
  test -s "$prefix_shell/bin/lua55.dll"
  test -s "$prefix_shell/lib/liblua55.a"
  test -s "$prefix_shell/include/lua.h"
  test -s "$prefix_shell/src/lua-5.5.1/lua.h"

  # Match Titan's scripts/install_windows_luarocks.sh standalone configuration.
  local archive="$source_shell/luarocks-$LUAROCKS_VERSION-windows-64.zip"
  curl -fsSL --retry 3 -o "$archive" \
    "https://luarocks.github.io/luarocks/releases/luarocks-$LUAROCKS_VERSION-windows-64.zip"
  unzip -qo "$archive" -d "$source_shell"
  cp "$source_shell/luarocks-$LUAROCKS_VERSION-windows-64/luarocks.exe" "$prefix_shell/bin/luarocks.exe"
  cp "$source_shell/luarocks-$LUAROCKS_VERSION-windows-64/luarocks-admin.exe" "$prefix_shell/bin/luarocks-admin.exe"

  TITAN_LUA_PREFIX="$TITAN_PREFIX" \
  CC="clang.exe" AR="llvm-ar" RANLIB="llvm-ranlib" ROCK_MAKE="mingw32-make" \
  COMPILER_DEPS_CFLAGS="$deps_cflags" COMPILER_DEPS_LDFLAGS="$deps_ldflags" \
  MSYS2_ARG_CONV_EXCL='*' \
  "$prefix_shell/bin/lua.exe" -E - <<'LUA'
local prefix = assert(os.getenv('TITAN_LUA_PREFIX'))
local file = assert(io.open(prefix .. '/etc/luarocks/config-5.5.lua', 'w'))
local function setting(name, value)
  assert(file:write(name, ' = ', string.format('%q', value), ',\n'))
end
assert(file:write('lua_version = "5.5"\nfs_use_modules = true\ncmake_generator = "Ninja"\nrocks_trees = { ', string.format('%q', prefix), ' }\n'))
assert(file:write('variables = {\n'))
for name, value in pairs {
  LUA = prefix .. '/bin/lua.exe', LUA_DIR = prefix,
  LUA_BINDIR = prefix .. '/bin', LUA_INCDIR = prefix .. '/include',
  LUA_LIBDIR = prefix .. '/lib', LUALIB = 'liblua55.a',
  CC = os.getenv('CC') or 'clang.exe', LD = os.getenv('CC') or 'clang.exe',
  AR = os.getenv('AR') or 'llvm-ar', RANLIB = os.getenv('RANLIB') or 'llvm-ranlib',
  MAKE = os.getenv('ROCK_MAKE') or 'mingw32-make',
  CFLAGS = os.getenv('COMPILER_DEPS_CFLAGS') or '-O2',
  LDFLAGS = os.getenv('COMPILER_DEPS_LDFLAGS') or '',
  LIBFLAG = '-shared',
} do setting('  ' .. name, value) end
assert(file:write('}\n'))
assert(file:close())
LUA
)

install_components() {
  local luarocks=$1 components name version
  # Install any bundled external Lua rocks before resolving titan-browser.
  # Since Titan 0.7.4 there are none (bundledLuaRocks() is empty).
  components=$(node --input-type=module -e '
    import { bundledLuaRocks } from "./scripts/bundled-rocks.mjs";
    for (const rock of bundledLuaRocks()) console.log(`${rock.directory ?? rock.rockName} ${rock.version}`);
  ' | tr -d '\r')
  if [[ -z "$components" ]]; then
    return 0
  fi
  while read -r name version; do
    clean_luarocks_env "$luarocks" --lua-version=5.5 --tree="$TITAN_PREFIX" install "$name" "$version"
  done <<< "$components"
}

# Install the titan and titan-browser rocks, from LuaRocks or local sources.
install_titan_rocks() {
  local luarocks=$1
  if [[ -n "${TITAN_ROCK_SOURCE:-}" ]]; then
    clean_luarocks_env "$luarocks" --lua-version=5.5 --tree="$TITAN_PREFIX" install "$TITAN_ROCK_SOURCE"
    clean_luarocks_env "$luarocks" --lua-version=5.5 --tree="$TITAN_PREFIX" install "$TITAN_BROWSER_ROCK_SOURCE"
  else
    clean_luarocks_env "$luarocks" --lua-version=5.5 --tree="$TITAN_PREFIX" install titan "$TITAN_ROCK_VERSION"
    clean_luarocks_env "$luarocks" --lua-version=5.5 --tree="$TITAN_PREFIX" install titan-browser "$TITAN_BROWSER_ROCK_VERSION"
  fi
}

install_compiler() {
  verify_browser_tools
  if [[ "$RUNNER_OS" == Windows ]]; then
    local prefix_shell
    prefix_shell=$(to_shell_path "$TITAN_PREFIX")
    install_windows_bootstrap
    unset LD
    export PATH="$prefix_shell/bin:$PATH"
    export LUAROCKS_CONFIG="$TITAN_PREFIX/etc/luarocks/config-5.5.lua"
    install_components "$prefix_shell/bin/luarocks.exe"
    install_titan_rocks "$prefix_shell/bin/luarocks.exe"
  else
    install_unix_bootstrap
    export PATH="$TITAN_PREFIX/bin:$PATH"
    install_components "$TITAN_PREFIX/bin/luarocks"
    install_titan_rocks "$TITAN_PREFIX/bin/luarocks"
  fi
}

verify_sdk() {
  local prefix_shell compiler suffix=so exe="" actual library
  prefix_shell=$(to_shell_path "$TITAN_PREFIX")
  library="$prefix_shell/lib/titan/0.7"
  if [[ "$RUNNER_OS" == Windows ]]; then
    exe=.exe
    suffix=dll
    local ssl_dll crypto_dll
    ssl_dll=$(llvm-dlltool --identify-strict -I "$library/lib/libssl.dll.a" | tr -d '\r')
    crypto_dll=$(llvm-dlltool --identify-strict -I "$library/lib/libcrypto.dll.a" | tr -d '\r')
    case "$ssl_dll:$crypto_dll" in
      libssl-4-x64.dll:libcrypto-4-x64.dll|libssl-3-x64.dll:libcrypto-3-x64.dll) ;;
      *) echo "unexpected Windows OpenSSL DLL pair: $ssl_dll / $crypto_dll" >&2; exit 1 ;;
    esac
    for dll in lua55.dll libuv-1.dll libllhttp-9.4.dll libsqlite3-0.dll "$ssl_dll" "$crypto_dll"; do
      test -s "$prefix_shell/bin/$dll"
    done
  fi
  compiler="$prefix_shell/bin/titanc$exe"
  test -x "$compiler"
  test -x "$prefix_shell/bin/titanc-driver$exe"
  test -x "$prefix_shell/libexec/titan/0.7/query$exe"
  test -x "$prefix_shell/libexec/titan/0.7/llvm-worker$exe"
  for file in target.tpk build-profile "titan.$suffix" "titan-compiler.$suffix"; do
    test -s "$library/$file"
  done
  test -d "$library/include"
  test -s "$prefix_shell/lib/lua/5.5/titan.$suffix"
  test -s "$prefix_shell/lib/lua/5.5/titan_dts_lpeglabel.$suffix"
  test -s "$prefix_shell/share/lua/5.5/titan-compiler/dts.lua"
  test "$(tr -d '\r' < "$library/build-profile")" = "$TITAN_BUILD_PROFILE"

  actual=$("$compiler" --print-root | tr -d '\r')
  if [[ "$RUNNER_OS" == Windows ]]; then actual=$(cygpath -m "$actual"); fi
  test "$actual" = "$TITAN_PREFIX"

  # The browser target pack installed by titan-browser, its profile, and a
  # browser analysis through it.
  for file in target.tpk build-profile titan.a; do
    test -s "$prefix_shell/lib/titan-browser/0.7/$file"
  done
  test "$(tr -d '\r' < "$prefix_shell/lib/titan-browser/0.7/build-profile")" = "$TITAN_BUILD_PROFILE"
  node scripts/browser-pack.mjs --check-prefix "$TITAN_PREFIX"
  TITAN_ROOT="$TITAN_PREFIX" node --test scripts/browser-pack.test.mjs
}

resolve_cmd() {
  local resolved titan_version titan_rock_version titan_browser_rock_version out_path
  resolved=$(resolve_luarocks_versions | tr -d '\r')
  IFS=$'\t' read -r titan_version titan_rock_version titan_browser_rock_version <<< "$resolved"
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    out_path=$(to_shell_path "$GITHUB_OUTPUT")
    printf '%s\n' \
      "titan_version=$titan_version" \
      "titan_rock_version=$titan_rock_version" \
      "titan_browser_rock_version=$titan_browser_rock_version" >> "$out_path"
  fi
  printf 'Resolved LuaRocks pair: titan %s, titan-browser %s\n' \
    "$titan_rock_version" "$titan_browser_rock_version"
}

case ${1:-} in
  resolve) resolve_cmd ;;
  identify) identify ;;
  tools) provision_browser_tools ;;
  install) install_compiler ;;
  inspect) verify_sdk ;;
  *) echo 'usage: bash scripts/ci-titan-sdk.sh {resolve|identify|tools|install|inspect}' >&2; exit 2 ;;
esac
