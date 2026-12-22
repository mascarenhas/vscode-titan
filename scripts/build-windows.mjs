import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFile, lstat, mkdir, open, readFile, realpath, rm } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { childEnvironment, resolveTitanSdk, titanCompilerCommand, titanLibrarySeries } from "./titan-sdk.mjs";

export const coreRuntimeDlls = [
  "lua55.dll", "libuv-1.dll", "libllhttp-9.4.dll", "libsqlite3-0.dll"
];
export const windowsOpenSslDllPairs = [
  ["libssl-4-x64.dll", "libcrypto-4-x64.dll"],
  ["libssl-3-x64.dll", "libcrypto-3-x64.dll"]
];
export function runtimeDllsForOpenSsl(opensslDlls = windowsOpenSslDllPairs[0]) {
  assert(
    windowsOpenSslDllPairs.some(([ssl, crypto]) =>
      Array.isArray(opensslDlls) && opensslDlls.length === 2 &&
      opensslDlls[0] === ssl && opensslDlls[1] === crypto),
    `unreviewed Windows OpenSSL DLL pair: ${JSON.stringify(opensslDlls)}`
  );
  return [...coreRuntimeDlls, ...opensslDlls];
}
export const runtimeDlls = runtimeDllsForOpenSsl();

export async function resolveWindowsRuntimeDlls(sdk, {
  dlltool,
  run = (command, args) => spawnSync(command, args, { encoding: "utf8", shell: false, windowsHide: true })
} = {}) {
  assert(dlltool, "llvm-dlltool executable path is required to identify Windows OpenSSL DLLs");
  const identified = [];
  for (const family of ["libssl", "libcrypto"]) {
    const archive = path.join(sdk, "lib", "titan", titanLibrarySeries, "lib", `${family}.dll.a`);
    const result = run(dlltool, ["--identify-strict", "-I", archive]);
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `cannot identify ${archive}: ${result.stderr || result.status}`);
    const lines = result.stdout.replace(/\r\n/g, "\n").split("\n").filter((line) => line.length > 0);
    assert.equal(lines.length, 1, `expected a single import target in ${archive}, found ${JSON.stringify(lines)}`);
    identified.push(lines[0]);
  }
  const pair = windowsOpenSslDllPairs.find(([ssl, crypto]) =>
    identified[0].toLowerCase() === ssl && identified[1].toLowerCase() === crypto);
  assert(pair, `unreviewed or mismatched Windows OpenSSL DLL pair: ${identified.join(", ")}`);
  for (const name of pair) {
    const runtimePath = path.join(sdk, "bin", name);
    assert((await lstat(runtimePath)).isFile(), `missing selected Windows OpenSSL runtime: ${runtimePath}`);
  }
  return runtimeDllsForOpenSsl(pair);
}
const repository = fileURLToPath(new URL("..", import.meta.url));
const forward = (value) => value.replaceAll("\\", "/");
const hash = (value) => createHash("sha256").update(value).digest("hex");

// Run the installed native compiler program directly. titanc.exe resolves its
// own installation root and driver, so native argv, relocation and spaces in
// the SDK path all work without entering cmd.exe.
export function windowsCompilerCommand(sdk, args = []) {
  return titanCompilerCommand(sdk, args, "win32");
}

export function nativeBuildDirectory(buildRoot, target) {
  return path.join(buildRoot,
    ["server-test-build", "server-test-run"].includes(target) ? "tests" : "server", "native");
}

// One titanc invocation owns the source graph, the C helper and the final
// link. A Windows program or test is a single EXE; the titan and
// titan-compiler DLL providers load from the selected SDK at run time.
export function windowsApplicationArguments({ sourceRoot, directory, resource, test = false,
  entry = test ? "server.tests" : "titan_language_server",
  executable = test ? "server.tests.exe" : "titan-language-server.exe" }) {
  return ["--tree", forward(sourceRoot), "--output", forward(directory), "--source-first", "--incremental",
    "--exe", forward(path.join(directory, "bin", executable)),
    "-I", forward(path.join(repository, "src/server")),
    "--c-source", forward(path.join(repository, "src/server/compiler_io_clock.c")),
    `--ldflag=${forward(resource)}`,
    ...(test ? ["--test", "--no-uv-bootstrap", "--ldflag=-Wl,--stack,8388608"] : []),
    entry];
}

// Only the selected SDK may supply compiler inputs or run-time providers.
export const ambientTitanVariables = ["LUA_PATH", "LUA_CPATH", "LUA_PATH_5_5", "LUA_CPATH_5_5",
  "TITAN_PREFIX", "TITAN_PATH", "TITAN_PATH_0_6", "TITAN_PATH_0_7", "TITAN_TARGET", "TITAN_TARGET_PACK"];

export function compilerEnvironment(inherited, { sdk, clang, node = process.execPath }) {
  const inheritedPath = Object.entries(inherited).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
  return childEnvironment(inherited, {
    TITAN_ROOT: sdk, TITAN_CLANG: clang,
    PATH: `${path.win32.dirname(node)};${path.win32.dirname(clang)};${path.win32.join(sdk, "bin")};${inheritedPath}`
  }, ambientTitanVariables, "win32");
}

// The language server's run-time view of the SDK, as the Unix Makefile's
// RUNTIME_ENV: providers, TypeScript-bindings Lua modules and test fixtures.
export function runtimeEnvironment(environment, { sdk, routerFixture }) {
  const sdkPath = forward(sdk);
  return childEnvironment(environment, {
    TITAN_ROOT: sdk,
    TITAN_PATH_0_7: path.win32.join(sdk, "lib", "titan", titanLibrarySeries),
    TITAN_LS_LUA_PATH: `${sdkPath}/share/lua/5.5/?.lua;${sdkPath}/share/lua/5.5/?/init.lua`,
    TITAN_LS_LUA_CPATH: `${sdkPath}/lib/lua/5.5/?.dll`,
    TITAN_ROUTER_WORKER_FIXTURE: routerFixture
  }, [], "win32");
}

async function fileDigest(filename) {
  assert((await lstat(filename)).isFile(), `expected regular input: ${filename}`);
  return hash(await readFile(filename));
}
async function allFiles(files) {
  for (const file of files) {
    try { if (!(await lstat(file)).isFile()) return false; }
    catch (error) { if (error.code === "ENOENT") return false; throw error; }
  }
  return true;
}
async function copyChanged(source, destination) {
  const digest = await fileDigest(source);
  if (await allFiles([destination]) && await fileDigest(destination) === digest) return;
  await mkdir(path.dirname(destination), { recursive: true });
  await copyFile(source, destination);
}

export function windowsPathContains(root, candidate) {
  const relative = path.win32.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith("..\\") &&
    !path.win32.isAbsolute(relative));
}

export async function assertBuildRootOutsideSdk(sdk, buildRoot) {
  const sdkDirectory = await realpath(sdk);
  let ancestor = path.resolve(buildRoot);
  const missing = [];
  for (;;) {
    let directory;
    try { directory = await realpath(ancestor); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      // An unresolved existing link must fail closed, not be treated as a
      // missing directory whose physical location is its lexical parent.
      try {
        await lstat(ancestor);
        throw new Error(`cannot resolve existing build path: ${ancestor}`);
      } catch (inspectError) {
        if (inspectError.code !== "ENOENT") throw inspectError;
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      missing.unshift(path.basename(ancestor));
      ancestor = parent;
      continue;
    }
    const destination = path.join(directory, ...missing);
    assert(!windowsPathContains(sdkDirectory, destination),
      "build output must be outside the read-only SDK");
    return;
  }
}

export async function buildWindows(target, {
  sdk, buildRoot = path.join(repository, ".build", "windows"), sourceRoot = path.join(repository, "src"),
  clang, filter
} = {}) {
  assert(process.platform === "win32" && process.arch === "x64", "Windows x64 native tools are required");
  sdk = resolveTitanSdk({ prefix: sdk });
  assert(clang, "supply --clang with the absolute path of the LLVM 23 clang.exe");
  for (const value of [sdk, clang, buildRoot, sourceRoot]) {
    assert(path.isAbsolute(value), `an absolute path is required: ${value}`);
  }
  sdk = path.resolve(sdk); buildRoot = path.resolve(buildRoot); sourceRoot = path.resolve(sourceRoot);
  await assertBuildRootOutsideSdk(sdk, buildRoot);
  const targets = ["server", "server-test-build", "server-test-run", "stage", "package"];
  assert(targets.includes(target), `expected one of ${targets.join(", ")}`);
  const env = compilerEnvironment(process.env, { sdk, clang });
  function run(command, args, cwd = repository, overrides = {}) {
    console.log(JSON.stringify({ command, args, cwd }));
    const result = spawnSync(command, args, {
      cwd, env: childEnvironment(env, overrides, [], "win32"), stdio: "inherit", windowsHide: true, shell: false
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `${path.basename(command)} failed (${result.signal ?? result.status})`);
  }
  function compile(args, cwd) {
    const invocation = windowsCompilerCommand(sdk, args);
    run(invocation.command, invocation.args, cwd);
  }
  await mkdir(buildRoot, { recursive: true });
  const lockPath = path.join(buildRoot, "build.lock");
  const lock = await open(lockPath, "wx");
  try {
    await lock.writeFile(`${process.pid}\n`);
    const routerFixtureDirectory = path.join(nativeBuildDirectory(buildRoot, target), "router-worker");
    const routerFixture = path.join(routerFixtureDirectory, "bin", "router_worker_fixture.exe");
    const testExe = path.join(buildRoot, "tests", "bin", "server.tests.exe");
    if (target === "server-test-run") {
      const result = spawnSync(testExe, filter ? [`--filter=${filter}`] : [], {
        cwd: path.dirname(testExe), env: runtimeEnvironment(env, { sdk, routerFixture }),
        stdio: "inherit", windowsHide: true
      });
      if (result.error) throw result.error;
      assert.equal(result.status, 0, `native tests failed (${result.signal ?? result.status})`);
      return;
    }
    const test = target === "server-test-build";
    const directory = path.join(buildRoot, test ? "tests" : "server");
    await mkdir(directory, { recursive: true });
    // Titan 0.7 links no manifest of its own. Without the UTF-8 code page a
    // worker cannot read a non-ASCII root or SDK path from its command line.
    const native = nativeBuildDirectory(buildRoot, target);
    await mkdir(native, { recursive: true });
    const resource = path.join(native, "titan-language-server.res");
    run(path.join(path.dirname(clang), "llvm-rc.exe"), ["/FO", resource, "titan-language-server.rc"],
      path.join(repository, "src/server"));
    if (test) {
      compile(windowsApplicationArguments({
        sourceRoot: `${path.join(repository, "src")};${path.join(repository, "test/fixtures")}`,
        directory: routerFixtureDirectory, resource, entry: "router_worker_fixture", executable: "router_worker_fixture.exe"
      }), repository);
    }
    const selectedRuntimeDlls = await resolveWindowsRuntimeDlls(sdk, {
      dlltool: path.join(path.dirname(clang), "llvm-dlltool.exe")
    });
    const staleOpenSslDlls = windowsOpenSslDllPairs.flat().filter((name) => !selectedRuntimeDlls.includes(name));
    compile(windowsApplicationArguments({ sourceRoot, directory, resource, test }), repository);
    // Each EXE loads the SDK's DLL providers, whose imports resolve from the
    // EXE's own directory: keep the selected runtime DLLs beside it.
    for (const destination of test ? [directory, routerFixtureDirectory] : [directory]) {
      for (const stale of staleOpenSslDlls) await rm(path.join(destination, "bin", stale), { force: true });
      for (const name of selectedRuntimeDlls) await copyChanged(path.join(sdk, "bin", name), path.join(destination, "bin", name));
    }
    if (test) return;
    // The extension's bin holds the launcher and its runtime DLLs; the titan
    // and titan-compiler providers ship in dist/titan through stage-sdk.mjs.
    for (const stale of staleOpenSslDlls) await rm(path.join(repository, "bin", stale), { force: true });
    for (const name of [...selectedRuntimeDlls, "titan-language-server.exe"]) {
      await copyChanged(path.join(directory, "bin", name), path.join(repository, "bin", name));
    }
    if (["stage", "package"].includes(target)) {
      if (target === "stage") {
        run(process.execPath, ["scripts/browser-pack.mjs", "--check-prefix", sdk]);
      }
      run(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json", "--noEmit"]);
      run(process.execPath, ["scripts/esbuild.mjs"]);
      run(process.execPath, ["scripts/stage-sdk.mjs"], repository, { TITAN_PREFIX: sdk });
      run(process.execPath, ["scripts/stage-notices.mjs"], repository, { TITAN_PREFIX: sdk });
    }
    if (target === "package") {
      const destination = path.join(buildRoot, "vsix/titan-win32-x64.vsix");
      await mkdir(path.dirname(destination), { recursive: true });
      run(process.execPath, ["node_modules/@vscode/vsce/vsce", "package", "--no-dependencies",
        "--target", "win32-x64", "--out", destination], repository, { TITAN_PREFIX: sdk });
      run(process.execPath, ["scripts/inspect-windows-package.mjs", destination, sdk,
        path.join(path.dirname(clang), "llvm-readobj.exe")]);
    }
  } finally { await lock.close(); await rm(lockPath); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [target, ...rest] = process.argv.slice(2), options = {};
    for (let index = 0; index < rest.length; index += 2) {
      const key = { "--sdk": "sdk", "--build-root": "buildRoot", "--source-root": "sourceRoot",
        "--clang": "clang", "--filter": "filter" }[rest[index]];
      assert(key && rest[index + 1] !== undefined, `invalid option ${rest[index]}`);
      options[key] = rest[index + 1];
    }
    await buildWindows(target, options);
  } catch (error) { console.error(error.stack ?? error); process.exitCode = 1; }
}
