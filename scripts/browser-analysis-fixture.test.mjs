import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { browserDirectory, externalArchive, fixtureFiles, fixtureRoot, stageBrowserFixture } from "./browser-analysis-fixture.mjs";
import { compilerDiscoveryEnvironment, titanCompilerCommand } from "./titan-sdk.mjs";

const PROBE = [
  'local browser = import "browser"',
  'local gc = import "gc"',
  'local external = import "browser_external"',
  "function label(): string return external.explicit_archive(7) end",
  ""
].join("\n");

// Analyze a browser probe with the installed compiler and the staged fixture as
// its whole installation root, offline and without wasi-sdk.
async function analyze(root, error) {
  assert.ok(process.env.TITAN_ROOT, "set TITAN_ROOT to the installed test SDK");
  const sdk = resolve(process.env.TITAN_ROOT);
  const source = join(root, "probe");
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "fixture_probe.titan"), PROBE);
  const invocation = titanCompilerCommand(sdk, ["--lint", "--target", "browser", "-q", "-t", source,
    "--binary-root", join(root, "providers"), "fixture_probe"]);
  const env = { ...compilerDiscoveryEnvironment(), TITAN_ROOT: join(root, "sdk") };
  for (const name of ["WASI_SDK_PATH", "BINARYEN_ROOT", "WASM_OPT", "TITAN_TARGET_PACK", "TITAN_BROWSER_SDK"]) delete env[name];
  const result = spawnSync(invocation.command, invocation.args, { cwd: root, env, encoding: "utf8", timeout: 60_000 });
  assert.ifError(result.error);
  if (error) {
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr + result.stdout, error);
  } else {
    assert.equal(result.status, 0, result.stderr + result.stdout);
  }
}

async function temporaryRoot(context) {
  const root = await mkdtemp(join(tmpdir(), "titan browser fixture "));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function stagedFixture(context) {
  const root = await temporaryRoot(context);
  await stageBrowserFixture(root);
  return root;
}

test("the browser fixture hashes cover the exact pack, provider, source and notices", async () => {
  const expected = ["LICENSE", "lua-LICENSE", "provenance.json", `providers/${externalArchive}`,
    ...fixtureFiles.map((name) => `sdk/${browserDirectory}/${name}`), "source/browser_external.titan"];
  const lines = (await readFile(join(fixtureRoot, "SHA256SUMS"), "utf8")).trimEnd().split("\n");
  assert.equal(lines.length, expected.length);
  for (const [index, name] of expected.entries()) {
    const file = join(fixtureRoot, name);
    assert.ok((await lstat(file)).isFile(), `${file} is not a regular file`);
    const digest = createHash("sha256").update(await readFile(file)).digest("hex");
    assert.equal(lines[index], `${digest}  ${name}`);
  }
  const provenance = JSON.parse(await readFile(join(fixtureRoot, "provenance.json"), "utf8"));
  assert.equal(provenance.wasi_sdk_version, "34");
  assert.equal(provenance.build_profile, (await readFile(join(fixtureRoot, "sdk", browserDirectory, "build-profile"), "utf8")).trim());
  const manifest = provenance.source_pack.find((entry) => entry.path === `${browserDirectory}/target.tpk`);
  assert.equal(manifest.sha256, createHash("sha256")
    .update(await readFile(join(fixtureRoot, "sdk", browserDirectory, "target.tpk"))).digest("hex"));
});

test("the relocated fixture resolves the browser modules and explicit archive offline", async (context) => {
  const root = await stagedFixture(context);
  await analyze(root);
  await assert.rejects(stageBrowserFixture(root), { code: "EEXIST" });
});

test("fixture staging refuses a protected SDK even before it contains browser assets", async (context) => {
  const shared = await temporaryRoot(context);
  const previous = process.env.TITAN_PREFIX;
  context.after(() => {
    if (previous === undefined) delete process.env.TITAN_PREFIX;
    else process.env.TITAN_PREFIX = previous;
  });
  process.env.TITAN_PREFIX = shared;
  await assert.rejects(stageBrowserFixture(shared), /fixture root is not disposable/);
  await assert.rejects(lstat(join(shared, "sdk")), { code: "ENOENT" });
});

test("fixture staging cannot create files through an interior directory link", async (context) => {
  const root = await temporaryRoot(context);
  const shared = await temporaryRoot(context);
  await mkdir(join(root, "sdk"));
  await symlink(shared, join(root, "sdk", "lib"),
    process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(stageBrowserFixture(root), /fixture destination is not an owned directory/);
  await assert.rejects(lstat(join(shared, "titan-browser")), { code: "ENOENT" });
});

test("browser analysis rejects a missing or truncated pack manifest", async (context) => {
  const root = await stagedFixture(context);
  const manifest = join(root, "sdk", browserDirectory, "target.tpk");
  const bytes = await readFile(manifest);
  await writeFile(manifest, bytes.subarray(0, 64));
  await analyze(root, /truncated target pack/);
  await rm(manifest);
  await analyze(root, /target[.]tpk/);
});

test("browser analysis rejects a native pack manifest and a native archive", async (context) => {
  const root = await stagedFixture(context);
  const sdk = resolve(process.env.TITAN_ROOT);
  const pack = join(root, "sdk", browserDirectory);
  const manifest = await readFile(join(pack, "target.tpk"));
  await copyFile(join(sdk, "lib/titan/0.7/target.tpk"), join(pack, "target.tpk"));
  await analyze(root, /cross-compilation is not supported/);
  await writeFile(join(pack, "target.tpk"), manifest);
  await copyFile(join(root, "providers", externalArchive), join(pack, "titan.a"));
  await analyze(root, /cannot check imported module 'titan[.]browser'|module 'titan[.]browser' not found/);
});
