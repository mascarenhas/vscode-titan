import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { semanticDirectory, semanticFiles } from "./browser-semantic-pack.mjs";
import { browserIncludeDirectory, nativeRootInventory, requiredShareFiles, stageLuaModules, validateBrowserIncludeInventory, validateStagedLuaModules } from "./stage-lua-modules.mjs";
import { validateSdkIncludeInventory } from "./sdk-include-inventory.mjs";

test("Windows SDK headers permit only the complete regular libbacktrace pair", () => {
  const base = ["lauxlib.h", "llhttp.h", "luaconf.h", "lua.h", "lua.hpp", "lualib.h",
    "minicoro.h", "sqlite3.h", "titan.h", "transfer.h", "uv.h"].map((name) => `${name}:file`)
    .concat(["titan:directory", "uv:directory"]);
  validateSdkIncludeInventory(base, "win32");
  const pair = ["backtrace.h:file", "backtrace-supported.h:file"];
  validateSdkIncludeInventory([...base, ...pair], "win32");
  validateSdkIncludeInventory([...base, ...pair, "openssl:directory"], "win32");
  for (const extra of [[pair[0]], [pair[1]],
    ["backtrace.h:symbolic link", pair[1]], [pair[0], "backtrace-supported.h:directory"]]) {
    assert.throws(() => validateSdkIncludeInventory([...base, ...extra], "win32"),
      /SDK include tree inventory changed/);
  }
  validateSdkIncludeInventory(base, "linux");
  assert.deepEqual(validateSdkIncludeInventory([...base, ...pair, "unreviewed.h:file"], "linux"),
    [...base].sort());
  assert.deepEqual(validateSdkIncludeInventory([...base, ...pair, "unreviewed.h:file"], "win32"),
    [...base, ...pair].sort());
  for (const platform of ["linux", "darwin", "win32"]) {
    const withoutTransfer = base.filter((entry) => entry !== "transfer.h:file");
    assert.deepEqual(validateSdkIncludeInventory(withoutTransfer, platform), [...withoutTransfer].sort());
    assert.throws(() => validateSdkIncludeInventory([...withoutTransfer, "transfer.h:symbolic link"], platform),
      /SDK include tree inventory changed/);
  }
});

test("native compiler payload includes luv on every supported platform", () => {
  assert.deepEqual(nativeRootInventory("win32"), ["lfs.dll:file", "lpeglabel.dll:file", "luv.dll:file"]);
  assert.deepEqual(nativeRootInventory("linux"), ["lfs.so:file", "lpeglabel.so:file", "luv.so:file"]);
});

test("staging requires and copies the portable compiler path helper", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "titan-staging-path-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const sdk = path.join(root, "sdk");
  const put = async (relative, data = "fixture\n") => {
    const filename = path.join(sdk, relative);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, data);
  };
  for (const file of requiredShareFiles.filter((file) => file !== "titan-compiler/path.lua"))
    await put(`share/lua/5.5/${file}`);
  const putVersion = (release, abi = "2") => put("share/lua/5.5/titan-compiler/version.lua",
    `LUA_VERSION="5.5"\nTITAN_ABI_VERSION="${abi}"\nTITAN_VERSION="${release}"\n`);
  await putVersion("0.6.0");
  await put("share/lua/5.5/titan-compiler/driver.lua", "driver.LANGUAGE_SERVER_API_VERSION = 1\n");
  await put("share/lua/5.5/argparse.lua");
  for (const member of nativeRootInventory()) await put(`lib/lua/5.5/${member.split(":")[0]}`);
  for (const file of ["lauxlib.h", "llhttp.h", "luaconf.h", "lua.h", "lua.hpp", "lualib.h", "minicoro.h",
    "sqlite3.h", "titan.h", "transfer.h", "uv.h"]) await put(`include/${file}`);
  for (const directory of ["include/titan", "include/uv", "src/lua-5.5.1"])
    await mkdir(path.join(sdk, directory), { recursive: true });
  for (const name of semanticFiles) await put(`${semanticDirectory}/${name}`, `${name}\n`);
  const script = fileURLToPath(new URL("./stage-lua-modules.mjs", import.meta.url));
  const run = () => spawnSync(process.execPath, [script], {
    cwd: root, env: { ...process.env, TITAN_PREFIX: sdk }, encoding: "utf8", shell: false
  });
  const missing = run();
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /required Lua module titan-compiler\/path.lua/);
  await put("share/lua/5.5/titan-compiler/path.lua", "return { portable = true }\n");
  const staged = run();
  assert.equal(staged.status, 0, staged.stderr);
  assert.equal(await readFile(path.join(root, "dist/titan/share/lua/5.5/titan-compiler/path.lua"), "utf8"),
    "return { portable = true }\n");
  assert.equal(await readFile(path.join(root, "dist/titan/include/transfer.h"), "utf8"), "fixture\n");
  await rm(path.join(sdk, "include/transfer.h"));
  assert.equal(await readFile(path.join(root, "dist/titan", semanticDirectory, "analysis-target"), "utf8"),
    "analysis-target\n");
  await context.test("staging checks the SDK's series and ABI, not the patch", async () => {
    await putVersion("0.6.99");
    const compatible = run();
    assert.equal(compatible.status, 0, compatible.stderr);
    for (const release of ["0.5.0", "0.7.0", "0.6", "0.6.01", "0.6.99\n", "v0.6.99", "0.6.x"]) {
      await putVersion(release);
      await assert.rejects(stageLuaModules({ sdk }), /incompatible compiler TITAN_VERSION.*expected a 0[.]6 release/);
    }
    await putVersion("0.6.99", "1");
    await assert.rejects(stageLuaModules({ sdk }), /incompatible compiler TITAN_ABI_VERSION/);
    await putVersion("0.6.0");
  });
  const legacyDestination = path.join(root, "legacy");
  await stageLuaModules({ sdk, destination: legacyDestination });
  await validateStagedLuaModules(sdk, legacyDestination);
  await assert.rejects(readFile(path.join(legacyDestination, "include/transfer.h")), { code: "ENOENT" });
  await put("include/transfer.h");

  // The installed compiler tree can contain LuaRocks itself and other packages;
  // only the reviewed compiler and SDK roots belong in the delivered payload.
  for (const extra of ["share/lua/5.5/luarocks/core/cfg.lua", "share/lua/5.5/unrelated.lua",
    "lib/lua/5.5/unrelated.so", "include/unrelated.h", "src/unrelated/source.c",
    `${semanticDirectory}/sdk-digests`]) await put(extra);
  const destination = path.join(root, "selected");
  await stageLuaModules({ sdk, destination });
  await validateStagedLuaModules(sdk, destination);
  const inspect = (entry = script) => spawnSync(process.execPath, [entry, "--check-payload", sdk, destination], {
    cwd: root, env: { ...process.env, TITAN_PREFIX: sdk }, encoding: "utf8", shell: false
  });
  const inspected = inspect();
  assert.equal(inspected.status, 0, inspected.stderr);
  for (const extra of ["share/lua/5.5/luarocks", "share/lua/5.5/unrelated.lua",
    "lib/lua/5.5/unrelated.so", "include/unrelated.h", "src/unrelated", `${semanticDirectory}/sdk-digests`]) {
    await assert.rejects(readFile(path.join(destination, extra)), { code: "ENOENT" });
  }
  await writeFile(path.join(destination, "share/lua/5.5/unrelated.lua"), "unrelated\n");
  await assert.rejects(validateStagedLuaModules(sdk, destination), /does not exactly match selected inputs/);
  await rm(path.join(destination, "share/lua/5.5/unrelated.lua"));
  await writeFile(path.join(destination, "share/lua/5.5/titan-compiler/path.lua"), "changed\n");
  await assert.rejects(validateStagedLuaModules(sdk, destination), /does not exactly match selected inputs/);
  const changed = inspect();
  assert.notEqual(changed.status, 0);
  assert.match(changed.stderr, /does not exactly match selected inputs/);
  await context.test("semantic payload rejects missing, altered and extra files", async () => {
    const pack = path.join(destination, semanticDirectory);
    const archive = path.join(pack, "titan.a");
    const original = await readFile(archive);
    const compiler = path.join(destination, "share/lua/5.5/titan-compiler/path.lua");
    const changedLua = await readFile(compiler);
    const originalLua = await readFile(path.join(sdk, "share/lua/5.5/titan-compiler/path.lua"));
    await writeFile(compiler, originalLua);
    try {
      await rm(archive);
      await assert.rejects(validateStagedLuaModules(sdk, destination), /does not exactly match selected inputs/);
      await writeFile(archive, "changed\n");
      await assert.rejects(validateStagedLuaModules(sdk, destination), /does not exactly match selected inputs/);
      await writeFile(archive, original);
      await writeFile(path.join(pack, "sdk-digests"), "not shipped\n");
      await assert.rejects(validateStagedLuaModules(sdk, destination), /does not exactly match selected inputs/);
      await rm(path.join(pack, "sdk-digests"));
      const unexpectedDirectory = path.join(pack, "unused");
      await mkdir(unexpectedDirectory);
      await assert.rejects(validateStagedLuaModules(sdk, destination), /unexpected staged browser semantic directory/);
      await rm(unexpectedDirectory, { recursive: true });
      await rm(path.join(sdk, semanticDirectory, "analysis-target"));
      await assert.rejects(stageLuaModules({ sdk, destination }), /browser semantic pack inventory changed/);
      await put(`${semanticDirectory}/analysis-target`, "analysis-target\n");
    } finally {
      await writeFile(compiler, changedLua);
    }
  });
  await context.test("payload CLI follows an absolute script symlink", async (aliasContext) => {
    const alias = path.join(root, "stage-alias.mjs");
    try {
      await symlink(script, alias);
      assert.equal(path.relative(script, await realpath(alias)), "");
      await readFile(alias);
    } catch (error) {
      if (["EACCES", "EPERM", "ENOSYS", "EINVAL", "UNKNOWN"].includes(error.code)) {
        aliasContext.skip("file symlink fixture cannot be created or traversed"); return;
      }
      throw error;
    }
    const rejected = inspect(alias);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /does not exactly match selected inputs/);
    await writeFile(path.join(destination, "share/lua/5.5/titan-compiler/path.lua"),
      await readFile(path.join(sdk, "share/lua/5.5/titan-compiler/path.lua")));
    const accepted = inspect(alias);
    assert.equal(accepted.status, 0, accepted.stderr);
  });
  await context.test("staging rejects a selected SDK file symlink", async (linkContext) => {
    await rm(path.join(sdk, "share/lua/5.5/titan-compiler/path.lua"));
    try {
      await symlink(path.join(sdk, "share/lua/5.5/inspect.lua"), path.join(sdk, "share/lua/5.5/titan-compiler/path.lua"));
    } catch (error) {
      if (["EACCES", "EPERM", "ENOSYS"].includes(error.code)) {
        linkContext.skip("file symlink fixture creation is unavailable"); return;
      }
      throw error;
    }
    await assert.rejects(stageLuaModules({ sdk, destination }), /not a regular file/);
  });
});

test("staging copies lib/browser/include headers when present and rejects non-header entries", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "titan-staging-browser-headers-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const sdk = path.join(root, "sdk");
  const put = async (relative, data = "fixture\n") => {
    const filename = path.join(sdk, relative);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, data);
  };
  for (const file of requiredShareFiles) await put(`share/lua/5.5/${file}`);
  await put("share/lua/5.5/titan-compiler/version.lua", 'LUA_VERSION="5.5"\nTITAN_ABI_VERSION="2"\nTITAN_VERSION="0.6.3"\n');
  await put("share/lua/5.5/titan-compiler/driver.lua", "driver.LANGUAGE_SERVER_API_VERSION = 1\n");
  await put("share/lua/5.5/argparse.lua");
  for (const member of nativeRootInventory()) await put(`lib/lua/5.5/${member.split(":")[0]}`);
  for (const file of ["lauxlib.h", "llhttp.h", "luaconf.h", "lua.h", "lua.hpp", "lualib.h", "minicoro.h",
    "sqlite3.h", "titan.h", "transfer.h", "uv.h"]) await put(`include/${file}`);
  for (const directory of ["include/titan", "include/uv", "src/lua-5.5.1"])
    await mkdir(path.join(sdk, directory), { recursive: true });
  for (const name of semanticFiles) await put(`${semanticDirectory}/${name}`, `${name}\n`);
  const browserHeaders = ["lauxlib.h", "lobject.h", "lua.h", "luaconf.h", "lualib.h", "lstate.h"];
  for (const header of browserHeaders) await put(`${browserIncludeDirectory}/${header}`, `/* browser ${header} */\n`);
  // Unstaged siblings under lib/browser/ must stay out of dist/titan.
  await put("lib/browser/liblua.a", "archive\n");
  await put("lib/browser/liblua-config.txt", "record\n");

  const destination = path.join(root, "staged");
  await stageLuaModules({ sdk, destination });
  await validateStagedLuaModules(sdk, destination);
  assert.equal(
    await readFile(path.join(destination, browserIncludeDirectory, "luaconf.h"), "utf8"),
    "/* browser luaconf.h */\n"
  );
  await assert.rejects(readFile(path.join(destination, "lib/browser/liblua.a")), { code: "ENOENT" });
  await assert.rejects(readFile(path.join(destination, "lib/browser/liblua-config.txt")), { code: "ENOENT" });

  // Unexpected staged directory under lib/browser/ fails validation.
  await mkdir(path.join(destination, "lib/browser/extra"), { recursive: true });
  await assert.rejects(validateStagedLuaModules(sdk, destination), /unexpected staged browser Lua header directory/);
  await rm(path.join(destination, "lib/browser/extra"), { recursive: true });

  // Direct inventory validation rejects non-headers, subdirectories, symlinks, and missing required headers.
  assert.throws(() => validateBrowserIncludeInventory([...browserHeaders.map((h) => `${h}:file`), "liblua.a:file"]),
    /browser Lua header tree inventory changed: unexpected entries/);
  assert.throws(() => validateBrowserIncludeInventory([...browserHeaders.map((h) => `${h}:file`), "sub:directory"]),
    /browser Lua header tree inventory changed: unexpected entries/);
  assert.throws(() => validateBrowserIncludeInventory(["lua.h:file", "luaconf.h:file"]),
    /browser Lua header tree inventory changed: missing required headers/);
});
