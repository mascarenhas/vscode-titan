import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runShards, serverTestShards, validateShards } from "./run-server-tests.mjs";

const shards = [["server.first_test"], ["server.second_test"]];
const unixShardsOnly = process.platform === "win32" ? "the Windows native aggregate does not use POSIX shell shards" : false;

async function fixture(context, mode = "success") {
  const root = await mkdtemp(path.join(os.tmpdir(), "titan-shard-runner-test-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const binary = path.join(root, "suite");
  const script = path.join(root, "suite.mjs");
  await writeFile(binary, `#!/bin/sh\nunset NODE_TEST_CONTEXT\nexec '${process.execPath}' '${script}' "$@"\n`);
  await writeFile(script, `import { spawn } from "node:child_process";
import { readdir, writeFile } from "node:fs/promises";
import * as path from "node:path";
const root = ${JSON.stringify(root)};
const mode = ${JSON.stringify(mode)};
const owner = process.argv[2].slice("--filter=^".length, -2).replaceAll("%.", ".");
await writeFile(path.join(root, owner + ".started"), JSON.stringify({pid: process.pid, cwd: process.cwd()}));
// Neither worker proceeds until both start, proving actual overlap rather than
// relying on an elapsed-time threshold for the scheduler.
const deadline = Date.now() + 5000;
while ((await readdir(root)).filter((name) => name.endsWith(".started")).length !== 2) {
  if (Date.now() > deadline) throw new Error("other shard never started");
  await new Promise((resolve) => setTimeout(resolve, 10));
}
if (mode === "cancel") {
  const grandchild = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); console.log("descendant ready"); setInterval(() => {}, 1000)'], {stdio: ["ignore", "pipe", "inherit"]});
  grandchild.stdout.once("data", async () => {
    await writeFile(path.join(root, owner + ".descendant"), String(grandchild.pid));
    console.log("[ RUN      ] " + owner + ".test_case");
  });
} else {
  if (mode !== "empty") console.log("[ RUN      ] " + owner + ".test_case");
  if (mode === "failure" && owner === "server.first_test") process.exitCode = 17;
}
`);
  await chmod(binary, 0o755);
  return { root, binary, options: { shards, logs: path.join(root, "logs"), output() {} } };
}

test("shards cover the canonical native test imports once", async () => {
  const source = await readFile(new URL("../src/server/tests.titan", import.meta.url), "utf8");
  validateShards(source);
  assert.throws(() => validateShards(source + '\nlocal missing = import "server.missing_test"'), /cover every import/);
  assert.throws(() => validateShards(source, [serverTestShards[0], [...serverTestShards[1], serverTestShards[0][0]]]), /both shards/);
});

test("runs both shards concurrently in isolated directories and records results", { skip: unixShardsOnly }, async (context) => {
  const { root, binary, options } = await fixture(context);
  const results = await runShards(binary, options);
  assert.equal(results.length, 2);
  assert.ok(results.every((result) => result.code === 0 && result.elapsedSeconds > 0));
  const first = JSON.parse(await readFile(path.join(root, "server.first_test.started"), "utf8"));
  const second = JSON.parse(await readFile(path.join(root, "server.second_test.started"), "utf8"));
  assert.notEqual(first.cwd, second.cwd);
  await assert.rejects(readdir(first.cwd), { code: "ENOENT" });
  await assert.rejects(readdir(second.cwd), { code: "ENOENT" });
  assert.deepEqual(await readdir(options.logs), ["shard-1.log", "shard-2.log", "summary.json"]);
});

test("Make execution targets run the aggregate against the selected SDK only", {
  skip: process.platform === "win32" ? "Windows uses build-windows.mjs instead of the Unix Makefile" : false
}, async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "titan-test-runtime-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "scripts"));
  await mkdir(path.join(root, "src/server"), { recursive: true });
  await writeFile(path.join(root, "scripts/run-server-tests.mjs"),
    await readFile(new URL("./run-server-tests.mjs", import.meta.url)));
  await writeFile(path.join(root, "src/server/tests.titan"), serverTestShards.flat()
    .map((name) => `local ${name.split(".").at(-1)} = import "${name}"\n`).join(""));
  const binary = path.join(root, "suite");
  const script = path.join(root, "suite.mjs");
  await writeFile(binary, `#!/bin/sh\nunset NODE_TEST_CONTEXT\nexec '${process.execPath}' '${script}' "$@"\n`);
  await chmod(binary, 0o755);
  await writeFile(script, `import { writeFile } from "node:fs/promises";
import * as path from "node:path";
const names = ["TITAN_ROOT", "TITAN_PATH_0_7", "TITAN_PATH_0_6", "TITAN_PATH", "TITAN_PREFIX",
  "TITAN_LS_LUA_PATH", "TITAN_LS_LUA_CPATH", "TITAN_ROUTER_WORKER_FIXTURE"];
await writeFile(path.join(${JSON.stringify(root)}, process.pid + ".environment"),
  JSON.stringify(Object.fromEntries(names.map((name) => [name, process.env[name] ?? null]))));
for (const filter of process.argv.slice(2)) {
  const owner = filter.slice("--filter=^".length, -2).replaceAll("%.", ".");
  console.log("[ RUN      ] " + owner + ".test_case");
}
`);
  const prefix = path.join(root, "selected-sdk");
  await mkdir(path.join(prefix, "bin"), { recursive: true });
  await writeFile(path.join(prefix, "bin/titanc"), "#!/bin/sh\nexit 0\n");
  const build = path.join(root, "build");
  for (const ambient of [false, true]) {
    const env = { ...process.env };
    for (const name of ["MAKEFLAGS", "MFLAGS", "MAKELEVEL", "TITAN_PATH_0_7", "TITAN_PATH_0_6", "TITAN_PATH",
      "TITAN_ROOT"]) delete env[name];
    if (ambient) {
      env.TITAN_ROOT = path.join(root, "unrelated-root");
      env.TITAN_PATH_0_7 = path.join(root, "unrelated-versioned");
      env.TITAN_PATH_0_6 = path.join(root, "unrelated-previous");
      env.TITAN_PATH = path.join(root, "unrelated-fallback");
    }
    for (const target of ["server-test-run", "server-test-sharded"]) {
      const result = spawnSync("make", ["--no-print-directory",
        "-f", fileURLToPath(new URL("../Makefile", import.meta.url)),
        "-o", "server-test-build", `TITAN_PREFIX=${prefix}`, `BUILD_ROOT=${build}`, `SERVER_TEST=${binary}`, target],
      { cwd: root, env, encoding: "utf8", timeout: 15_000 });
      assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    }
  }
  const captures = (await readdir(root)).filter((name) => name.endsWith(".environment"));
  assert.equal(captures.length, 6, "two serial executions and four shards must run");
  for (const filename of captures) {
    assert.deepEqual(JSON.parse(await readFile(path.join(root, filename), "utf8")), {
      TITAN_ROOT: prefix, TITAN_PATH_0_7: path.join(prefix, "lib/titan/0.7"),
      TITAN_PATH_0_6: null, TITAN_PATH: null, TITAN_PREFIX: null,
      TITAN_LS_LUA_PATH: `${prefix}/share/lua/5.5/?.lua;${prefix}/share/lua/5.5/?/init.lua`,
      TITAN_LS_LUA_CPATH: `${prefix}/lib/lua/5.5/?.so`,
      TITAN_ROUTER_WORKER_FIXTURE: path.join(build, "native/router_worker_fixture")
    });
  }
});

test("propagates a failed shard while collecting both results", { skip: unixShardsOnly }, async (context) => {
  const { binary, options } = await fixture(context, "failure");
  await assert.rejects(runShards(binary, options), /native shard 1 failed: exit 17/);
  const summary = JSON.parse(await readFile(path.join(options.logs, "summary.json"), "utf8"));
  assert.deepEqual(summary.map((result) => result.code), [17, 0]);
});

test("rejects zero selected tests even when the native runner exits successfully", { skip: unixShardsOnly }, async (context) => {
  const { binary, options } = await fixture(context, "empty");
  await assert.rejects(runShards(binary, options), /test selection mismatch/);
});

test("cancellation terminates both worker process groups", { skip: unixShardsOnly, timeout: 10_000 }, async (context) => {
  const { root, binary, options } = await fixture(context, "cancel");
  const controller = new AbortController();
  let started = 0;
  await assert.rejects(runShards(binary, { ...options, signal: controller.signal,
    output(line) {
      if (line.includes("[ RUN")) {
        started += 1;
        if (started === 2) controller.abort();
      }
    }
  }), /canceled/);
  const descendants = (await readdir(root)).filter((name) => name.endsWith(".descendant"));
  assert.equal(descendants.length, 2);
  for (const filename of descendants) {
    const pid = Number(await readFile(path.join(root, filename), "utf8"));
    // On Linux an orphan can briefly remain as a zombie until init reaps it;
    // either missing or zombie proves it cannot continue executing the fixture.
    try {
      const status = await readFile(`/proc/${pid}/stat`, "utf8");
      assert.match(status, /^\d+ \(.+\) Z /);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
});
