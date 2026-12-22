import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compilerDiscoveryEnvironment, resolveTitanSdk, titanCompilerCommand, titanLibrarySeries } from "./titan-sdk.mjs";

// The titan-browser rock installs this target pack. Browser analysis reads its
// manifest, sealed profile and standard-provider archive; C-header analysis
// reads the pack's own headers and WASI sysroot headers.
export const browserDirectory = `lib/titan-browser/${titanLibrarySeries}`;
export const browserFiles = ["target.tpk", "build-profile", "titan.a"];
export const browserTrees = ["include", "sysroot/include"];
export const nativeDirectory = `lib/titan/${titanLibrarySeries}`;

// Importing the browser-only module and a portable one makes the compiler load
// the pack manifest and resolve interfaces from its titan.a.
const probeSource = 'local browser = import "browser"\nlocal gc = import "gc"\n';

async function regularFile(filename, description) {
  let metadata;
  try {
    metadata = await lstat(filename);
  } catch (cause) {
    throw new Error(`${description} is missing: ${filename} (${cause.code ?? cause.message})`);
  }
  assert(metadata.isFile() && metadata.size > 0, `${description} is not a nonempty regular file: ${filename}`);
  return filename;
}

async function realDirectory(filename, description) {
  let metadata;
  try {
    metadata = await lstat(filename);
  } catch (cause) {
    throw new Error(`${description} is missing: ${filename} (${cause.code ?? cause.message})`);
  }
  assert(metadata.isDirectory(), `${description} is not a real directory: ${filename}`);
}

export async function browserPackProfile(root) {
  const directory = path.join(root, ...browserDirectory.split("/"));
  await realDirectory(directory, "browser target pack");
  for (const name of browserFiles) await regularFile(path.join(directory, name), `browser pack ${name}`);
  for (const tree of browserTrees) await realDirectory(path.join(directory, ...tree.split("/")), `browser pack ${tree}`);
  const profile = (await readFile(path.join(directory, "build-profile"), "utf8")).trim();
  assert(profile === "production" || profile === "validation",
    `browser pack has an invalid build-profile: ${JSON.stringify(profile)}`);
  const native = (await readFile(path.join(root, ...nativeDirectory.split("/"), "build-profile"), "utf8")).trim();
  assert.equal(profile, native, "browser and native target packs were built with different profiles");
  return profile;
}

// Analyze a probe for the browser target with ROOT as the installation the
// compiler reads, exactly as the language server selects it. This rejects a
// truncated or foreign target.tpk and an archive without the browser modules.
export async function verifyBrowserPack(sdk, root = sdk, { run = spawnSync } = {}) {
  const profile = await browserPackProfile(root);
  const probe = await mkdtemp(path.join(tmpdir(), "titan-browser-pack-"));
  try {
    await writeFile(path.join(probe, "browser_pack_probe.titan"), probeSource);
    const invocation = titanCompilerCommand(sdk,
      ["--lint", "--target", "browser", "-q", "-t", probe, "browser_pack_probe"]);
    const result = run(invocation.command, invocation.args, {
      cwd: probe, encoding: "utf8", shell: false, windowsHide: true, timeout: 120_000,
      env: { ...compilerDiscoveryEnvironment(), TITAN_ROOT: root }
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0,
      `browser target pack under ${root} does not load: ${(result.stderr || result.stdout || "").trim()}`);
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
  return profile;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode !== "--check-prefix" || args.length > 2) {
    console.error("usage: browser-pack.mjs --check-prefix [SDK [ROOT]]");
    process.exit(2);
  }
  const sdk = args[0] ?? resolveTitanSdk();
  const profile = await verifyBrowserPack(sdk, args[1] ?? sdk);
  console.log(`validated ${profile} browser target pack in ${args[1] ?? sdk}`);
}
