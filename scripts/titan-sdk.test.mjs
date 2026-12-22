import assert from "node:assert/strict";
import test from "node:test";
import { compilerDiscoveryEnvironment, findWindowsCompiler, resolveTitanSdk } from "./titan-sdk.mjs";

test("explicit SDK overrides PATH without invoking a compiler", () => {
  const run = () => assert.fail("explicit SDK must not query PATH");
  assert.equal(resolveTitanSdk({ platform: "linux", prefix: "/opt/titan", environment: { TITAN_PREFIX: "/other" }, run }), "/opt/titan");
  assert.equal(resolveTitanSdk({ platform: "win32", environment: { Titan_Prefix: "C:\\Titan SDK" }, run }), "C:\\Titan SDK");
});

test("PATH compiler reports its SDK independently of Lua and probe overrides", () => {
  const environment = { PATH: "/selected/bin", TITAN_PREFIX: "", TITAN_ROOT: "/wrong",
    LUA_PATH: "/wrong", LUA_CPATH_5_5: "/wrong", LUA_INIT_5_5: "wrong", TITAN_PATH_0_7: "/wrong",
    TITAN_PATH_0_6: "/wrong", TITAN_PATH: "/wrong", CC: "clang" };
  const prefix = resolveTitanSdk({ platform: "linux", environment, run(command, args, options) {
    assert.equal(command, "titanc");
    assert.deepEqual(args, ["--print-root"]);
    assert.deepEqual(options.env, { PATH: "/selected/bin", CC: "clang" });
    assert.equal(options.shell, false);
    return { status: 0, stdout: "/actual/sdk with spaces\n" };
  } });
  assert.equal(prefix, "/actual/sdk with spaces");
});

test("Windows PATH lookup honors case-insensitive variables and PATHEXT order", () => {
  const tried = [];
  const compiler = findWindowsCompiler({ Path: '"C:\\Other";C:\\Titan SDK\\bin', PathExt: ".BAT;.EXE" }, (filename) => {
    tried.push(filename);
    return filename === "C:\\Titan SDK\\bin\\titanc.EXE";
  });
  assert.equal(compiler, "C:\\Titan SDK\\bin\\titanc.EXE");
  assert.deepEqual(tried.slice(0, 2), ["C:\\Other\\titanc.BAT", "C:\\Other\\titanc.EXE"]);
});

test("Windows PATH discovery runs the compiler program directly", () => {
  const prefix = resolveTitanSdk({ platform: "win32", environment: { Path: "C:\\Titan SDK\\bin" },
    findCompiler: () => "D:\\Moved Titan\\bin\\titanc.EXE",
    run(command, args, options) {
      assert.equal(command, "D:\\Moved Titan\\bin\\titanc.EXE");
      assert.deepEqual(args, ["--print-root"]);
      assert.equal(options.shell, false);
      return { status: 0, stdout: "D:/Moved Titan\r\n" };
    } });
  assert.equal(prefix, "D:\\Moved Titan");
});

test("discovery failures are actionable and malformed output is rejected", () => {
  const environment = {};
  assert.throws(() => resolveTitanSdk({ platform: "linux", environment, run: () => ({ error: new Error("ENOENT") }) }), /set TITAN_PREFIX/);
  assert.throws(() => resolveTitanSdk({ platform: "linux", environment, run: () => ({ status: 2, stderr: "unknown option" }) }), /unknown option/);
  for (const stdout of ["", "relative\n", "/sdk\nnoise\n", "/sdk\0\n"]) {
    assert.throws(() => resolveTitanSdk({ platform: "linux", environment, run: () => ({ status: 0, stdout }) }), /one absolute/);
  }
  assert.deepEqual(compilerDiscoveryEnvironment({ Path: "selected", tItAn_RoOt: "wrong", tItAn_PaTh_0_7: "wrong" }), { Path: "selected" });
});

test("a rejected root query fails once, naming the required series", () => {
  for (const platform of ["linux", "win32"]) {
    let calls = 0;
    assert.throws(() => resolveTitanSdk({ platform, environment: {},
      findCompiler: () => "C:\\Titan SDK\\bin\\titanc.exe",
      run(command, args) {
        calls += 1;
        assert.deepEqual(args, ["--print-root"]);
        return { status: 2, stderr: "titanc: unknown option: --print-root\n" };
      } }), /unknown option: --print-root.*Titan 0[.]7 SDK/);
    assert.equal(calls, 1);
  }
});

test("root-query startup errors and malformed successes are reported once", () => {
  for (const result of [
    { error: new Error("ENOENT") },
    { status: 1, stderr: "cannot locate the Titan installation root" },
    { status: 0, stdout: "relative\n" }
  ]) {
    let calls = 0;
    assert.throws(() => resolveTitanSdk({ platform: "linux", environment: {}, run(command, args) {
      calls += 1;
      assert.deepEqual(args, ["--print-root"]);
      return result;
    } }));
    assert.equal(calls, 1);
  }
});

test("Windows prefix queries preserve extended path components", () => {
  const prefix = "\\\\?\\C:\\SDK\\literal\\..\\Titan";
  assert.equal(resolveTitanSdk({ platform: "win32", environment: {},
    findCompiler: () => "C:\\SDK\\titanc.exe",
    run: () => ({ status: 0, stdout: prefix + "\r\n" })
  }), prefix);
});
