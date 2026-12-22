import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { browserDirectory } from "./browser-pack.mjs";
import { sdkSelections, stageSdk, validateStagedSdk } from "./stage-sdk.mjs";

const script = fileURLToPath(new URL("./stage-sdk.mjs", import.meta.url));
const library = process.platform === "win32" ? "dll" : "so";
const executable = process.platform === "win32" ? ".exe" : "";

async function fakeSdk(context, { browser = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "titan-stage-sdk-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const sdk = path.join(root, "sdk");
  const put = async (relative, data = `${relative}\n`) => {
    const filename = path.join(sdk, relative);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, data);
    return filename;
  };
  for (const name of ["target.tpk", "build-profile", `titan.${library}`, `titan-compiler.${library}`,
    "include/runtime/titan.h", "include/lua/lua.h", "include/deps/uv.h"]) await put(`lib/titan/0.7/${name}`);
  await chmod(await put(`libexec/titan/0.7/query${executable}`), 0o755);
  for (const name of ["relabel.lua", "titan-compiler/dts.lua", "titan-compiler/dts/parser.lua",
    "titan-compiler/dts/lexer.lua"]) await put(`share/lua/5.5/${name}`);
  await put(`lib/lua/5.5/lpeglabel.${library}`);
  if (browser) {
    for (const name of ["target.tpk", "build-profile", "titan.a", "include/lua/lua.h",
      "sysroot/include/wasm32-wasip1/stdio.h"]) await put(`${browserDirectory}/${name}`);
  }
  // A general installation holds much more than the language server reads.
  const unselected = ["lib/titan/0.7/titan.a", "lib/titan/0.7/titan-compiler.a", "lib/titan/0.7/sdk-files",
    "lib/titan/0.7/lib/liblua.a", `libexec/titan/0.7/llvm-worker${executable}`, "bin/titanc",
    "share/lua/5.5/argparse.lua", "share/lua/5.5/titan-compiler/path.lua", "share/lua/5.5/luarocks/core/cfg.lua",
    `lib/lua/5.5/lfs.${library}`, `lib/lua/5.5/titan.${library}`, "include/lua.h",
    "lib/luarocks/rocks-5.5/titan/0.7.0-1/LICENSE"];
  if (browser) unselected.push(`${browserDirectory}/titan-compiler.a`, `${browserDirectory}/sysroot/lib/libc.a`,
    `${browserDirectory}/titan-browser.mjs`, `${browserDirectory}/sdk-files`);
  for (const name of unselected) await put(name);
  return { root, sdk, put, unselected };
}

const runCli = (root, args, env = {}) => spawnSync(process.execPath, [script, ...args], {
  cwd: root, env: { ...process.env, ...env }, encoding: "utf8", shell: false
});

test("Windows selects DLL providers and the query executable", () => {
  const windows = sdkSelections("win32").flatMap((selection) =>
    selection.members.map((member) => `${selection.relative}/${member}`));
  assert.ok(windows.includes("lib/titan/0.7/titan.dll"));
  assert.ok(windows.includes("lib/titan/0.7/titan-compiler.dll"));
  assert.ok(windows.includes("libexec/titan/0.7/query.exe"));
  assert.ok(windows.includes("lib/lua/5.5/lpeglabel.dll"));
  const linux = sdkSelections("linux").flatMap((selection) =>
    selection.members.map((member) => `${selection.relative}/${member}`));
  assert.ok(linux.includes("lib/titan/0.7/titan-compiler.so"));
  assert.ok(linux.includes("libexec/titan/0.7/query"));
});

test("staging copies exactly the run-time SDK selection", async (context) => {
  const { root, sdk, unselected } = await fakeSdk(context);
  const staged = runCli(root, [], { TITAN_PREFIX: sdk });
  assert.equal(staged.status, 0, staged.stderr);
  assert.match(staged.stdout, /with the browser target pack/);
  const destination = path.join(root, "dist/titan");
  assert.equal(await readFile(path.join(destination, "lib/titan/0.7/include/lua/lua.h"), "utf8"),
    "lib/titan/0.7/include/lua/lua.h\n");
  assert.equal(await readFile(path.join(destination, browserDirectory, "sysroot/include/wasm32-wasip1/stdio.h"), "utf8"),
    `${browserDirectory}/sysroot/include/wasm32-wasip1/stdio.h\n`);
  if (process.platform !== "win32") {
    assert.equal((await lstat(path.join(destination, "libexec/titan/0.7/query"))).mode & 0o111, 0o111);
  }
  for (const name of unselected) await assert.rejects(lstat(path.join(destination, name)), { code: "ENOENT" });

  const check = () => runCli(root, ["--check-payload", sdk, destination]);
  assert.equal(check().status, 0, check().stderr);
  const compiler = path.join(destination, `lib/titan/0.7/titan-compiler.${library}`);
  await writeFile(compiler, "changed\n");
  const changed = check();
  assert.notEqual(changed.status, 0);
  assert.match(changed.stderr, /does not exactly match selected inputs/);
  await writeFile(compiler, `lib/titan/0.7/titan-compiler.${library}\n`);
  await writeFile(path.join(destination, "lib/titan/0.7/titan.a"), "unselected\n");
  await assert.rejects(validateStagedSdk(sdk, destination), /unexpected \["lib\/titan\/0[.]7\/titan[.]a"\]/);
  await rm(path.join(destination, "lib/titan/0.7/titan.a"));
  await rm(path.join(destination, browserDirectory, "titan.a"));
  await assert.rejects(validateStagedSdk(sdk, destination), /missing \["lib\/titan-browser\/0[.]7\/titan[.]a"\]/);

  // Restaging replaces the previous payload instead of merging into it.
  await writeFile(path.join(destination, "stale.txt"), "stale\n");
  await stageSdk({ sdk, destination });
  await validateStagedSdk(sdk, destination);
});

test("the browser target pack is optional but never partial", async (context) => {
  const native = await fakeSdk(context, { browser: false });
  const destination = path.join(native.root, "native-only");
  await stageSdk({ sdk: native.sdk, destination });
  await assert.rejects(lstat(path.join(destination, "lib/titan-browser")), { code: "ENOENT" });
  await native.put(`${browserDirectory}/target.tpk`);
  await assert.rejects(stageSdk({ sdk: native.sdk, destination }),
    /incomplete browser target pack: .*build-profile is absent/);
});

test("required members must be nonempty regular files or real directories", async (context) => {
  const { root, sdk, put } = await fakeSdk(context);
  const destination = path.join(root, "selected");
  const compiler = path.join(sdk, `lib/titan/0.7/titan-compiler.${library}`);
  await rm(compiler);
  await assert.rejects(stageSdk({ sdk, destination }), /missing native target pack: .*titan-compiler/);
  await writeFile(compiler, "");
  await assert.rejects(stageSdk({ sdk, destination }), /must be a nonempty regular file, found file/);
  await put(`lib/titan/0.7/titan-compiler.${library}`);
  await rm(path.join(sdk, "share/lua/5.5/titan-compiler/dts"), { recursive: true });
  await put("share/lua/5.5/titan-compiler/dts", "not a directory\n");
  await assert.rejects(stageSdk({ sdk, destination }), /must be a real directory, found file/);
});

test("links cannot splice another installation into the payload", async (context) => {
  const { root, sdk } = await fakeSdk(context);
  const other = await fakeSdk(context);
  const destination = path.join(root, "selected");
  const query = path.join(sdk, `libexec/titan/0.7/query${executable}`);
  await rm(query);
  try {
    await symlink(path.join(other.sdk, `libexec/titan/0.7/query${executable}`), query);
  } catch (error) {
    if (["EACCES", "EPERM", "ENOSYS"].includes(error.code)) { context.skip("file links are unavailable"); return; }
    throw error;
  }
  await assert.rejects(stageSdk({ sdk, destination }), /must be a nonempty regular file, found symbolic link/);
  await rm(query);
  await writeFile(query, "query\n");
  const include = path.join(sdk, "lib/titan/0.7/include/deps/extra.h");
  await symlink(path.join(other.sdk, "lib/titan/0.7/include/deps/uv.h"), include);
  await assert.rejects(stageSdk({ sdk, destination }), /unsupported symbolic link at lib\/titan\/0[.]7\/include\/deps\/extra[.]h/);
  await rm(include);
  const pack = path.join(sdk, "lib/titan/0.7");
  await rm(pack, { recursive: true });
  await symlink(path.join(other.sdk, "lib/titan/0.7"), pack, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(stageSdk({ sdk, destination }), /not a real directory \(symbolic link\)/);
});

test("the payload CLI follows an absolute script symlink", async (context) => {
  const { root, sdk } = await fakeSdk(context);
  const destination = path.join(root, "selected");
  await stageSdk({ sdk, destination });
  const alias = path.join(root, "stage-alias.mjs");
  try {
    await symlink(script, alias);
    assert.equal(path.relative(script, await realpath(alias)), "");
  } catch (error) {
    if (["EACCES", "EPERM", "ENOSYS", "EINVAL", "UNKNOWN"].includes(error.code)) {
      context.skip("file symlink fixture cannot be created or traversed"); return;
    }
    throw error;
  }
  const accepted = spawnSync(process.execPath, [alias, "--check-payload", sdk, destination], { encoding: "utf8" });
  assert.equal(accepted.status, 0, accepted.stderr);
  await writeFile(path.join(destination, "share/lua/5.5/relabel.lua"), "changed\n");
  const rejected = spawnSync(process.execPath, [alias, "--check-payload", sdk, destination], { encoding: "utf8" });
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /does not exactly match selected inputs/);
});
