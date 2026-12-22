import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { cp, lstat, mkdir, readFile, readdir, rm } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { browserDirectory, browserFiles, browserTrees, nativeDirectory } from "./browser-pack.mjs";
import { resolveTitanSdk, titanLibrarySeries } from "./titan-sdk.mjs";

export const libexecDirectory = `libexec/titan/${titanLibrarySeries}`;

// The language server's run-time view of an SDK: the native target pack with
// both providers it loads (the standard library and the compiler), the pack's
// headers for C imports, the Clang query worker, the optional browser target
// pack, and the Lua modules behind TypeScript binding generation.
export function sdkSelections(platform = process.platform) {
  const library = platform === "win32" ? "dll" : "so";
  const executable = platform === "win32" ? ".exe" : "";
  return [
    { description: "native target pack", relative: nativeDirectory,
      members: ["target.tpk", "build-profile", `titan.${library}`, `titan-compiler.${library}`, "include/"] },
    { description: "C query worker", relative: libexecDirectory, members: [`query${executable}`] },
    { description: "browser target pack", relative: browserDirectory, optional: true,
      members: [...browserFiles, ...browserTrees.map((tree) => `${tree}/`)] },
    { description: "TypeScript bindings Lua modules", relative: "share/lua/5.5",
      members: ["relabel.lua", "titan-compiler/dts.lua", "titan-compiler/dts/"] },
    { description: "LPegLabel Lua module", relative: "lib/lua/5.5", members: [`lpeglabel.${library}`] }
  ];
}

function entryKind(metadata) {
  if (metadata.isDirectory()) return "directory";
  if (metadata.isFile()) return "file";
  if (metadata.isSymbolicLink()) return "symbolic link";
  return "unsupported entry";
}

async function metadataOf(filename) {
  try {
    return await lstat(filename);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// Every directory from the SDK root down to a selected member must be real, so
// a link cannot splice another installation into the payload.
async function realParents(root, relative) {
  let directory = root;
  for (const component of relative.split("/").slice(0, -1)) {
    directory = path.join(directory, component);
    const metadata = await metadataOf(directory);
    if (metadata === null) return false;
    if (!metadata.isDirectory()) {
      throw new Error(`selected SDK path is not a real directory (${entryKind(metadata)}): ${directory}`);
    }
  }
  return true;
}

async function inventory(root, relative) {
  const filename = path.join(root, ...relative.split("/"));
  const metadata = await lstat(filename);
  if (metadata.isFile()) {
    return [{
      path: relative, mode: metadata.mode & 0o777, size: metadata.size,
      sha256: createHash("sha256").update(await readFile(filename)).digest("hex")
    }];
  }
  if (!metadata.isDirectory()) {
    throw new Error(`${root} contains an unsupported ${entryKind(metadata)} at ${relative}`);
  }
  const result = [];
  const entries = (await readdir(filename)).sort();
  for (const name of entries) result.push(...await inventory(root, `${relative}/${name}`));
  return result;
}

// Resolve the exact selected payload. A missing required member, an empty
// required file, a link or a file/directory mismatch is an SDK error; a
// browser pack is either wholly present or wholly absent.
export async function sdkPayload(sdk, { platform = process.platform } = {}) {
  const selected = [];
  for (const selection of sdkSelections(platform)) {
    const members = [];
    for (const member of selection.members) {
      const directory = member.endsWith("/");
      const relative = `${selection.relative}/${directory ? member.slice(0, -1) : member}`;
      const filename = path.join(sdk, ...relative.split("/"));
      const metadata = await realParents(sdk, relative) ? await metadataOf(filename) : null;
      if (metadata !== null && (directory ? !metadata.isDirectory() : !metadata.isFile() || metadata.size === 0)) {
        throw new Error(`${selection.description} member ${relative} must be a ${
          directory ? "real directory" : "nonempty regular file"}, found ${entryKind(metadata)}: ${filename}`);
      }
      members.push({ relative, present: metadata !== null });
    }
    const present = members.filter((member) => member.present);
    if (selection.optional && present.length === 0) continue;
    const missing = members.find((member) => !member.present);
    if (missing) {
      throw new Error(`${selection.optional ? "incomplete" : "missing"} ${selection.description}: ` +
        `${path.join(sdk, ...missing.relative.split("/"))} is absent`);
    }
    selected.push({ ...selection, paths: members.map((member) => member.relative) });
  }
  return selected;
}

export async function sdkPayloadInventory(sdk, options) {
  const result = [];
  for (const selection of await sdkPayload(sdk, options)) {
    for (const relative of selection.paths) result.push(...await inventory(sdk, relative));
  }
  return result.sort((left, right) => left.path.localeCompare(right.path, "en"));
}

export async function validateStagedSdk(sdk, destination, options) {
  const expected = await sdkPayloadInventory(sdk, options);
  const actual = (await inventory(destination, ".")).map((entry) => ({ ...entry, path: entry.path.slice(2) }))
    .sort((left, right) => left.path.localeCompare(right.path, "en"));
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    const expectedPaths = new Set(expected.map((entry) => entry.path));
    const actualPaths = new Set(actual.map((entry) => entry.path));
    const extra = [...actualPaths].filter((name) => !expectedPaths.has(name));
    const missing = [...expectedPaths].filter((name) => !actualPaths.has(name));
    throw new Error(`staged SDK payload does not exactly match selected inputs from ${sdk}` +
      (extra.length ? `; unexpected ${JSON.stringify(extra.slice(0, 5))}` : "") +
      (missing.length ? `; missing ${JSON.stringify(missing.slice(0, 5))}` : ""));
  }
  return expected;
}

export async function stageSdk({ sdk, destination, platform = process.platform } = {}) {
  sdk ??= resolveTitanSdk();
  const repositoryRoot = process.cwd();
  const outputPrefix = destination ?? path.join(repositoryRoot, "dist", "titan");
  const payload = await sdkPayload(sdk, { platform });
  await rm(outputPrefix, { recursive: true, force: true });
  for (const selection of payload) {
    for (const relative of selection.paths) {
      const target = path.join(outputPrefix, ...relative.split("/"));
      await mkdir(path.dirname(target), { recursive: true });
      await cp(path.join(sdk, ...relative.split("/")), target, {
        errorOnExist: true, force: false, preserveTimestamps: true, recursive: true
      });
    }
  }
  const files = await validateStagedSdk(sdk, outputPrefix, { platform });
  const bytes = files.reduce((total, entry) => total + entry.size, 0);
  console.log(`staged ${files.length} Titan ${titanLibrarySeries} SDK files (${bytes} bytes${
    payload.some((selection) => selection.relative === browserDirectory) ? ", with the browser target pack" : ""
  }) in ${path.relative(repositoryRoot, outputPrefix)}`);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--check-payload") {
    const [, , , sdk, destination] = process.argv;
    if (!sdk || !destination || process.argv.length !== 5) {
      throw new Error("usage: stage-sdk.mjs --check-payload SDK DIRECTORY");
    }
    await validateStagedSdk(sdk, destination);
  } else if (process.argv.length === 2) {
    await stageSdk();
  } else {
    throw new Error("usage: stage-sdk.mjs [--check-payload SDK DIRECTORY]");
  }
}
