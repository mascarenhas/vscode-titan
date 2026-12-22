import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";

// The only Lua rock the extension ships: LPegLabel backs Titan's TypeScript
// bindings generator (titan-compiler.dts), which the language server runs
// through its embedded Lua.
export function bundledLuaRocks(platform = process.platform) {
  const suffix = platform === "win32" ? "dll" : "so";
  return [
    { name: "LPegLabel", rockName: "LPegLabel", directory: "lpeglabel", version: "1.6.2-1",
      payloads: [[`lib/lua/5.5/lpeglabel.${suffix}`, `lib/lpeglabel.${suffix}`],
        ["share/lua/5.5/relabel.lua", "lua/relabel.lua"]],
      license: "doc/LICENSE", notice: "lua/lpeglabel/LICENSE",
      markers: ["The MIT License (MIT)", "Sérgio Medeiros"] }
  ];
}

export function rockDirectory(sdk, component) {
  return path.join(sdk, "lib", "luarocks", "rocks-5.5",
    component.directory ?? component.rockName, component.version);
}

const manifestProgram = `
local environment = {}
assert(loadfile(arg[1], "t", environment))()
local function visit(value, prefix)
  assert(type(value) == "table", "invalid rock manifest table")
  local names = {}
  for name in pairs(value) do
    assert(type(name) == "string" and not name:find("[/%z\\\\]"), "invalid rock manifest member")
    names[#names + 1] = name
  end
  table.sort(names)
  for _, name in ipairs(names) do
    local member = prefix == "" and name or prefix .. "/" .. name
    if type(value[name]) == "table" then visit(value[name], member)
    else
      assert(type(value[name]) == "string", "invalid rock manifest checksum")
      io.write(member, "\\0", value[name], "\\0")
    end
  end
end
visit(assert(environment.rock_manifest), "")
`;

export function parseManifestOutput(output) {
  const words = output.split("\0");
  assert.equal(words.pop(), "", "invalid LuaRocks manifest response");
  assert(words.length > 0, "empty LuaRocks manifest response");
  assert.equal(words.length % 2, 0, "invalid LuaRocks manifest response");
  const entries = new Map();
  for (let index = 0; index < words.length; index += 2) {
    const [name, checksum] = words.slice(index, index + 2);
    assert(name && !name.includes("\\") && !name.startsWith("/") &&
      name.split("/").every((part) => part && part !== "." && part !== ".."),
    `unsafe LuaRocks manifest path: ${name}`);
    assert(!entries.has(name), `duplicate LuaRocks manifest path: ${name}`);
    assert(/^[a-f0-9]{32}$/.test(checksum), `invalid LuaRocks manifest checksum: ${name}`);
    entries.set(name, checksum);
  }
  return entries;
}

export function readRockManifest(filename, { lua, run = spawnSync }) {
  const result = run(lua, ["-E", "-", filename], {
    input: manifestProgram, encoding: "utf8", windowsHide: true, shell: false,
    timeout: 10000
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || `cannot read LuaRocks manifest: ${filename}`);
  return parseManifestOutput(result.stdout);
}

async function regularFile(filename) {
  assert((await lstat(filename)).isFile(), `LuaRocks metadata requires a regular file: ${filename}`);
  return readFile(filename);
}

// LuaRocks owns installed module/version/checksum metadata. Use those ordinary
// manifests directly; the consumer does not invent a parallel source receipt.
function defaultManifestReader(sdk, platform) {
  return (filename) => readRockManifest(filename, {
    lua: path.join(sdk, "bin", platform === "win32" ? "lua.exe" : "lua")
  });
}

export async function verifyBundledLuaRocks(sdk, {
  platform = process.platform,
  manifestReader = defaultManifestReader(sdk, platform)
} = {}) {
  const result = [];
  for (const component of bundledLuaRocks(platform)) {
    const directory = rockDirectory(sdk, component);
    const specName = `${component.directory ?? component.rockName}-${component.version}.rockspec`;
    const specFile = path.join(directory, specName);
    const spec = (await regularFile(specFile)).toString("utf8");
    for (const [field, expected] of [["package", component.rockName], ["version", component.version]]) {
      const actual = new RegExp(`^\\s*${field}\\s*=\\s*["']([^"']+)["']`, "m").exec(spec)?.[1];
      assert.equal(actual, expected, `bundled Lua component ${field} mismatch in ${specFile}`);
    }
    const manifestFile = path.join(directory, "rock_manifest");
    await regularFile(manifestFile);
    const manifest = await manifestReader(manifestFile);
    async function verify(filename, member) {
      const checksum = manifest.get(member);
      assert(checksum, `LuaRocks manifest does not own ${member}: ${manifestFile}`);
      const contents = await regularFile(filename);
      assert.equal(createHash("md5").update(contents).digest("hex"), checksum,
        `LuaRocks manifest checksum mismatch: ${filename}`);
      return contents;
    }
    await verify(specFile, specName);
    for (const [installed, member] of component.payloads) await verify(path.join(sdk, installed), member);
    const licenseSource = path.join(directory, component.license);
    const license = (await verify(licenseSource, component.license)).toString("utf8");
    for (const marker of component.markers) {
      assert(license.includes(marker), `${component.name} license source mismatch in ${licenseSource}: ${marker}`);
    }
    result.push({ ...component, licenseSource, license });
  }
  return result;
}

// LuaRocks installs Titan's own license and third-party notices with the titan
// rock. Verify them against its manifest, so the VSIX ships exactly the notices
// of the SDK whose runtime and compiler providers it stages.
export const titanNoticeMarkers = {
  "LICENSES/libuv-LICENSE": "libuv project contributors",
  "LICENSES/lua-LICENSE": "Lua.org, PUC-Rio",
  "LICENSES/lpeglabel-LICENSE": "Sérgio Medeiros",
  "LICENSES/openssl-LICENSE": "Apache License",
  "LICENSES/sqlite3-LICENSE": "disclaims copyright",
  "LICENSES/llhttp-LICENSE": "Fedor Indutny"
};

export async function titanRockNotices(sdk, {
  platform = process.platform,
  series = "0.7",
  manifestReader = defaultManifestReader(sdk, platform)
} = {}) {
  const rocks = path.join(sdk, "lib", "luarocks", "rocks-5.5", "titan");
  const versions = (await readdir(rocks, { withFileTypes: true }).catch((error) => {
    throw new Error(`cannot find the installed titan rock under ${rocks}: ${error.message}`);
  })).filter((entry) => entry.isDirectory() && entry.name.startsWith(`${series}.`)).map((entry) => entry.name);
  assert.equal(versions.length, 1,
    `expected exactly one installed titan ${series} rock under ${rocks}, found ${JSON.stringify(versions)}`);
  const [version] = versions;
  const directory = path.join(rocks, version);
  const manifestFile = path.join(directory, "rock_manifest");
  await regularFile(manifestFile);
  const manifest = await manifestReader(manifestFile);
  const members = [...manifest.keys()].filter((member) =>
    member === "LICENSE" || member === "THIRD_PARTY_NOTICES.md" || /^LICENSES\/[^/]+$/.test(member)).sort();
  for (const required of ["LICENSE", "THIRD_PARTY_NOTICES.md", ...Object.keys(titanNoticeMarkers)]) {
    assert(members.includes(required), `titan rock manifest does not own ${required}: ${manifestFile}`);
  }
  const files = [];
  for (const member of members) {
    const filename = path.join(directory, ...member.split("/"));
    const contents = await regularFile(filename);
    assert.equal(createHash("md5").update(contents).digest("hex"), manifest.get(member),
      `LuaRocks manifest checksum mismatch: ${filename}`);
    const marker = titanNoticeMarkers[member];
    assert(marker === undefined || contents.toString("utf8").includes(marker),
      `Titan notice source mismatch in ${filename}: ${marker}`);
    files.push({ member, filename });
  }
  return { version, directory, files };
}
