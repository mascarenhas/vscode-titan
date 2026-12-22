#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "usage: $0 PATH-TO-SERVER" >&2
  exit 2
fi

# The server executable embeds Lua and the Titan runtime, exports the Lua C API
# for the providers it loads (titan.so, titan-compiler.so), and links no other
# language or runtime library: libuv, llhttp, SQLite and OpenSSL belong to the
# SDK's providers, not to the executable.
server=$1
if [[ ! -x "$server" ]]; then
  echo "server is missing or not executable: $server" >&2
  exit 1
fi

file "$server"

case "$(uname -s)" in
  Linux)
    host_arch=$(uname -m)
    case "$host_arch" in
      x86_64) expected_machine='Advanced Micro Devices X86-64' ;;
      aarch64|arm64) expected_machine='AArch64' ;;
      armv7l) expected_machine='ARM' ;;
      *)
        echo "unsupported Linux host architecture: $host_arch" >&2
        exit 1
        ;;
    esac
    actual_machine=$(readelf -h "$server" | sed -n 's/^[[:space:]]*Machine:[[:space:]]*//p')
    if [[ "$actual_machine" != "$expected_machine" ]]; then
      echo "server ELF architecture mismatch: expected $expected_machine, found ${actual_machine:-unknown}" >&2
      exit 1
    fi
    dependencies=$(ldd "$server")
    printf '%s\n' "$dependencies"
    if grep -Fq 'not found' <<<"$dependencies"; then
      echo "server has an unresolved dynamic dependency" >&2
      exit 1
    fi
    required_glibc=$(
      objdump -T "$server" |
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
        echo "server requires GLIBC_$required_glibc, newer than the allowed GLIBC_$TITAN_MAX_GLIBC_VERSION baseline" >&2
        exit 1
      fi
    fi
    if grep -Eiq 'lib(lua|titan|uv|llhttp|sqlite|ssl|crypto|lpeg|pcre)' <<<"$dependencies"; then
      echo "server has an unexpected dynamic language/runtime dependency" >&2
      exit 1
    fi
    if ! nm -D --defined-only "$server" |
        grep -E '[[:space:]]lua_gettop$' >/dev/null; then
      echo "server does not export the embedded Lua C API (lua_gettop is absent)" >&2
      exit 1
    fi
    ;;
  Darwin)
    host_arch=$(uname -m)
    case "$host_arch" in
      arm64|x86_64) ;;
      *)
        echo "unsupported Darwin host architecture: $host_arch" >&2
        exit 1
        ;;
    esac
    actual_archs=$(lipo -archs "$server")
    if [[ "$actual_archs" != "$host_arch" ]]; then
      echo "server Mach-O architecture mismatch: expected $host_arch, found ${actual_archs:-unknown}" >&2
      exit 1
    fi
    dependencies=$(otool -L "$server")
    printf '%s\n' "$dependencies"
    if grep -Eiq 'lib(lua|titan|uv|llhttp|sqlite|ssl|crypto|lpeg|pcre)' <<<"$dependencies"; then
      echo "server has an unexpected dynamic language/runtime dependency" >&2
      exit 1
    fi
    if grep -Eiq '^[[:space:]]+(/opt/homebrew|/usr/local)/' <<<"$dependencies"; then
      echo "server has a non-system Homebrew dynamic dependency" >&2
      exit 1
    fi
    if ! nm -gU "$server" |
        grep -E '[[:space:]]_lua_gettop$' >/dev/null; then
      echo "server does not export the embedded Lua C API (lua_gettop is absent)" >&2
      exit 1
    fi
    ;;
  *)
    echo "native dependency inspection is unsupported on $(uname -s)" >&2
    exit 1
    ;;
esac
