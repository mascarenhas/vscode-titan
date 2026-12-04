import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fixtureRoot } from "./browser-analysis-fixture.mjs";
import {
  installBrowserCompanion, semanticDirectory, semanticFiles, semanticNotices,
  verifyBrowserCompanion, verifyBrowserNotices, verifyInstalledBrowserPack
} from "./browser-semantic-pack.mjs";

const sdk = process.env.TITAN_ROOT;
const noSdk = sdk ? false : "set TITAN_ROOT to run the compiler-admission checks";
const noFullSdk = noSdk || (!existsSync(path.join(sdk, semanticDirectory))
  && "TITAN_ROOT has no installed browser semantic pack");

test("browser notice verification rejects different bytes at the correct path", async (context) => {
  const prefix = await mkdtemp(path.join(tmpdir(), "vscode-titan-semantic-notices-"));
  context.after(() => rm(prefix, { recursive: true, force: true }));
  const licenseDirectory = path.join(prefix, "share/titan");
  await mkdir(path.join(licenseDirectory, "LICENSES"), { recursive: true });
  for (const name of semanticNotices) await writeFile(path.join(licenseDirectory, name), `${name}\n`);
  const packaged = (name) => Buffer.from(`${name}\n`);
  await verifyBrowserNotices(prefix, packaged);
  await assert.rejects(verifyBrowserNotices(prefix, (name) =>
    name === "LICENSES/go-LICENSE" ? Buffer.from("different bytes\n") : packaged(name)),
  /packaged browser notice differs.*go-LICENSE/);
});

test("browser transport SHA is verified before decoding", () => {
  const invalid = Buffer.from("not a gzip archive");
  const digest = "0".repeat(64);
  assert.throws(() => verifyBrowserCompanion(invalid, {
    tag: "v0.6.99", packSha256: digest, rockSha256: digest, commit: "0".repeat(40), profile: "validation"
  }), /transport SHA-256 differs/);
});

function buildCanonicalPack(entries) {
  const block = 512;
  const record = 20 * block;
  const chunks = [];
  for (const [name, contents] of [...entries].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) {
    const header = Buffer.alloc(block);
    header.write(name, 0, "ascii");
    header.write("0000644\0" + "0000000\0".repeat(2), 100, "ascii");
    header.write(`${contents.length.toString(8).padStart(11, "0")}\0` + "00000000000\0", 124, "ascii");
    header.fill(32, 148, 156);
    header.write("0", 156, "ascii");
    header.write("ustar\u000000", 257, "ascii");
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    chunks.push(header, contents);
    const rem = contents.length % block;
    if (rem !== 0) chunks.push(Buffer.alloc(block - rem));
  }
  const used = chunks.reduce((sum, part) => sum + part.length, 0);
  const total = Math.ceil((used + 2 * block) / record) * record;
  chunks.push(Buffer.alloc(total - used));
  const tar = Buffer.concat(chunks);
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(crc32(tar), 0);
  trailer.writeUInt32LE(tar.length >>> 0, 4);
  return Buffer.concat([Buffer.from("1f8b08000000000002ff", "hex"), deflateRawSync(tar, { level: 9 }), trailer]);
}

test("browser companion manifest requires sorted keys with wasi_sdk_version 34 and all 10 notices", () => {
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const payloadEntries = [
    ...semanticFiles.map((name) => [`${semanticDirectory}/${name}`, Buffer.from(`semantic:${name}\n`)]),
    ...semanticNotices.map((name) => [`share/titan/${name}`, Buffer.from(`notice:${name}\n`)])
  ];
  assert.ok(semanticNotices.includes("LICENSES/sqlite3-LICENSE"));
  assert.ok(semanticNotices.includes("LICENSES/uwasi-LICENSE"));
  const files = payloadEntries.map(([name, contents]) => ({ path: name, sha256: sha(contents), size: contents.length }));
  const rockSha256 = "a".repeat(64);
  const commit = "b".repeat(40);
  const manifest = {
    abi: "2",
    build_profile: "production",
    files,
    language_server_api: 1,
    library_version: "0.6",
    release: "0.6.3",
    sdk_digests: files.slice(0, semanticFiles.length).map(({ path: p, sha256: d }) => ({ path: p, sha256: d })),
    source_rock: { name: "titan-0.6.3-1.src.rock", sha256: rockSha256 },
    tag: "v0.6.3",
    titan_commit: commit,
    wasi_sdk_version: "34"
  };
  const validBytes = buildCanonicalPack([...payloadEntries, ["manifest.json", Buffer.from(`${JSON.stringify(manifest)}\n`)]]);
  verifyBrowserCompanion(validBytes, {
    tag: "v0.6.3", packSha256: sha(validBytes), rockSha256, commit, profile: "production"
  });
  const legacyManifest = { ...manifest, emscripten_version: "6.0.13" };
  delete legacyManifest.wasi_sdk_version;
  const legacyBytes = buildCanonicalPack([...payloadEntries, ["manifest.json", Buffer.from(`${JSON.stringify(legacyManifest)}\n`)]]);
  assert.throws(() => verifyBrowserCompanion(legacyBytes, {
    tag: "v0.6.3", packSha256: sha(legacyBytes), rockSha256, commit, profile: "production"
  }), /manifest disagrees/);
  const wrongOrder = { abi: "2", build_profile: "production", wasi_sdk_version: "34", ...manifest };
  const wrongOrderBytes = buildCanonicalPack([...payloadEntries, ["manifest.json", Buffer.from(`${JSON.stringify(wrongOrder)}\n`)]]);
  assert.throws(() => verifyBrowserCompanion(wrongOrderBytes, {
    tag: "v0.6.3", packSha256: sha(wrongOrderBytes), rockSha256, commit, profile: "production"
  }), /manifest disagrees/);
});

test("the install CLI uses TITAN_RELEASE to select the exact companion basename", async (context) => {
  const prefix = await mkdtemp(path.join(tmpdir(), "vscode-titan-semantic-tag-"));
  context.after(() => rm(prefix, { recursive: true, force: true }));
  const archive = path.join(prefix, "titan-0.6.99-1-browser-semantics.tar.gz");
  await writeFile(archive, "not a companion");
  const script = fileURLToPath(new URL("./browser-semantic-pack.mjs", import.meta.url));
  const digest = "0".repeat(64);
  const run = (tag) => {
    const env = { ...process.env, TITAN_RELEASE: tag };
    if (tag === undefined) delete env.TITAN_RELEASE;
    return spawnSync(process.execPath, [script, "--install", prefix, archive,
      digest, digest, "0".repeat(40), "validation"], { env, encoding: "utf8" });
  };
  for (const [tag, pattern] of [
    ["v0.6.99", /transport SHA-256 differs/],
    ["v0.6.0", /unexpected browser companion basename/],
    ["v0.6.099", /TITAN_RELEASE must be/],
    ["v0.7.0", /TITAN_RELEASE must be/],
    [undefined, /TITAN_RELEASE must be/]
  ]) {
    const result = run(tag);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, pattern);
  }
});

async function copyPack(context, source) {
  const target = await mkdtemp(path.join(tmpdir(), "vscode-titan-semantic-pack-"));
  context.after(() => rm(target, { recursive: true, force: true }));
  const directory = path.join(target, semanticDirectory);
  await mkdir(directory, { recursive: true });
  for (const name of semanticFiles) {
    await copyFile(path.join(source, semanticDirectory, name), path.join(directory, name));
  }
  return { target, directory };
}

test("the full provider is valid in a prefix containing only the semantic files", { skip: noFullSdk }, async (context) => {
  const { target } = await copyPack(context, sdk);
  await verifyInstalledBrowserPack(sdk, target);
});

test("browser pack verification supports matching native fallback, rejects stale headers, and prefers lib/browser/include",
  { skip: noFullSdk }, async (context) => {
    const matchingHeaders = existsSync(path.join(sdk, "lib/browser/include"))
      ? path.join(sdk, "lib/browser/include")
      : path.join(sdk, "src/lua-5.5.1");
    const { target } = await copyPack(context, sdk);
    const nativeHeaders = path.join(target, "src/lua-5.5.1");
    await cp(matchingHeaders, nativeHeaders, { recursive: true, dereference: true });
    // Matching src/lua-5.5.1 succeeds without lib/browser/include (offline companion layout).
    await verifyInstalledBrowserPack(sdk, target);
    // Simulate native Lua v5.5.1-1 whose luaconf.h differs from titan-browser's analysis-target.
    await writeFile(path.join(nativeHeaders, "luaconf.h"), "/* stale v5.5.1-1 luaconf.h */\n");
    await assert.rejects(verifyInstalledBrowserPack(sdk, target),
      /matching SDK Lua headers are required \(digest disagrees with analysis-target\)/);
    // Staging lib/browser/include from matching browser Lua headers satisfies analysis-target.
    await cp(matchingHeaders, path.join(target, "lib/browser/include"), { recursive: true, dereference: true });
    await verifyInstalledBrowserPack(sdk, target);
    // headerRoot verifies destination headers against a separate staged semantic directory.
    const { target: stagedOnly } = await copyPack(context, sdk);
    await verifyInstalledBrowserPack(sdk, stagedOnly, { headerRoot: target });
    await rm(path.join(target, "lib/browser"), { recursive: true, force: true });
    await assert.rejects(verifyInstalledBrowserPack(sdk, stagedOnly, { headerRoot: target }),
      /matching SDK Lua headers are required \(digest disagrees with analysis-target\)/);
  });

test("first companion install checks destination headers before publishing",
  { skip: noFullSdk }, async (context) => {
    const matchingHeaders = existsSync(path.join(sdk, "lib/browser/include"))
      ? path.join(sdk, "lib/browser/include")
      : path.join(sdk, "src/lua-5.5.1");
    const prefix = await mkdtemp(path.join(tmpdir(), "vscode-titan-companion-headers-"));
    context.after(() => rm(prefix, { recursive: true, force: true }));
    for (const tree of ["bin", "lib/lua/5.5", "share/lua/5.5", "share/titan"]) {
      await cp(path.join(sdk, tree), path.join(prefix, tree), { recursive: true, dereference: true });
    }
    await cp(matchingHeaders, path.join(prefix, "src/lua-5.5.1"), { recursive: true, dereference: true });
    await writeFile(path.join(prefix, "src/lua-5.5.1/luaconf.h"), "/* stale v5.5.1-1 luaconf.h */\n");
    const lua = path.join(sdk, "bin", process.platform === "win32" ? "lua.exe" : "lua");
    const meta = spawnSync(lua, ["-E", "-e", `
package.path = ${JSON.stringify(path.join(sdk, "share/lua/5.5/?.lua"))}
local v = require("titan-compiler.version")
local codec = require("titan-compiler.graphcodec")
local f = assert(io.open(${JSON.stringify(path.join(sdk, semanticDirectory, "analysis-target"))}, "rb"))
local d = assert(codec.decode(assert(f:read("a"))))
f:close()
print(v.TITAN_VERSION .. "\t" .. d.build_profile)
`], { encoding: "utf8", shell: false, windowsHide: true });
    assert.equal(meta.status, 0, meta.stderr);
    const [release, profile] = meta.stdout.trim().split("\t");
    const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
    const entries = new Map();
    const files = [];
    for (const rel of [
      ...semanticFiles.map((name) => `${semanticDirectory}/${name}`),
      ...semanticNotices.map((name) => `share/titan/${name}`)
    ]) {
      const data = await readFile(path.join(sdk, rel));
      entries.set(rel, data);
      files.push({ path: rel, sha256: hash(data), size: data.length });
    }
    const rockSha256 = "a".repeat(64);
    const commit = "b".repeat(40);
    const tag = `v${release}`;
    const manifest = {
      abi: "2",
      build_profile: profile,
      files,
      language_server_api: 1,
      library_version: "0.6",
      release,
      sdk_digests: files.slice(0, semanticFiles.length).map(({ path: p, sha256 }) => ({ path: p, sha256 })),
      source_rock: { name: `titan-${release}-1.src.rock`, sha256: rockSha256 },
      tag,
      titan_commit: commit,
      wasi_sdk_version: "34"
    };
    entries.set("manifest.json", Buffer.from(`${JSON.stringify(manifest)}\n`));
    const packBytes = buildCanonicalPack(entries);
    const packPath = path.join(prefix, `titan-${release}-1-browser-semantics.tar.gz`);
    await writeFile(packPath, packBytes);
    const opts = { tag, packSha256: hash(packBytes), rockSha256, commit, profile };
    // First install must reject mismatched destination headers before publishing lib/titan-browser/0.6.
    await assert.rejects(installBrowserCompanion(prefix, packPath, opts),
      /matching SDK Lua headers are required \(digest disagrees with analysis-target\)/);
    assert.equal(existsSync(path.join(prefix, semanticDirectory)), false,
      "failed first companion install left a published browser pack behind");
    // Providing matching headers in lib/browser/include allows both first install and reinstall.
    await cp(matchingHeaders, path.join(prefix, "lib/browser/include"), { recursive: true, dereference: true });
    await installBrowserCompanion(prefix, packPath, opts);
    await installBrowserCompanion(prefix, packPath, opts);
  });

test("a missing, changed or native archive is not a semantic pack", { skip: noFullSdk }, async (context) => {
  const { target, directory } = await copyPack(context, sdk);
  const archive = path.join(directory, "titan.a");
  await rm(archive);
  await assert.rejects(verifyInstalledBrowserPack(sdk, target), /titan[.]a/);
  const native = process.platform === "win32" ? "titan.dll" : "titan.a";
  await copyFile(path.join(sdk, "lib/titan/0.6", native), archive);
  await assert.rejects(verifyInstalledBrowserPack(sdk, target), /digest disagrees with analysis-target/);
  await copyFile(path.join(sdk, semanticDirectory, "titan.a"), archive);
  await writeFile(path.join(directory, "absent-modules"), "titan.fs\tchanged\n");
  await assert.rejects(verifyInstalledBrowserPack(sdk, target), /digest disagrees with analysis-target/);
});

test("the valid protocol fixture is not the full packaging provider", { skip: noSdk }, async () => {
  await assert.rejects(verifyInstalledBrowserPack(sdk, path.join(fixtureRoot, "sdk")),
    /not the complete standard provider/);
});

const companion = process.env.TITAN_TEST_BROWSER_COMPANION;
const noCompanion = companion ? false : "set TITAN_TEST_BROWSER_COMPANION and its exact pairing values";
const expected = {
  tag: process.env.TITAN_RELEASE,
  packSha256: process.env.TITAN_TEST_BROWSER_COMPANION_SHA256,
  rockSha256: process.env.TITAN_TEST_BROWSER_ROCK_SHA256,
  commit: process.env.TITAN_TEST_BROWSER_COMMIT,
  profile: process.env.TITAN_TEST_BROWSER_PROFILE
};
test("the actual companion rejects wrong release, transport, rock, commit, profile and member bytes",
  { skip: noCompanion }, async () => {
    const bytes = await readFile(companion);
    const hash = (input) => createHash("sha256").update(input).digest("hex");
    const wrongDigest = "0".repeat(64);
    verifyBrowserCompanion(bytes, expected);
    assert.throws(() => verifyBrowserCompanion(bytes, { ...expected, packSha256: wrongDigest }), /transport SHA-256/);
    for (const wrong of [
      { tag: expected.tag === "v0.6.99" ? "v0.6.0" : "v0.6.99" },
      { rockSha256: wrongDigest }, { commit: "0".repeat(40) },
      { profile: expected.profile === "validation" ? "production" : "validation" }
    ]) {
      assert.throws(() => verifyBrowserCompanion(bytes, { ...expected, ...wrong }), /manifest disagrees/);
    }
    const appended = Buffer.concat([bytes, bytes]);
    assert.throws(() => verifyBrowserCompanion(appended, { ...expected, packSha256: hash(appended) }), /one gzip member/);
    const corrupt = Buffer.from(bytes);
    corrupt[corrupt.length - 8] ^= 1;
    assert.throws(() => verifyBrowserCompanion(corrupt, { ...expected, packSha256: hash(corrupt) }), /gzip CRC differs/);
  });

test("a private SDK receives the full companion and refuses damaged warm caches",
  { skip: noCompanion || noSdk }, async (context) => {
    const prefix = await mkdtemp(path.join(tmpdir(), "vscode-titan-semantic-install-"));
    context.after(() => rm(prefix, { recursive: true, force: true }));
    for (const tree of ["bin", "lib/lua/5.5", "share/lua/5.5", "share/titan"]) {
      await cp(path.join(sdk, tree), path.join(prefix, tree), { recursive: true, dereference: true });
    }
    await installBrowserCompanion(prefix, companion, expected);
    const pack = path.join(prefix, semanticDirectory);
    assert.deepEqual((await readdir(path.dirname(pack))).sort(), ["0.6"]);
    assert.deepEqual((await readdir(pack)).sort(), semanticFiles);
    await installBrowserCompanion(prefix, companion, expected);

    await context.test("installation checks both release values against the chosen tag", async () => {
      const release = expected.tag.slice(1);
      const otherRelease = release === "0.6.99" ? "0.6.0" : "0.6.99";
      await assert.rejects(verifyInstalledBrowserPack(prefix, prefix, { release: otherRelease }),
        /SDK compiler release differs from companion/);

      const lua = path.join(prefix, "bin", process.platform === "win32" ? "lua.exe" : "lua");
      const descriptor = path.join(pack, "analysis-target");
      const original = await readFile(descriptor);
      try {
        const retagged = spawnSync(lua, ["-E", "-", prefix, descriptor, otherRelease], {
          encoding: "utf8",
          input: `
local prefix, filename, release = ...
package.path = prefix .. "/share/lua/5.5/?.lua"
local codec = require "titan-compiler.graphcodec"
local input = assert(io.open(filename, "rb"))
local data = assert(codec.decode(assert(input:read("a"))))
assert(input:close())
data.release = release
local output = assert(io.open(filename, "wb"))
assert(output:write(assert(codec.encode(data))))
assert(output:close())
`
        });
        assert.equal(retagged.status, 0, retagged.stderr);
        await assert.rejects(verifyInstalledBrowserPack(prefix, prefix, { release }),
          /browser descriptor release differs from companion|incompatible browser semantic target/);
      } finally {
        await writeFile(descriptor, original);
      }
    });

    const absent = path.join(pack, "absent-modules");
    await writeFile(absent, "different bytes\n");
    await assert.rejects(installBrowserCompanion(prefix, companion, expected), /differs from the exact companion/);
    assert.equal(await readFile(absent, "utf8"), "different bytes\n");
    await rm(absent);
    await assert.rejects(installBrowserCompanion(prefix, companion, expected), /partial browser companion/);
    assert.deepEqual((await readdir(pack)).sort(), ["analysis-target", "titan.a"]);
  });
