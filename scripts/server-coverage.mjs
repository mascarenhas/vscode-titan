import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { serverTestShards } from "./run-server-tests.mjs";

const repository = fileURLToPath(new URL("..", import.meta.url));
const reportFiles = ["coverage.gcov", "coverage.html", "coverage.info", "coverage.xml"];
const formatFiles = { html: "coverage.html", lcov: "coverage.info", cobertura: "coverage.xml" };

async function files(root, relative = "") {
  const result = [];
  for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name === ".coverage") continue;
    const filename = path.join(relative, entry.name);
    assert.ok(!entry.isSymbolicLink(), `coverage source must be a regular file or directory: ${filename}`);
    if (entry.isDirectory()) result.push(...await files(root, filename));
    else if (entry.isFile()) result.push(filename);
  }
  return result.sort();
}

// Match the ordinary native build's folder-main ownership, including flat
// alternatives shadowed by a folder. Classify logical modules, not contributors.
export function discoverProductionModules(sourceFiles) {
  const authored = sourceFiles.filter((name) => name.endsWith(".titan") && !name.split(path.sep).includes(".coverage")).sort();
  const folders = new Map();
  for (const filename of authored) {
    const directory = path.dirname(filename);
    if (path.basename(directory) === path.basename(filename, ".titan")) folders.set(directory, filename);
  }
  const modules = new Map();
  for (const filename of authored) {
    const directory = path.dirname(filename);
    const main = folders.get(directory) ?? filename;
    const stem = main.slice(0, -".titan".length);
    if (!folders.has(directory) && folders.has(stem)) continue;
    const name = (folders.has(directory) ? directory : stem).split(path.sep).join(".");
    const basename = name.split(".").at(-1);
    if (basename === "tests" || basename.startsWith("test_") || basename.endsWith("_test")) continue;
    if (!modules.has(name)) modules.set(name, { name, main, sources: [] });
    modules.get(name).sources.push(filename);
  }
  const result = [...modules.values()].sort((left, right) => left.name.localeCompare(right.name, "en"));
  assert.ok(result.length, "no production Titan source modules discovered");
  return result;
}

// Only the selected SDK may supply compiler inputs or run-time providers.
function cleanEnvironment(environment) {
  const result = { ...environment };
  for (const name of ["LUA_PATH", "LUA_CPATH", "LUA_PATH_5_5", "LUA_CPATH_5_5", "TITAN_PREFIX", "TITAN_PATH",
    "TITAN_PATH_0_6", "TITAN_PATH_0_7", "TITAN_TARGET", "TITAN_TARGET_PACK", "TITAN_FILTER"]) delete result[name];
  return result;
}

// The language server's run-time view of the SDK, as the Makefile's RUNTIME_ENV.
export function runtimeEnvironment(prefix, routerFixture) {
  return {
    TITAN_ROOT: prefix,
    TITAN_PATH_0_7: path.join(prefix, "lib/titan/0.7"),
    TITAN_LS_LUA_PATH: `${prefix}/share/lua/5.5/?.lua;${prefix}/share/lua/5.5/?/init.lua`,
    TITAN_LS_LUA_CPATH: `${prefix}/lib/lua/5.5/?.so`,
    TITAN_ROUTER_WORKER_FIXTURE: routerFixture
  };
}

// Pipe both streams: compiler-IO tests require stream-backed inherited stderr.
// Own one process group and reject cancellation even if its leader exits zero.
export async function execute(command, args, { cwd, env, log, quiet = false, signal, timeout } = {}) {
  const canceled = (origin) => {
    const error = new Error(`${path.basename(command)} ${origin === "timeout" ? "timed out" : `canceled (${origin})`}`);
    error.exitCode = origin === "timeout" ? 124 : origin === "SIGTERM" ? 143 : 130;
    return error;
  };
  if (signal?.aborted) throw canceled("SIGINT");
  const chunks = [];
  const grouped = process.platform !== "win32";
  const child = spawn(command, args, { cwd, env, detached: grouped, stdio: ["ignore", "pipe", "pipe"] });
  const signalOwned = (name) => {
    if (child.pid === undefined) return;
    try {
      if (grouped) process.kill(-child.pid, name);
      else child.kill(name);
    } catch (error) { if (error.code !== "ESRCH") throw error; }
  };
  let interrupted;
  let escalation;
  const stop = (origin) => {
    if (interrupted) return;
    interrupted = origin;
    signalOwned("SIGTERM");
    escalation = setTimeout(() => signalOwned("SIGKILL"), 2_000);
  };
  const onInterrupt = () => stop("SIGINT");
  const onTerminate = () => stop("SIGTERM");
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);
  signal?.addEventListener("abort", onInterrupt, { once: true });
  const deadline = timeout === undefined ? undefined : setTimeout(() => stop("timeout"), timeout * 1_000);
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => {
    chunks.push(chunk);
    if (!quiet) (stream === child.stdout ? process.stdout : process.stderr).write(chunk);
  });
  try {
    const status = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    const output = Buffer.concat(chunks).toString("utf8");
    if (log) await writeFile(log, output);
    if (interrupted) throw canceled(interrupted);
    if (status.code !== 0) {
      const error = new Error(`${path.basename(command)} failed (${status.code ?? status.signal})${log ? `; see ${log}` : ""}${quiet && output.trim() ? `\n${output.trim()}` : ""}`);
      error.exitCode = status.code ?? 1;
      throw error;
    }
    if (grouped && child.pid !== undefined) {
      let descendants = false;
      try { process.kill(-child.pid, 0); descendants = true; }
      catch (error) { if (error.code !== "ESRCH") throw error; }
      assert.ok(!descendants, `${path.basename(command)} exited with surviving subprocesses`);
    }
    return output;
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    signal?.removeEventListener("abort", onInterrupt);
    clearTimeout(escalation);
    clearTimeout(deadline);
    signalOwned("SIGKILL");
  }
}

export function parseArguments(args, environment = process.env) {
  const [action, ...rest] = args;
  assert.ok(["build", "run"].includes(action), "usage: server-coverage.mjs build|run --build-dir DIR [options]");
  const options = { action, prefix: environment.TITAN_PREFIX, formats: [], timeout: 1200, repository };
  const names = new Map((action === "build" ? ["prefix", "build-dir", "native-dir", "report-dir", "format"] :
    ["build-dir", "timeout"]).map((name) => [`--${name}`, name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())]));
  for (let index = 0; index < rest.length; index += 2) {
    const key = names.get(rest[index]);
    const value = rest[index + 1];
    assert.ok(key && value !== undefined && !value.startsWith("--"), `invalid coverage option: ${rest[index]}`);
    if (key === "format") options.formats.push(value);
    else options[key] = value;
  }
  for (const key of action === "build" ? ["prefix", "buildDir", "nativeDir"] : ["buildDir"]) {
    assert.ok(options[key], `--${key.replace(/[A-Z]/g, (letter) => "-" + letter.toLowerCase())} is required`);
    options[key] = path.resolve(options[key]);
  }
  options.reportDir = path.resolve(options.reportDir ?? path.join(options.buildDir, "report"));
  options.formats = [...new Set(options.formats)];
  assert.ok(options.formats.every((format) => Object.hasOwn(formatFiles, format)), "--format must be html, lcov, or cobertura");
  options.timeout = Number(options.timeout);
  assert.ok(Number.isFinite(options.timeout) && options.timeout > 0, "--timeout must be positive seconds");
  return options;
}

// titanc's built-in counters: every discovered production module is an
// explicit root and coverage module, so unimported modules stay in the
// denominator; modules owning test_ functions are excluded by the compiler.
export function coverageArguments(build) {
  const stage = path.join(build.buildDir, "src");
  return ["--tree", stage, "--source-first", "--incremental", "-I", path.join(stage, "server"),
    "--output", path.join(build.buildDir, "out"), "--exe", build.executable,
    "--c-source", path.join(stage, "server/compiler_io_clock.c"),
    "--test", "--no-uv-bootstrap", "--coverage", "--coverage-root", build.buildDir,
    "--coverage-output", build.reportDir,
    ...build.formats.flatMap((format) => ["--coverage-format", format]),
    ...build.modules.flatMap((module) => ["--coverage-module", module.name]),
    "server.tests", ...build.modules.map((module) => module.name)];
}

export async function buildCoverage(options, { run = execute, environment = process.env } = {}) {
  assert.ok(process.platform === "linux" || process.platform === "darwin", "the coverage driver supports Linux and macOS");
  const root = await realpath(options.repository);
  const prefix = await realpath(options.prefix);
  const nativeDir = await realpath(options.nativeDir);
  const sourceFiles = await files(path.join(root, "src"));
  const production = discoverProductionModules(sourceFiles);
  const routerFixture = path.join(nativeDir, "router_worker_fixture");
  const titanc = path.join(prefix, "bin/titanc");
  for (const filename of [path.join(root, "src/server/compiler_io_clock.c"), routerFixture, titanc]) {
    assert.ok((await stat(filename)).isFile(), `missing coverage build input: ${filename}`);
  }
  // A fresh copied tree keeps the .coverage objects and report paths
  // independent of ordinary builds and of later checkout edits.
  await mkdir(path.dirname(options.buildDir), { recursive: true });
  await mkdir(options.buildDir);
  const buildDir = await realpath(options.buildDir);
  const stage = path.join(buildDir, "src");
  await mkdir(path.join(buildDir, "logs"));
  for (const relative of sourceFiles.filter((name) => name.endsWith(".titan") || /\.[ch]$/.test(name))) {
    const destination = path.join(stage, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(path.join(root, "src", relative), destination);
  }
  const build = { root, prefix, buildDir, reportDir: path.resolve(options.reportDir ?? path.join(buildDir, "report")),
    formats: options.formats ?? [], executable: path.join(buildDir, "server/tests"), routerFixture,
    modules: production.map((module) => ({ name: module.name, sources: module.sources.map((source) => path.join(stage, source)) })) };
  await run(titanc, coverageArguments(build), { cwd: buildDir, env: { ...cleanEnvironment(environment), TITAN_ROOT: prefix },
    log: path.join(buildDir, "logs", "build.log") });
  assert.ok((await stat(build.executable)).isFile(), "coverage test executable was not produced");
  await writeFile(path.join(buildDir, "coverage-build.json"), JSON.stringify(build, null, 2) + "\n");
  console.log(`Coverage build includes ${build.modules.length} production modules.`);
  return build;
}

// The gcov-style report names each instrumented source once; every discovered
// production contributor must be measured, even with zero hits.
export function validateReportSources(report, modules) {
  const reported = new Set([...report.matchAll(/^\s*-:\s*0:Source:(.*)$/gm)].map((match) => match[1]));
  const missing = modules.flatMap((module) => module.sources).filter((source) => !reported.has(source));
  assert.deepEqual(missing, [], "coverage report omits production sources");
}

export function validateNativeOwners(output) {
  const observed = [...new Set([...output.matchAll(/^\[ RUN\s+\] (server\.[A-Za-z_][A-Za-z_0-9]*)\./gm)].map((match) => match[1]))].sort();
  assert.deepEqual(observed, [...serverTestShards.flat()].sort(), "coverage native aggregate did not execute every test owner");
}

export async function runCoverage(options, { run = execute, environment = process.env } = {}) {
  const build = JSON.parse(await readFile(path.join(options.buildDir, "coverage-build.json"), "utf8"));
  assert.equal(build.buildDir, await realpath(options.buildDir), "coverage build directory moved; rebuild coverage");
  // Clear only producer-owned report filenames, even for an external report
  // directory. A failed rerun must not leave the preceding successful report.
  await mkdir(build.reportDir, { recursive: true });
  for (const name of reportFiles) await rm(path.join(build.reportDir, name), { force: true });
  const env = { ...cleanEnvironment(environment), ...runtimeEnvironment(build.prefix, build.routerFixture) };
  const output = await run(build.executable, [], { cwd: build.root, env, timeout: options.timeout ?? 1200,
    log: path.join(build.buildDir, "logs", "run.log") });
  validateNativeOwners(output);
  const summary = output.match(/^Titan executable lines: (\d+)\/(\d+) \(([\d.]+)%\)$/m);
  assert.ok(summary && Number(summary[2]) > 0 && Number(summary[1]) <= Number(summary[2]), "coverage executable did not report valid Titan line totals");
  for (const filename of ["coverage.gcov", ...build.formats.map((format) => formatFiles[format])]) {
    assert.ok((await stat(path.join(build.reportDir, filename))).size > 0, `coverage executable did not produce ${filename}`);
  }
  validateReportSources(await readFile(path.join(build.reportDir, "coverage.gcov"), "utf8"), build.modules);
  return { covered: Number(summary[1]), total: Number(summary[2]), reportDir: build.reportDir };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArguments(process.argv.slice(2));
    await ({ build: buildCoverage, run: runCoverage })[options.action](options);
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.exitCode ?? 1;
  }
}
