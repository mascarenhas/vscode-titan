import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { lstat, mkdir, mkdtemp, readdir, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { childEnvironment } from "./titan-sdk.mjs";
import { runtimeDlls, runtimeDllsForOpenSsl, resolveWindowsRuntimeDlls, windowsPathContains, assertBuildRootOutsideSdk,
  compilerEnvironment, runtimeEnvironment, nativeBuildDirectory, windowsCompilerCommand,
  windowsApplicationArguments } from "./build-windows.mjs";
test("SDK ownership recognizes Windows case variants without confusing sibling prefixes", () => {
  for (const candidate of ["c:\\sdk", "C:\\SDK\\build", "c:/Sdk/missing/child"]) {
    assert(windowsPathContains("C:\\sdk", candidate), candidate);
  }
  for (const candidate of ["C:\\sdk-build", "C:\\sibling\\build", "D:\\sdk", "C:\\"]) {
    assert(!windowsPathContains("C:\\sdk", candidate), candidate);
  }
});

test("SDK ownership resolves both existing directories and future children", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "titan-sdk-owner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sdk = path.join(root, "sdk");
  await mkdir(path.join(sdk, "existing"), { recursive: true });
  for (const destination of [sdk, path.join(sdk, "existing"), path.join(sdk, "future", "build")]) {
    await assert.rejects(assertBuildRootOutsideSdk(sdk, destination), /outside the read-only SDK/);
  }
  if (process.platform === "win32") {
    await assert.rejects(assertBuildRootOutsideSdk(sdk, path.join(sdk.toUpperCase(), "future")),
      /outside the read-only SDK/);
  }
  await assertBuildRootOutsideSdk(sdk, path.join(root, "sdk-build", "future"));
  await assertBuildRootOutsideSdk(sdk, path.join(root, "sibling"));
});

test("SDK ownership rejects real directory aliases or preserves traversal failures", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "titan-sdk-alias-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sdk = path.join(root, "sdk"), alias = path.join(root, "alias");
  await mkdir(sdk);
  const linkType = process.platform === "win32" ? "junction" : "dir";
  try { await symlink(sdk, alias, linkType); }
  catch (error) {
    if (process.platform === "win32" && ["EACCES", "EPERM"].includes(error.code)) {
      t.skip("directory alias fixture creation was denied"); return;
    }
    throw error;
  }
  assert((await lstat(alias)).isSymbolicLink());
  assert.equal(await readlink(alias), sdk);
  let traversalError;
  try { await realpath(alias); } catch (error) { traversalError = error; }
  if (traversalError) {
    // Some nonadmin Windows sessions create junctions but cannot follow them.
    // Prove error propagation and no writes, not successful alias resolution.
    const sameFailure = (error) => error.code === traversalError.code &&
      error.errno === traversalError.errno && error.syscall === traversalError.syscall;
    for (const destination of [alias, path.join(alias, "future", "build")]) {
      await assert.rejects(assertBuildRootOutsideSdk(sdk, destination), sameFailure);
    }
    await assert.rejects(assertBuildRootOutsideSdk(alias, path.join(root, "sibling")), sameFailure);
    assert.deepEqual(await readdir(sdk), []);
    t.diagnostic(`Directory alias traversal unavailable (${traversalError.code}, ${traversalError.errno}); ` +
      "verified unchanged lookup failure and no SDK writes. Supported-alias resolution was not exercised.");
    return;
  }
  for (const destination of [alias, path.join(alias, "future", "build")]) {
    await assert.rejects(assertBuildRootOutsideSdk(sdk, destination), /outside the read-only SDK/);
  }
  await assert.rejects(assertBuildRootOutsideSdk(alias, path.join(sdk, "build")), /outside the read-only SDK/);
  await assertBuildRootOutsideSdk(alias, path.join(root, "sibling"));
  const unresolved = path.join(root, "unresolved");
  await symlink(path.join(sdk, "not-created"), unresolved, linkType);
  await assert.rejects(assertBuildRootOutsideSdk(sdk, path.join(unresolved, "build")),
    /cannot resolve existing build path/);
  assert.deepEqual(await readdir(sdk), []);
});

test("Windows applications delegate source and native graphs to one compiler invocation", () => {
  for (const testBuild of [false, true]) {
    const directory = path.resolve("build space", testBuild ? "tests" : "server");
    const sourceRoot = path.resolve("source space");
    const args = windowsApplicationArguments({ sourceRoot, directory, resource: "C:\\build é\\server.res", test: testBuild });
    assert(args.includes("--ldflag=C:/build é/server.res"));
    assert.equal(args[args.indexOf("--tree") + 1], sourceRoot.replaceAll("\\", "/"));
    assert.equal(args[args.indexOf("--output") + 1], directory.replaceAll("\\", "/"));
    assert.equal(args[args.indexOf("--exe") + 1],
      path.join(directory, "bin", testBuild ? "server.tests.exe" : "titan-language-server.exe").replaceAll("\\", "/"));
    assert(args.includes("--source-first") && args.includes("--incremental"));
    assert(!args.includes("--static") && !args.includes("-c"));
    assert.deepEqual(args.flatMap((arg, index) => arg === "--c-source" ? [args[index + 1]] : []),
      [fileURLToPath(new URL("../src/server/compiler_io_clock.c", import.meta.url)).replaceAll("\\", "/")]);
    assert.equal(args.at(-1), testBuild ? "server.tests" : "titan_language_server");
    assert.equal(args.includes("--test"), testBuild);
    assert.equal(args.includes("--no-uv-bootstrap"), testBuild);
    assert.equal(args.includes("--ldflag=-Wl,--stack,8388608"), testBuild);
    // The server links no OpenSSL or other native library of its own.
    assert(!args.some((arg) => arg.startsWith("-l") || arg === "-L" || arg.startsWith("--cflag")));
  }
});

test("runtime DLL inventory names the controlled Lua and native dependencies", () => {
  assert.deepEqual(runtimeDlls, ["lua55.dll", "libuv-1.dll", "libllhttp-9.4.dll", "libsqlite3-0.dll", "libssl-4-x64.dll", "libcrypto-4-x64.dll"]);
  assert.deepEqual(runtimeDllsForOpenSsl(["libssl-3-x64.dll", "libcrypto-3-x64.dll"]),
    ["lua55.dll", "libuv-1.dll", "libllhttp-9.4.dll", "libsqlite3-0.dll", "libssl-3-x64.dll", "libcrypto-3-x64.dll"]);
});

test("Windows OpenSSL runtime DLL resolution accepts exact OpenSSL 3/4 pairs and rejects mismatches", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "titan-win-openssl-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "bin"), { recursive: true });
  for (const name of ["libssl-4-x64.dll", "libcrypto-4-x64.dll", "libssl-3-x64.dll", "libcrypto-3-x64.dll"]) {
    await writeFile(path.join(root, "bin", name), "");
  }
  const libraries = path.join(root, "lib", "titan", "0.7", "lib");
  const fakeRun = (ssl, crypto) => (_cmd, args) => {
    const target = { [path.join(libraries, "libssl.dll.a")]: ssl, [path.join(libraries, "libcrypto.dll.a")]: crypto }[args[2]];
    return target === undefined
      ? { status: 1, stdout: "", stderr: `no such file: ${args[2]}` }
      : { status: 0, stdout: `${target}\r\n`, stderr: "" };
  };
  assert.deepEqual(
    await resolveWindowsRuntimeDlls(root, { dlltool: "llvm-dlltool.exe", run: fakeRun("libssl-4-x64.dll", "libcrypto-4-x64.dll") }),
    ["lua55.dll", "libuv-1.dll", "libllhttp-9.4.dll", "libsqlite3-0.dll", "libssl-4-x64.dll", "libcrypto-4-x64.dll"]
  );
  assert.deepEqual(
    await resolveWindowsRuntimeDlls(root, { dlltool: "llvm-dlltool.exe", run: fakeRun("libssl-3-x64.dll", "libcrypto-3-x64.dll") }),
    ["lua55.dll", "libuv-1.dll", "libllhttp-9.4.dll", "libsqlite3-0.dll", "libssl-3-x64.dll", "libcrypto-3-x64.dll"]
  );
  await assert.rejects(
    resolveWindowsRuntimeDlls(root, { dlltool: "llvm-dlltool.exe", run: fakeRun("libssl-3-x64.dll", "libcrypto-4-x64.dll") }),
    /unreviewed or mismatched Windows OpenSSL DLL pair/
  );
  await assert.rejects(
    resolveWindowsRuntimeDlls(root, { dlltool: "llvm-dlltool.exe", run: fakeRun("libssl-5-x64.dll", "libcrypto-5-x64.dll") }),
    /unreviewed or mismatched Windows OpenSSL DLL pair/
  );
});

test("child build environment overrides all Windows spellings and leaves its parent untouched", () => {
  const parent = { Path: "old", PATH: "also old", cc: "old-cc", CC: "other-cc",
    Lua_Path_5_5: "ambient", Unrelated: "before", UNRELATED: "keep" };
  const snapshot = { ...parent };
  assert.deepEqual(childEnvironment(parent, { PATH: "new", CC: "new-cc" }, ["LUA_PATH_5_5"], "win32"),
    { UNRELATED: "keep", PATH: "new", CC: "new-cc" });
  assert.deepEqual(parent, snapshot);
});

test("compiler environment selects the SDK and Clang and drops ambient Titan and Lua paths", () => {
  const inherited = { Path: "C:\\Windows", Titan_Path_0_7: "C:\\ambient", titan_root: "C:\\other",
    Lua_Path_5_5: "ambient", TITAN_PREFIX: "C:\\cache", Titan_Target: "browser", Unrelated: "keep" };
  const snapshot = { ...inherited };
  const env = compilerEnvironment(inherited, { sdk: "C:\\SDK space", clang: "C:\\msys64\\clang64\\bin\\clang.exe",
    node: "C:\\node\\node.exe" });
  assert.deepEqual(env, {
    Unrelated: "keep", TITAN_ROOT: "C:\\SDK space", TITAN_CLANG: "C:\\msys64\\clang64\\bin\\clang.exe",
    PATH: "C:\\node;C:\\msys64\\clang64\\bin;C:\\SDK space\\bin;C:\\Windows"
  });
  assert.deepEqual(inherited, snapshot);
});

test("native tests run against the SDK providers and TypeScript-bindings modules", () => {
  const env = runtimeEnvironment({ PATH: "C:\\bin", titan_path_0_7: "C:\\ambient" },
    { sdk: "C:\\SDK", routerFixture: "C:\\build\\router.exe" });
  assert.deepEqual(env, {
    PATH: "C:\\bin", TITAN_ROOT: "C:\\SDK", TITAN_PATH_0_7: "C:\\SDK\\lib\\titan\\0.7",
    TITAN_LS_LUA_PATH: "C:/SDK/share/lua/5.5/?.lua;C:/SDK/share/lua/5.5/?/init.lua",
    TITAN_LS_LUA_CPATH: "C:/SDK/lib/lua/5.5/?.dll",
    TITAN_ROUTER_WORKER_FIXTURE: "C:\\build\\router.exe"
  });
});

test("production and test native helpers have separate graph ownership", () => {
  const testDirectory = nativeBuildDirectory("build", "server-test-build");
  assert.equal(nativeBuildDirectory("build", "server-test-run"), testDirectory,
    "test execution must find the fixture built by its graph");
  for (const target of ["server", "stage", "package"]) {
    const productionDirectory = nativeBuildDirectory("build", target);
    assert.equal(productionDirectory, path.join("build", "server", "native"));
    assert.notEqual(productionDirectory, testDirectory,
      "test profile must not replace native production link inputs");
  }
});


test("Windows compilation invokes the installed compiler program directly", () => {
  const sdk = "C:\\SDK space 路径";
  const arguments_ = ["--tree", "source space", "server.root"];
  assert.deepEqual(windowsCompilerCommand(sdk, arguments_), {
    command: path.win32.join(sdk, "bin", "titanc.exe"),
    args: arguments_
  });
  assert.deepEqual(arguments_, ["--tree", "source space", "server.root"]);
});

