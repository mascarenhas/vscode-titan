#!/usr/bin/env bash
set -euo pipefail

# Provision a Titan native + browser SDK from LuaRocks (titan + titan-browser)
# together with pinned wasi-sdk 34.0, Binaryen version_133, and Node 26.
TITAN_WASI_SDK_VERSION="34.0"
TITAN_BINARYEN_VERSION="133"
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
    -u LUA_INIT -u LUA_INIT_5_5 -u TITAN_PATH -u TITAN_PATH_0_6 \
    -u TITAN_ROOT -u TITAN_TARGET "$@"
}

resolve_browser_tools_spec() {
  local arch
  arch=$(uname -m)
  case "$RUNNER_OS:$arch" in
    Linux:x86_64)
      WASI_SDK_ASSET="wasi-sdk-${TITAN_WASI_SDK_VERSION}-x86_64-linux.tar.gz"
      WASI_SDK_SHA256="b761e3a0721dbae9c09a0059e5fdb2bf917d1b4a8a7b430fb3b5aafb0984b2c4"
      BINARYEN_ASSET="binaryen-version_${TITAN_BINARYEN_VERSION}-x86_64-linux.tar.gz"
      BINARYEN_SHA256="2dc9c7813f5375db93d96ead4b78222fcc3e2677bbb832297af4797782a37489"
      ;;
    Linux:aarch64|Linux:arm64)
      WASI_SDK_ASSET="wasi-sdk-${TITAN_WASI_SDK_VERSION}-arm64-linux.tar.gz"
      WASI_SDK_SHA256="f7e243dff54d60bcc576e94d6166b69f410f2500ae4a9ceef34315be10e77971"
      BINARYEN_ASSET="binaryen-version_${TITAN_BINARYEN_VERSION}-aarch64-linux.tar.gz"
      BINARYEN_SHA256="89c07ea56faf38d0fbecf36ca8ec0721756716185f265b568e133d427f299bf8"
      ;;
    macOS:arm64)
      WASI_SDK_ASSET="wasi-sdk-${TITAN_WASI_SDK_VERSION}-arm64-macos.tar.gz"
      WASI_SDK_SHA256="9c59398106b417f8f14913380fdf0097a8cc0ff4af9eb3ce0065a859e88d49e9"
      BINARYEN_ASSET="binaryen-version_${TITAN_BINARYEN_VERSION}-arm64-macos.tar.gz"
      BINARYEN_SHA256="ad66da82ac13f163e424b1643f16c6dfcccc98b5966296b43e52d3cab04f84a8"
      ;;
    macOS:x86_64)
      WASI_SDK_ASSET="wasi-sdk-${TITAN_WASI_SDK_VERSION}-x86_64-macos.tar.gz"
      WASI_SDK_SHA256="87d27fa8adc68dee59bfbf2e22a6d34ef717c34d6bf1d8af2a56fc929d9ce0eb"
      BINARYEN_ASSET="binaryen-version_${TITAN_BINARYEN_VERSION}-x86_64-macos.tar.gz"
      BINARYEN_SHA256="13a9b90be775c6389ce3d1f879cb8627bea56708ba8c122983941d53a8199b95"
      ;;
    Windows:x86_64)
      WASI_SDK_ASSET="wasi-sdk-${TITAN_WASI_SDK_VERSION}-x86_64-windows.tar.gz"
      WASI_SDK_SHA256="cccb5c323a9b34f0349a9b09e8804a0a7632c68c3310f4b5f437ed57d7e71d8f"
      BINARYEN_ASSET="binaryen-version_${TITAN_BINARYEN_VERSION}-x86_64-windows.tar.gz"
      BINARYEN_SHA256="17a2cbeac6b5693c5fbafab3838d3c65fd9c1eb38b05f5baec6c657e8c84995b"
      ;;
    *)
      echo "unsupported runner OS/architecture for browser tools: $RUNNER_OS/$arch" >&2
      exit 1
      ;;
  esac
}

resolve_luarocks_versions() {
  local manifest_file manifest_node resolved
  if [[ -n "${TITAN_ROCK_VERSION:-}" || -n "${TITAN_BROWSER_ROCK_VERSION:-}" ]]; then
    if [[ -z "${TITAN_ROCK_VERSION:-}" || -z "${TITAN_BROWSER_ROCK_VERSION:-}" ]]; then
      echo "set both TITAN_ROCK_VERSION and TITAN_BROWSER_ROCK_VERSION or neither" >&2
      exit 1
    fi
    resolved=$(node --input-type=module - "$TITAN_ROCK_VERSION" "$TITAN_BROWSER_ROCK_VERSION" <<'NODE'
const [titanVer, browserVer] = process.argv.slice(2);
const pattern = /^(0\.6\.(?:0|[1-9][0-9]*))-(?:0|[1-9][0-9]*)$/;
const titanMatch = pattern.exec(titanVer);
const browserMatch = pattern.exec(browserVer);
if (!titanMatch || !browserMatch) {
  throw new Error(`invalid 0.6.x rock versions: titan=${titanVer} titan-browser=${browserVer}`);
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
const pattern = /^0\.6\.(0|[1-9][0-9]*)-(0|[1-9][0-9]*)$/;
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
    `no matching 0.6.x pair for titan (${[...titan.values()].map((v) => v.version).join(", ") || "none"}) ` +
    `and titan-browser (${[...browser.values()].map((v) => v.version).join(", ") || "none"}) in LuaRocks manifest-5.5`
  );
}
const patch = shared[0];
console.log(`0.6.${patch}\t${titan.get(patch).version}\t${browser.get(patch).version}`);
NODE
  )
}

identify() {
  local profile prefix source_dir wasi_root binaryen_root identity temp_dir
  local resolved titan_version titan_rock_version titan_browser_rock_version workspace_root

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
    "BINARYEN_ROOT=$binaryen_root" >> "$GITHUB_ENV"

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
  printf '%s\n' "$1" "$2" "$3" "$4" "$OPENSSL_MODE" "$TITAN_BUILD_PROFILE" \
    "$RUNNER_OS" "$arch" "$LUA_RELEASE" "$LUAROCKS_VERSION" \
    "$WASI_SDK_ASSET" "$WASI_SDK_SHA256" "$BINARYEN_ASSET" "$BINARYEN_SHA256"
  make --version
  cmake --version
  case "$RUNNER_OS" in
    Linux)
      case "$arch" in x86_64|aarch64|arm64) ;; *) echo "unsupported Linux arch: $arch" >&2; exit 1 ;; esac
      cc --version
      dpkg-query -W gcc libc6-dev libreadline-dev libssl-dev
      ;;
    macOS)
      case "$arch" in arm64|x86_64) ;; *) echo "unsupported macOS arch: $arch" >&2; exit 1 ;; esac
      sw_vers
      cc --version
      xcrun --show-sdk-path
      brew --prefix
      brew list --versions readline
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
  test "$("$binaryen_dir/bin/wasm-opt$exe" --version | tr -d '\r')" = \
    "wasm-opt version $TITAN_BINARYEN_VERSION (version_$TITAN_BINARYEN_VERSION)"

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
     [[ "$("$binaryen_dir/bin/wasm-opt$exe" --version 2>/dev/null | tr -d '\r')" != \
        "wasm-opt version $TITAN_BINARYEN_VERSION (version_$TITAN_BINARYEN_VERSION)" ]]; then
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
    make -C lua -j"$TITAN_JOBS" "$platform" PREFIX="$TITAN_PREFIX" CC=cc \
      MYCFLAGS="$flags -I$readline_prefix/include" MYLDFLAGS="$flags -L$readline_prefix/lib"
  else
    make -C lua -j"$TITAN_JOBS" "$platform" PREFIX="$TITAN_PREFIX" CC=cc \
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
  # Install the VSIX's exact bundled dependency versions before resolving the
  # compiler rock's dependency ranges.
  components=$(node --input-type=module -e '
    import { compilerRocks } from "./scripts/compiler-rocks.mjs";
    for (const rock of compilerRocks()) console.log(`${rock.directory ?? rock.rockName} ${rock.version}`);
  ' | tr -d '\r')
  test -n "$components"
  while read -r name version; do
    clean_luarocks_env "$luarocks" --lua-version=5.5 --tree="$TITAN_PREFIX" install "$name" "$version"
  done <<< "$components"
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
    clean_luarocks_env "$prefix_shell/bin/luarocks.exe" --lua-version=5.5 --tree="$TITAN_PREFIX" \
      install titan "$TITAN_ROCK_VERSION"
    clean_luarocks_env "$prefix_shell/bin/luarocks.exe" --lua-version=5.5 --tree="$TITAN_PREFIX" \
      install titan-browser "$TITAN_BROWSER_ROCK_VERSION"
  else
    install_unix_bootstrap
    export PATH="$TITAN_PREFIX/bin:$PATH"
    install_components "$TITAN_PREFIX/bin/luarocks"
    clean_luarocks_env "$TITAN_PREFIX/bin/luarocks" --lua-version=5.5 --tree="$TITAN_PREFIX" \
      install titan "$TITAN_ROCK_VERSION"
    clean_luarocks_env "$TITAN_PREFIX/bin/luarocks" --lua-version=5.5 --tree="$TITAN_PREFIX" \
      install titan-browser "$TITAN_BROWSER_ROCK_VERSION"
  fi
}

verify_sdk() {
  local prefix_shell compiler lua_bin suffix=so observed_profile actual
  prefix_shell=$(to_shell_path "$TITAN_PREFIX")
  compiler="$prefix_shell/bin/titanc"
  lua_bin="$prefix_shell/bin/lua"
  if [[ "$RUNNER_OS" == Windows ]]; then
    compiler+=.exe
    lua_bin+=.exe
    suffix=dll
    test -s "$prefix_shell/lib/titan/0.6/titan.dll"
    local ssl_dll crypto_dll
    ssl_dll=$(llvm-dlltool --identify-strict -I "$prefix_shell/lib/libssl.dll.a" | tr -d '\r')
    crypto_dll=$(llvm-dlltool --identify-strict -I "$prefix_shell/lib/libcrypto.dll.a" | tr -d '\r')
    case "$ssl_dll:$crypto_dll" in
      libssl-4-x64.dll:libcrypto-4-x64.dll|libssl-3-x64.dll:libcrypto-3-x64.dll) ;;
      *) echo "unexpected Windows OpenSSL DLL pair: $ssl_dll / $crypto_dll" >&2; exit 1 ;;
    esac
    test -s "$prefix_shell/bin/$ssl_dll"
    test -s "$prefix_shell/bin/$crypto_dll"
  else
    test -s "$prefix_shell/lib/titan/0.6/titan.a"
  fi
  test -x "$compiler"
  test -s "$prefix_shell/lib/titan/0.6/libtitan.a"
  test -s "$prefix_shell/lib/lua/5.5/titan.$suffix"
  test -s "$prefix_shell/include/titan/ffi.h"
  test -s "$prefix_shell/include/titan/browser.h"
  test -s "$prefix_shell/src/lua-5.5.1/lua.h"
  test -s "$prefix_shell/share/titan/LICENSE"
  test "$(tr -d '\r' < "$prefix_shell/etc/titan/build-profile")" = "$TITAN_BUILD_PROFILE"

  actual=$("$compiler" --print-root | tr -d '\r')
  if [[ "$RUNNER_OS" == Windows ]]; then actual=$(cygpath -m "$actual"); fi
  test "$actual" = "$TITAN_PREFIX"
  "$compiler" --help

  # Verify the complete browser semantic SDK installed by titan-browser.
  test -s "$prefix_shell/lib/titan-browser/0.6/absent-modules"
  test -s "$prefix_shell/lib/titan-browser/0.6/analysis-target"
  test -s "$prefix_shell/lib/titan-browser/0.6/titan.a"
  test "$(tr -d '\r' < "$prefix_shell/lib/titan-browser/0.6/build-profile")" = "$TITAN_BUILD_PROFILE"

  observed_profile=$(TITAN_ROOT="$TITAN_PREFIX" "$lua_bin" -E scripts/verify-browser-semantics.lua \
    "$TITAN_PREFIX" "$TITAN_PREFIX" "$TITAN_VERSION" | tr -d '\r')
  test "$observed_profile" = "$TITAN_BUILD_PROFILE"
  node scripts/browser-semantic-pack.mjs --check-prefix "$TITAN_PREFIX"
  TITAN_ROOT="$TITAN_PREFIX" node --test scripts/browser-semantic-pack.test.mjs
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
