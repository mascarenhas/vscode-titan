import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { mkdtemp, readFile, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stageLuaNotices, stageTitanNotices } from "./stage-notices.mjs";
import { installedRocks } from "./fixtures/bundled-rocks.mjs";

for (const platform of ["win32", "linux"]) {
  test(`${platform} Lua notices come from the installed LPegLabel rock only`, async (context) => {
    const fixture = await installedRocks(context, platform);
    const destination = await mkdtemp(path.join(tmpdir(), "titan-rock-notices-"));
    context.after(() => rm(destination, { recursive: true, force: true }));
    const versions = await stageLuaNotices({ sdk: fixture.sdk, destination,
      platform, manifestReader: fixture.manifestReader });
    assert.deepEqual(versions, [{ name: "LPegLabel", version: "1.6.2-1", notice: "lua/lpeglabel/LICENSE" }]);
    assert.deepEqual(await readdir(path.join(destination, "lua")), ["lpeglabel"]);
    assert.match(await readFile(path.join(destination, "lua/lpeglabel/LICENSE"), "utf8"), /Sérgio Medeiros/);
  });
}

test("Titan notices are copied from the verified titan rock", async (context) => {
  const fixture = await installedRocks(context, "linux");
  const destination = await mkdtemp(path.join(tmpdir(), "titan-sdk-notices-"));
  context.after(() => rm(destination, { recursive: true, force: true }));
  assert.equal(await stageTitanNotices({ sdk: fixture.sdk, destination, manifestReader: fixture.manifestReader }),
    "0.7.0-1");
  assert.equal(await readFile(path.join(destination, "titan/LICENSE"), "utf8"), "Titan license\n");
  assert.match(await readFile(path.join(destination, "titan/LICENSES/libuv-LICENSE"), "utf8"), /libuv project contributors/);
  assert.deepEqual((await readdir(path.join(destination, "titan"))).sort(), ["LICENSE", "LICENSES", "THIRD_PARTY_NOTICES.md"]);
  await fixture.put(path.join(fixture.titan, "LICENSE"), "different\n");
  await assert.rejects(stageTitanNotices({ sdk: fixture.sdk, destination, manifestReader: fixture.manifestReader }),
    /manifest checksum mismatch.*LICENSE/);
});

test("notice CLI runs through an absolute symlink", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "titan-notice-cli-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("./stage-notices.mjs", import.meta.url));
  const alias = path.join(root, "notices-alias.mjs");
  try {
    await symlink(script, alias);
    assert.equal(path.relative(script, await realpath(alias)), "");
    await readFile(alias);
  } catch (error) {
    if (["EACCES", "EPERM", "ENOSYS", "EINVAL", "UNKNOWN"].includes(error.code)) {
      context.skip("file symlink fixture cannot be created or traversed"); return;
    }
    throw error;
  }
  const environment = { ...process.env, TITAN_PREFIX: path.join(root, "missing-sdk") };
  const cli = spawnSync(process.execPath, [alias], {
    cwd: root, env: environment, encoding: "utf8", shell: false
  });
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr, /cannot find the installed titan rock/);
});

test("staging imports are safe from stdin without an installed SDK", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "titan-staging-import-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { ...process.env, TITAN_PREFIX: path.join(root, "missing-sdk") };
  const imported = spawnSync(process.execPath, ["--input-type=module", "-"], {
    cwd: root, env: environment, encoding: "utf8", shell: false,
    input: `await import(${JSON.stringify(new URL("./stage-notices.mjs", import.meta.url).href)});\n` +
      `await import(${JSON.stringify(new URL("./stage-sdk.mjs", import.meta.url).href)});\n`
  });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, "");
});
