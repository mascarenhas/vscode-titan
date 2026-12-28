import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { titanRockNotices, verifyBundledLuaRocks } from "./bundled-rocks.mjs";
import { resolveTitanSdk } from "./titan-sdk.mjs";

const repositoryRoot = process.cwd();
const outputRoot = path.join(repositoryRoot, "dist", "notices");

const runtimePackages = [
  "semver",
  "vscode-jsonrpc",
  "vscode-languageclient",
  "vscode-languageserver-protocol",
  "vscode-languageserver-textdocument",
  "vscode-languageserver-types"
];

const licenseNames = [
  "LICENSE",
  "LICENSE.md",
  "LICENSE.txt",
  "License.txt",
  "NOTICE",
  "NOTICE.md",
  "NOTICE.txt",
  "thirdpartynotices.txt"
];

async function copyRequired(source, destination, description) {
  try {
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(source, destination);
  } catch (cause) {
    throw new Error(`cannot stage ${description} from ${source}: ${cause.message}`);
  }
}

// Titan's license covers its runtime, compiler and TypeScript-bindings Lua
// modules; its LICENSES cover the native components linked into titan.so,
// titan-compiler.so and the target packs (Lua, libuv, llhttp, SQLite, OpenSSL,
// LPegLabel and the rest listed in THIRD_PARTY_NOTICES.md).
export async function stageTitanNotices({ sdk, destination = outputRoot, platform = process.platform,
  manifestReader } = {}) {
  sdk ??= resolveTitanSdk();
  const notices = await titanRockNotices(sdk, { platform, manifestReader });
  for (const { member, filename } of notices.files) {
    await copyRequired(filename, path.join(destination, "titan", ...member.split("/")), `Titan notice ${member}`);
  }
  return notices.version;
}

export async function stageLuaNotices({ sdk, destination = outputRoot,
  platform = process.platform, manifestReader } = {}) {
  sdk ??= resolveTitanSdk();
  const versions = [];
  for (const component of await verifyBundledLuaRocks(sdk, { platform, manifestReader })) {
    const notice = path.join(destination, component.notice);
    await mkdir(path.dirname(notice), { recursive: true });
    await writeFile(notice, component.license, "utf8");
    versions.push({ name: component.name, version: component.version, notice: component.notice });
  }
  return versions;
}

async function stageJavaScriptNotices() {
  const bundledPackages = JSON.parse(
    await readFile(path.join(repositoryRoot, "dist", "bundled-packages.json"), "utf8")
  );
  if (JSON.stringify(bundledPackages) !== JSON.stringify(runtimePackages)) {
    throw new Error(
      "bundled JavaScript packages changed without a matching notice inventory: " +
      JSON.stringify(bundledPackages)
    );
  }
  const versions = [];
  for (const packageName of runtimePackages) {
    const packageRoot = path.join(repositoryRoot, "node_modules", packageName);
    const manifest = JSON.parse(
      await readFile(path.join(packageRoot, "package.json"), "utf8")
    );
    const destination = path.join(outputRoot, "javascript", packageName);
    await mkdir(destination, { recursive: true });
    const sourceNames = new Set(await readdir(packageRoot));
    let copied = 0;
    for (const filename of licenseNames) {
      // Preserve the real basename on case-insensitive filesystems as well.
      if (!sourceNames.has(filename)) continue;
      try {
        await copyFile(
          path.join(packageRoot, filename),
          path.join(destination, filename)
        );
        copied += 1;
      } catch (cause) {
        if (cause.code !== "ENOENT") throw cause;
      }
    }
    if (copied === 0) {
      throw new Error(`no license or notice found for bundled package ${packageName}`);
    }
    versions.push(`${packageName} ${manifest.version}`);
  }
  return versions;
}

export async function stageNotices() {
  const sdk = resolveTitanSdk();
  await rm(outputRoot, { recursive: true, force: true });
  await mkdir(path.join(outputRoot, "javascript"), { recursive: true });
  const titanVersion = await stageTitanNotices({ sdk });
  const luaVersions = await stageLuaNotices({ sdk });
  const javaScriptVersions = await stageJavaScriptNotices();
  await writeFile(
    path.join(outputRoot, "README.md"),
    [
      "# Bundled component notices",
      "",
      `This VSIX contains the native Titan language-server executable${
        process.platform === "win32" ? " with its controlled Lua and native runtime DLLs" : ""},`,
      `the Titan ${titanVersion} runtime and compiler providers, target packs, C query worker and`,
      "TypeScript-bindings Lua modules under `dist/titan`, and a bundled JavaScript language",
      "client. Their license and notice files are preserved below. The extension's own",
      "license is at the VSIX root.",
      "",
      "Titan's license and its native third-party notices and license texts are under",
      "`titan/`. The browser target pack under `dist/titan/lib/titan-browser` uses these",
      "same notices; it supplies type metadata and headers, not a wasi-sdk toolchain.",
      "The C query worker links the host's LLVM/Clang libraries, which are not bundled.",
      "",
      ...(luaVersions.length > 0 ? [
        "## Bundled Lua components",
        "",
        ...luaVersions.map(
          (entry) => `- ${entry.name} ${entry.version} — \`${entry.notice.split(path.sep).join("/")}\``
        ),
        ""
      ] : []),
      "## Bundled JavaScript packages",
      "",
      ...javaScriptVersions.map((entry) => `- ${entry}`),
      ""
    ].join("\n"),
    "utf8"
  );

  console.log(`staged bundled-component notices in ${path.relative(repositoryRoot, outputRoot)}`);

}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await stageNotices();
}
