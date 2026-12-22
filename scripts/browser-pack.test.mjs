import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { titanCompilerCommand } from "./titan-sdk.mjs";
import { browserDirectory, browserFiles, browserTrees, browserPackProfile, nativeDirectory, verifyBrowserPack } from "./browser-pack.mjs";

const sdk = process.env.TITAN_ROOT;
const noFullSdk = !sdk ? "set TITAN_ROOT to an SDK with the titan-browser rock to run the compiler checks"
  : !existsSync(path.join(sdk, browserDirectory, "target.tpk")) && "TITAN_ROOT has no installed browser target pack";

async function packRoot(context, { profile = "production", nativeProfile = profile } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "vscode-titan-browser-pack-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const put = async (relative, data) => {
    const filename = path.join(root, relative);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, data);
  };
  await put(`${nativeDirectory}/build-profile`, `${nativeProfile}\n`);
  for (const name of browserFiles) await put(`${browserDirectory}/${name}`, name === "build-profile" ? `${profile}\n` : `${name}\n`);
  for (const tree of browserTrees) await mkdir(path.join(root, browserDirectory, tree), { recursive: true });
  return { root, put };
}

test("the browser pack needs its manifest, profile, archive and header trees", async (context) => {
  const { root } = await packRoot(context);
  assert.equal(await browserPackProfile(root), "production");
  for (const name of browserFiles) {
    const filename = path.join(root, browserDirectory, name);
    const original = await readFile(filename);
    await rm(filename);
    await assert.rejects(browserPackProfile(root), new RegExp(`browser pack ${name.replace(".", "[.]")} is missing`));
    await writeFile(filename, "");
    await assert.rejects(browserPackProfile(root), /not a nonempty regular file/);
    await writeFile(filename, original);
  }
  for (const tree of browserTrees) {
    const directory = path.join(root, browserDirectory, tree);
    await rm(directory, { recursive: true });
    await assert.rejects(browserPackProfile(root), /is missing/);
    await writeFile(directory, "not a directory\n");
    await assert.rejects(browserPackProfile(root), /not a real directory/);
    await rm(directory);
    await mkdir(directory, { recursive: true });
  }
});

test("the browser pack profile must be valid and match the native pack", async (context) => {
  assert.equal(await browserPackProfile((await packRoot(context, { profile: "validation" })).root), "validation");
  await assert.rejects(browserPackProfile((await packRoot(context, { profile: "debug" })).root), /invalid build-profile/);
  await assert.rejects(browserPackProfile((await packRoot(context, { nativeProfile: "validation" })).root),
    /different profiles/);
});

test("a linked browser pack directory is rejected", async (context) => {
  const { root } = await packRoot(context);
  const linked = await mkdtemp(path.join(tmpdir(), "vscode-titan-browser-pack-link-"));
  context.after(() => rm(linked, { recursive: true, force: true }));
  const directory = path.join(root, browserDirectory);
  await rm(directory, { recursive: true });
  try {
    await symlink(linked, directory, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (["EPERM", "EACCES"].includes(error.code)) { context.skip("directory links are unavailable"); return; }
    throw error;
  }
  await assert.rejects(browserPackProfile(root), /not a real directory/);
});

test("verification analyzes a browser probe against the selected root only", async (context) => {
  const { root } = await packRoot(context);
  const calls = [];
  const run = (command, args, options) => {
    calls.push({ command, args, options });
    return { status: 0, stdout: "", stderr: "" };
  };
  const previous = { LUA_PATH: process.env.LUA_PATH, TITAN_PATH_0_7: process.env.TITAN_PATH_0_7 };
  process.env.LUA_PATH = "/ambient/?.lua";
  process.env.TITAN_PATH_0_7 = "/ambient/providers";
  context.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  assert.equal(await verifyBrowserPack("/compiler/sdk", root, { run }), "production");
  assert.equal(calls.length, 1);
  const [{ command, args, options }] = calls;
  assert.equal(command, titanCompilerCommand("/compiler/sdk").command);
  assert.deepEqual(args.slice(0, 5), ["--lint", "--target", "browser", "-q", "-t"]);
  assert.equal(args.at(-1), "browser_pack_probe");
  assert.equal(options.env.TITAN_ROOT, root);
  assert.equal(options.env.LUA_PATH, undefined);
  assert.equal(options.env.TITAN_PATH_0_7, undefined);
  assert.equal(options.shell, false);
  // The probe directory is private to one verification.
  assert.equal(existsSync(args[5]), false);

  await assert.rejects(verifyBrowserPack("/compiler/sdk", root, {
    run: () => ({ status: 1, stdout: "", stderr: "lib/titan-browser/0.7: truncated target pack\n" })
  }), /does not load: lib\/titan-browser\/0[.]7: truncated target pack/);
});

test("the installed pack loads from a root holding only the selected files", { skip: noFullSdk }, async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "vscode-titan-browser-pack-real-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, nativeDirectory), { recursive: true });
  await copyFile(path.join(sdk, nativeDirectory, "build-profile"), path.join(root, nativeDirectory, "build-profile"));
  const pack = path.join(root, browserDirectory);
  for (const tree of browserTrees) await mkdir(path.join(pack, tree), { recursive: true });
  for (const name of browserFiles) await copyFile(path.join(sdk, browserDirectory, name), path.join(pack, name));
  await verifyBrowserPack(sdk, root);

  const manifest = await readFile(path.join(pack, "target.tpk"));
  await writeFile(path.join(pack, "target.tpk"), manifest.subarray(0, 100));
  await assert.rejects(verifyBrowserPack(sdk, root), /does not load: .*truncated target pack/);
  await copyFile(path.join(sdk, nativeDirectory, "target.tpk"), path.join(pack, "target.tpk"));
  await assert.rejects(verifyBrowserPack(sdk, root), /does not load: .*cross-compilation/);
  await writeFile(path.join(pack, "target.tpk"), manifest);
  const nativeArchive = existsSync(path.join(sdk, nativeDirectory, "titan.a"))
    ? path.join(sdk, nativeDirectory, "titan.a")
    : path.join(sdk, nativeDirectory, "lib", "titan-runtime.a");
  await copyFile(nativeArchive, path.join(pack, "titan.a"));
  await assert.rejects(verifyBrowserPack(sdk, root), /does not load: .*cannot check imported module 'titan[.]browser'/s);
});
