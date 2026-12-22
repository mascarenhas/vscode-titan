import assert from "node:assert/strict";
import { copyFile, mkdir, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  FrameReader, collect, exitOf, frame, launch, makePhysicalTemporaryRoot,
  request, structuredLogRecords, waitForIndexing, withTimeout,
  writeSavedGeneration
} from "./test-server-protocol.mjs";

if (!process.argv[2]) {
  console.error("usage: node scripts/test-workspace-cache.mjs PATH-TO-SERVER");
  process.exit(2);
}

const evidenceDirectory = process.env.TITAN_WORKSPACE_CACHE_EVIDENCE;
const root = await makePhysicalTemporaryRoot("vscode-titan-cache-");
let compilerRoot;
const sourceRoot = path.join(root, "src");
const folderRoot = path.join(sourceRoot, "mathlib");
const consumerFile = path.join(sourceRoot, "consumer.titan");
const providerFile = path.join(folderRoot, "mathlib.titan");
const headerFile = path.join(root, "include", "fixture.h");
const inheritedHeaderFile = path.join(root, "include", "inherited.h");
const configFile = path.join(root, "titan-config.lua");
const unmappedFile = path.join(root, "outside.titan");
const databaseFile = path.join(root, ".titan-ls", "index.sqlite3");
const uri = (filename) => pathToFileURL(filename).href;
const config = [
  'include = { "." }',
  'source_module_roots = { "src" }',
  'extra_ffi_include_dirs = { "include" }',
  ""
].join("\n");
const consumer = (value) => [
  'local provider = import "mathlib.titan"',
  'foreign import "fixture.h"',
  "function answer(): integer",
  "  local number: foreign fixture_int = provider.forty()",
  `  return number + provider.extra() + ffi.FIXTURE_CODE + ${value}`,
  "end",
  ""
].join("\n");
const providerUseColumn = consumer(0).split("\n")[3].indexOf("forty") + 1;
assert(providerUseColumn > 0);
const fixtureHeader = (declaration) => declaration +
  "enum fixture_code { FIXTURE_CODE = INHERITED_CODE + 1 };\n";
const inheritedHeader = (value) =>
  `enum inherited_code { INHERITED_CODE = ${value} };\n`;

async function withServer(label, body, environment = {}) {
  const child = launch(root, "trace", { TITAN_PREFIX: undefined, ...environment });
  const exit = exitOf(child);
  const stderr = collect(child.stderr);
  const responses = new FrameReader(child.stdout);
  let closed = false;
  let nextId = 10;
  const session = {
    child, responses,
    async query(method, params) {
      const response = await request(child, responses, nextId++, method, params, 30_000);
      assert.equal(response.error, undefined, JSON.stringify(response.error));
      return response.result;
    }
  };
  try {
    const initialize = await request(child, responses, 1, "initialize", {}, 30_000);
    assert.equal(initialize.error, undefined);
    child.stdin.write(frame({jsonrpc: "2.0", method: "initialized", params: {}}));
    const ready = await waitForIndexing(responses);
    const result = await body(session, ready);
    const shutdown = await request(child, responses, 2, "shutdown", null, 30_000);
    assert.equal(shutdown.error, undefined);
    child.stdin.end(frame({jsonrpc: "2.0", method: "exit"}));
    assert.deepEqual(await withTimeout(exit, "cache-test server exit", 30_000),
      {code: 0, signal: null});
    closed = true;
    const records = structuredLogRecords(stderr());
    if (evidenceDirectory) {
      await mkdir(evidenceDirectory, {recursive: true});
      await writeFile(path.join(evidenceDirectory, `${label}.stderr.log`), stderr());
    }
    return {records, result};
  } catch (cause) {
    throw new Error(`${label}: ${cause.message}; stderr: ${stderr().toString("utf8")}`,
      {cause});
  } finally {
    if (!closed && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await withTimeout(exit, "failed cache-test server exit", 5_000);
    }
  }
}

async function featureSnapshot(session) {
  const position = {
    textDocument: {uri: uri(consumerFile)},
    position: {line: 3, character: providerUseColumn}
  };
  const definition = await session.query("textDocument/definition", position);
  const publications = session.responses.diagnosticPublications;
  const current = publications.filter((item) => item.uri === uri(consumerFile)).at(-1);
  assert.deepEqual(current?.diagnostics ?? [], [], JSON.stringify(current?.diagnostics));
  const warning = publications.filter((item) => item.uri === uri(unmappedFile)).at(-1);
  assert.ok(warning, "unmapped-source diagnostics were not published");
  assert.equal(warning.diagnostics.length, 1);
  assert.equal(warning.diagnostics[0].code, "unmapped-source");
  assert.deepEqual(definition, {
    uri: uri(providerFile),
    range: {start: {line: 0, character: 9}, end: {line: 0, character: 14}}
  });
  const references = await session.query("textDocument/references", {
    ...position, context: {includeDeclaration: true}
  });
  assert.equal(references.length, 2);
  assert.deepEqual(new Set(references.map((location) => location.uri)),
    new Set([uri(consumerFile), uri(providerFile)]));
  const hover = await session.query("textDocument/hover", position);
  assert.match(hover.contents.value, /forty/);
  assert.match(hover.contents.value, /integer/);
  const folding = await session.query("textDocument/foldingRange", {
    textDocument: {uri: uri(consumerFile)}
  });
  assert.ok(folding.some((range) => range.startLine === 2 && range.endLine === 4));
  return {definition, references, hover, folding, warning};
}

async function failedConsumerSnapshot(session) {
  assert.equal(await session.query("textDocument/hover", {
    textDocument: {uri: uri(consumerFile)}, position: {line: 3, character: providerUseColumn}
  }), null, "invalid configuration retained old consumer semantics");
  const failed = session.responses.diagnosticPublications.filter((item) =>
    item.uri === uri(consumerFile)).at(-1);
  assert.ok(failed?.diagnostics.some((item) => item.severity === 1),
    "configuration B did not exercise an authoritative compiler failure");
  return failed;
}

function initialRecords(records) {
  const start = records.findIndex((record) =>
    record.event === "indexing.chain.start" && record.reason === "initialized");
  assert.ok(start >= 0, "initial indexing chain was not recorded");
  const finish = records.findIndex((record, index) => index > start &&
    record.event === "indexing.chain.complete" && record.chain === records[start].chain);
  assert.ok(finish > start, "initial indexing chain did not finish");
  return {initial: records.slice(0, finish + 1), later: records.slice(finish + 1)};
}

// Every analysis pass names the dirty modules it hands to the compiler; clean
// dependencies stay out of that list.
function checkedModules(records) {
  const passes = records.filter((record) => record.event === "analysis.start");
  assert.equal(passes.some((record) => record.dirty_modules.truncated), false,
    "analysis.start omitted dirty module names");
  return [...new Set(passes.flatMap((record) => record.dirty_modules.sample))].sort();
}

function headerQueries(records) {
  return records.filter((record) => record.event === "compiler.c_query");
}

function queriedModules(records) {
  return [...new Set(headerQueries(records).filter((record) => !record.cached)
    .map((record) => record.module))].sort();
}

function assertWarmInitial(records) {
  assert.deepEqual(checkedModules(records), [], "unchanged restart analyzed a module");
  assert.deepEqual(headerQueries(records), [], "unchanged restart queried a C header");
  const scans = records.filter((record) => record.event === "project.scan.complete");
  assert.ok(scans.length > 0, "warm validation omitted source scan counters");
  for (const scan of scans) {
    for (const field of ["source_content_reads", "source_content_hashes",
      "external_content_reads", "external_content_hashes"]) {
      assert.equal(scan[field], 0, `warm validation performed ${field}`);
    }
  }
}

// A private SDK whose compiler provider is a real copy the test may change;
// every other installed file stays a link to the session SDK.
async function farmCompilerSdk(sdk, farm) {
  async function link(relative) {
    const target = path.join(farm, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await symlink(path.join(sdk, relative), target);
  }
  const library = path.join("lib", "titan", "0.7");
  const native = process.platform === "win32" ? "dll" : "so";
  await mkdir(path.join(farm, library), { recursive: true });
  for (const name of await readdir(path.join(sdk, library))) {
    if (name === `titan-compiler.${native}`) continue;
    // Windows loads DLL providers from real files only.
    if (name.endsWith(".dll")) await copyFile(path.join(sdk, library, name), path.join(farm, library, name));
    else await link(path.join(library, name));
  }
  for (const relative of [path.join("libexec", "titan"), path.join("share", "lua"), path.join("lib", "lua")]) {
    await link(relative);
  }
  const compiler = path.join(farm, library, `titan-compiler.${native}`);
  await copyFile(path.join(sdk, library, `titan-compiler.${native}`), compiler);
  return compiler;
}

function assertCold(records) {
  assert.deepEqual(checkedModules(records), ["consumer", "mathlib"],
    "a cold cache did not analyze the whole project");
  assert.ok(queriedModules(records).includes("consumer"),
    "a cold cache did not query the imported C header");
}

try {
  await mkdir(folderRoot, {recursive: true});
  await mkdir(path.dirname(headerFile));
  await writeFile(configFile, config);
  await writeFile(unmappedFile, "function outside(): integer\n  return 0\nend\n");
  await writeFile(providerFile, "function forty(): integer\n  return 40\nend\n" +
    'foreign import "inherited.h"\n');
  await writeFile(path.join(folderRoot, "extra.titan"),
    "function extra(): integer\n  return 1\nend\n");
  await writeFile(consumerFile, consumer(1));
  await writeFile(headerFile, fixtureHeader("typedef int  fixture_int;\n"));
  await writeFile(inheritedHeaderFile, inheritedHeader(7));
  // An integral timestamp survives Node's Date conversion exactly. The later
  // edit deliberately preserves both this timestamp and the file's size.
  const headerTimestamp = new Date("2020-01-02T03:04:05Z");
  await utimes(headerFile, headerTimestamp, headerTimestamp);
  await utimes(inheritedHeaderFile, headerTimestamp, headerTimestamp);
  const headerBefore = await stat(headerFile);

  const cold = await withServer("cold", featureSnapshot);
  assertCold(cold.records);
  assert.ok((await stat(databaseFile)).size > 0);
  // C-header query answers are memoized in process only; nothing but the
  // database persists below .titan-ls.
  assert.equal(cold.records.find((record) => record.event === "server.start")
    ?.probe_cache_prefix, undefined);

  const warm = await withServer("warm-and-edit", async (session) => {
    assert.deepEqual(await featureSnapshot(session), cold.result);
    await writeSavedGeneration(session.responses, consumerFile, consumer(2));
    assert.deepEqual(await featureSnapshot(session), cold.result);
  });
  const warmPhases = initialRecords(warm.records);
  assertWarmInitial(warmPhases.initial);
  assert.deepEqual(checkedModules(warmPhases.later), ["consumer"],
    "first body edit reanalyzed an unchanged dependency");

  await writeFile(headerFile, fixtureHeader("typedef long fixture_int;\n"));
  await utimes(headerFile, headerTimestamp, headerTimestamp);
  const headerAfter = await stat(headerFile);
  assert.equal(headerAfter.size, headerBefore.size);
  assert.equal(headerAfter.mtimeMs, headerBefore.mtimeMs);
  const preservedHeader = await withServer("preserved-mtime-header", featureSnapshot);
  assert.deepEqual(preservedHeader.result, cold.result);
  assert.ok(checkedModules(preservedHeader.records).includes("consumer"),
    "same-size header edit with a preserved mtime retained stale semantics");
  assert.ok(queriedModules(preservedHeader.records).includes("consumer"),
    "preserved-mtime header edit reused a stale header answer");
  await writeFile(headerFile, fixtureHeader("typedef short fixture_int;\n"));
  await utimes(headerFile, headerTimestamp, new Date(headerTimestamp.getTime() + 1000));
  const changedHeader = await withServer("changed-header", featureSnapshot);
  assert.deepEqual(changedHeader.result, cold.result);
  assert.ok(checkedModules(changedHeader.records).includes("consumer"));
  assert.ok(queriedModules(changedHeader.records).includes("consumer"),
    "changed-mtime header edit reused a stale header answer");

  await writeFile(inheritedHeaderFile, inheritedHeader(9));
  await utimes(inheritedHeaderFile, headerTimestamp,
    new Date(headerTimestamp.getTime() + 1000));
  const changedInheritedHeader = await withServer("changed-inherited-header", featureSnapshot);
  assert.deepEqual(changedInheritedHeader.result, cold.result);
  assert.deepEqual(checkedModules(changedInheritedHeader.records), ["consumer", "mathlib"],
    "inherited C environment edit did not recheck its provider and consumer");
  const warmInheritedHeader = await withServer("warm-inherited-header", featureSnapshot);
  assert.deepEqual(warmInheritedHeader.result, cold.result);
  assertWarmInitial(initialRecords(warmInheritedHeader.records).initial);
  assert.deepEqual(checkedModules(warmInheritedHeader.records), [],
    "unchanged inherited C environment was rechecked after restart");

  const membershipFile = path.join(folderRoot, "membership.titan");
  await withServer("membership-and-recovery", async (session) => {
    await featureSnapshot(session);
    await writeSavedGeneration(session.responses, membershipFile,
      "function added_member(): integer\n  return 3\nend\n");
    const addedHover = await session.query("textDocument/hover", {
      textDocument: {uri: uri(membershipFile)}, position: {line: 0, character: 12}
    });
    assert.match(addedHover.contents.value, /added_member/);
    let epoch = session.responses.lastIndexingEpoch;
    await rm(membershipFile);
    await waitForIndexing(session.responses, "ready", 1, epoch + 1);
    assert.equal(await session.query("textDocument/hover", {
      textDocument: {uri: uri(membershipFile)}, position: {line: 0, character: 12}
    }), null);
    await featureSnapshot(session);
    await writeSavedGeneration(session.responses, configFile,
      "this is invalid Lua\n", "failed");
    await writeSavedGeneration(session.responses, configFile, config);
    await featureSnapshot(session);
  });

  // A completed publication must carry the configuration that produced it.
  // Restore the original configuration while the process is stopped so startup
  // cannot rely on a watcher having observed the transition back from B to A.
  await writeFile(headerFile, fixtureHeader([
    "#ifdef FIXTURE_POINTER",
    "typedef const char *fixture_int;",
    "#else",
    "typedef long fixture_int;",
    "#endif",
    ""
  ].join("\n")));
  const changedConfig = await withServer("changed-config", async (session) => {
    await featureSnapshot(session);
    await writeSavedGeneration(session.responses, configFile,
      config + 'extra_ffi_cppflags = "-DFIXTURE_POINTER"\n');
    return failedConsumerSnapshot(session);
  });
  const publishedConfigurationB = await readFile(databaseFile);
  const unchangedConfig = await withServer("unchanged-config", failedConsumerSnapshot);
  assert.deepEqual(unchangedConfig.result, changedConfig.result);
  assert.equal(unchangedConfig.records.some((record) =>
    record.event === "analysis.start"), false,
  "unchanged restart rechecked a published configuration failure");
  // Test the original B publication directly; the preceding restart must not
  // repair or replace its compatibility metadata before the A validation.
  await writeFile(databaseFile, publishedConfigurationB);
  await writeFile(configFile, config);
  await utimes(consumerFile, headerTimestamp, headerTimestamp);
  const restoredConfig = await withServer("restored-config", featureSnapshot);
  assert.deepEqual(restoredConfig.result, cold.result);
  assert.ok(checkedModules(restoredConfig.records).includes("consumer"),
    "restart reused a completed graph from a different semantic configuration");

  const sourceBefore = await stat(consumerFile);
  await writeFile(consumerFile, consumer(3));
  await utimes(consumerFile, headerTimestamp, headerTimestamp);
  const sourceAfter = await stat(consumerFile);
  assert.equal(sourceAfter.size, sourceBefore.size);
  assert.equal(sourceAfter.mtimeMs, sourceBefore.mtimeMs);
  const preservedSource = await withServer("preserved-mtime-source", featureSnapshot);
  assert.deepEqual(preservedSource.result, cold.result);
  assertWarmInitial(initialRecords(preservedSource.records).initial);
  assert.deepEqual(checkedModules(preservedSource.records), [],
    "unchanged source timestamp caused a content check");
  await utimes(consumerFile, headerTimestamp, new Date(headerTimestamp.getTime() + 1000));
  const changedSource = await withServer("changed-mtime-source", featureSnapshot);
  assert.deepEqual(changedSource.result, cold.result);
  assert.deepEqual(checkedModules(changedSource.records), ["consumer"],
    "changed-mtime source edit did not recheck its module");

  const shadowHeader = path.join(sourceRoot, "fixture.h");
  await writeFile(shadowHeader, "typedef const char *fixture_int;\n");
  const shadow = await withServer("header-search-shadow", failedConsumerSnapshot);
  assert.ok(checkedModules(shadow.records).includes("consumer"),
    "new earlier include candidate did not invalidate the persisted header search");
  await rm(shadowHeader);
  const unshadowed = await withServer("removed-header-shadow", featureSnapshot);
  assert.deepEqual(unshadowed.result, cold.result);
  assert.ok(checkedModules(unshadowed.records).includes("consumer"));

  await writeFile(databaseFile, "deliberately corrupt disposable cache\n");
  const corrupt = await withServer("corrupt-rebuild", featureSnapshot);
  assert.deepEqual(corrupt.result, cold.result);
  assertCold(corrupt.records);
  assert.equal(corrupt.records.some((record) =>
    record.event === "cache.memory_fallback"), false,
  "corrupt cache was not rebuilt on disk");

  const incompatible = await readFile(databaseFile);
  assert.equal(incompatible.subarray(0, 16).toString("binary"), "SQLite format 3\0");
  incompatible.writeUInt32BE(99, 60); // SQLite database header user_version.
  await writeFile(databaseFile, incompatible);
  const schema = await withServer("incompatible-rebuild", featureSnapshot);
  assert.deepEqual(schema.result, cold.result);
  assertCold(schema.records);
  assert.equal(schema.records.some((record) =>
    record.event === "cache.memory_fallback"), false);

  // Exercise the compiler identity across process restarts: the workspace
  // cache follows the stat identity of the loaded titan-compiler provider.
  // Trailing bytes after the shared object leave it loadable.
  assert.ok(process.env.TITAN_ROOT, "the workspace-cache suite needs TITAN_ROOT");
  compilerRoot = await makePhysicalTemporaryRoot("vscode-titan-cache-compiler-");
  const copiedCompiler = await farmCompilerSdk(process.env.TITAN_ROOT, compilerRoot);
  const copiedEnvironment = {
    TITAN_ROOT: compilerRoot,
    TITAN_PATH_0_7: path.join(compilerRoot, "lib", "titan", "0.7")
  };
  const originalCompiler = await readFile(copiedCompiler);
  const suffix = (version) => Buffer.from(`workspace cache compiler identity ${version}`);
  await writeFile(copiedCompiler, Buffer.concat([originalCompiler, suffix("A")]));
  await utimes(copiedCompiler, headerTimestamp, headerTimestamp);
  const compilerBefore = await stat(copiedCompiler);
  const compilerCold = await withServer("compiler-copy-cold", featureSnapshot,
    copiedEnvironment);
  assert.deepEqual(compilerCold.result, cold.result);
  assertCold(compilerCold.records);
  const compilerWarm = await withServer("compiler-copy-warm", featureSnapshot,
    copiedEnvironment);
  assert.deepEqual(compilerWarm.result, cold.result);
  assertWarmInitial(initialRecords(compilerWarm.records).initial);
  await writeFile(copiedCompiler, Buffer.concat([originalCompiler, suffix("B")]));
  await utimes(copiedCompiler, headerTimestamp, headerTimestamp);
  const compilerAfter = await stat(copiedCompiler);
  assert.equal(compilerAfter.size, compilerBefore.size);
  assert.equal(compilerAfter.mtimeMs, compilerBefore.mtimeMs);
  const trustedCompiler = await withServer("trusted-compiler-mtime", featureSnapshot,
    copiedEnvironment);
  assertWarmInitial(initialRecords(trustedCompiler.records).initial);
  assert.deepEqual(checkedModules(trustedCompiler.records), [],
    "unchanged compiler timestamp triggered content validation");
  await utimes(copiedCompiler, headerTimestamp, new Date(headerTimestamp.getTime() + 1000));
  const compilerChanged = await withServer("compiler-content-change", featureSnapshot,
    copiedEnvironment);
  assert.deepEqual(compilerChanged.result, cold.result);
  assertCold(compilerChanged.records);
  assert.deepEqual(checkedModules(compilerChanged.records), ["consumer", "mathlib"],
    "changed-mtime compiler change reused a checked project graph");

  const docProvider = path.join(sourceRoot, "docprovider.titan");
  const docConsumer = path.join(sourceRoot, "docconsumer.titan");
  const documentedSource = (summary) => `--- ${summary} private count.\n` +
    "-- @usage functions.md#named-calls\nlocal function hidden(): integer return 1 end\n";
  await writeFile(docProvider, documentedSource("Before"));
  await writeFile(docConsumer, 'local docs = import "docprovider.titan"\n' +
    'function read(): integer return docs.hidden() end\n');
  const documentedPosition = {textDocument: {uri: uri(docConsumer)},
    position: {line: 1, character: 39}};
  const docEdited = await withServer("saved-private-documentation-edit", async (session) => {
    const before = await session.query("textDocument/hover", documentedPosition);
    assert.match(before.contents.value, /Before private count/);
    await writeSavedGeneration(session.responses, docProvider, documentedSource("Updated"));
    const after = await session.query("textDocument/hover", documentedPosition);
    assert.match(after.contents.value, /Updated private count/,
      "doc-only source import edit retained stale dependent hover");
    assert.doesNotMatch(after.contents.value, /Before private count/);
    return after;
  });
  const docWarm = await withServer("warm-private-documentation", async (session) =>
    session.query("textDocument/hover", documentedPosition));
  assert.deepEqual(docWarm.result, docEdited.result,
    "private declaration documentation changed across warm restart");
  assertWarmInitial(initialRecords(docWarm.records).initial);
  assert.deepEqual(checkedModules(docWarm.records), [],
    "warm documentation lookup rechecked source modules");
  await rm(docConsumer);
  await rm(docProvider);

  await rm(path.dirname(databaseFile), {recursive: true});
  await writeFile(path.dirname(databaseFile), "persistence intentionally unavailable\n");
  const fallback = await withServer("memory-fallback", featureSnapshot);
  assert.deepEqual(fallback.result, cold.result);
  assert.ok(fallback.records.some((record) => record.event === "cache.memory_fallback"));
  assertCold(fallback.records);

  const summary = {
    cold_checked: checkedModules(cold.records),
    cold_indexing_cpu_ms: initialRecords(cold.records).initial.at(-1).cpu_ms,
    warm_indexing_cpu_ms: warmPhases.initial.at(-1).cpu_ms,
    warm_startup_phases: warmPhases.initial.filter((record) =>
      record.event === "cache.startup.phase"),
    first_edit_checked: checkedModules(warmPhases.later),
    preserved_mtime_header_queries: headerQueries(preservedHeader.records),
    changed_header_queries: headerQueries(changedHeader.records),
    compiler_identity: {
      changed_checked: checkedModules(compilerChanged.records),
      preserved_size: compilerAfter.size,
      preserved_mtime_ms: compilerAfter.mtimeMs
    },
    verified: ["feature replay", "folder membership", "failure recovery",
      "configuration publication identity", "compiler content identity",
      "unchanged-mtime source/compiler trust", "preserved-mtime header invalidation",
      "changed-mtime source/header/compiler invalidation",
      "ordered inherited C environment restart and header invalidation",
      "include-search shadowing", "corrupt rebuild", "incompatible rebuild", "memory fallback"]
  };
  if (evidenceDirectory) {
    await writeFile(path.join(evidenceDirectory, "summary.json"),
      JSON.stringify(summary, null, 2) + "\n");
  }
  console.log("native workspace-cache restart transcript passed");
} finally {
  await rm(root, {recursive: true, force: true});
  if (compilerRoot) await rm(compilerRoot, {recursive: true, force: true});
}
