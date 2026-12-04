import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspectPackage, validateImports, packageImages, packageImagesForRuntimeDlls } from "./inspect-windows-package.mjs";
import { runtimeDllsForOpenSsl } from "./build-windows.mjs";

const pe = "Format: COFF-x86-64\nArch: x86_64\n";
test("Windows package inspection validates required SDK headers and permits unrelated installed headers", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "titan-vsix-headers-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const sdk = path.join(root, "sdk"), include = path.join(sdk, "include");
  for (const name of ["titan", "uv"]) await mkdir(path.join(include, name), { recursive: true });
  for (const name of ["lauxlib.h", "llhttp.h", "luaconf.h", "lua.h", "lua.hpp", "lualib.h",
    "minicoro.h", "sqlite3.h", "titan.h", "transfer.h", "uv.h", "backtrace.h", "backtrace-supported.h"]) {
    await writeFile(path.join(include, name), `/* ${name} */\n`);
  }
  const inspect = () => inspectPackage(path.join(root, "missing.vsix"), sdk, "unused", root);
  await assert.rejects(inspect(), { code: "ENOENT" });
  await rm(path.join(include, "backtrace.h"));
  await assert.rejects(inspect(), /SDK include tree inventory changed/);
  await rm(path.join(include, "backtrace-supported.h"));
  await assert.rejects(inspect(), { code: "ENOENT" });
  await writeFile(path.join(include, "unreviewed.h"), "unreviewed\n");
  await assert.rejects(inspect(), { code: "ENOENT" });
});

test("delivered images use the controlled Lua/native DLLs and Windows APIs", () => {
  assert.deepEqual(validateImports("server.dll", pe + "Import {\n Name: lua55.dll\n}\nImport {\n Name: KERNEL32.dll\n}\nImport {\n Name: api-ms-win-crt-runtime-l1-1-0.dll\n}\n"),
    ["lua55.dll", "kernel32.dll", "api-ms-win-crt-runtime-l1-1-0.dll"]);
  assert.equal(packageImages.length, 12);
  assert(packageImages.includes("dist/titan/lib/lua/5.5/luv.dll"));
  assert(packageImages.includes("bin/lua55.dll"));
  assert(packageImages.includes("bin/libssl-4-x64.dll"));
  assert(packageImages.includes("bin/libcrypto-4-x64.dll"));
  assert(!packageImages.includes("bin/lua-5.5.1.dll"));
  const openSsl3Dlls = runtimeDllsForOpenSsl(["libssl-3-x64.dll", "libcrypto-3-x64.dll"]);
  assert(packageImagesForRuntimeDlls(openSsl3Dlls).includes("bin/libssl-3-x64.dll"));
  assert.deepEqual(validateImports("titan.dll", pe + "Import {\n Name: libssl-4-x64.dll\n}\nImport {\n Name: libcrypto-4-x64.dll\n}\n"),
    ["libssl-4-x64.dll", "libcrypto-4-x64.dll"]);
  assert.throws(() => validateImports("titan.dll", pe + "Import {\n Name: libssl-3-x64.dll\n}\n"),
    /unreviewed runtime dependency libssl-3-x64.dll/);
  assert.deepEqual(validateImports("titan.dll", pe + "Import {\n Name: libssl-3-x64.dll\n}\n", openSsl3Dlls),
    ["libssl-3-x64.dll"]);
});
test("unreviewed compiler runtimes and wrong architecture fail inspection", () => {
  for (const library of ["lua-5.5.1.dll", "libc++.dll", "libgcc_s_seh-1.dll", "msys-2.0.dll", "libwinpthread-1.dll", "VCRUNTIME140.dll"])
    assert.throws(() => validateImports("server.dll", pe + `Import {\n Name: ${library}\n}\n`), /unreviewed runtime dependency/);
  assert.throws(() => validateImports("server.dll", "Format: COFF-i386\nArch: i386\n Name: KERNEL32.dll\n"), /wrong PE architecture/);
});

test("libuv permits the exact Windows synchronization API set and rejects unreviewed contracts", () => {
  const image = "bin/libuv-1.dll";
  const imports = "Import {\n Name: KERNEL32.dll\n}\n" +
    "Import {\n Name: API-MS-Win-Core-Synch-l1-2-0.dll\n}\n";
  assert.deepEqual(validateImports(image, pe + imports),
    ["kernel32.dll", "api-ms-win-core-synch-l1-2-0.dll"]);
  for (const name of ["api-ms-win-core-synch-l1-2-1.dll", "api-ms-win-core-file-l1-2-0.dll",
    "api-ms-win-core-synch-l1-2-0.dll.extra", "api-ms-win-core-unreviewed-l1-1-0.dll",
    "ext-ms-win-unreviewed-l1-1-0.dll", "unreviewed.dll"]) {
    assert.throws(() => validateImports(image, pe + imports + `Import {\n Name: ${name}\n}\n`),
      /unreviewed runtime dependency/);
  }
});


test("compiler luv uses the same Lua runtime and permitted Windows APIs", () => {
  assert.deepEqual(validateImports("dist/titan/lib/lua/5.5/luv.dll", pe +
    "Import {\n Name: lua55.dll\n}\nImport {\n Name: WS2_32.dll\n}\n" +
    "Import {\n Name: IPHLPAPI.DLL\n}\nImport {\n Name: dbghelp.dll\n}\n"),
  ["lua55.dll", "ws2_32.dll", "iphlpapi.dll", "dbghelp.dll"]);
});

function minimalStoredZip(entries) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, raw] of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
    const sum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDir, eocd]);
}

test("Windows package inspection resolves SDK payload inventory after checking images", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "titan-vsix-payload-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const sdk = path.join(root, "sdk");
  const include = path.join(sdk, "include");
  for (const name of ["titan", "uv"]) await mkdir(path.join(include, name), { recursive: true });
  for (const name of ["lauxlib.h", "llhttp.h", "luaconf.h", "lua.h", "lua.hpp", "lualib.h",
    "minicoro.h", "sqlite3.h", "titan.h", "transfer.h", "uv.h"]) {
    await writeFile(path.join(include, name), `/* ${name} */\n`);
  }
  await mkdir(path.join(sdk, "bin"), { recursive: true });
  await writeFile(path.join(sdk, "bin", "libssl-4-x64.dll"), "");
  await writeFile(path.join(sdk, "bin", "libcrypto-4-x64.dll"), "");
  const vsix = path.join(root, "test.vsix");
  const notices = ["LICENSE", "THIRD_PARTY_NOTICES.md", "LICENSES/go-LICENSE", "LICENSES/lpeg-LICENSE",
    "LICENSES/lpeg-patterns-LICENSE", "LICENSES/lpeglabel-LICENSE", "LICENSES/lua-LICENSE",
    "LICENSES/sqlite3-LICENSE", "LICENSES/ta-regex-LICENSE", "LICENSES/uwasi-LICENSE"];
  const entries = [
    ["extension.vsixmanifest", '<Identity TargetPlatform="win32-x64"/>'],
    ["extension/dist/extension.js", ""],
    ["extension/package.json", "{}"],
    ["extension/readme.md", ""],
    ["extension/LICENSE.txt", ""],
    ["extension/language-configuration.json", "{}"],
    ["extension/syntaxes/titan.tmLanguage.json", "{}"],
    ["extension/dist/notices/README.md", ""],
    ...notices.map((name) => [`extension/dist/notices/titan/${name}`, ""]),
    ...["absent-modules", "analysis-target", "titan.a"].map((name) =>
      [`extension/dist/titan/lib/titan-browser/0.6/${name}`, ""]),
    ...["lauxlib.h", "lobject.h", "lua.h", "luaconf.h", "lualib.h"].map((name) =>
      [`extension/dist/titan/lib/browser/include/${name}`, ""]),
    ...packageImages.map((name) => [`extension/${name}`, ""])
  ];
  await writeFile(vsix, minimalStoredZip(entries));
  const dlltoolRun = (_cmd, args) => ({
    status: 0,
    stdout: `${args[2].endsWith("libssl.dll.a") ? "libssl-4-x64.dll" : "libcrypto-4-x64.dll"}\n`,
    stderr: ""
  });
  await assert.rejects(
    inspectPackage(vsix, sdk, path.join(root, "llvm-readobj.exe"), root, { dlltoolRun }),
    /cannot read Lua source module tree/
  );
});
