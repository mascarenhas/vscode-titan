import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { bundledLuaRocks, parseManifestOutput, readRockManifest, titanRockNotices, verifyBundledLuaRocks } from "./bundled-rocks.mjs";
import { installedRocks } from "./fixtures/bundled-rocks.mjs";

test("the extension bundles no external Lua rocks since Titan 0.7.4", () => {
  assert.deepEqual(bundledLuaRocks("linux"), []);
  assert.deepEqual(bundledLuaRocks("win32"), []);
  assert.deepEqual(bundledLuaRocks("darwin"), []);
});

test("manifest decoding rejects unsafe ownership paths and invalid checksums", () => {
  const checksum = "a".repeat(32);
  assert.deepEqual([...parseManifestOutput(`lib/lpeglabel.dll\0${checksum}\0`)], [["lib/lpeglabel.dll", checksum]]);
  for (const response of ["", `lib/lpeglabel.dll\0${checksum}`, `lib/lpeglabel.dll\0short\0`,
    `../lpeglabel.dll\0${checksum}\0`, `lib\\lpeglabel.dll\0${checksum}\0`,
    `lib//lpeglabel.dll\0${checksum}\0`, `lib/lpeglabel.dll\0${checksum}\0lib/lpeglabel.dll\0${checksum}\0`]) {
    assert.throws(() => parseManifestOutput(response));
  }
});

test("LuaRocks manifest loading uses selected Lua, text data and native argv", () => {
  const filename = path.resolve("SDK space 路径/rock_manifest"), lua = path.resolve("SDK space/bin/lua.exe");
  const entries = readRockManifest(filename, { lua, run(command, args, options) {
    assert.equal(command, lua);
    assert.deepEqual(args, ["-E", "-", filename]);
    assert.equal(options.shell, false);
    assert.match(options.input, /loadfile\(arg\[1\], "t", environment\)/);
    return { status: 0, stdout: `lib/lpeglabel.dll\0${"a".repeat(32)}\0` };
  } });
  assert.equal(entries.size, 1);
  assert.throws(() => readRockManifest(filename, { lua, run: () => ({ status: 1, stderr: "broken manifest" }) }),
    /broken manifest/);
});

test("verifyBundledLuaRocks succeeds with zero external Lua rocks", async (context) => {
  const fixture = await installedRocks(context);
  assert.deepEqual(
    await verifyBundledLuaRocks(fixture.sdk, { platform: "win32", manifestReader: fixture.manifestReader }),
    []
  );
});

test("Titan notices come from exactly one installed titan rock and its manifest", async (context) => {
  const fixture = await installedRocks(context, "linux");
  const notices = await titanRockNotices(fixture.sdk, { platform: "linux", manifestReader: fixture.manifestReader });
  assert.equal(notices.version, "0.7.0-1");
  const members = notices.files.map((file) => file.member);
  assert.ok(members.includes("LICENSE") && members.includes("THIRD_PARTY_NOTICES.md"));
  assert.ok(members.includes("LICENSES/go-LICENSE"));
  assert.ok(!members.includes("installer/location.lua"));

  const manifest = fixture.manifests.get(path.join(fixture.titan, "rock_manifest"));
  await fixture.put(path.join(fixture.titan, "LICENSES/lua-LICENSE"), "replaced\n");
  await assert.rejects(titanRockNotices(fixture.sdk, { manifestReader: fixture.manifestReader }),
    /manifest checksum mismatch.*lua-LICENSE/);
  manifest.delete("LICENSES/lua-LICENSE");
  await assert.rejects(titanRockNotices(fixture.sdk, { manifestReader: fixture.manifestReader }),
    /does not own LICENSES\/lua-LICENSE/);

  const other = await installedRocks(context, "linux");
  await other.put(path.join(other.sdk, "lib/luarocks/rocks-5.5/titan/0.7.1-1/rock_manifest"), "rock_manifest = {}\n");
  await assert.rejects(titanRockNotices(other.sdk, { manifestReader: other.manifestReader }),
    /exactly one installed titan 0[.]7 rock.*0[.]7[.]0-1.*0[.]7[.]1-1|exactly one installed titan 0[.]7 rock.*0[.]7[.]1-1.*0[.]7[.]0-1/);
  const old = await installedRocks(context, "linux", { titanVersion: "0.6.7-1" });
  await assert.rejects(titanRockNotices(old.sdk, { manifestReader: old.manifestReader }),
    /exactly one installed titan 0[.]7 rock.*\[\]/);
});
