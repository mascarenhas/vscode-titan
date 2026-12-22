#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import {
  access, copyFile, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile
} from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { finished } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { aggregateColdProfile } from "./benchmark-server.mjs";
import { FrameReader, exitOf, frame, withTimeout } from "./test-server-protocol.mjs";
import { compilerDiscoveryEnvironment, resolveTitanSdk } from "./titan-sdk.mjs";

const REPOSITORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PREFIX = "titan-language-server ";
const CACHE_FILES = ["index.sqlite3", "index.sqlite3-wal", "index.sqlite3-shm", "index.sqlite3-journal"];
const round = (number) => Math.round(number * 1000) / 1000;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function usage() {
  return `Usage: node scripts/benchmark-workspace-cache.mjs [options]
  --server PATH       Native executable (default: bin/titan-language-server)
  --root PATH         Idle workspace to measure (default: this repository)
  --file PATH         Query and comment-edit target, relative to root
  --module NAME       Expected module for the source edit (default: server.project_loader)
  --header PATH       Repository header to comment-edit before a third process
  --marker TEXT       Unique source text containing --symbol
  --symbol TEXT       Symbol inside the marker
  --output PATH       New evidence directory (required)
  --timeout-ms N      Deadline per startup/edit (default: 1800000)
  --queries N         Samples per feature and phase (default: 5)
  --startup-only      Measure cold and unchanged restart without comment edits
  --keep-database     Retain the measured database in the evidence directory
  --help              Show this help

Runs cold startup, unchanged restart, one saved source comment edit, and
startup after a header comment edit with a changed mtime. With --startup-only,
run just the cold and unchanged restart processes. Measures SQL readiness and
ready-state query latency.
Temporarily moves aside an existing .titan-ls and restores it afterward.
Restores the target's original bytes and nanosecond atime/mtime in finally with
GNU touch, and inspects the closed database read-only with node:sqlite.
C-header query answers are memoized only inside each server process.
Do not run concurrently with another server or source edits in that workspace.
Trace logging is always enabled; OS page caches are not flushed.`;
}

function parseArguments(arguments_) {
  const options = {
    server: path.join(REPOSITORY, "bin/titan-language-server"), root: REPOSITORY,
    file: "src/server/project_loader.titan", moduleName: "server.project_loader",
    marker: 'phase("inventory", cpu, wall)', symbol: "phase", header: "src/server/compiler_io_clock.h",
    timeoutMs: 1_800_000, queries: 5,
    keepDatabase: false, startupOnly: false
  };
  const fields = new Map([
    ["--server", "server"], ["--root", "root"], ["--file", "file"], ["--header", "header"],
    ["--module", "moduleName"],
    ["--marker", "marker"], ["--symbol", "symbol"], ["--output", "output"],
    ["--timeout-ms", "timeoutMs"], ["--queries", "queries"]
  ]);
  for (let index = 0; index < arguments_.length; index += 1) {
    const flag = arguments_[index];
    if (flag === "--help") return { help: true };
    if (flag === "--startup-only") { options.startupOnly = true; continue; }
    if (flag === "--keep-database") { options.keepDatabase = true; continue; }
    const field = fields.get(flag);
    assert.ok(field, `unknown argument: ${flag}`);
    assert.ok(index + 1 < arguments_.length, `${flag} requires a value`);
    options[field] = arguments_[++index];
  }
  assert.ok(options.output, "--output is required; evidence must have a durable destination");
  for (const field of ["timeoutMs", "queries"]) {
    options[field] = Number(options[field]);
    assert.ok(Number.isSafeInteger(options[field]) && options[field] > 0,
      `${field} must be a positive integer`);
  }
  options.server = path.resolve(options.server);
  options.root = path.resolve(options.root);
  options.output = path.resolve(options.output);
  assert.ok(options.marker.length > 0 && options.symbol.length > 0 && options.moduleName.length > 0,
    "marker, symbol, and module name must be nonempty");
  return options;
}

// Node's utimes rounds through double seconds; GNU touch sets exact
// nanosecond timestamps (`@SECONDS.NANOSECONDS`).
function touchTimestamp(nanoseconds) {
  const value = BigInt(nanoseconds);
  return `@${value / 1_000_000_000n}.${String(value % 1_000_000_000n).padStart(9, "0")}`;
}

function setTimes(filename, atimeNs, mtimeNs) {
  for (const [flag, value] of [["-a", atimeNs], ["-m", mtimeNs]]) {
    const result = spawnSync("touch", ["-c", flag, "-d", touchTimestamp(value), "--", filename],
      { encoding: "utf8" });
    assert.equal(result.status, 0, `touch failed: ${result.error?.message ?? result.stderr}`);
  }
}

async function exists(filename) {
  try { return await lstat(filename); }
  catch (cause) { if (cause.code === "ENOENT") return undefined; throw cause; }
}

function isWithin(directory, filename) {
  const relative = path.relative(directory, filename);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function futureRealpath(filename) {
  const missing = [];
  let existing = filename;
  while (!(await exists(existing))) {
    missing.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  return path.join(await realpath(existing), ...missing);
}

async function sdkConfiguration(inherited = process.env) {
  const titanRoot = await realpath(inherited.TITAN_ROOT || resolveTitanSdk({
    environment: compilerDiscoveryEnvironment(inherited)
  }));
  assert.ok((await stat(titanRoot)).isDirectory(), "the actual Titan installation must be a directory");
  return { titanRoot };
}

function benchmarkEnvironment(sdk, inherited = process.env) {
  const luaRoot = path.join(sdk.titanRoot, "share/lua/5.5");
  const environment = { ...inherited, TITAN_ROOT: sdk.titanRoot,
    TITAN_PATH_0_7: path.join(sdk.titanRoot, "lib/titan/0.7"),
    TITAN_LS_LUA_PATH: inherited.TITAN_LS_LUA_PATH ?? `${luaRoot}/?.lua;${luaRoot}/?/init.lua`,
    TITAN_LS_LUA_CPATH: inherited.TITAN_LS_LUA_CPATH ?? path.join(sdk.titanRoot,
      "lib", "lua", "5.5", process.platform === "win32" ? "?.dll" : "?.so"),
    TITAN_LANGUAGE_SERVER_LOG_LEVEL: "trace" };
  delete environment.TITAN_PREFIX;
  return environment;
}

async function savedInput(root, configured, subject) {
  const filename = path.resolve(root, configured);
  assert.ok(filename !== root && isWithin(root, filename), `${subject} must be beneath the workspace root`);
  assert.ok(!isWithin(path.join(root, ".titan-ls"), filename), `${subject} must be outside .titan-ls`);
  assert.equal(await realpath(filename), filename, `${subject} may not traverse symlinks`);
  const metadata = await stat(filename, { bigint: true });
  assert.ok(metadata.isFile(), `${subject} must be a regular file`);
  const original = await readFile(filename);
  return { filename, original, metadata };
}

function restoreTimes(options, input) {
  setTimes(input.filename, input.metadata.atimeNs, input.metadata.mtimeNs);
}

function inputEvidence(input) {
  return { filename: input.filename, sha256: digest(input.original), editedSha256: digest(input.edited),
    atimeNs: String(input.metadata.atimeNs), mtimeNs: String(input.metadata.mtimeNs), mode: Number(input.metadata.mode) };
}

function checkoutState(root) {
  const run = (arguments_) => {
    const result = spawnSync("git", ["--no-optional-locks", "-C", root, ...arguments_], { encoding: "utf8" });
    return result.status === 0 ? result.stdout.trimEnd() : null;
  };
  return { head: run(["rev-parse", "HEAD"]), status: run(["status", "--short"]) };
}

async function restoreInput(options, input, subject, backupName) {
  const current = await readFile(input.filename);
  assert.ok(current.equals(input.original) || current.equals(input.edited),
    `${subject} changed independently; original bytes retained in ${backupName}, refusing to overwrite concurrent edits`);
  if (!current.equals(input.original)) await writeFile(input.filename, input.original);
  restoreTimes(options, input);
  const restored = await stat(input.filename, { bigint: true });
  assert.equal(restored.mtimeNs, input.metadata.mtimeNs, `${subject} mtime restoration failed`);
  assert.equal(restored.atimeNs, input.metadata.atimeNs, `${subject} atime restoration failed`);
}

function interrupted(options) {
  if (options.control?.interruption) throw options.control.interruption;
}

async function validate(options) {
  assert.equal(process.platform, "linux", "this resource benchmark requires Linux /proc");
  options.root = await realpath(options.root);
  options.server = await realpath(options.server);
  options.output = await futureRealpath(options.output);
  await access(options.server, constants.X_OK);
  assert.equal(await exists(options.output), undefined, "--output must not already exist");
  assert.ok(options.file.endsWith(".titan"), "query target must be a .titan file");
  const { filename, metadata, original } = await savedInput(options.root, options.file, "source target");
  const header = await savedInput(options.root, options.header, "header target");
  assert.notEqual(filename, header.filename, "source and header targets must differ");
  const source = original.toString("utf8");
  assert.ok(Buffer.from(source).equals(original), "target must contain valid UTF-8");
  const marker = source.indexOf(options.marker);
  assert.ok(marker >= 0 && source.indexOf(options.marker, marker + 1) < 0,
    "marker must occur exactly once in the target");
  const within = options.marker.indexOf(options.symbol);
  assert.ok(within >= 0, "symbol must occur inside marker");
  const before = source.slice(0, marker + within);
  const line = before.split("\n").length - 1;
  const character = before.length - before.lastIndexOf("\n") - 1;
  const cache = path.join(options.root, ".titan-ls");
  assert.ok(!isWithin(cache, options.output), "evidence output must be outside .titan-ls");
  const cacheMetadata = await exists(cache);
  assert.ok(cacheMetadata === undefined || cacheMetadata.isDirectory(),
    ".titan-ls must be absent or a direct directory");
  const touchVersion = spawnSync("touch", ["--version"], { encoding: "utf8" });
  assert.ok(touchVersion.status === 0 && /GNU coreutils/.test(touchVersion.stdout),
    "nanosecond timestamp restoration requires GNU coreutils touch");
  const tickResult = spawnSync("getconf", ["CLK_TCK"], { encoding: "utf8" });
  const ticks = Number(tickResult.stdout?.trim());
  assert.ok(tickResult.status === 0 && Number.isSafeInteger(ticks) && ticks > 0,
    "cannot determine Linux process clock frequency");
  const serverMetadata = await stat(options.server, { bigint: true });
  return { filename, original, metadata, header, cache, cacheMetadata, ticks, serverMetadata,
    uri: pathToFileURL(filename).href, position: { line, character } };
}

async function sample(pid, ticks) {
  const [record, status] = await Promise.all([
    readFile(`/proc/${pid}/stat`, "utf8"), readFile(`/proc/${pid}/status`, "utf8")
  ]);
  const fields = record.slice(record.lastIndexOf(")") + 1).trim().split(/\s+/);
  const numbers = [11, 12, 13, 14].map((index) => Number(fields[index]));
  const peak = /^VmHWM:\s+(\d+)\s+kB$/m.exec(status);
  assert.ok(numbers.every(Number.isFinite) && peak, "incomplete /proc resource sample");
  return {
    childCpuMs: round((numbers[0] + numbers[1]) * 1000 / ticks),
    reapedDescendantCpuMs: round((numbers[2] + numbers[3]) * 1000 / ticks),
    peakRssKiB: Number(peak[1])
  };
}

function difference(after, before) {
  return { childCpuMs: round(after.childCpuMs - before.childCpuMs),
    reapedDescendantCpuMs: round(after.reapedDescendantCpuMs - before.reapedDescendantCpuMs),
    peakRssKiB: after.peakRssKiB };
}

async function cacheSizes(directory) {
  const files = {};
  for (const name of CACHE_FILES) {
    const metadata = await exists(path.join(directory, name));
    files[name] = { exists: metadata !== undefined, bytes: metadata?.size ?? 0 };
  }
  return { files, totalBytes: Object.values(files).reduce((sum, file) => sum + file.bytes, 0) };
}

class Session {
  constructor(child, timeoutMs) {
    this.child = child;
    this.reader = new FrameReader(child.stdout);
    this.timeoutMs = timeoutMs;
    this.id = 0;
    this.statuses = [];
    this.diagnostics = new Map();
    this.stdinError = undefined;
    child.stdin.on("error", (cause) => { this.stdinError = cause; });
  }

  send(method, params, id) {
    if (this.stdinError) throw this.stdinError;
    assert.ok(this.child.stdin.writable && !this.child.stdin.destroyed, "server stdin is closed");
    this.child.stdin.write(frame({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method, params }));
  }

  async next(deadline) {
    const remaining = deadline - performance.now();
    assert.ok(remaining > 0, "benchmark phase exceeded its deadline");
    const message = await this.reader.read(remaining);
    assert.equal(message.jsonrpc, "2.0");
    if (message.method === "titan/indexingStatus") {
      this.statuses.push({ ...message.params, receivedAt: performance.now() });
    } else if (message.method === "textDocument/publishDiagnostics") {
      this.diagnostics.set(message.params.uri, message.params.diagnostics);
    }
    return message;
  }

  async request(method, params) {
    const id = ++this.id;
    const started = performance.now();
    this.send(method, params, id);
    while (true) {
      const response = await this.next(started + this.timeoutMs);
      if (response.id === undefined) continue;
      assert.equal(response.id, id, "unexpected response identifier");
      assert.equal(response.error, undefined, JSON.stringify(response.error));
      assert.ok("result" in response, "response omitted its result");
      return { result: response.result, latencyMs: round(performance.now() - started) };
    }
  }

  async ready(started, minimumEpoch = 0) {
    while (true) {
      const message = await this.next(started + this.timeoutMs);
      assert.equal(message.id, undefined, "unexpected response while awaiting readiness");
      if (message.method !== "titan/indexingStatus") continue;
      const status = message.params;
      if (status.epoch < minimumEpoch || status.state === "indexing") continue;
      assert.equal(status.state, "ready", `indexing failed: ${status.message}`);
      assert.ok(Number.isSafeInteger(status.generation), "ready status omitted its generation");
      return { ...status, wallMs: round(performance.now() - started) };
    }
  }
}

async function queries(session, target, count) {
  const result = {};
  for (const operation of ["hover", "definition", "references", "foldingRange"]) {
    const params = { textDocument: { uri: target.uri } };
    if (operation !== "foldingRange") params.position = target.position;
    if (operation === "references") params.context = { includeDeclaration: true };
    const samples = [];
    let responseDigest;
    let firstResult;
    for (let index = 0; index < count; index += 1) {
      const response = await session.request(`textDocument/${operation}`, params);
      assert.notEqual(response.result, null, `${operation} returned no data at benchmark target`);
      if (operation === "hover") assert.ok(response.result.contents, "hover omitted its contents");
      if (operation === "definition") {
        const location = Array.isArray(response.result) ? response.result[0] : response.result;
        assert.equal(typeof location?.uri, "string", "definition returned no location");
      }
      if (operation === "references") {
        assert.ok(Array.isArray(response.result) && response.result.length > 0, "references returned no locations");
      }
      if (operation === "foldingRange") assert.ok(Array.isArray(response.result), "folding returned no range array");
      const hash = digest(JSON.stringify(response.result));
      if (responseDigest !== undefined) assert.equal(hash, responseDigest, `${operation} changed during unchanged queries`);
      responseDigest = hash;
      firstResult = response.result;
      samples.push(response.latencyMs);
    }
    const sorted = [...samples].sort((left, right) => left - right);
    result[operation] = { samplesMs: samples, minimumMs: sorted[0],
      medianMs: sorted[Math.floor(sorted.length / 2)],
      p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1], maximumMs: sorted.at(-1),
      resultSha256: responseDigest, result: firstResult };
  }
  return result;
}

function recordsFromLog(contents) {
  return contents.split("\n").filter((line) => line.startsWith(PREFIX))
    .map((line) => JSON.parse(line.slice(PREFIX.length)));
}

// Every analysis pass names the dirty modules it hands to the compiler, and
// every Clang query-worker call names the module whose C imports it answers.
function workSummary(records) {
  const passes = records.filter((record) => record.event === "analysis.start");
  const headerCalls = records.filter((record) => record.event === "compiler.c_query");
  return {
    analysisCalls: passes.length,
    analyzedModuleCount: passes.reduce((sum, record) => sum + record.dirty_modules.count, 0),
    analyzedModules: [...new Set(passes.flatMap((record) => record.dirty_modules.sample))].sort(),
    analyzedModulesTruncated: passes.some((record) => record.dirty_modules.truncated),
    analysisCpuMs: round(records.filter((record) => record.event === "analysis.complete")
      .reduce((sum, record) => sum + record.cpu_ms, 0)),
    headerQueryCalls: headerCalls.filter((record) => !record.cached).length,
    headerQueryMemoHits: headerCalls.filter((record) => record.cached).length,
    headerQueryModules: [...new Set(headerCalls.filter((record) => !record.cached)
      .map((record) => record.module))].sort(),
    startupPhases: records.filter((record) => record.event === "cache.startup.phase"),
    sourceScans: records.filter((record) => record.event === "project.scan.complete"),
    fallbackEvents: records.filter((record) => record.event === "cache.memory_fallback"),
    compilerProfile: aggregateColdProfile(records) ?? null
  };
}

function assertWarmReuse(work) {
  for (const name of ["analysisCalls", "headerQueryCalls", "headerQueryMemoHits"]) {
    assert.equal(work[name], 0, `unchanged restart performed ${name}`);
  }
  assert.ok(work.sourceScans.length > 0, "warm validation omitted source scan counters");
  for (const scan of work.sourceScans) {
    for (const field of ["source_content_reads", "source_content_hashes",
      "external_content_reads", "external_content_hashes"]) {
      assert.equal(scan[field], 0, `unchanged validation performed ${field}`);
    }
  }
}

function assertImporterReuse(work, moduleName) {
  assert.equal(work.analysisCalls, 1, "source comment edit started more than one compiler analysis");
  assert.equal(work.analyzedModuleCount, 1, "source comment edit did not analyze exactly its own module");
  assert.deepEqual(work.analyzedModules, [moduleName], "source edit analyzed another module");
}

function assertHeaderInvalidation(work, moduleName) {
  assert.ok(work.analyzedModules.includes(moduleName) || work.analyzedModulesTruncated,
    "header comment edit did not reanalyze its importing project module");
  assert.ok(work.headerQueryModules.includes(moduleName),
    "header comment edit did not query the changed header again");
}

function splitInitialChain(records) {
  const start = records.find((record) => record.event === "indexing.chain.start" && record.reason === "initialized");
  assert.ok(start, "missing initial indexing chain log");
  const end = records.findIndex((record) => record.event === "indexing.chain.complete" && record.chain === start.chain);
  assert.ok(end >= 0, "missing completed initial indexing chain log");
  return { initial: records.slice(0, end + 1), later: records.slice(end + 1) };
}

async function stop(child, outcome) {
  if (child.exitCode !== null || child.signalCode !== null) return outcome;
  child.stdin.destroy();
  child.kill("SIGTERM");
  try { return await withTimeout(outcome, "server termination", 5_000); }
  catch { child.kill("SIGKILL"); return withTimeout(outcome, "killed server exit", 5_000); }
}

function diagnostics(session) {
  return [...session.diagnostics].map(([uri, items]) => ({ uri, diagnostics: items }));
}

function assertNoErrorDiagnostics(session) {
  const errors = [...session.diagnostics.values()].flat()
    .filter((item) => item.severity === undefined || item.severity === 1);
  assert.equal(errors.length, 0,
    `workspace published ${errors.length} error diagnostics; see the partial session evidence`);
}

async function runSession(options, target, label, sdk, edit) {
  interrupted(options);
  const executable = await stat(options.server, { bigint: true });
  for (const field of ["dev", "ino", "size", "mtimeNs", "ctimeNs"]) {
    assert.equal(executable[field], target.serverMetadata[field],
      "native executable changed during the benchmark; rebuild before measuring");
  }
  const logFile = path.join(options.output, `${label}.stderr.log`);
  const log = createWriteStream(logFile, { flags: "wx" });
  const logged = finished(log);
  // Observe failures immediately even while a long indexing phase is active.
  logged.catch(() => undefined);
  const started = performance.now();
  const child = spawn(options.server, [], {
    cwd: options.root,
    env: benchmarkEnvironment(sdk),
    stdio: ["pipe", "pipe", "pipe"]
  });
  const outcome = exitOf(child);
  outcome.catch(() => undefined);
  options.control.child = child;
  child.stderr.pipe(log);
  const session = new Session(child, options.timeoutMs);
  let clean = false;
  const measurements = {};
  try {
    await withTimeout(new Promise((resolve, reject) => {
      child.once("spawn", resolve); child.once("error", reject);
    }), "native process spawn", options.timeoutMs);
    const initialize = await session.request("initialize", {
      processId: process.pid, rootPath: options.root, rootUri: pathToFileURL(options.root).href,
      capabilities: { general: { positionEncodings: ["utf-16"] } },
      workspaceFolders: [{ uri: pathToFileURL(options.root).href, name: path.basename(options.root) }]
    });
    assert.equal(initialize.result.capabilities.positionEncoding, "utf-16");
    const initializedAt = performance.now();
    const initializedResources = await sample(child.pid, target.ticks);
    measurements.launchToInitialize = { wallMs: round(initializedAt - started), ...initializedResources };
    const indexingStarted = performance.now();
    session.send("initialized", {});
    const ready = await session.ready(indexingStarted);
    const readyResources = await sample(child.pid, target.ticks);
    measurements.initialIndex = { ...ready, ...difference(readyResources, initializedResources),
      launchToReadyWallMs: round(indexingStarted - started + ready.wallMs), cache: await cacheSizes(target.cache) };
    assertNoErrorDiagnostics(session);
    const queryStatusCount = session.statuses.length;
    measurements.features = await queries(session, target, options.queries);
    assert.equal(session.statuses.length, queryStatusCount, "unchanged queries triggered indexing");
    measurements.diagnostics = diagnostics(session);
    if (edit) {
      interrupted(options);
      assert.ok((await readFile(target.filename)).equals(target.original),
        "target changed independently before the saved edit; refusing to overwrite it");
      const beforeEdit = await sample(child.pid, target.ticks);
      const editStarted = performance.now();
      interrupted(options);
      await writeFile(target.filename, target.edited);
      const editedReady = await session.ready(editStarted, ready.epoch + 1);
      const afterEdit = await sample(child.pid, target.ticks);
      measurements.savedEdit = { ...editedReady, ...difference(afterEdit, beforeEdit),
        cache: await cacheSizes(target.cache) };
      assertNoErrorDiagnostics(session);
      const editedQueryStatuses = session.statuses.length;
      measurements.savedEdit.features = await queries(session, target, options.queries);
      assert.equal(session.statuses.length, editedQueryStatuses, "queries after the saved edit triggered indexing");
      for (const operation of Object.keys(measurements.features)) {
        assert.equal(measurements.savedEdit.features[operation].resultSha256,
          measurements.features[operation].resultSha256, `comment edit changed ${operation} result`);
      }
    }
    await session.request("shutdown", null);
    session.send("exit");
    child.stdin.end();
    assert.deepEqual(await withTimeout(outcome, "clean native server exit", 30_000), { code: 0, signal: null });
    clean = true;
  } catch (cause) {
    measurements.error = cause.stack ?? String(cause);
    throw cause;
  } finally {
    if (!clean) await stop(child, outcome).catch(() => undefined);
    options.control.child = undefined;
    await logged;
    measurements.completed = clean;
    measurements.diagnostics = diagnostics(session);
    await writeFile(path.join(options.output, `${label}.partial.json`), JSON.stringify(measurements, null, 2) + "\n");
  }
  const records = recordsFromLog(await readFile(logFile, "utf8"));
  const split = splitInitialChain(records);
  measurements.initialWork = workSummary(split.initial);
  if (edit) measurements.savedEdit.work = workSummary(split.later);
  measurements.cacheAfterShutdown = await cacheSizes(target.cache);
  await writeFile(path.join(options.output, `${label}.json`), JSON.stringify(measurements, null, 2) + "\n");
  assert.equal(measurements.initialWork.fallbackEvents.length, 0,
    "server used an in-memory fallback; a file-backed cache benchmark is unavailable");
  assert.ok(measurements.cacheAfterShutdown.files["index.sqlite3"].exists,
    "server did not leave a workspace database after shutdown");
  return measurements;
}

function inspectSqlite(options, target) {
  const database = new DatabaseSync(path.join(target.cache, "index.sqlite3"), { readOnly: true });
  try {
    database.exec("PRAGMA query_only=ON");
    const column = target.position.character;
    const queries = [
      ["occurrence_at", "SELECT * FROM main.semantic_occurrences WHERE filename=? AND start_line=? AND start_character<=? AND finish_character>? ORDER BY start_character DESC LIMIT 1",
        [Buffer.from(target.filename), target.position.line, column, column]],
      ["definition", "SELECT * FROM main.semantic_occurrences WHERE declaration_id=? AND role IN (0,1)", [Buffer.from("benchmark-symbol")]],
      ["references", "SELECT * FROM main.semantic_occurrences WHERE declaration_id=? ORDER BY filename,byte_start", [Buffer.from("benchmark-symbol")]],
      ["reverse_imports", "SELECT importer FROM main.graph_imports WHERE imported=?", ["benchmark-module"]],
      ["dirty_projects", "SELECT name FROM main.graph_modules WHERE provenance=0 AND state=0", []]
    ];
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
      .map((row) => row.name);
    const scalar = (sql) => Object.values(database.prepare(sql).get())[0];
    return {
      sqliteVersion: scalar("SELECT sqlite_version()"),
      inspectionEngine: "node:sqlite, read-only after server shutdown",
      databaseIntegrity: database.prepare("PRAGMA quick_check").all().map((row) => Object.values(row)),
      pageCount: scalar("PRAGMA page_count"),
      pageSize: scalar("PRAGMA page_size"),
      freelistCount: scalar("PRAGMA freelist_count"),
      tableRows: Object.fromEntries(tables.map((name) =>
        [name, scalar(`SELECT COUNT(*) FROM "${name.replaceAll('"', '""')}"`)])),
      queries: queries.map(([name, sql, parameters]) => ({ name, sql,
        plan: database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...parameters).map((row) => Object.values(row)) }))
    };
  } finally {
    database.close();
  }
}

async function benchmark(options) {
  const target = await validate(options);
  const token = randomUUID();
  const sdk = await sdkConfiguration();
  const backup = path.join(options.root, `.titan-ls-benchmark-backup-${token}`);
  target.edited = Buffer.concat([target.original, Buffer.from(`\n-- workspace cache benchmark ${token}\n`)]);
  target.header.edited = Buffer.concat([target.header.original,
    Buffer.from(`\n/* workspace cache benchmark ${token} */\n`)]);
  await mkdir(options.output, { recursive: true });
  const childEnvironment = benchmarkEnvironment(sdk);
  sdk.effectiveEnvironment = Object.fromEntries([
    "TITAN_ROOT", "TITAN_PATH_0_7", "TITAN_LS_LUA_PATH", "TITAN_LS_LUA_CPATH"
  ].map((name) => [name, childEnvironment[name] ?? null]));
  await writeFile(path.join(options.output, "source-original.bin"), target.original, { flag: "wx" });
  await writeFile(path.join(options.output, "header-original.bin"), target.header.original, { flag: "wx" });
  const configPath = path.join(options.root, "titan-config.lua");
  const configBytes = await exists(configPath) ? await readFile(configPath) : undefined;
  if (configBytes !== undefined) {
    await writeFile(path.join(options.output, "workspace-config.lua"), configBytes, { flag: "wx" });
  }
  const report = { schemaVersion: 3, startedAt: new Date().toISOString(), completed: false,
    server: options.server, serverSha256: digest(await readFile(options.server)),
    workspace: options.root, target: { file: options.file, moduleName: options.moduleName,
      symbol: options.symbol, position: target.position },
    host: { platform: process.platform, release: os.release(), architecture: process.arch,
      cpuModel: os.cpus()[0]?.model, logicalCpus: os.cpus().length, totalMemoryBytes: os.totalmem(),
      node: process.version, clockTicksPerSecond: target.ticks },
    checkout: checkoutState(options.root),
    setup: { logLevel: "trace", startupOnly: options.startupOnly, sdk, queriesPerFeature: options.queries,
      timeoutMs: options.timeoutMs, osPageCacheFlushed: false, source: inputEvidence(target),
      header: inputEvidence(target.header),
      luaPathOverride: process.env.TITAN_LS_LUA_PATH ?? null,
      luaCpathOverride: process.env.TITAN_LS_LUA_CPATH ?? null,
      projectConfig: { path: configPath, exists: configBytes !== undefined,
        sha256: configBytes === undefined ? null : digest(configBytes) },
      previousCachePresent: target.cacheMetadata !== undefined, previousCacheBackup: backup } };
  await writeFile(path.join(options.output, "setup.json"), JSON.stringify(report, null, 2) + "\n");
  let movedCache = false;
  let ownsCache = false;
  let failure;
  options.control = {};
  const interrupt = (signal) => {
    options.control.interruption ??= new Error(`benchmark interrupted by ${signal}`);
    options.control.child?.kill("SIGTERM");
  };
  const sigint = () => interrupt("SIGINT");
  const sigterm = () => interrupt("SIGTERM");
  process.on("SIGINT", sigint);
  process.on("SIGTERM", sigterm);
  try {
    interrupted(options);
    if (target.cacheMetadata) { await rename(target.cache, backup); movedCache = true; }
    ownsCache = true;
    report.cold = await runSession(options, target, "cold", sdk, false);
    report.restart = await runSession(options, target,
      options.startupOnly ? "restart" : "restart-and-edit", sdk, !options.startupOnly);
    report.reuseAssertions = { unchangedRestart: false,
      ...(options.startupOnly ? {} : { sparseImporter: false, changedHeader: false }) };
    assertWarmReuse(report.restart.initialWork);
    report.reuseAssertions.unchangedRestart = true;
    const restartWork = report.restart.initialWork;
    report.cacheBehavior = {
      restartAvoidedAnalysis: restartWork.analysisCalls === 0,
      restartAvoidedHeaderQueries: restartWork.headerQueryCalls === 0
    };
    if (!options.startupOnly) {
      assertImporterReuse(report.restart.savedEdit.work, options.moduleName);
      report.reuseAssertions.sparseImporter = true;
      interrupted(options);
      assert.ok((await readFile(target.header.filename)).equals(target.header.original),
        "header changed independently before its comment edit; refusing to overwrite it");
      const headerMutationStarted = performance.now();
      interrupted(options);
      await writeFile(target.header.filename, target.header.edited);
      const changedHeaderTime = BigInt(Date.now()) * 1_000_000n > target.header.metadata.mtimeNs
        ? BigInt(Date.now()) * 1_000_000n : target.header.metadata.mtimeNs + 1_000_000_000n;
      setTimes(target.header.filename, target.header.metadata.atimeNs, changedHeaderTime);
      const headerMutationWallMs = round(performance.now() - headerMutationStarted);
      report.headerChange = await runSession(options, target, "changed-header", sdk, false);
      report.headerChange.mutation = { wallMs: headerMutationWallMs, mtimePreserved: false,
        originalBytes: target.header.original.length, changedBytes: target.header.edited.length,
        scenario: "header-only bytes changed while the server was closed; preceding saved source edit retained" };
      assertHeaderInvalidation(report.headerChange.initialWork, options.moduleName);
      report.reuseAssertions.changedHeader = true;
      const editWork = report.restart.savedEdit.work;
      report.cacheBehavior = {
        ...report.cacheBehavior,
        savedEditAnalyzedModules: editWork.analyzedModules,
        savedEditHeaderQueryCalls: editWork.headerQueryCalls,
        savedEditHeaderQueryMemoHits: editWork.headerQueryMemoHits,
        headerChangeAnalyzedModules: report.headerChange.initialWork.analyzedModules,
        headerChangeHeaderQueryCalls: report.headerChange.initialWork.headerQueryCalls
      };
    }
    for (const operation of Object.keys(report.cold.features)) {
      assert.equal(report.restart.features[operation].resultSha256,
        report.cold.features[operation].resultSha256, `restart changed ${operation} result`);
      if (!options.startupOnly) assert.equal(report.headerChange.features[operation].resultSha256,
        report.cold.features[operation].resultSha256, `header comment edit changed ${operation} result`);
    }
    interrupted(options);
    report.sqlite = inspectSqlite(options, target);
    await writeFile(path.join(options.output, "sqlite-inspection.json"), JSON.stringify(report.sqlite, null, 2) + "\n");
    assert.deepEqual(report.sqlite.databaseIntegrity, [["ok"]],
      "workspace SQLite integrity check failed; see sqlite-inspection.json");
    report.completed = true;
  } catch (cause) {
    failure = options.control.interruption ?? cause;
    report.error = failure.stack ?? String(failure);
  } finally {
    const restorationErrors = [];
    if (options.keepDatabase && ownsCache) {
      try {
        await mkdir(path.join(options.output, "cache"));
        for (const filename of CACHE_FILES) {
          const source = path.join(target.cache, filename);
          if (await exists(source)) await copyFile(source, path.join(options.output, "cache", filename));
        }
        report.databaseRetained = true;
      } catch (cause) {
        report.databaseRetained = false;
        report.completed = false;
        report.evidenceError = cause.stack ?? String(cause);
        failure ??= cause;
      }
    }
    try {
      await restoreInput(options, target, "source", "source-original.bin");
      report.sourceRestored = true;
    } catch (cause) {
      report.sourceRestored = false;
      restorationErrors.push(cause.stack ?? String(cause));
      failure ??= cause;
    }
    try {
      await restoreInput(options, target.header, "header", "header-original.bin");
      report.headerRestored = true;
    } catch (cause) {
      report.headerRestored = false;
      restorationErrors.push(cause.stack ?? String(cause));
      failure ??= cause;
    }
    // Cache restoration is independent of a source conflict or timestamp error.
    // A concurrent source edit must not strand the pre-existing cache backup.
    try {
      if (ownsCache) await rm(target.cache, { recursive: true, force: true });
      if (movedCache) await rename(backup, target.cache);
      report.cacheRestored = true;
    } catch (cause) {
      report.cacheRestored = false;
      restorationErrors.push(cause.stack ?? String(cause));
      failure ??= cause;
    }
    report.restored = report.sourceRestored && report.headerRestored && report.cacheRestored;
    if (restorationErrors.length > 0) report.restorationErrors = restorationErrors;
    report.completed = report.completed && report.restored;
    report.finishedAt = new Date().toISOString();
    process.off("SIGINT", sigint);
    process.off("SIGTERM", sigterm);
    await writeFile(path.join(options.output, "summary.json"), JSON.stringify(report, null, 2) + "\n");
  }
  if (failure) throw new Error(`benchmark failed; retained evidence at ${options.output}: ${failure.message}`, { cause: failure });
  return report;
}

async function main() {
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.help) { process.stdout.write(usage() + "\n"); return; }
    const report = await benchmark(options);
    process.stdout.write(JSON.stringify({ evidence: options.output, completed: report.completed,
      coldWallMs: report.cold.initialIndex.launchToReadyWallMs,
      restartWallMs: report.restart.initialIndex.launchToReadyWallMs,
      savedEditWallMs: report.restart.savedEdit?.wallMs,
      changedHeaderWallMs: report.headerChange?.initialIndex.launchToReadyWallMs }) + "\n");
  } catch (cause) {
    process.stderr.write(JSON.stringify({ error: cause.message }) + "\n");
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

export { assertHeaderInvalidation, assertImporterReuse, assertWarmReuse, benchmarkEnvironment,
  parseArguments, recordsFromLog, sdkConfiguration, workSummary };
