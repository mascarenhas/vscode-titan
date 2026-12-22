import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { bundledLuaRocks, rockDirectory, titanNoticeMarkers } from "../bundled-rocks.mjs";

// An installed-rocks tree whose LuaRocks manifests are served from memory, so
// tests can corrupt either the installed bytes or the recorded checksums.
export async function installedRocks(context, platform = "win32", { titanVersion = "0.7.0-1" } = {}) {
  const sdk = await mkdtemp(path.join(tmpdir(), "titan-installed-rocks-"));
  context.after(() => rm(sdk, { recursive: true, force: true }));
  const manifests = new Map();
  async function put(filename, data) {
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, data);
  }
  function owned(manifestFile) {
    const manifest = new Map();
    manifests.set(manifestFile, manifest);
    return async (filename, member, data) => {
      await put(filename, data);
      manifest.set(member, createHash("md5").update(data).digest("hex"));
    };
  }
  for (const component of bundledLuaRocks(platform)) {
    const directory = rockDirectory(sdk, component);
    const manifestFile = path.join(directory, "rock_manifest");
    const putMember = owned(manifestFile);
    const specName = `${component.directory ?? component.rockName}-${component.version}.rockspec`;
    await putMember(path.join(directory, specName), specName,
      `package = "${component.rockName}"\nversion = "${component.version}"\n`);
    for (const [installed, member] of component.payloads) {
      await putMember(path.join(sdk, installed), member, `${component.name} installed ${installed}\n`);
    }
    await putMember(path.join(directory, component.license), component.license, component.markers.join("\n") + "\n");
    await put(manifestFile, "rock_manifest = {}\n");
  }
  const titan = path.join(sdk, "lib/luarocks/rocks-5.5/titan", titanVersion);
  const titanManifest = path.join(titan, "rock_manifest");
  const putTitan = owned(titanManifest);
  await putTitan(path.join(titan, "LICENSE"), "LICENSE", "Titan license\n");
  await putTitan(path.join(titan, "THIRD_PARTY_NOTICES.md"), "THIRD_PARTY_NOTICES.md", "Third-party notices\n");
  for (const [member, marker] of Object.entries(titanNoticeMarkers)) {
    await putTitan(path.join(titan, ...member.split("/")), member, `${member}\n${marker}\n`);
  }
  await putTitan(path.join(titan, "LICENSES/go-LICENSE"), "LICENSES/go-LICENSE", "The Go Authors\n");
  // Rock-owned installer files are not notices and must not be staged.
  await putTitan(path.join(titan, "installer/location.lua"), "installer/location.lua", "return {}\n");
  await put(titanManifest, "rock_manifest = {}\n");
  return { sdk, titan, manifests, put, manifestReader: async (filename) => manifests.get(filename) };
}
