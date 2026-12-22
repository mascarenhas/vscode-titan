#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { Buffer } from "node:buffer";
import { constants as fsConstants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compilerDiscoveryEnvironment, resolveTitanSdk } from "./titan-sdk.mjs";

const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 300_000;
const SHUTDOWN_TIMEOUT_MS = 5_000;
const TERMINATION_GRACE_MS = 2_000;
const INDEXING_STATUS_METHOD = "titan/indexingStatus";
const BENCHMARK_FILE = "src/server/application/indexing_lifecycle.titan";
const BENCHMARK_MARKER = 'self:start_refresh(false, "semantic_request")';
const BENCHMARK_SYMBOL = "start_refresh";
const LOG_LEVELS = new Set(["off", "error", "info", "debug", "trace"]);
const STRUCTURED_LOG_PREFIX = "titan-language-server ";
const MAX_PROFILE_LINE_CHARACTERS = 1024 * 1024;
// One debug record per Clang query-worker call made for a module's C imports.
const C_QUERY_EVENT = "compiler.c_query";
const REPOSITORY_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
class BenchmarkError extends Error {}

function profileString(record, field, event, allowEmpty = false) {
  const value = record[field];
  if (typeof value !== "string" || (!allowEmpty && value.length === 0)) {
    throw new BenchmarkError(
      `${event} field ${field} must be ${allowEmpty ? "a string" : "a nonempty string"}`
    );
  }
  return value;
}

function profileMilliseconds(record, field, event) {
  const value = record[field];
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new BenchmarkError(
      `${event} field ${field} must be a finite nonnegative number`
    );
  }
  return value;
}

function profileBoolean(record, field, event) {
  const value = record[field];
  if (typeof value !== "boolean") {
    throw new BenchmarkError(`${event} field ${field} must be a boolean`);
  }
  return value;
}

function compareProfileStrings(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function profileCount(record, field, event) {
  const value = record[field];
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new BenchmarkError(`${event} field ${field} must be a nonnegative integer`);
  }
  return value;
}

// Aggregate the compiler's C-header query-worker calls per module. A cached
// call answered from the worker's in-process memo after its headers restat
// unchanged; the rest ran the query worker.
class ColdProfileAccumulator {
  constructor() {
    this.modules = new Map();
    this.records = 0;
  }

  ingest(record) {
    if (typeof record !== "object" || record === null || Array.isArray(record) ||
        record.event !== C_QUERY_EVENT) {
      return false;
    }
    const moduleName = profileString(record, "module", C_QUERY_EVENT);
    const questions = profileCount(record, "questions", C_QUERY_EVENT);
    const cached = profileBoolean(record, "cached", C_QUERY_EVENT);
    const wallMs = profileMilliseconds(record, "wall_ms", C_QUERY_EVENT);
    let row = this.modules.get(moduleName);
    if (row === undefined) {
      row = { moduleName, calls: 0, cachedCalls: 0, questions: 0, wallMs: 0 };
      this.modules.set(moduleName, row);
    }
    row.calls += 1;
    if (cached) row.cachedCalls += 1;
    row.questions += questions;
    row.wallMs += wallMs;
    this.records += 1;
    return true;
  }

  finish() {
    if (this.records === 0) return undefined;
    const totals = { calls: 0, cachedCalls: 0, questions: 0, wallMs: 0 };
    const modules = [...this.modules.values()].map((row) => {
      totals.calls += row.calls;
      totals.cachedCalls += row.cachedCalls;
      totals.questions += row.questions;
      totals.wallMs += row.wallMs;
      return { ...row, wallMs: roundMilliseconds(row.wallMs) };
    }).sort((left, right) =>
      right.wallMs - left.wallMs ||
      compareProfileStrings(left.moduleName, right.moduleName));
    totals.wallMs = roundMilliseconds(totals.wallMs);
    return { cQueries: { modules, totals } };
  }
}

function aggregateColdProfile(records) {
  const accumulator = new ColdProfileAccumulator();
  for (const record of records) accumulator.ingest(record);
  return accumulator.finish();
}

function usage() {
  return [
    "usage: node scripts/benchmark-server.mjs [options]",
    "",
    "options:",
    "  --server PATH       native server (default: bin/titan-language-server)",
    "  --root PATH         vscode-titan workspace (default: repository root)",
    `  --file PATH         saved Titan target (default: ${BENCHMARK_FILE})`,
    "  --marker TEXT       unique source text containing the target symbol",
    "  --symbol TEXT       target symbol within --marker",
    "  --probe SPEC        ready-state hover/definition probe",
    "                      SPEC is OP:FILE:LINE:CHAR; may be repeated",
    "  --log-level LEVEL   server log emission (default: debug, like VS Code)",
    `  --timeout-ms N      indexing/message timeout (default: ${DEFAULT_TIMEOUT_MS})`,
    "  --help              show this help"
  ].join("\n");
}

function parseArguments(argv) {
  const options = {
    root: REPOSITORY_ROOT,
    server: undefined,
    file: BENCHMARK_FILE,
    marker: BENCHMARK_MARKER,
    symbol: BENCHMARK_SYMBOL,
    probes: [],
    logLevel: "debug",
    timeoutMs: DEFAULT_TIMEOUT_MS
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help") {
      process.stdout.write(`${usage()}\n`);
      process.exit(0);
    }
    if (argument === "--probe") {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new BenchmarkError("--probe requires a value");
      }
      options.probes.push(value);
      index += 1;
      continue;
    }
    if (argument === "--server" || argument === "--root" ||
        argument === "--file" || argument === "--marker" ||
        argument === "--symbol" ||
        argument === "--log-level" ||
        argument === "--timeout-ms") {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new BenchmarkError(`${argument} requires a value`);
      }
      index += 1;
      if (argument === "--server") {
        options.server = value;
      } else if (argument === "--root") {
        options.root = path.resolve(value);
      } else if (argument === "--file") {
        options.file = value;
      } else if (argument === "--marker") {
        options.marker = value;
      } else if (argument === "--symbol") {
        options.symbol = value;
      } else if (argument === "--log-level") {
        if (!LOG_LEVELS.has(value)) {
          throw new BenchmarkError(
            "--log-level must be off, error, info, debug, or trace"
          );
        }
        options.logLevel = value;
      } else {
        const timeoutMs = Number(value);
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
          throw new BenchmarkError("--timeout-ms must be a positive integer");
        }
        options.timeoutMs = timeoutMs;
      }
      continue;
    }
    throw new BenchmarkError(`unknown argument: ${argument}`);
  }

  options.root = path.resolve(options.root);
  options.server = path.resolve(
    options.server ?? path.join(options.root, "bin", "titan-language-server")
  );
  if (options.file.length === 0 || options.marker.length === 0 ||
      options.symbol.length === 0) {
    throw new BenchmarkError("--file, --marker, and --symbol must not be empty");
  }
  if (options.marker.indexOf(options.symbol) < 0 ||
      options.marker.indexOf(options.symbol) !==
        options.marker.lastIndexOf(options.symbol)) {
    throw new BenchmarkError(
      "--marker must contain --symbol exactly once"
    );
  }
  return options;
}

function frame(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body
  ]);
}

function withTimeout(promise, description, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new BenchmarkError(`timed out waiting for ${description}`)),
      timeoutMs
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

class FrameReader {
  constructor(stream, timeoutMs) {
    this.iterator = stream[Symbol.asyncIterator]();
    this.timeoutMs = timeoutMs;
    this.buffer = Buffer.alloc(0);
  }

  async read(description) {
    while (true) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd >= 0) {
        const header = this.buffer.subarray(0, headerEnd).toString("ascii");
        const headers = new Map();
        for (const line of header.split("\r\n")) {
          const separator = line.indexOf(":");
          if (separator <= 0) {
            throw new BenchmarkError(`malformed LSP response header: ${line}`);
          }
          const name = line.slice(0, separator).trim().toLowerCase();
          const value = line.slice(separator + 1).trim();
          if (headers.has(name)) {
            throw new BenchmarkError(`duplicate LSP response header: ${name}`);
          }
          headers.set(name, value);
        }
        const rawLength = headers.get("content-length");
        if (rawLength === undefined || !/^[0-9]+$/.test(rawLength)) {
          throw new BenchmarkError("LSP response omitted a valid Content-Length");
        }
        const length = Number(rawLength);
        if (!Number.isSafeInteger(length) || length > MAX_FRAME_BYTES) {
          throw new BenchmarkError(`invalid LSP response length: ${rawLength}`);
        }
        const bodyStart = headerEnd + 4;
        const bodyEnd = bodyStart + length;
        if (this.buffer.length >= bodyEnd) {
          const body = this.buffer.subarray(bodyStart, bodyEnd).toString("utf8");
          this.buffer = this.buffer.subarray(bodyEnd);
          let message;
          try {
            message = JSON.parse(body);
          } catch (cause) {
            throw new BenchmarkError(`invalid JSON-RPC response: ${cause.message}`);
          }
          if (typeof message !== "object" || message === null ||
              Array.isArray(message) || message.jsonrpc !== "2.0") {
            throw new BenchmarkError("server emitted an invalid JSON-RPC envelope");
          }
          return message;
        }
      } else if (this.buffer.length > MAX_FRAME_BYTES) {
        throw new BenchmarkError("LSP response header exceeded the frame limit");
      }

      const next = await withTimeout(
        this.iterator.next(),
        description,
        this.timeoutMs
      );
      if (next.done) {
        throw new BenchmarkError(
          `server stdout closed with ${this.buffer.length} pending bytes`
        );
      }
      this.buffer = Buffer.concat([this.buffer, next.value]);
    }
  }
}

class ProtocolClient {
  constructor(child, timeoutMs) {
    this.child = child;
    this.reader = new FrameReader(child.stdout, timeoutMs);
    this.timeoutMs = timeoutMs;
    this.responses = new Map();
    this.statuses = [];
    this.inputError = undefined;
    // EPIPE is reported asynchronously when the server exits. Retain it for a
    // useful synchronous failure on the next write instead of letting Node
    // treat it as an unhandled stream error.
    child.stdin.on("error", (cause) => { this.inputError = cause; });
  }

  write(payload) {
    if (this.inputError !== undefined) {
      throw new BenchmarkError(
        `cannot write to server stdin: ${this.inputError.message}`
      );
    }
    if (this.child.stdin.destroyed || !this.child.stdin.writable) {
      throw new BenchmarkError(
        "server stdin closed before the benchmark completed"
      );
    }
    try {
      // Node retains the complete Buffer in order if this reports
      // backpressure. These bounded messages are intentionally not split.
      this.child.stdin.write(payload);
    } catch (cause) {
      throw new BenchmarkError(`cannot write to server stdin: ${cause.message}`);
    }
  }

  send(message) {
    this.write(frame(message));
  }

  sendTogether(messages) {
    this.write(Buffer.concat(messages.map(frame)));
  }

  async pumpUntil(predicate, description) {
    while (!predicate()) {
      const message = await this.reader.read(description);
      this.ingest(message, performance.now());
    }
  }

  async response(id, description) {
    await this.pumpUntil(() => this.responses.has(id), description);
    const response = this.responses.get(id);
    this.responses.delete(id);
    if (response.message.error !== undefined) {
      const error = response.message.error;
      const detail = typeof error?.message === "string"
        ? error.message
        : JSON.stringify(error);
      throw new BenchmarkError(`${description} failed: ${detail}`);
    }
    if (!("result" in response.message)) {
      throw new BenchmarkError(`${description} omitted its result`);
    }
    return {
      result: response.message.result,
      receivedAt: response.receivedAt
    };
  }

  ingest(message, receivedAt) {
    if (message.id !== undefined) {
      if (message.method !== undefined) {
        throw new BenchmarkError("benchmark client does not accept server requests");
      }
      if (this.responses.has(message.id)) {
        throw new BenchmarkError(`duplicate JSON-RPC response id: ${message.id}`);
      }
      this.responses.set(message.id, { message, receivedAt });
      return;
    }

    if (typeof message.method !== "string") {
      throw new BenchmarkError("server emitted an id-less non-notification");
    }
    if (message.method === INDEXING_STATUS_METHOD) {
      this.statuses.push(validateIndexingStatus(message.params, receivedAt));
    }
  }
}

function validateIndexingStatus(value, receivedAt) {
  const hasCompletedFiles = value?.completed_files !== undefined;
  const hasTotalFiles = value?.total_files !== undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
      !["indexing", "ready", "failed"].includes(value.state) ||
      typeof value.initial !== "boolean" ||
      !Number.isSafeInteger(value.epoch) || value.epoch < 0 ||
      (value.generation !== undefined &&
       (!Number.isSafeInteger(value.generation) || value.generation < 0)) ||
      (value.message !== undefined && typeof value.message !== "string") ||
      hasCompletedFiles !== hasTotalFiles ||
      (hasCompletedFiles &&
       (value.state !== "indexing" ||
        !Number.isSafeInteger(value.completed_files) ||
        value.completed_files < 0 ||
        !Number.isSafeInteger(value.total_files) ||
        value.total_files < 0 ||
        value.completed_files > value.total_files))) {
    throw new BenchmarkError(`invalid ${INDEXING_STATUS_METHOD} notification`);
  }
  return {
    state: value.state,
    initial: value.initial,
    epoch: value.epoch,
    generation: value.generation,
    message: value.message,
    completedFiles: value.completed_files,
    totalFiles: value.total_files,
    receivedAt
  };
}

function responseAt(client, id) {
  return client.responses.get(id);
}

function indexingCycleAfter(client, startIndex, initial, subject) {
  const statuses = client.statuses.slice(startIndex);
  if (statuses.length === 0) return undefined;
  const indexing = statuses[0];
  if (indexing.state !== "indexing" || indexing.initial !== initial) {
    throw new BenchmarkError(`${subject} did not begin with its busy status`);
  }
  let terminal;
  const progress = [];
  for (let index = 0; index < statuses.length; index += 1) {
    const status = statuses[index];
    if (status.state === "indexing") {
      if (terminal !== undefined || status.initial !== indexing.initial ||
          status.epoch < indexing.epoch) {
        throw new BenchmarkError(`${subject} emitted an invalid status sequence`);
      }
      progress.push(status);
    } else {
      if (terminal !== undefined || status.initial !== indexing.initial ||
          status.epoch < indexing.epoch) {
        throw new BenchmarkError(`${subject} emitted an invalid status sequence`);
      }
      terminal = status;
    }
  }
  if (terminal === undefined) return undefined;
  if (terminal.state === "failed") {
    throw new BenchmarkError(
      `${subject} failed${terminal.message ? `: ${terminal.message}` : ""}`
    );
  }
  if (!Number.isSafeInteger(terminal.generation)) {
    throw new BenchmarkError(`${subject} ready status omitted its generation`);
  }
  return { indexing, progress, ready: terminal };
}

function progressSummary(cycle) {
  const updates = cycle.progress.filter(
    (status) => status.completedFiles !== undefined
  );
  const latest = updates.at(-1);
  return {
    updates: updates.length,
    completedFiles: latest?.completedFiles,
    totalFiles: latest?.totalFiles
  };
}

async function validateInputs(options) {
  const serverInfo = await stat(options.server).catch(() => undefined);
  if (serverInfo === undefined || !serverInfo.isFile()) {
    throw new BenchmarkError(`native server does not exist: ${options.server}`);
  }
  await access(options.server, fsConstants.X_OK).catch(() => {
    throw new BenchmarkError(`native server is not executable: ${options.server}`);
  });
  const canonicalRoot = await realpath(options.root).catch(() => undefined);
  const rootInfo = canonicalRoot === undefined
    ? undefined
    : await stat(canonicalRoot).catch(() => undefined);
  if (rootInfo === undefined || !rootInfo.isDirectory()) {
    throw new BenchmarkError(`workspace root is not a directory: ${options.root}`);
  }
  options.root = canonicalRoot;
}

async function benchmarkTarget(options) {
  const { filename, relativeFile } = await canonicalTargetInsideRoot(
    options.root, options.file, "--file");
  const source = await readFile(filename, "utf8").catch((cause) => {
    throw new BenchmarkError(`cannot read benchmark target ${filename}: ${cause.message}`);
  });
  const markerOffset = source.indexOf(options.marker);
  if (markerOffset < 0 || source.indexOf(options.marker, markerOffset + 1) >= 0) {
    throw new BenchmarkError(
      `${relativeFile} must contain exactly one ${JSON.stringify(options.marker)}`
    );
  }
  const symbolOffset = markerOffset + options.marker.indexOf(options.symbol);
  const preceding = source.slice(0, symbolOffset);
  const newline = preceding.lastIndexOf("\n");
  return {
    filename,
    relativeFile,
    uri: pathToFileURL(filename).href,
    symbol: options.symbol,
    position: {
      line: preceding.split("\n").length - 1,
      // JavaScript string length is exactly the UTF-16 code-unit count LSP uses.
      character: preceding.slice(newline + 1).length
    }
  };
}

function pathInsideRoot(root, filename, subject) {
  const relativeFile = path.relative(root, filename);
  if (relativeFile === "" || relativeFile === ".." ||
      relativeFile.startsWith(`..${path.sep}`) || path.isAbsolute(relativeFile)) {
    throw new BenchmarkError(`${subject} must identify a file inside --root`);
  }
  return relativeFile;
}

async function canonicalTargetInsideRoot(root, configuredPath, subject) {
  const filename = path.resolve(root, configuredPath);
  pathInsideRoot(root, filename, subject);
  const canonicalFilename = await realpath(filename).catch((cause) => {
    throw new BenchmarkError(
      `cannot resolve ${subject} target ${filename}: ${cause.message}`
    );
  });
  if (path.relative(filename, canonicalFilename) !== "") {
    throw new BenchmarkError(`${subject} target must not traverse symlinks`);
  }
  const relativeFile = pathInsideRoot(root, canonicalFilename, subject);
  const info = await stat(canonicalFilename).catch(() => undefined);
  if (info === undefined || !info.isFile()) {
    throw new BenchmarkError(`${subject} target is not a file: ${canonicalFilename}`);
  }
  return { filename: canonicalFilename, relativeFile };
}

async function benchmarkProbes(options) {
  const result = [];
  for (let index = 0; index < options.probes.length; index += 1) {
    const spec = options.probes[index];
    const match = /^(hover|definition):(.*):([0-9]+):([0-9]+)$/.exec(spec);
    if (match === null || match[2].length === 0) {
      throw new BenchmarkError(
        `invalid --probe ${JSON.stringify(spec)}; expected OP:FILE:LINE:CHAR`
      );
    }
    const line = Number(match[3]);
    const character = Number(match[4]);
    if (!Number.isSafeInteger(line) || !Number.isSafeInteger(character)) {
      throw new BenchmarkError(`invalid --probe position: ${spec}`);
    }
    const { filename, relativeFile } = await canonicalTargetInsideRoot(
      options.root, match[2], "--probe FILE");
    result.push({
      operation: match[1],
      filename,
      relativeFile,
      uri: pathToFileURL(filename).href,
      position: { line, character }
    });
  }
  return result;
}

function clockTicksPerSecond() {
  if (process.platform !== "linux") return undefined;
  const result = spawnSync("getconf", ["CLK_TCK"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  });
  const ticks = Number(result.stdout?.trim());
  if (result.status !== 0 || !Number.isFinite(ticks) || ticks <= 0) {
    throw new BenchmarkError("cannot determine Linux process clock tick rate");
  }
  return ticks;
}

async function processSample(pid, ticksPerSecond) {
  if (process.platform !== "linux" || ticksPerSecond === undefined) {
    return { cpuMs: undefined, peakRssKiB: undefined };
  }
  const [rawStat, status] = await Promise.all([
    readFile(`/proc/${pid}/stat`, "utf8"),
    readFile(`/proc/${pid}/status`, "utf8")
  ]).catch((cause) => {
    throw new BenchmarkError(`cannot sample server process ${pid}: ${cause.message}`);
  });
  const commandEnd = rawStat.lastIndexOf(")");
  if (commandEnd < 0) {
    throw new BenchmarkError("malformed Linux process stat record");
  }
  const fields = rawStat.slice(commandEnd + 1).trim().split(/\s+/);
  const userTicks = Number(fields[11]);
  const systemTicks = Number(fields[12]);
  const rssMatch = /^VmHWM:\s+([0-9]+)\s+kB$/m.exec(status);
  if (!Number.isFinite(userTicks) || !Number.isFinite(systemTicks) ||
      rssMatch === null) {
    throw new BenchmarkError("Linux process resource record is incomplete");
  }
  return {
    cpuMs: (userTicks + systemTicks) * 1000 / ticksPerSecond,
    peakRssKiB: Number(rssMatch[1])
  };
}

function createProcessOutcome(child) {
  return new Promise((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
}

function collectStderr(stream, maximumBytes = 64 * 1024) {
  let contents = Buffer.alloc(0);
  const decoder = new StringDecoder("utf8");
  const profile = new ColdProfileAccumulator();
  let pendingLine = "";
  let discardingOversizedLine = false;
  let profileError;

  function ingestLine(line) {
    if (line.length > MAX_PROFILE_LINE_CHARACTERS) {
      if (profileError === undefined &&
          line.startsWith(STRUCTURED_LOG_PREFIX)) {
        profileError = new BenchmarkError(
          `structured server log line exceeded ${MAX_PROFILE_LINE_CHARACTERS} characters`
        );
      }
      return;
    }
    if (profileError !== undefined ||
        !line.startsWith(STRUCTURED_LOG_PREFIX)) return;
    try {
      const record = JSON.parse(line.slice(STRUCTURED_LOG_PREFIX.length));
      profile.ingest(record);
    } catch (cause) {
      profileError = cause instanceof BenchmarkError
        ? cause
        : new BenchmarkError(
          `invalid structured server log record: ${cause.message}`);
    }
  }

  function ingestText(text, final = false) {
    let offset = 0;
    while (offset < text.length) {
      if (discardingOversizedLine) {
        const newline = text.indexOf("\n", offset);
        if (newline < 0) return;
        discardingOversizedLine = false;
        offset = newline + 1;
        continue;
      }
      const newline = text.indexOf("\n", offset);
      if (newline < 0) {
        pendingLine += text.slice(offset);
        if (pendingLine.length > MAX_PROFILE_LINE_CHARACTERS) {
          ingestLine(pendingLine);
          pendingLine = "";
          discardingOversizedLine = true;
        }
        break;
      }
      let line = pendingLine + text.slice(offset, newline);
      pendingLine = "";
      if (line.endsWith("\r")) line = line.slice(0, -1);
      ingestLine(line);
      offset = newline + 1;
    }
    if (final && !discardingOversizedLine && pendingLine.length > 0) {
      ingestLine(pendingLine);
      pendingLine = "";
    }
  }

  stream.on("data", (chunk) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    contents = Buffer.concat([contents, buffer]);
    if (contents.length > maximumBytes) {
      contents = contents.subarray(contents.length - maximumBytes);
    }
    ingestText(decoder.write(buffer));
  });
  stream.once("end", () => ingestText(decoder.end(), true));
  return {
    tail: () => contents.toString("utf8").trim(),
    coldProfile: () => {
      if (profileError !== undefined) throw profileError;
      return profile.finish();
    }
  };
}

async function startServer(options) {
  const environment = { ...process.env };
  if (environment.TITAN_LS_LUA_PATH === undefined ||
      environment.TITAN_LS_LUA_CPATH === undefined ||
      environment.TITAN_ROOT === undefined) {
    // The server loads its providers and reads target packs, headers and the
    // query worker from TITAN_ROOT even when the Lua paths are explicit.
    const prefix = resolveTitanSdk({ prefix: environment.TITAN_ROOT,
      environment: compilerDiscoveryEnvironment(environment) });
    const luaRoot = path.join(prefix, "share", "lua", "5.5");
    environment.TITAN_ROOT ??= prefix;
    environment.TITAN_PATH_0_7 ??= path.join(prefix, "lib", "titan", "0.7");
    environment.TITAN_LS_LUA_PATH ??= [
      path.join(luaRoot, "?.lua"), path.join(luaRoot, "?", "init.lua")
    ].join(";");
    environment.TITAN_LS_LUA_CPATH ??= path.join(prefix, "lib", "lua", "5.5",
      process.platform === "win32" ? "?.dll" : "?.so");
  }
  environment.TITAN_LANGUAGE_SERVER_LOG_LEVEL = options.logLevel;
  const child = spawn(options.server, [], {
    cwd: options.root,
    env: environment,
    stdio: ["pipe", "pipe", "pipe"]
  });
  const spawned = new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", (cause) => reject(
      new BenchmarkError(`cannot launch native server: ${cause.message}`)
    ));
  });
  await withTimeout(spawned, "native server startup", options.timeoutMs);
  return child;
}

async function terminateOwnedChild(child, outcome) {
  if (child.exitCode !== null || child.signalCode !== null) {
    await outcome;
    return;
  }
  child.stdin.destroy();
  child.kill("SIGTERM");
  try {
    await withTimeout(outcome, "owned server termination", TERMINATION_GRACE_MS);
    return;
  } catch {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
  await withTimeout(outcome, "owned server exit after SIGKILL", TERMINATION_GRACE_MS);
}

function roundMilliseconds(value) {
  return Math.round(value * 1000) / 1000;
}

function definitionSummary(result, target) {
  const location = Array.isArray(result) ? result[0] : result;
  const start = location?.range?.start;
  const found = typeof location?.uri === "string" &&
    Number.isSafeInteger(start?.line) &&
    Number.isSafeInteger(start?.character);
  return {
    found,
    sameFile: found && location.uri === target.uri,
    line: Number.isSafeInteger(start?.line) ? start.line : undefined,
    character: Number.isSafeInteger(start?.character)
      ? start.character
      : undefined
  };
}

async function benchmark(options) {
  await validateInputs(options);
  const target = await benchmarkTarget(options);
  const probes = await benchmarkProbes(options);
  const ticksPerSecond = clockTicksPerSecond();
  const startupStartedAt = performance.now();
  const child = await startServer(options);
  const outcome = createProcessOutcome(child);
  const stderr = collectStderr(child.stderr);
  const client = new ProtocolClient(child, options.timeoutMs);
  let exitedCleanly = false;

  try {
    client.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        processId: process.pid,
        clientInfo: { name: "vscode-titan-benchmark", version: "1" },
        rootPath: options.root,
        rootUri: pathToFileURL(options.root).href,
        capabilities: { general: { positionEncodings: ["utf-16"] } },
        workspaceFolders: [{
          uri: pathToFileURL(options.root).href,
          name: path.basename(options.root)
        }]
      }
    });
    const initialize = await client.response(1, "initialize response");
    if (initialize.result?.capabilities?.positionEncoding !== "utf-16") {
      throw new BenchmarkError("server did not negotiate UTF-16 positions");
    }

    const coldStartResources = await processSample(child.pid, ticksPerSecond);
    const coldSentAt = performance.now();
    const initialStatusStart = client.statuses.length;
    client.send({ jsonrpc: "2.0", method: "initialized", params: {} });
    await client.pumpUntil(() => {
      const status = client.statuses[initialStatusStart];
      return status !== undefined;
    }, "cold indexing busy status");
    const observedInitial = client.statuses[initialStatusStart];
    if (observedInitial.state !== "indexing" || !observedInitial.initial) {
      throw new BenchmarkError("cold indexing did not begin with its busy status");
    }

    const immediateHoverSentAt = performance.now();
    client.send({
      jsonrpc: "2.0",
      id: 2,
      method: "textDocument/hover",
      params: {
        textDocument: { uri: target.uri },
        position: target.position
      }
    });

    await client.pumpUntil(() => {
      const cycle = indexingCycleAfter(
        client, initialStatusStart, true, "cold indexing"
      );
      return responseAt(client, 2) !== undefined &&
        cycle !== undefined;
    }, "cold indexing and immediate hover");
    const immediateHover = await client.response(2, "immediate hover response");
    const initialCycle = indexingCycleAfter(
      client, initialStatusStart, true, "cold indexing"
    );
    if (initialCycle === undefined) {
      throw new BenchmarkError("cold indexing omitted its terminal status");
    }
    const initialIndexing = initialCycle.indexing;
    const initialReady = initialCycle.ready;
    const coldEndResources = await processSample(child.pid, ticksPerSecond);
    if (immediateHover.result !== null) {
      throw new BenchmarkError(
        "immediate hover unexpectedly returned data during initial indexing"
      );
    }
    if (immediateHoverSentAt < initialIndexing.receivedAt) {
      throw new BenchmarkError(
        "immediate hover was sent before the busy status was observed"
      );
    }
    if (immediateHover.receivedAt < initialIndexing.receivedAt ||
        immediateHover.receivedAt >= initialReady.receivedAt) {
      throw new BenchmarkError(
        "immediate hover did not complete within the observed indexing interval"
      );
    }
    if (initialReady.epoch !== initialIndexing.epoch) {
      throw new BenchmarkError(
        "workspace changed while measuring cold indexing"
      );
    }

    const queryStatusStart = client.statuses.length;
    const queryStartResources = await processSample(child.pid, ticksPerSecond);
    const readyQueriesSentAt = performance.now();
    const readyMessages = [
      {
        jsonrpc: "2.0",
        id: 3,
        method: "textDocument/hover",
        params: {
          textDocument: { uri: target.uri },
          position: target.position
        }
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "textDocument/definition",
        params: {
          textDocument: { uri: target.uri },
          position: target.position
        }
      }
    ];
    for (let index = 0; index < probes.length; index += 1) {
      const probe = probes[index];
      readyMessages.push({
        jsonrpc: "2.0",
        id: 10 + index,
        method: `textDocument/${probe.operation}`,
        params: {
          textDocument: { uri: probe.uri },
          position: probe.position
        }
      });
    }
    client.sendTogether(readyMessages);

    await client.pumpUntil(() =>
      responseAt(client, 3) !== undefined &&
        responseAt(client, 4) !== undefined &&
        probes.every((_, index) =>
          responseAt(client, 10 + index) !== undefined),
    "ready queries without refresh");
    const readyHover = await client.response(3, "ready hover response");
    const definition = await client.response(4, "target definition response");
    if (readyHover.result === null) {
      throw new BenchmarkError("ready hover returned no data at the benchmark target");
    }
    const summarizedDefinition = definitionSummary(definition.result, target);
    if (!summarizedDefinition.found) {
      throw new BenchmarkError(
        "target definition returned no location at the benchmark target"
      );
    }
    const probeSummaries = [];
    const queryResponses = [readyHover, definition];
    for (let index = 0; index < probes.length; index += 1) {
      const probe = probes[index];
      const response = await client.response(
        10 + index, `${probe.operation} probe response`);
      if (response.result === null) {
        throw new BenchmarkError(
          `${probe.operation} probe returned no data for ${probe.relativeFile}`
        );
      }
      const summary = {
        operation: probe.operation,
        file: probe.relativeFile,
        position: probe.position,
        latencyMs: roundMilliseconds(
          response.receivedAt - readyQueriesSentAt),
        hasResult: true
      };
      if (probe.operation === "definition") {
        const summarizedProbeDefinition = definitionSummary(
          response.result, probe);
        if (!summarizedProbeDefinition.found) {
          throw new BenchmarkError(
            `definition probe returned no location for ${probe.relativeFile}`
          );
        }
        Object.assign(summary, summarizedProbeDefinition);
      }
      probeSummaries.push(summary);
      queryResponses.push(response);
    }
    const readyQueriesCompletedAt = Math.max(
      ...queryResponses.map((response) => response.receivedAt)
    );
    const queryEndResources = await processSample(child.pid, ticksPerSecond);

    client.send({
      jsonrpc: "2.0",
      id: 5,
      method: "shutdown",
      params: null
    });
    await withTimeout(
      client.response(5, "shutdown response"),
      "shutdown response",
      SHUTDOWN_TIMEOUT_MS
    );
    // The shutdown reply is an ordering barrier: the server has handled and
    // joined every preceding semantic request, and the client has ingested all
    // notifications that preceded that reply. Freeze one count for both the
    // assertion and the report so a late busy notification cannot evade one
    // while appearing in the other.
    const queryIndexingStatuses = client.statuses.length - queryStatusStart;
    client.send({ jsonrpc: "2.0", method: "exit" });
    child.stdin.end();
    const exit = await withTimeout(
      outcome,
      "clean server exit",
      SHUTDOWN_TIMEOUT_MS
    );
    exitedCleanly = exit.code === 0 && exit.signal === null;
    if (!exitedCleanly) {
      throw new BenchmarkError(
        `server exited with code ${exit.code} and signal ${exit.signal}`
      );
    }
    if (queryIndexingStatuses !== 0) {
      throw new BenchmarkError(
        "unchanged semantic queries unexpectedly started indexing"
      );
    }
    const coldProfile = stderr.coldProfile();

    const cpuDelta = coldEndResources.cpuMs === undefined ||
      coldStartResources.cpuMs === undefined
      ? undefined
      : coldEndResources.cpuMs - coldStartResources.cpuMs;
    const queryCpuDelta = queryEndResources.cpuMs === undefined ||
      queryStartResources.cpuMs === undefined
      ? undefined
      : queryEndResources.cpuMs - queryStartResources.cpuMs;
    return {
      server: options.server,
      workspace: options.root,
      logLevel: options.logLevel,
      target: {
        file: target.relativeFile,
        symbol: target.symbol,
        position: target.position
      },
      startup: {
        wallMs: roundMilliseconds(initialize.receivedAt - startupStartedAt),
        childCpuMs: coldStartResources.cpuMs === undefined
          ? undefined
          : roundMilliseconds(coldStartResources.cpuMs),
        peakRssKiB: coldStartResources.peakRssKiB
      },
      coldIndex: {
        wallMs: roundMilliseconds(initialReady.receivedAt - coldSentAt),
        childCpuMs: cpuDelta === undefined
          ? undefined
          : roundMilliseconds(cpuDelta),
        peakRssKiB: coldEndResources.peakRssKiB,
        epoch: initialReady.epoch,
        generation: initialReady.generation,
        progress: progressSummary(initialCycle)
      },
      immediateHover: {
        latencyMs: roundMilliseconds(
          immediateHover.receivedAt - immediateHoverSentAt
        ),
        completedBeforeReady: immediateHover.receivedAt < initialReady.receivedAt,
        returnedNoData: immediateHover.result === null
      },
      readyHover: {
        latencyMs: roundMilliseconds(readyHover.receivedAt - readyQueriesSentAt),
        hasResult: readyHover.result !== null
      },
      targetDefinition: {
        latencyMs: roundMilliseconds(definition.receivedAt - readyQueriesSentAt),
        ...summarizedDefinition
      },
      probes: probeSummaries,
      unchangedRequests: {
        wallMs: roundMilliseconds(
          readyQueriesCompletedAt - readyQueriesSentAt),
        childCpuMs: queryCpuDelta === undefined
          ? undefined
          : roundMilliseconds(queryCpuDelta),
        indexingStatuses: queryIndexingStatuses,
        generation: initialReady.generation
      },
      ...(coldProfile === undefined ? {} : { coldProfile })
    };
  } catch (cause) {
    const diagnostics = stderr.tail();
    if (diagnostics.length > 0 && cause instanceof Error) {
      cause.message = `${cause.message}; server stderr: ${diagnostics}`;
    }
    throw cause;
  } finally {
    if (!exitedCleanly) {
      await terminateOwnedChild(child, outcome).catch(() => undefined);
    }
  }
}

async function main() {
  try {
    const options = parseArguments(process.argv.slice(2));
    const result = await benchmark(options);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    process.stderr.write(`${JSON.stringify({ error: message })}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined &&
    path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}

export { aggregateColdProfile, collectStderr };
