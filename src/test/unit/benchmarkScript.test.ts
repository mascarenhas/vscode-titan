import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

const repositoryRoot = path.resolve(__dirname, "../../../..");
const benchmarkScript = path.join(
  repositoryRoot, "scripts", "benchmark-server.mjs");
const temporaryDirectories: string[] = [];

interface CQueryRow {
  moduleName: string;
  calls: number;
  cachedCalls: number;
  questions: number;
  wallMs: number;
}

interface ColdProfile {
  cQueries: {
    modules: CQueryRow[];
    totals: Omit<CQueryRow, "moduleName">;
  };
}

type AggregateColdProfile = (
  records: Array<Record<string, unknown>>
) => ColdProfile | undefined;

interface StderrCollection {
  tail: () => string;
  coldProfile: () => ColdProfile | undefined;
}

type CollectStderr = (
  stream: PassThrough,
  maximumBytes?: number
) => StderrCollection;

interface BenchmarkExports {
  aggregateColdProfile: AggregateColdProfile;
  collectStderr: CollectStderr;
}

let benchmarkExportsPromise: Promise<BenchmarkExports> | undefined;

async function benchmarkExports(): Promise<BenchmarkExports> {
  benchmarkExportsPromise ??= import(pathToFileURL(benchmarkScript).href)
    .then((module: unknown) => {
      const candidate = module as {
        aggregateColdProfile?: unknown;
        collectStderr?: unknown;
      };
      assert.equal(typeof candidate.aggregateColdProfile, "function");
      assert.equal(typeof candidate.collectStderr, "function");
      return candidate as BenchmarkExports;
    });
  return benchmarkExportsPromise;
}

async function aggregateColdProfile(
  records: Array<Record<string, unknown>>
): Promise<ColdProfile | undefined> {
  return (await benchmarkExports()).aggregateColdProfile(records);
}

function makeSymlinkWorkspace(context: TestContext): { lexicalRoot: string } | undefined {
  const directory = mkdtempSync(path.join(tmpdir(), "vscode-titan-benchmark-"));
  temporaryDirectories.push(directory);
  const physicalRoot = path.join(directory, "physical");
  const lexicalRoot = path.join(directory, "lexical");
  mkdirSync(physicalRoot);
  const target = path.join(physicalRoot, "target.titan");
  const linkedFile = path.join(physicalRoot, "linked.titan");
  writeFileSync(target, "local target = 1\n");
  try {
    symlinkSync(physicalRoot, lexicalRoot, "dir");
    symlinkSync(target, linkedFile, "file");
    realpathSync(lexicalRoot);
    realpathSync(linkedFile);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code ?? "";
    if (process.platform === "win32" && ["EPERM", "EACCES", "UNKNOWN", "ENOSYS"].includes(code)) {
      context.skip("Windows account cannot create or traverse the benchmark fixture symlinks");
      return;
    }
    throw cause;
  }
  return { lexicalRoot };
}

function runValidation(root: string, ...arguments_: string[]) {
  return spawnSync(process.execPath, [
    benchmarkScript,
    "--server", process.execPath,
    "--root", root,
    "--file", "target.titan",
    "--marker", "target",
    "--symbol", "target",
    ...arguments_
  ], {
    encoding: "utf8",
    timeout: 5_000
  });
}

function reportedError(result: ReturnType<typeof runValidation>): string {
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 1, result.stderr);
  const output = JSON.parse(result.stderr.trim()) as { error?: unknown };
  assert.equal(typeof output.error, "string");
  return output.error as string;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe("language-server benchmark input validation", () => {
  test("canonicalizes the workspace root and rejects a symlinked target", (context) => {
    const workspace = makeSymlinkWorkspace(context);
    if (!workspace) return;
    const { lexicalRoot } = workspace;

    const result = runValidation(
      lexicalRoot,
      "--file", "linked.titan"
    );

    assert.match(reportedError(result), /--file target must not traverse symlinks/);
  });

  test("rejects a probe that reaches its file through a symlink", (context) => {
    const workspace = makeSymlinkWorkspace(context);
    if (!workspace) return;
    const { lexicalRoot } = workspace;

    const result = runValidation(
      lexicalRoot,
      "--probe", "hover:linked.titan:0:6"
    );

    assert.match(
      reportedError(result),
      /--probe FILE target must not traverse symlinks/
    );
  });
});

describe("language-server cold profile aggregation", () => {
  const query = (module: string, questions: number, cached: boolean, wallMs: number) => ({
    event: "compiler.c_query", level: "debug", module, questions, cached, wall_ms: wallMs
  });

  test("aggregates C query-worker calls per module and sorts by wall time", async () => {
    const profile = await aggregateColdProfile([
      { event: "server.start", cpu_ms: 10 },
      query("project.small", 2, false, 1.25),
      query("project.large", 5, false, 10.5),
      query("project.large", 5, true, 0.25),
      { event: "compiler.scheduler.wait", module: "project.large", wall_ms: 99 },
      query("project.small", 1, true, 0.125)
    ]);
    assert.deepEqual(profile, {
      cQueries: {
        modules: [
          { moduleName: "project.large", calls: 2, cachedCalls: 1, questions: 10, wallMs: 10.75 },
          { moduleName: "project.small", calls: 2, cachedCalls: 1, questions: 3, wallMs: 1.375 }
        ],
        totals: { calls: 4, cachedCalls: 2, questions: 13, wallMs: 12.125 }
      }
    });
  });

  test("breaks wall-time ties by module name", async () => {
    const profile = await aggregateColdProfile([
      query("project.b", 1, false, 2), query("project.a", 1, false, 2)
    ]);
    assert.deepEqual(profile?.cQueries.modules.map((row) => row.moduleName), ["project.a", "project.b"]);
  });

  test("omits an absent profile and rejects invalid query records", async () => {
    assert.equal(await aggregateColdProfile([
      { event: "server.start", cpu_ms: 10 },
      { event: "compiler.c_probe.cache", module_name: "retired" }
    ]), undefined);
    await assert.rejects(aggregateColdProfile([query("", 1, false, 1)]),
      /compiler\.c_query field module must be a nonempty string/);
    await assert.rejects(aggregateColdProfile([query("project.bad", -1, false, 1)]),
      /compiler\.c_query field questions must be a nonnegative integer/);
    await assert.rejects(aggregateColdProfile([query("project.bad", 1.5, false, 1)]),
      /compiler\.c_query field questions must be a nonnegative integer/);
    await assert.rejects(aggregateColdProfile([{ ...query("project.bad", 1, false, 1), cached: "yes" }]),
      /compiler\.c_query field cached must be a boolean/);
    await assert.rejects(aggregateColdProfile([query("project.bad", 1, false, Number.NaN)]),
      /compiler\.c_query field wall_ms must be a finite nonnegative number/);
  });

  test("collects the profile from chunked structured stderr", async () => {
    const { collectStderr } = await benchmarkExports();
    const stream = new PassThrough();
    const collected = collectStderr(stream);
    const lines = [
      "native dependency noise\n",
      `titan-language-server ${JSON.stringify(query("project.chunked", 3, false, 4))}\r\n`,
      `titan-language-server ${JSON.stringify(query("project.chunked", 3, true, 1))}`
    ].join("");
    stream.write(lines.slice(0, 40));
    stream.end(lines.slice(40));
    await once(stream, "end");
    assert.deepEqual(collected.coldProfile()?.cQueries.totals,
      { calls: 2, cachedCalls: 1, questions: 6, wallMs: 5 });
  });

  test("rejects oversized structured profile lines independent of chunking",
  async () => {
    const { collectStderr } = await benchmarkExports();
    const oversized = `titan-language-server ${JSON.stringify({
      ...query("project.oversized", 1, false, 1),
      padding: "x".repeat(1_100_000)
    })}\n`;

    for (const split of [undefined, 128]) {
      const stream = new PassThrough();
      const collected = collectStderr(stream);
      if (split === undefined) {
        stream.end(oversized);
      } else {
        stream.write(oversized.slice(0, split));
        stream.end(oversized.slice(split));
      }
      await once(stream, "end");
      assert.throws(
        () => collected.coldProfile(),
        /structured server log line exceeded 1048576 characters/
      );
    }
  });
});
