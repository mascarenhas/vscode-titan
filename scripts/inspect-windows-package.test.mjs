import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspectPackage, validateCodePage, validateImports, packageImages, packageImagesForRuntimeDlls } from "./inspect-windows-package.mjs";
import { runtimeDllsForOpenSsl } from "./build-windows.mjs";

const pe = "Format: COFF-x86-64\nArch: x86_64\n";
test("delivered images use the controlled Lua/native DLLs and Windows APIs", () => {
  assert.deepEqual(validateImports("server.dll", pe + "Import {\n Name: lua55.dll\n}\nImport {\n Name: KERNEL32.dll\n}\nImport {\n Name: api-ms-win-crt-runtime-l1-1-0.dll\n}\n"),
    ["lua55.dll", "kernel32.dll", "api-ms-win-crt-runtime-l1-1-0.dll"]);
  assert.equal(packageImages.length, 11);
  for (const image of ["bin/titan-language-server.exe", "dist/titan/lib/titan/0.7/titan.dll",
    "dist/titan/lib/titan/0.7/titan-compiler.dll", "dist/titan/libexec/titan/0.7/query.exe",
    "dist/titan/lib/lua/5.5/titan_dts_lpeglabel.dll"]) assert(packageImages.includes(image), image);
  // A Windows program is one EXE: no per-application DLL, no luv or lfs.
  assert(!packageImages.some((image) => /titan_language_server[.]dll|luv[.]dll|lfs[.]dll|0[.]6/.test(image)));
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

test("the packaged server must declare the UTF-8 code page", async () => {
  const manifest = await readFile(new URL("../src/server/titan-language-server.manifest", import.meta.url));
  validateCodePage("server.exe", Buffer.concat([Buffer.from("MZ\0\xff", "latin1"), manifest]));
  assert.throws(() => validateCodePage("server.exe", Buffer.from("MZ\0<activeCodePage/>")), /UTF-8 code page/);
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


test("only the query worker may import the host's LLVM/Clang libraries", () => {
  const host = "Import {\n Name: libclang-cpp.dll\n}\nImport {\n Name: libLLVM-23.dll\n}\nImport {\n Name: libc++.dll\n}\n";
  assert.deepEqual(validateImports("dist/titan/libexec/titan/0.7/query.exe", pe + host + "Import {\n Name: KERNEL32.dll\n}\n"),
    ["libclang-cpp.dll", "libllvm-23.dll", "libc++.dll", "kernel32.dll"]);
  for (const image of ["dist/titan/lib/titan/0.7/titan-compiler.dll", "bin/titan-language-server.exe"]) {
    assert.throws(() => validateImports(image, pe + host), /unreviewed runtime dependency libclang-cpp[.]dll/);
  }
  assert.deepEqual(validateImports("dist/titan/lib/lua/5.5/titan_dts_lpeglabel.dll", pe + "Import {\n Name: lua55.dll\n}\n"),
    ["lua55.dll"]);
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

test("Windows package inspection requires the installed titan rock's notices", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "titan-vsix-payload-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const sdk = path.join(root, "sdk");
  await mkdir(path.join(sdk, "bin"), { recursive: true });
  await writeFile(path.join(sdk, "bin", "libssl-4-x64.dll"), "");
  await writeFile(path.join(sdk, "bin", "libcrypto-4-x64.dll"), "");
  const vsix = path.join(root, "test.vsix");
  await writeFile(vsix, minimalStoredZip([
    ["extension.vsixmanifest", '<Identity TargetPlatform="win32-x64"/>'],
    ...packageImages.map((name) => [`extension/${name}`, ""])
  ]));
  const dlltoolRun = (_cmd, args) => {
    const family = path.basename(args[2], ".dll.a");
    assert.equal(args[2], path.join(sdk, "lib", "titan", "0.7", "lib", `${family}.dll.a`));
    return { status: 0, stdout: `${family}-4-x64.dll\n`, stderr: "" };
  };
  await assert.rejects(
    inspectPackage(vsix, sdk, path.join(root, "llvm-readobj.exe"), root, { dlltoolRun }),
    /cannot find the installed titan rock/
  );
  await assert.rejects(inspectPackage(path.join(root, "missing.vsix"), sdk, "unused", root), { code: "ENOENT" });
});
