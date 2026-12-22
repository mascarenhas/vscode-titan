import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { serverTestShards } from "./run-server-tests.mjs";
import { buildCoverage, coverageArguments, discoverProductionModules, execute, parseArguments, runCoverage, runtimeEnvironment,
  validateNativeOwners, validateReportSources } from "./server-coverage.mjs";

const repository = fileURLToPath(new URL("..", import.meta.url));
const ownersOutput = () => serverTestShards.flat().map((name) => `[ RUN      ] ${name}.test_case`).join("\n");
const unixCoverageOnly = process.platform === "win32" ? "the coverage driver supports Linux and macOS" : false;

async function fixture(context) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "vscode-titan-coverage-test-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const options = { repository: path.join(root, "repository"), prefix: path.join(root, "sdk"),
    nativeDir: path.join(root, "native"), buildDir: path.join(root, "build"), reportDir: path.join(root, "report"),
    formats: [], timeout: 30 };
  const put = async (filename, contents = "fixture\n") => {
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, contents);
  };
  for (const name of ["server/used.titan", "server/unimported.titan", "titan_language_server.titan", "server/tests.titan",
    "server/used_test.titan", "server/test_paths.titan", "server/folder/folder.titan", "server/folder/part.titan",
    "server/clock.h", "server/clock.c", "server/clock.o", "server/.coverage/stale.titan"]) {
    await put(path.join(options.repository, "src", name));
  }
  await put(path.join(options.repository, "src/server/compiler_io_clock.c"));
  await put(path.join(options.nativeDir, "router_worker_fixture"));
  await put(path.join(options.prefix, "bin/titanc"));
  const calls = [];
  let reported;
  const run = async (command, args, execution) => {
    calls.push({ command, args, execution });
    if (path.basename(command) === "titanc") {
      await put(args[args.indexOf("--exe") + 1]);
      return "compiled\n";
    }
    if (command === path.join(options.buildDir, "server/tests")) {
      const build = JSON.parse(await readFile(path.join(options.buildDir, "coverage-build.json"), "utf8"));
      reported ??= build.modules.flatMap((module) => module.sources);
      await put(path.join(options.reportDir, "coverage.gcov"),
        reported.map((source) => `        -:    0:Source:${source}\n        1:    1:x\n`).join(""));
      for (const [format, filename] of Object.entries({ html: "coverage.html", lcov: "coverage.info", cobertura: "coverage.xml" })) {
        if (options.formats.includes(format)) await put(path.join(options.reportDir, filename));
      }
      return ownersOutput() + "\nTitan executable lines: 12/20 (60.0%)\nCoverage report: " + path.join(options.reportDir, "coverage.gcov") + "\n";
    }
    assert.fail(`unexpected command: ${command} ${args.join(" ")}`);
  };
  const environment = { LUA_PATH: "ambient-path", TITAN_PATH: "ambient-provider", TITAN_PATH_0_7: "ambient-provider",
    TITAN_PREFIX: "ambient-sdk-prefix", TITAN_ROOT: "ambient-sdk", TITAN_TARGET: "browser",
    TITAN_FILTER: "drop-most-tests", KEEP: "inherited" };
  return { root, options, calls, run, environment, put, report: (sources) => { reported = sources; } };
}

async function sourceFiles(directory, relative = "") {
  const result = [];
  for (const entry of await readdir(path.join(directory, relative), { withFileTypes: true })) {
    const filename = path.join(relative, entry.name);
    if (entry.isDirectory()) result.push(...await sourceFiles(directory, filename));
    else result.push(filename);
  }
  return result;
}

// The coverage discovery input and output are relative native paths.
const nativePaths = (files) => files.map((file) => path.normalize(file));

test("authored production discovery includes current entry, unused modules, and new modules automatically", async () => {
  const authored = await sourceFiles(path.join(repository, "src"));
  const names = discoverProductionModules(authored).map((module) => module.name);
  assert.ok(names.includes("titan_language_server"));
  assert.ok(names.includes("server.response_queue"));
  assert.ok(!names.some((name) => name.endsWith("_test") || name === "server.tests" || name.startsWith("server.test_")));
  assert.ok(discoverProductionModules([...authored, path.join("server", "future_unused.titan")])
    .some((module) => module.name === "server.future_unused"));
});

test("discovery reserves exact test naming and ignores only generated .coverage trees", () => {
  const modules = discoverProductionModules(nativePaths(["tests.titan", "test_helper.titan", "thing_test.titan", "testable.titan", "contest.titan",
    "server/test.titan", "server/tests_more.titan", "server/.coverage/generated.titan", "server/.scratch/authored.titan"]));
  assert.deepEqual(modules.map((module) => module.name), ["contest", "server..scratch.authored", "server.test", "server.tests_more", "testable"]);
  assert.throws(() => discoverProductionModules(["tests.titan", "test_helper.titan"]), /no production/);
});

test("folder mains own all immediate contributors and shadow flat alternatives", () => {
  const modules = discoverProductionModules(nativePaths(["server/parser.titan", "server/parser/parser.titan", "server/parser/tokens.titan",
    "server/parser/contributor_test.titan", "server/parser/deep/node.titan", "server/test_support/test_support.titan",
    "server/test_support/helpers.titan", "entry.titan"]));
  assert.deepEqual(modules, [
    { name: "entry", main: "entry.titan", sources: ["entry.titan"] },
    { name: "server.parser", main: path.normalize("server/parser/parser.titan"),
      sources: nativePaths(["server/parser/contributor_test.titan", "server/parser/parser.titan", "server/parser/tokens.titan"]) },
    { name: "server.parser.deep.node", main: path.normalize("server/parser/deep/node.titan"),
      sources: nativePaths(["server/parser/deep/node.titan"]) }
  ]);
});

test("build options select the SDK, directories and optional formats; run needs only build and timeout", () => {
  const root = path.resolve(os.tmpdir());
  const prefix = path.join(root, "sdk");
  const build = path.join(root, "build");
  const native = path.join(root, "native");
  const parsed = parseArguments(["build", "--build-dir", build, "--native-dir", native, "--format", "html", "--format", "lcov", "--format", "html"],
    { TITAN_PREFIX: prefix });
  assert.equal(parsed.prefix, prefix);
  assert.equal(parsed.reportDir, path.join(build, "report"));
  assert.deepEqual(parsed.formats, ["html", "lcov"]);
  const run = parseArguments(["run", "--build-dir", "/tmp/build", "--timeout", "45"], {});
  assert.equal(run.timeout, 45);
  assert.throws(() => parseArguments(["report"]), /build\|run/);
  assert.throws(() => parseArguments(["build", "--prefix", "/tmp/sdk", "--build-dir", "/tmp/build"]), /native-dir is required/);
  assert.throws(() => parseArguments(["build", "--prefix", "/tmp/sdk", "--build-dir", "/tmp/build", "--native-dir", "/tmp/native", "--format", "json"]), /format must be/);
  for (const retired of ["--cc", "--gcov", "--gcovr", "--cflag", "--ldflag"]) {
    assert.throws(() => parseArguments(["build", "--prefix", "/tmp/sdk", "--build-dir", "/tmp/build", "--native-dir", "/tmp/native", retired, "x"]),
      /invalid coverage option/);
  }
  assert.throws(() => parseArguments(["run", "--build-dir", "/tmp/build", "--timeout", "0"]), /positive seconds/);
  assert.throws(() => parseArguments(["run", "--build-dir", "/tmp/build", "--scope", "all"]), /invalid coverage option/);
});

test("one built-in coverage build roots every production module from a source snapshot", { skip: unixCoverageOnly }, async (context) => {
  const { options, calls, run, environment } = await fixture(context);
  const build = await buildCoverage(options, { run, environment });
  const compilations = calls.filter((call) => path.basename(call.command) === "titanc");
  assert.equal(compilations.length, 1);
  const { args, execution } = compilations[0];
  const stage = path.join(options.buildDir, "src");
  const selected = ["server.folder", "server.unimported", "server.used", "titan_language_server"];
  assert.deepEqual(args, ["--tree", stage, "--source-first", "--incremental", "-I", path.join(stage, "server"),
    "--output", path.join(options.buildDir, "out"), "--exe", path.join(options.buildDir, "server/tests"),
    "--c-source", path.join(stage, "server/compiler_io_clock.c"),
    "--test", "--no-uv-bootstrap", "--coverage", "--coverage-root", options.buildDir, "--coverage-output", options.reportDir,
    ...selected.flatMap((name) => ["--coverage-module", name]), "server.tests", ...selected]);
  assert.deepEqual(coverageArguments(build), args);
  assert.equal(execution.cwd, options.buildDir);
  assert.equal(execution.env.TITAN_ROOT, options.prefix);
  for (const name of ["LUA_PATH", "TITAN_PATH", "TITAN_PATH_0_7", "TITAN_PREFIX", "TITAN_TARGET", "TITAN_FILTER"]) {
    assert.equal(execution.env[name], undefined, name);
  }
  assert.equal(execution.env.KEEP, "inherited");
  assert.equal(environment.TITAN_ROOT, "ambient-sdk");
  assert.deepEqual(build.modules.find((module) => module.name === "server.folder").sources,
    [path.join(stage, "server/folder/folder.titan"), path.join(stage, "server/folder/part.titan")]);
  assert.equal(await readFile(path.join(stage, "server/clock.c"), "utf8"), "fixture\n");
  await assert.rejects(stat(path.join(stage, "server/clock.o")), { code: "ENOENT" });
  await assert.rejects(stat(path.join(stage, "server/.coverage/stale.titan")), { code: "ENOENT" });
  await assert.rejects(buildCoverage(options, { run, environment }), { code: "EEXIST" });
});

test("optional richer formats are passed to the compiler only when requested", { skip: unixCoverageOnly }, async (context) => {
  const { options, calls, run, environment } = await fixture(context);
  options.formats = ["html", "lcov", "cobertura"];
  await buildCoverage(options, { run, environment });
  const { args } = calls.find((call) => path.basename(call.command) === "titanc");
  assert.deepEqual(args.flatMap((arg, index) => arg === "--coverage-format" ? [args[index + 1]] : []), options.formats);
  await runCoverage(options, { run, environment });
});

test("direct execution uses the selected SDK's run-time paths and reports producer totals", { skip: unixCoverageOnly }, async (context) => {
  const { options, calls, run, environment } = await fixture(context);
  await buildCoverage(options, { run, environment });
  assert.deepEqual(await runCoverage(options, { run, environment }), { covered: 12, total: 20, reportDir: options.reportDir });
  const invocation = calls.find((call) => call.command.endsWith("/server/tests"));
  assert.deepEqual(invocation.args, []);
  assert.equal(invocation.execution.timeout, 30);
  assert.equal(invocation.execution.cwd, options.repository);
  const prefix = options.prefix;
  assert.deepEqual(Object.fromEntries(Object.keys(runtimeEnvironment(prefix, "")).map((name) => [name, invocation.execution.env[name]])), {
    TITAN_ROOT: prefix, TITAN_PATH_0_7: path.join(prefix, "lib/titan/0.7"),
    TITAN_LS_LUA_PATH: `${prefix}/share/lua/5.5/?.lua;${prefix}/share/lua/5.5/?/init.lua`,
    TITAN_LS_LUA_CPATH: `${prefix}/lib/lua/5.5/?.so`,
    TITAN_ROUTER_WORKER_FIXTURE: path.join(options.nativeDir, "router_worker_fixture")
  });
  for (const name of ["TITAN_FILTER", "TITAN_PREFIX", "TITAN_PATH", "TITAN_TARGET", "LUA_PATH"]) {
    assert.equal(invocation.execution.env[name], undefined, name);
  }
  await runCoverage(options, { run, environment }); // the executable resets its own counters on each run
});

test("the report must measure every discovered production source", { skip: unixCoverageOnly }, async (context) => {
  const { options, run, environment, report } = await fixture(context);
  const build = await buildCoverage(options, { run, environment });
  const sources = build.modules.flatMap((module) => module.sources);
  report(sources.filter((source) => !source.endsWith("part.titan")));
  await assert.rejects(runCoverage(options, { run, environment }), /coverage report omits production sources/);
  assert.throws(() => validateReportSources("", build.modules), /omits production sources/);
  validateReportSources(sources.map((source) => `        -:    0:Source:${source}\n`).join(""), build.modules);
});

test("failed rerun removes old owned reports, retains unrelated files, and preserves the test failure", { skip: unixCoverageOnly }, async (context) => {
  const { options, run, environment, put } = await fixture(context);
  await buildCoverage(options, { run, environment });
  await runCoverage(options, { run, environment });
  await put(path.join(options.reportDir, "coverage.html"), "stale richer report");
  await put(path.join(options.reportDir, "unrelated.txt"), "keep");
  const failure = Object.assign(new Error("native tests failed"), { exitCode: 9 });
  await assert.rejects(runCoverage(options, { environment, run: (command, args, execution) => {
    if (command.endsWith("/server/tests")) throw failure;
    return run(command, args, execution);
  } }), (error) => error === failure);
  await assert.rejects(stat(path.join(options.reportDir, "coverage.gcov")), { code: "ENOENT" });
  await assert.rejects(stat(path.join(options.reportDir, "coverage.html")), { code: "ENOENT" });
  assert.equal(await readFile(path.join(options.reportDir, "unrelated.txt"), "utf8"), "keep");
});

test("incomplete test-owner execution, missing totals, and absent report reject successful child status", { skip: unixCoverageOnly }, async (context) => {
  const { options, run, environment } = await fixture(context);
  await buildCoverage(options, { run, environment });
  await assert.rejects(runCoverage(options, { environment, run: async (command, args, execution) => {
    const output = await run(command, args, execution);
    return command.endsWith("/server/tests") ? output.replace(/^\[ RUN[^\n]+\n/, "") : output;
  } }), /every test owner/);
  await assert.rejects(runCoverage(options, { environment, run: async (command, args, execution) => {
    const output = await run(command, args, execution);
    return command.endsWith("/server/tests") ? ownersOutput() : output;
  } }), /valid Titan line totals/);
  await assert.rejects(runCoverage(options, { environment, run: async (command, args, execution) => {
    const output = await run(command, args, execution);
    if (command.endsWith("/server/tests")) await rm(path.join(options.reportDir, "coverage.gcov"));
    return output;
  } }), { code: "ENOENT" });
});

test("native owner audit requires the unfiltered aggregate", () => {
  validateNativeOwners(ownersOutput());
  assert.throws(() => validateNativeOwners("[ RUN      ] server.source_text_test.test_case"), /every test owner/);
});

async function waitForFile(filename) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const contents = await readFile(filename, "utf8").catch((error) => { if (error.code !== "ENOENT") throw error; });
    if (contents) return contents;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`subprocess never became ready: ${filename}`);
}

async function processFixture(context) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vscode-titan-coverage-process-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return { root, env };
}

function retire(context, pid) {
  context.after(() => {
    try { process.kill(-pid, "SIGKILL"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
  });
}

async function assertRetired(pid) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const status = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
    if (!status || status.startsWith("Z")) return; // adopted zombies cannot write counters
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`owned subprocess survived cleanup: ${pid}`);
}

test("real subprocess failure preserves exit status and pipe-backed diagnostic output", async (context) => {
  const { root, env } = await processFixture(context);
  const log = path.join(root, "failed.log");
  await assert.rejects(execute(process.execPath, ["-e", "console.log('child output'); console.error('child error'); process.exitCode = 17"],
    { cwd: root, env, quiet: true, log }), (error) => error.exitCode === 17 && /child error/.test(error.message));
  assert.match(await readFile(log, "utf8"), /child output[\s\S]*child error/);
});

test("cancellation rejects a zero-exit leader and retires its signal-ignoring descendant", {
  skip: process.platform === "win32" ? "POSIX process groups" : false, timeout: 10_000
}, async (context) => {
  const { root, env } = await processFixture(context);
  const ready = path.join(root, "ready.json");
  const descendantReady = path.join(root, "descendant.ready");
  const controller = new AbortController();
  const running = execute(process.execPath, ["-e", `
    const {spawn}=require('node:child_process'), fs=require('node:fs');
    process.on('SIGTERM',()=>process.exit(0));
    const child=spawn(process.execPath,['-e',${JSON.stringify(`process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(${JSON.stringify(descendantReady)},'ready');setInterval(()=>{},1000);`)}],{stdio:'ignore'});
    const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(descendantReady)})){fs.writeFileSync(${JSON.stringify(ready)},JSON.stringify({leader:process.pid,child:child.pid}));clearInterval(timer);}},10);
  `], { cwd: root, env, signal: controller.signal, quiet: true });
  const outcome = running.catch((error) => error);
  const pids = JSON.parse(await waitForFile(ready));
  retire(context, pids.leader);
  controller.abort();
  const error = await outcome;
  assert.equal(error.exitCode, 130);
  assert.match(error.message, /canceled/);
  assert.throws(() => process.kill(pids.leader, 0), { code: "ESRCH" });
  await assertRetired(pids.child);
});

test("direct-run timeout escalates against a command ignoring SIGTERM", {
  skip: process.platform === "win32" ? "POSIX signals" : false, timeout: 8_000
}, async (context) => {
  const { root, env } = await processFixture(context);
  const ready = path.join(root, "ready");
  const running = execute(process.execPath, ["-e", `process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(${JSON.stringify(ready)},String(process.pid));setInterval(()=>{},1000);`],
    { cwd: root, env, quiet: true, timeout: 1 });
  const outcome = running.catch((error) => error);
  const pid = Number(await waitForFile(ready));
  retire(context, pid);
  const error = await outcome;
  assert.equal(error.exitCode, 124);
  assert.match(error.message, /timed out/);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("a zero-exit leader with a live same-group descendant fails and retires the descendant", {
  skip: process.platform === "win32" ? "POSIX process groups" : false, timeout: 8_000
}, async (context) => {
  const { root, env } = await processFixture(context);
  const ready = path.join(root, "ready");
  const running = execute(process.execPath, ["-e", `
    const {spawn}=require('node:child_process'),fs=require('node:fs');
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    fs.writeFileSync(${JSON.stringify(ready)},JSON.stringify({leader:process.pid,child:child.pid}));
    child.unref();
  `], { cwd: root, env, quiet: true });
  const outcome = running.catch((error) => error);
  const pids = JSON.parse(await waitForFile(ready));
  retire(context, pids.leader);
  assert.match((await outcome).message, /surviving subprocesses/);
  await assertRetired(pids.child);
});
