import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scripts = path.dirname(fileURLToPath(import.meta.url));
const repositoryMakefile = path.join(scripts, "..", "Makefile");
const unixInspectionOnly = process.platform === "win32" ? "Windows uses PE/DLL inspection instead of inspect-server.sh" : false;
const unixMakeOnly = process.platform === "win32" ? "Windows uses build-windows.mjs instead of the Unix Makefile" : false;

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

async function fixture(context) {
  const root = await mkdtemp(path.join(tmpdir(), "vscode-titan-native-package-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  async function put(relative, contents = "fixture\n", executable = false) {
    const filename = path.join(root, relative);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, contents);
    if (executable) await chmod(filename, 0o755);
    return filename;
  }
  return { root, sdk: path.join(root, "sdk"), put };
}

async function nativeInspection(context, host, options = {}) {
  const state = await fixture(context);
  const server = await state.put("server", "fixture\n", true);
  const arch = options.arch ?? (host === "Darwin" ? "arm64" : "x86_64");
  const elfMachine = options.elfMachine ?? (arch === "aarch64" || arch === "arm64" ? "AArch64" : "Advanced Micro Devices X86-64");
  const machoArch = options.machoArch ?? arch;
  const exported = options.exportsLua ?? true;
  const oracles = {
    uname: 'if [[ "${1:-}" == "-m" ]]; then printf "%s\\n" "$MOCK_ARCH"; else printf "%s\\n" "$MOCK_OS"; fi',
    file: 'printf "fixture executable\\n"',
    readelf: 'printf "  Machine:                           %s\\n" "$MOCK_ELF_MACHINE"',
    lipo: 'printf "%s\\n" "$MOCK_MACHO_ARCH"',
    ldd: 'printf "%s\\n" "$MOCK_DEPENDENCIES"',
    otool: 'printf "%s\\n" "$MOCK_DEPENDENCIES"',
    objdump: 'printf "0000 DF .text 0000 (GLIBC_2.17) memcpy\\n"',
    nm: exported
      ? 'if [[ "$MOCK_OS" == Darwin ]]; then printf "0000 T _lua_gettop\\n"; else printf "0000 T lua_gettop\\n"; fi'
      : 'printf "0000 T main\\n"'
  };
  for (const [tool, body] of Object.entries(oracles)) await state.put(`tools/${tool}`, `#!/bin/bash\n${body}\n`, true);
  return (dependencies) => spawnSync("bash", [path.join(scripts, "inspect-server.sh"), server], {
    cwd: state.root, encoding: "utf8", env: {
      ...process.env, TITAN_MAX_GLIBC_VERSION: "2.39", MOCK_OS: host,
      MOCK_ARCH: arch, MOCK_ELF_MACHINE: elfMachine, MOCK_MACHO_ARCH: machoArch,
      MOCK_DEPENDENCIES: dependencies, PATH: `${path.join(state.root, "tools")}${path.delimiter}${process.env.PATH}`
    }
  });
}

const system = {
  Linux: "\tlibm.so.6 => /lib/libm.so.6 (0x0000)\n\tlibc.so.6 => /lib/libc.so.6 (0x0000)\n",
  Darwin: "server:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1.0.0)\n"
};

for (const host of ["Linux", "Darwin"]) {
  test(`${host} server inspection accepts an executable linking only system libraries`, { skip: unixInspectionOnly }, async (context) => {
    const inspect = await nativeInspection(context, host);
    const result = inspect(system[host]);
    assert.equal(result.status, 0, result.stderr);
  });

  // Providers own these libraries now; the executable must not link them.
  test(`${host} server inspection rejects dynamic language and runtime libraries`, { skip: unixInspectionOnly }, async (context) => {
    const inspect = await nativeInspection(context, host);
    const names = host === "Linux"
      ? ["libssl.so.3", "libcrypto.so.4", "liblua.so.5.5", "libuv.so.1", "libllhttp.so.9", "libsqlite3.so.0"]
      : ["libssl.3.dylib", "libcrypto.3.dylib", "liblua.5.5.dylib", "libuv.1.dylib", "libsqlite3.dylib"];
    for (const name of names) {
      const result = inspect(host === "Linux"
        ? `${system.Linux}\t${name} => /usr/lib/${name} (0x0000)\n`
        : `${system.Darwin}\t/usr/lib/${name} (compatibility version 3.0.0, current version 3.0.0)\n`);
      assert.notEqual(result.status, 0, name);
      assert.match(result.stderr, /unexpected dynamic language\/runtime dependency/);
    }
  });

  test(`${host} server inspection requires the exported Lua C API`, { skip: unixInspectionOnly }, async (context) => {
    const inspect = await nativeInspection(context, host, { exportsLua: false });
    const result = inspect(system[host]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /does not export the embedded Lua C API/);
  });
}

test("server inspection rejects unresolved dependencies", { skip: unixInspectionOnly }, async (context) => {
  const inspect = await nativeInspection(context, "Linux");
  const result = inspect(`${system.Linux}\tlibstdc++.so.6 => not found\n`);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unresolved dynamic dependency/);
});

test("Linux arm64 and Darwin x64 server inspection checks exact host architecture", { skip: unixInspectionOnly }, async (context) => {
  const armLinux = await nativeInspection(context, "Linux", { arch: "aarch64", elfMachine: "AArch64" });
  assert.equal(armLinux("\tlibc.so.6 => /lib/aarch64-linux-gnu/libc.so.6 (0x0000)\n").status, 0);
  const wrongLinux = await nativeInspection(context, "Linux", { arch: "aarch64", elfMachine: "Advanced Micro Devices X86-64" });
  const wrongLinuxResult = wrongLinux("\tlibc.so.6 => /lib/aarch64-linux-gnu/libc.so.6 (0x0000)\n");
  assert.notEqual(wrongLinuxResult.status, 0);
  assert.match(wrongLinuxResult.stderr, /ELF architecture mismatch/);

  const intelMac = await nativeInspection(context, "Darwin", { arch: "x86_64", machoArch: "x86_64" });
  assert.equal(intelMac(system.Darwin).status, 0);
  const wrongMac = await nativeInspection(context, "Darwin", { arch: "x86_64", machoArch: "arm64" });
  const wrongMacResult = wrongMac(system.Darwin);
  assert.notEqual(wrongMacResult.status, 0);
  assert.match(wrongMacResult.stderr, /Mach-O architecture mismatch/);
});

test("Darwin server inspection rejects Homebrew dynamic dependencies", { skip: unixInspectionOnly }, async (context) => {
  for (const [arch, prefix] of [["arm64", "/opt/homebrew"], ["x86_64", "/usr/local"]]) {
    const inspect = await nativeInspection(context, "Darwin", { arch, machoArch: arch });
    const result = inspect(`server:\n\t${prefix}/opt/readline/lib/libreadline.8.dylib (compatibility version 8.0.0)\n`);
    assert.notEqual(result.status, 0, `${arch} allowed ${prefix}`);
    assert.match(result.stderr, /non-system Homebrew dynamic dependency/);
  }
});

test("compiler and run-time environments select only the chosen SDK", { skip: unixMakeOnly }, async (context) => {
  const state = await fixture(context);
  const build = path.join(state.root, "build");
  await state.put("sdk/bin/titanc", "#!/bin/sh\nexit 0\n", true);
  const env = { ...process.env };
  for (const name of ["MAKEFLAGS", "MFLAGS", "MAKELEVEL", "TITAN_LS_LUA_PATH", "TITAN_LS_LUA_CPATH",
    "TITAN_ROUTER_WORKER_FIXTURE"]) delete env[name];
  Object.assign(env, { TITAN_PREFIX: "/unrelated/selection", TITAN_ROOT: "/unrelated/SDK", TITAN_PATH: "/ambient", TITAN_PATH_0_6: "/ambient",
    TITAN_PATH_0_7: "/ambient", TITAN_TARGET: "browser", LUA_PATH_5_5: "/ambient/?.lua", LIBRARY_PATH: "/ambient/lib" });
  const names = ["TITAN_ROOT", "TITAN_PATH", "TITAN_PATH_0_6", "TITAN_PATH_0_7", "TITAN_TARGET", "TITAN_PREFIX",
    "LUA_PATH_5_5", "LIBRARY_PATH", "TITAN_LS_LUA_PATH", "TITAN_LS_LUA_CPATH", "TITAN_ROUTER_WORKER_FIXTURE"];
  const probe = (label) => `console.log(${JSON.stringify(label)} + JSON.stringify(Object.fromEntries(` +
    `${JSON.stringify(names)}.map((name) => [name, process.env[name] ?? null]))))`;
  const recipe = "sdk-review: | $(TITANC)\n" +
    "\t@printf '%s\\n' \"FLAGS:$(TITAN_COMPILE_FLAGS) $(TITAN_LINK_FLAGS)\"\n" +
    `\t@$(COMPILER_ENV) ${shellQuote(process.execPath)} -e ${shellQuote(probe("COMPILER:"))}\n` +
    `\t@$(RUNTIME_ENV) ${shellQuote(process.execPath)} -e ${shellQuote(probe("RUNTIME:"))}`;
  const result = spawnSync("make", ["--no-print-directory", "-j1", "-f", repositoryMakefile,
    `TITAN_PREFIX=${state.sdk}`, `BUILD_ROOT=${build}`, `--eval=${recipe}`, "sdk-review"],
  { cwd: state.root, env, encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  const line = (label) => JSON.parse(result.stdout.split("\n").find((entry) => entry.startsWith(label)).slice(label.length));
  const library = path.join(state.sdk, "lib/titan/0.7");
  assert.deepEqual(line("COMPILER:"), {
    TITAN_ROOT: state.sdk, TITAN_PATH: null, TITAN_PATH_0_6: null, TITAN_PATH_0_7: null, TITAN_TARGET: null,
    TITAN_PREFIX: null, LUA_PATH_5_5: null, LIBRARY_PATH: null, TITAN_LS_LUA_PATH: null, TITAN_LS_LUA_CPATH: null,
    TITAN_ROUTER_WORKER_FIXTURE: null
  });
  assert.deepEqual(line("RUNTIME:"), {
    TITAN_ROOT: state.sdk, TITAN_PATH: null, TITAN_PATH_0_6: null, TITAN_PATH_0_7: library, TITAN_TARGET: "browser",
    TITAN_PREFIX: null, LUA_PATH_5_5: "/ambient/?.lua", LIBRARY_PATH: "/ambient/lib",
    TITAN_LS_LUA_PATH: `${state.sdk}/share/lua/5.5/?.lua;${state.sdk}/share/lua/5.5/?/init.lua`,
    TITAN_LS_LUA_CPATH: `${state.sdk}/lib/lua/5.5/?.so`,
    TITAN_ROUTER_WORKER_FIXTURE: path.join(build, "native/router_worker_fixture")
  });
  const flags = result.stdout.split("\n").find((entry) => entry.startsWith("FLAGS:"));
  assert.match(flags, /--source-first --incremental -I '[^']*\/src\/server' --c-source 'src\/server\/compiler_io_clock[.]c'$/);
  assert.doesNotMatch(flags, /--static|--cflag|--ldflag|embedded_interfaces/);
});

test("missing installed compiler fails without bootstrapping or changing the SDK", {
  skip: unixMakeOnly
}, async (context) => {
  const state = await fixture(context);
  const result = spawnSync("make", ["--no-print-directory", "-f", repositoryMakefile,
    `TITAN_PREFIX=${state.sdk}`, `BUILD_ROOT=${path.join(state.root, "build")}`,
    "server-objects"], {
    cwd: state.root, env: process.env, encoding: "utf8", timeout: 10000
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Titan compiler is missing/);
  await assert.rejects(lstat(path.join(state.sdk, "bin/titanc")), { code: "ENOENT" });
  await assert.rejects(lstat(path.join(state.root, ".titan")), { code: "ENOENT" });
});
