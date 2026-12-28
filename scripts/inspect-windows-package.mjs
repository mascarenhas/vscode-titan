import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yauzl from "yauzl";
import { browserDirectory, verifyBrowserPack } from "./browser-pack.mjs";
import { resolveWindowsRuntimeDlls, runtimeDlls } from "./build-windows.mjs";
import { titanRockNotices, verifyBundledLuaRocks } from "./bundled-rocks.mjs";
import { sdkPayloadInventory } from "./stage-sdk.mjs";
import { compilerDiscoveryEnvironment } from "./titan-sdk.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const queryWorker = "dist/titan/libexec/titan/0.7/query.exe";
// A Windows program is one EXE; the titan and titan-compiler DLL providers,
// the C query worker and LPegLabel ship in the staged SDK payload.
export function packageImagesForRuntimeDlls(selectedRuntimeDlls = runtimeDlls) {
  return [
    ...selectedRuntimeDlls.map((name) => `bin/${name}`), "bin/titan-language-server.exe",
    "dist/titan/lib/titan/0.7/titan.dll", "dist/titan/lib/titan/0.7/titan-compiler.dll",
    queryWorker, "dist/titan/lib/lua/5.5/titan_dts_lpeglabel.dll"
  ].sort();
}
export const packageImages = packageImagesForRuntimeDlls();
// Windows converts a program's command line to its code page, so a worker can
// read a non-ASCII root or SDK path only from a UTF-8 program.
export function validateCodePage(image, bytes) {
  assert(/<activeCodePage [^>]*>UTF-8<\/activeCodePage>/.test(bytes.toString("latin1")),
    `${image} does not declare the UTF-8 code page`);
}

// libuv 1.53 links Synchronization.lib; Windows resolves WaitOnAddress through
// this documented API-set contract. Keep the core API-set allowance exact.
const systemDlls = new Set(["advapi32.dll", "api-ms-win-core-synch-l1-2-0.dll",
  "bcrypt.dll", "crypt32.dll", "dbghelp.dll", "iphlpapi.dll",
  "kernel32.dll", "kernelbase.dll", "normaliz.dll", "ntdll.dll", "ole32.dll", "psapi.dll", "rpcrt4.dll",
  "secur32.dll", "shell32.dll", "shlwapi.dll", "ucrtbase.dll", "user32.dll", "userenv.dll", "version.dll",
  "winmm.dll", "ws2_32.dll"]);
// The query worker links the host's MSYS2 CLANG64 LLVM/Clang 23 libraries,
// which the extension does not bundle; no other image may import them.
const hostToolchainDll = /^(libclang-cpp[0-9.-]*|libllvm[0-9.-]*|libc\+\+|libunwind|libwinpthread-1)[.]dll$/;
export function validateImports(image, output, allowedRuntimeDlls = runtimeDlls) {
  assert(output.includes("Format: COFF-x86-64") && output.includes("Arch: x86_64"), `wrong PE architecture: ${image}`);
  const imports = [...output.matchAll(/^\s*Name: ([^\r\n]+)$/gm)].map((match) => match[1].toLowerCase());
  assert(imports.length > 0, `no import table observed: ${image}`);
  for (const name of imports) {
    assert(allowedRuntimeDlls.includes(name) || systemDlls.has(name) || /^api-ms-win-crt-[a-z0-9-]+[.]dll$/.test(name) ||
      (image === queryWorker && hostToolchainDll.test(name)),
    `unreviewed runtime dependency ${name} in ${image}`);
  }
  return imports;
}

export function readPackage(filename) {
  return new Promise((resolve, reject) => {
    yauzl.open(filename, { lazyEntries: true }, (error, zip) => {
      if (error) return reject(error);
      const files = new Map(), names = new Set(), modes = new Map();
      const fail = (cause) => { zip.close(); reject(cause); };
      zip.on("error", fail);
      zip.on("end", () => resolve({ files, modes }));
      zip.on("entry", (entry) => {
        try {
          const name = entry.fileName;
          assert(!name.includes("\\") && !name.startsWith("/") && !name.split("/").includes(".."), "unsafe VSIX pathname");
          assert(!names.has(name.toLowerCase()), `duplicate Windows VSIX pathname: ${name}`);
          names.add(name.toLowerCase());
          const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
          assert(mode === 0 || mode === (name.endsWith("/") ? 0o040000 : 0o100000),
            `VSIX entry is not a regular file or directory: ${name}`);
          if (name.endsWith("/")) return zip.readEntry();
          modes.set(name, (entry.externalFileAttributes >>> 16) & 0o777);
          zip.openReadStream(entry, (streamError, stream) => {
            if (streamError) return fail(streamError);
            const chunks = [];
            stream.on("error", fail);
            stream.on("data", (chunk) => chunks.push(chunk));
            stream.on("end", () => { files.set(name, Buffer.concat(chunks)); zip.readEntry(); });
          });
        } catch (cause) { fail(cause); }
      });
      zip.readEntry();
    });
  });
}
async function tree(root, relative = "") {
  const result = [];
  for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) result.push(...await tree(root, name));
    else { assert(entry.isFile(), `unsupported source-tree entry ${name}`); result.push(name); }
  }
  return result.sort();
}

export async function inspectPackage(filename, sdk, readobj, repository, { dlltoolRun } = {}) {
  const { files } = await readPackage(filename);
  const selectedRuntimeDlls = await resolveWindowsRuntimeDlls(sdk, {
    dlltool: path.join(path.dirname(readobj), "llvm-dlltool.exe"),
    ...(dlltoolRun ? { run: dlltoolRun } : {})
  });
  const expectedPackageImages = packageImagesForRuntimeDlls(selectedRuntimeDlls);
  const titanNotices = await titanRockNotices(sdk, { platform: "win32" });
  const required = ["dist/extension.js", "package.json", "readme.md", "LICENSE.txt", "language-configuration.json",
    "syntaxes/titan.tmLanguage.json", "dist/notices/README.md",
    ...titanNotices.files.map(({ member }) => `dist/notices/titan/${member}`),
    ...["target.tpk", "build-profile", "titan.a"].map((name) => `dist/titan/${browserDirectory}/${name}`),
    ...expectedPackageImages];
  for (const name of required) assert(files.has(`extension/${name}`), `missing VSIX file ${name}`);
  const manifest = files.get("extension.vsixmanifest")?.toString("utf8") ?? "";
  assert(manifest.includes('TargetPlatform="win32-x64"'), "VSIX lacks Windows x64 target");
  for (const name of files.keys()) {
    assert(!/^extension\/(?:\.agents|\.build|\.git|\.titan(?:-(?:validation|production))?|\.wasi-sdk|\.binaryen|node_modules|plugins|scripts|src|test)\//.test(name), `development payload ${name}`);
    assert(!/(?:^|\/)\.titan-ls(?:\/|$)|[.](?:map|so)(?:[.]|$)/.test(name) &&
      (!/[.]a(?:[.]|$)/.test(name) || name === `extension/dist/titan/${browserDirectory}/titan.a`),
      `unexpected cache/native payload ${name}`);
  }
  const actualImages = [...files.keys()].filter((name) => /[.](dll|exe)$/i.test(name)).map((name) => name.replace(/^extension\//, "")).sort();
  assert.deepEqual(actualImages, expectedPackageImages, "VSIX executable/DLL inventory differs");
  const payload = await sdkPayloadInventory(sdk, { platform: "win32" });
  const payloadPrefix = "extension/dist/titan/";
  assert.deepEqual([...files.keys()].filter((name) => name.startsWith(payloadPrefix))
    .map((name) => name.slice(payloadPrefix.length)).sort(), payload.map((entry) => entry.path).sort(),
  "VSIX SDK payload differs from the selected SDK");
  for (const entry of payload) assert.equal(hash(files.get(payloadPrefix + entry.path)), entry.sha256,
    `VSIX SDK payload bytes differ: ${entry.path}`);
  for (const { member, filename: source } of titanNotices.files) {
    assert.equal(hash(files.get(`extension/dist/notices/titan/${member}`)), hash(await readFile(source)),
      `VSIX Titan notice differs from the installed titan rock: ${member}`);
  }
  for (const name of await tree(path.join(repository, "dist/notices"))) {
    assert.equal(hash(files.get(`extension/dist/notices/${name}`)), hash(await readFile(path.join(repository, "dist/notices", name))), `VSIX notice differs: ${name}`);
  }
  for (const component of await verifyBundledLuaRocks(sdk, { platform: "win32" })) {
    const notice = files.get(`extension/dist/notices/${component.notice}`);
    assert(notice, `VSIX lacks LuaRocks dependency notice: ${component.notice}`);
    assert.equal(notice.toString("utf8"), component.license,
      `VSIX LuaRocks dependency notice differs: ${component.notice}`);
  }
  const scratch = await mkdtemp(path.join(tmpdir(), "titan-vsix-pe-"));
  try {
    const report = [];
    validateCodePage("bin/titan-language-server.exe", files.get("extension/bin/titan-language-server.exe"));
    for (const name of expectedPackageImages) {
      const bytes = files.get(`extension/${name}`), input = path.join(scratch, name);
      assert.equal(hash(bytes), hash(await readFile(path.join(repository, name))), `VSIX image differs from staged bytes: ${name}`);
      await mkdir(path.dirname(input), { recursive: true });
      await writeFile(input, bytes);
      const result = spawnSync(readobj, ["--coff-imports", input], { encoding: "utf8", shell: false, windowsHide: true });
      if (result.error) throw result.error;
      assert.equal(result.status, 0, `PE inspection failed: ${result.stderr}`);
      report.push({ path: name, sha256: hash(bytes), imports: validateImports(name, result.stdout, selectedRuntimeDlls) });
    }
    for (const { path: relative } of payload) {
      const destination = path.join(scratch, "dist/titan", relative);
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, files.get(payloadPrefix + relative));
    }
    // Run the extracted payload exactly as the extension launches it.
    const root = path.join(scratch, "dist/titan");
    await verifyBrowserPack(sdk, root);
    const share = path.join(root, "share/lua/5.5");
    const smoke = spawnSync(process.execPath, [
      path.join(repository, "scripts/test-multi-root.mjs"),
      path.join(scratch, "bin/titan-language-server.exe"), "browser-packaged"
    ], {
      cwd: scratch,
      env: {
        ...compilerDiscoveryEnvironment(),
        TITAN_ROOT: root,
        TITAN_PATH_0_7: path.join(root, "lib/titan/0.7"),
        TITAN_TEST_HOST_SDK: sdk,
        TITAN_CLANG: path.join(path.dirname(readobj), "clang.exe"),
        TITAN_LS_LUA_PATH: `${share}/?.lua;${share}/?/init.lua`,
        TITAN_LS_LUA_CPATH: `${path.join(root, "lib/lua/5.5")}/?.dll`
      },
      encoding: "utf8", shell: false, windowsHide: true
    });
    if (smoke.error) throw smoke.error;
    assert.equal(smoke.status, 0, `extracted Windows browser smoke failed: ${smoke.stderr}`);
    return {
      target: "win32-x64", vsixSha256: hash(await readFile(filename)), files: files.size, images: report,
      browserAnalysis: smoke.stdout.trim()
    };
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [filename, sdk, readobj] = process.argv.slice(2);
    assert(filename && sdk && readobj, "usage: inspect-windows-package.mjs VSIX SDK LLVM_READOBJ");
    console.log(JSON.stringify(await inspectPackage(filename, sdk, readobj, fileURLToPath(new URL("..", import.meta.url))), null, 2));
  } catch (error) { console.error(error.stack ?? error); process.exitCode = 1; }
}
