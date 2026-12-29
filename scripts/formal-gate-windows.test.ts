import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { spawnRecorder } from "./formal/crosscheck-runner.mjs";
import {
  createTlaTsCommand,
  loadManifest,
  parseCheckOutput,
  parseCrosscheckOutput,
  parseMutationOutput,
  parseTlaTsOutput,
} from "./formal/formal-gate.mjs";
import {
  isWindowsBatchFile,
  quoteWindowsBatchToken,
  resolveFormalCommandLaunch,
  resolvePnpmJsEntrypoint,
  resolveWindowsComSpec,
  spawnFormalProcess,
  spawnSyncFormalProcess,
} from "./formal/process-spawn.mjs";
import { buildBaseConfig, parseTlcConfig } from "./formal/tlc-rules.mjs";
import {
  applyMutationReplacements,
  validateMutationsManifest,
} from "./formal/tlc-runner.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

interface RecordedSpawnCall {
  readonly command: string;
  readonly args: string[];
  readonly options: Record<string, unknown>;
}

class FakeChildProcess extends EventEmitter {
  pid: number | undefined;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killSignals: Array<string | undefined> = [];
  private readonly killResult: boolean;

  constructor(pid: number | undefined, killResult = true) {
    super();
    this.pid = pid;
    this.killResult = killResult;
  }

  kill(signal?: string): boolean {
    this.killSignals.push(signal);
    return this.killResult;
  }

  unref(): void {
    // No-op stub for unref().
  }
}

function createFakeChild(pid?: number, killResult = true): FakeChildProcess {
  return new FakeChildProcess(pid, killResult);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String(error.code)
        : "";
    return code === "EPERM";
  }
}

describe("formal gate Windows CRLF resilience", () => {
  it("pins *.tla and *.cfg to LF in .gitattributes", () => {
    const gitattributes = readFileSync(
      path.join(REPO_ROOT, ".gitattributes"),
      "utf8",
    );
    const lines = gitattributes.split(/\r?\n/).map((line) => line.trim());
    expect(lines).toContain("*.tla text eol=lf");
    expect(lines).toContain("*.cfg text eol=lf");
  });

  it("matches all real repository mutations on CRLF .tla checkouts and normalizes output to LF", () => {
    const manifest = JSON.parse(
      readFileSync(
        path.join(REPO_ROOT, "scripts/formal/formal-gate.manifest.json"),
        "utf8",
      ),
    );
    const expectedPerModelCounts: Record<string, number> = {};
    let expectedTotalMutations = 0;

    for (const entry of manifest.models) {
      if (entry.mutations === undefined || entry.mutations === null) {
        continue;
      }
      expect(
        Object.hasOwn(expectedPerModelCounts, entry.id),
        `${entry.id}: duplicate model id in formal-gate.manifest.json`,
      ).toBe(false);
      const mutationsManifest = JSON.parse(
        readFileSync(path.join(REPO_ROOT, entry.mutations), "utf8"),
      );
      expect(
        Array.isArray(mutationsManifest.mutations),
        `${entry.id}: mutations manifest must define a mutations array`,
      ).toBe(true);
      expect(
        mutationsManifest.mutations.length,
        `${entry.id}: mutations manifest must define at least 1 mutation`,
      ).toBeGreaterThanOrEqual(1);
      expectedPerModelCounts[entry.id] = mutationsManifest.mutations.length;
      expectedTotalMutations += mutationsManifest.mutations.length;
    }

    expect(Object.keys(expectedPerModelCounts).length).toBeGreaterThanOrEqual(
      3,
    );
    expect(expectedTotalMutations).toBeGreaterThanOrEqual(27);

    const gateManifest = loadManifest();
    const tempDir = mkdtempSync(path.join(tmpdir(), "linger-formal-crlf-"));
    let totalMutations = 0;
    const perModelCounts: Record<string, number> = {};

    try {
      for (const entry of gateManifest.models) {
        if (entry.mutations === undefined || entry.mutations === null) {
          continue;
        }
        const mutationsManifest = JSON.parse(
          readFileSync(path.join(REPO_ROOT, entry.mutations), "utf8"),
        );
        const specPath = path.join(
          REPO_ROOT,
          entry.skill,
          `${mutationsManifest.module}.tla`,
        );
        const lfSpec = readFileSync(specPath, "utf8").replace(/\r\n?/g, "\n");
        const crlfSpec = lfSpec.replace(/\n/g, "\r\n");
        const crlfFile = path.join(tempDir, `${mutationsManifest.module}.tla`);
        writeFileSync(crlfFile, crlfSpec, "utf8");

        const diskCrlfSpec = readFileSync(crlfFile, "utf8");
        expect(diskCrlfSpec).toContain("\r\n");

        let modelMatches = 0;
        for (const mutation of mutationsManifest.mutations) {
          const fromLf = applyMutationReplacements(lfSpec, mutation);
          const fromCrlf = applyMutationReplacements(diskCrlfSpec, mutation);
          expect(fromCrlf, `${entry.id}:${mutation.id}`).toBe(fromLf);
          expect(fromCrlf).not.toContain("\r");
          expect(fromCrlf).not.toBe(lfSpec);

          const crlfMutation = {
            ...mutation,
            replacements: mutation.replacements.map(
              (rep: { find: string; replace: string }) => ({
                find: rep.find.replace(/\n/g, "\r\n"),
                replace: rep.replace.replace(/\n/g, "\r\n"),
              }),
            ),
          };
          const fromCrlfMutation = applyMutationReplacements(
            diskCrlfSpec,
            crlfMutation,
          );
          expect(fromCrlfMutation, `${entry.id}:${mutation.id} crlf rep`).toBe(
            fromLf,
          );
          expect(fromCrlfMutation).not.toContain("\r");

          modelMatches += 1;
          totalMutations += 1;
        }

        perModelCounts[entry.id] = modelMatches;
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    expect(Object.keys(perModelCounts).sort()).toEqual(
      Object.keys(expectedPerModelCounts).sort(),
    );
    expect(perModelCounts).toEqual(expectedPerModelCounts);
    expect(totalMutations).toBe(expectedTotalMutations);
    expect(totalMutations).toBeGreaterThanOrEqual(27);
  });

  it("still rejects 0-match, multi-match, empty find, and CRLF-only no-op mutations fail-closed", () => {
    const crlfSpec = "Init ==\r\n  /\\ x = 0\r\n  /\\ y = 0\r\n";

    expect(() =>
      applyMutationReplacements(crlfSpec, {
        id: "zero-match",
        replacements: [{ find: "/\\ z = 0", replace: "/\\ z = 1" }],
      }),
    ).toThrow(/matched 0 time\(s\)/);

    expect(() =>
      applyMutationReplacements("A == x = 0\r\nB == x = 0\r\n", {
        id: "multi-match",
        replacements: [{ find: "x = 0", replace: "x = 1" }],
      }),
    ).toThrow(/matched 2 time\(s\)/);

    expect(() =>
      applyMutationReplacements(crlfSpec, {
        id: "empty-find",
        replacements: [{ find: "", replace: "x" }],
      }),
    ).toThrow(/non-empty find pattern/);

    const crOnlySpec = "Init ==\rx = 0\rNext ==\rx' = 1\r";
    expect(
      applyMutationReplacements(crOnlySpec, {
        id: "cr-only",
        replacements: [{ find: "Init ==\nx = 0", replace: "Init ==\nx = 2" }],
      }),
    ).toBe("Init ==\nx = 2\nNext ==\nx' = 1\n");

    const parsedCfg = parseTlcConfig(
      "SPECIFICATION Spec\r\nINVARIANT Safe\r\nCHECK_DEADLOCK TRUE\r\n",
    );
    const noopErrors = validateMutationsManifest(
      {
        schemaVersion: 1,
        mutations: [
          {
            id: "crlf-noop",
            description: "only changes CRLF to LF",
            expectedViolation: "Safe",
            replacements: [{ find: "a\r\nb", replace: "a\nb" }],
          },
        ],
      },
      parsedCfg,
    );
    expect(noopErrors).toEqual(
      expect.arrayContaining([expect.stringContaining("is a no-op")]),
    );
  });

  it("parses all real repository .cfg files identically under CRLF and emits LF base configs", () => {
    const gateManifest = loadManifest();
    for (const entry of gateManifest.models) {
      const lfCfg = readFileSync(
        path.join(REPO_ROOT, entry.config),
        "utf8",
      ).replace(/\r\n?/g, "\n");
      const crlfCfg = lfCfg.replace(/\n/g, "\r\n");

      const parsedLf = parseTlcConfig(lfCfg);
      const parsedCrlf = parseTlcConfig(crlfCfg);
      expect(parsedCrlf, entry.id).toEqual(parsedLf);

      const baseCrlf = buildBaseConfig(parsedCrlf);
      expect(baseCrlf).toBe(buildBaseConfig(parsedLf));
      expect(baseCrlf).not.toContain("\r");
    }
  });

  it("parses formal-gate child outputs with CRLF line endings", () => {
    const check = parseCheckOutput(
      [
        "Demo (TLC v1.7.4, 1 invariant(s) + NoDeadlock)",
        "PASS  NoDeadlock",
        "PASS  Safety",
        "Explored 10 distinct states (15 generated, 0 left on queue).",
        "Coverage: 2/2 actions hit (0 dead actions).",
        "Verdict: PASS",
      ].join("\r\n") + "\r\n",
    );
    expect(check.passed).toEqual(["NoDeadlock", "Safety"]);
    expect(check.verdict).toBe("PASS");
    expect(check.actionCoverage).toEqual({ hit: 2, total: 2, dead: 0 });

    const mut = parseMutationOutput(
      [
        "KILLED  m1 -> Safety (COUNTEREXAMPLE, 10 distinct states, 2 steps)",
        "Killed 1/1 mutations.",
      ].join("\r\n") + "\r\n",
    );
    expect(mut.killed).toEqual([{ id: "m1", violation: "Safety" }]);
    expect(mut.summary).toEqual({ killed: 1, total: 1 });

    const cc = parseCrosscheckOutput(
      `Verdict: PASS\r\nCROSSCHECK_REPORT {"verdict":"PASS","totalTraces":3}\r\n`,
    );
    expect(cc.verdict).toBe("PASS");
    expect(cc.report).toEqual({ verdict: "PASS", totalTraces: 3 });

    const tlaTs = parseTlaTsOutput(
      [
        "TLC2 Version 0.0.22 (rev: tla-ts)",
        "Model checking completed. No error has been found.",
        "37 states generated, 26 distinct states found, 0 states left on queue.",
      ].join("\r\n") + "\r\n",
    );
    expect(tlaTs.complete).toBe(true);
    expect(tlaTs.states).toEqual({ generated: 37, distinct: 26, left: 0 });
  });
});

describe("formal gate Windows Node 26 .cmd/.bat spawn safety", () => {
  it("invokes pnpm.cjs directly via node when npm_execpath points to a regular pnpm JS file", async () => {
    const calls: RecordedSpawnCall[] = [];
    const pnpmJs = "C:\\Users\\ci\\AppData\\Local\\pnpm\\dist\\pnpm.cjs";
    const result = await spawnRecorder(["pnpm", "exec", "vitest", "run"], {
      platform: "win32",
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      env: { npm_execpath: pnpmJs },
      existsSync: (candidate: string) => candidate === pnpmJs,
      spawnImpl: (
        command: string,
        args: string[],
        options: Record<string, unknown>,
      ) => {
        calls.push({ command, args, options });
        const child = createFakeChild(4242);
        queueMicrotask(() => {
          child.stdout.emit("data", Buffer.from("ok\n"));
          child.emit("close", 0);
        });
        return child;
      },
    });

    expect(result).toMatchObject({
      exitCode: 0,
      stdout: "ok\n",
      error: undefined,
      timedOut: false,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: [pnpmJs, "exec", "vitest", "run"],
      options: {
        shell: false,
        windowsHide: true,
      },
    });
    expect(calls[0]!.options.windowsVerbatimArguments).toBeUndefined();
  });

  it("rejects directories named pnpm.cjs and bogus pnpm.cmjs names in resolvePnpmJsEntrypoint", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "linger-pnpm-entry-"));
    try {
      const dirAsPnpmCjs = path.join(tempDir, "pnpm.cjs");
      mkdirSync(dirAsPnpmCjs);

      const cmjsFile = path.join(tempDir, "pnpm.cmjs");
      writeFileSync(cmjsFile, "// invalid extension\n", "utf8");

      const validFiles = ["pnpm.js", "pnpm.mjs"].map((name) => {
        const target = path.join(tempDir, name);
        writeFileSync(target, "// valid\n", "utf8");
        return target;
      });
      const nestedDir = path.join(tempDir, "nested");
      mkdirSync(nestedDir);
      const realPnpmCjs = path.join(nestedDir, "pnpm.cjs");
      writeFileSync(realPnpmCjs, "// valid cjs\n", "utf8");

      expect(
        resolvePnpmJsEntrypoint({ npm_execpath: dirAsPnpmCjs }),
      ).toBeUndefined();
      expect(
        resolvePnpmJsEntrypoint({ npm_execpath: cmjsFile }),
      ).toBeUndefined();
      for (const target of [...validFiles, realPnpmCjs]) {
        expect(resolvePnpmJsEntrypoint({ npm_execpath: target })).toBe(target);
      }

      const fallbackLaunch = resolveFormalCommandLaunch(["pnpm", "--version"], {
        platform: "win32",
        env: { npm_execpath: dirAsPnpmCjs, SystemRoot: "C:\\Windows" },
      });
      expect(fallbackLaunch.command).toBe("C:\\Windows\\System32\\cmd.exe");
      expect(fallbackLaunch.args).toEqual([
        "/d",
        "/s",
        "/c",
        '"pnpm.cmd --version"',
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("never spawns raw pnpm.cmd with shell: false on win32 and routes .cmd/.bat shims via ComSpec /d /s /c", async () => {
    const calls: RecordedSpawnCall[] = [];
    const result = await spawnRecorder(
      [
        "pnpm",
        "--filter",
        "@linger/node-services",
        "exec",
        "vitest",
        "run",
        "--count=1",
      ],
      {
        platform: "win32",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        env: {
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          npm_execpath:
            "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
        },
        existsSync: () => true,
        spawnImpl: (
          command: string,
          args: string[],
          options: Record<string, unknown>,
        ) => {
          calls.push({ command, args, options });
          const child = createFakeChild(1001);
          queueMicrotask(() => child.emit("close", 0));
          return child;
        },
      },
    );

    expect(result.exitCode).toBe(0);
    expect(result.error).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(calls[0]!.command.toLowerCase()).not.toBe("pnpm.cmd");
    expect(calls[0]!.args).toEqual([
      "/d",
      "/s",
      "/c",
      '"pnpm.cmd --filter @linger/node-services exec vitest run "--count=1""',
    ]);
    expect(calls[0]!.options).toMatchObject({
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: true,
    });

    const explicitCmd = resolveFormalCommandLaunch(
      [
        "C:\\Program Files\\linger\\node_modules\\.bin\\tla.cmd",
        "C:\\Users\\Ada Lovelace\\model.tla.ts",
        "-seed",
        "20261219",
      ],
      { platform: "win32", env: {} },
    );
    expect(explicitCmd).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      fallbackCommand: "cmd.exe",
      args: [
        "/d",
        "/s",
        "/c",
        '""C:\\Program Files\\linger\\node_modules\\.bin\\tla.cmd" "C:\\Users\\Ada Lovelace\\model.tla.ts" -seed 20261219"',
      ],
      shell: false,
      windowsVerbatimArguments: true,
    });

    expect(isWindowsBatchFile("tool.cmd")).toBe(true);
    expect(isWindowsBatchFile("TOOL.BAT")).toBe(true);
    expect(isWindowsBatchFile("tool.cmd. ")).toBe(true);
    expect(isWindowsBatchFile("go.exe")).toBe(false);
    expect(quoteWindowsBatchToken("C:\\dir with space\\")).toBe(
      '"C:\\dir with space\\\\"',
    );
  });

  it("allows parenthesized C:\\Program Files (x86) batch commands and arguments with double-quoted cmd.exe /d /s /c", async () => {
    const calls: RecordedSpawnCall[] = [];
    const result = await spawnRecorder(
      [
        "C:\\Program Files (x86)\\nodejs\\pnpm.cmd",
        "exec",
        "C:\\Program Files (x86)\\app\\trace.jsonl",
      ],
      {
        platform: "win32",
        env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        spawnImpl: (
          command: string,
          args: string[],
          options: Record<string, unknown>,
        ) => {
          calls.push({ command, args, options });
          const child = createFakeChild(2026);
          queueMicrotask(() => child.emit("close", 0));
          return child;
        },
      },
    );

    expect(result.exitCode).toBe(0);
    expect(result.error).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: [
        "/d",
        "/s",
        "/c",
        '""C:\\Program Files (x86)\\nodejs\\pnpm.cmd" exec "C:\\Program Files (x86)\\app\\trace.jsonl""',
      ],
      options: {
        cwd: undefined,
        env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsVerbatimArguments: true,
        windowsHide: true,
      },
    });

    expect(quoteWindowsBatchToken("")).toBe('""');
    expect(quoteWindowsBatchToken("a;b")).toBe('"a;b"');
    expect(quoteWindowsBatchToken("a,b")).toBe('"a,b"');
    expect(quoteWindowsBatchToken("a=b")).toBe('"a=b"');
    expect(quoteWindowsBatchToken("(x86)")).toBe('"(x86)"');
  });

  it("ignores relative or traversal ComSpec and falls back once to cmd.exe on ENOENT", async () => {
    expect(
      resolveWindowsComSpec({
        ComSpec: ".\\cmd.exe",
        SystemRoot: "D:\\WinNT",
      }),
    ).toBe("D:\\WinNT\\System32\\cmd.exe");
    expect(
      resolveWindowsComSpec({
        ComSpec: "cmd.exe",
        windir: "E:\\Windows",
      }),
    ).toBe("E:\\Windows\\System32\\cmd.exe");
    expect(
      resolveWindowsComSpec({
        ComSpec: "C:\\Windows\\..\\evil\\cmd.exe",
      }),
    ).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(
      resolveWindowsComSpec({
        ComSpec: "\\\\attacker\\share\\cmd.exe",
      }),
    ).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(
      resolveWindowsComSpec({
        ComSpec: "\\Windows\\System32\\cmd.exe",
      }),
    ).toBe("C:\\Windows\\System32\\cmd.exe");

    const enoent = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    const syncThrowCalls: RecordedSpawnCall[] = [];
    const fallbackAfterSyncThrow = await spawnRecorder(["pnpm", "--version"], {
      platform: "win32",
      env: { ComSpec: "D:\\Missing\\cmd.exe" },
      spawnImpl: (
        command: string,
        args: string[],
        options: Record<string, unknown>,
      ) => {
        syncThrowCalls.push({ command, args, options });
        if (command === "D:\\Missing\\cmd.exe") {
          throw enoent;
        }
        const child = createFakeChild(5150);
        queueMicrotask(() => {
          child.stdout.emit("data", Buffer.from("10.0.0\n"));
          child.emit("close", 0);
        });
        return child;
      },
    });
    expect(fallbackAfterSyncThrow).toMatchObject({
      exitCode: 0,
      stdout: "10.0.0\n",
      error: undefined,
    });
    expect(syncThrowCalls.map((call) => call.command)).toEqual([
      "D:\\Missing\\cmd.exe",
      "cmd.exe",
    ]);
    expect(syncThrowCalls[1]!.args).toEqual(syncThrowCalls[0]!.args);
    expect(syncThrowCalls[1]!.options).toEqual(syncThrowCalls[0]!.options);

    const asyncErrorCalls: RecordedSpawnCall[] = [];
    const fallbackAfterAsyncError = await spawnRecorder(["pnpm", "--version"], {
      platform: "win32",
      env: { ComSpec: "D:\\Missing\\cmd.exe" },
      spawnImpl: (
        command: string,
        args: string[],
        options: Record<string, unknown>,
      ) => {
        asyncErrorCalls.push({ command, args, options });
        if (command === "D:\\Missing\\cmd.exe") {
          const failedChild = createFakeChild(undefined);
          queueMicrotask(() => {
            failedChild.emit("error", enoent);
            failedChild.emit("close", null);
          });
          return failedChild;
        }
        const okChild = createFakeChild(5151);
        queueMicrotask(() => {
          okChild.stdout.emit("data", Buffer.from("ok\n"));
          okChild.emit("close", 0);
        });
        return okChild;
      },
    });
    expect(fallbackAfterAsyncError).toMatchObject({
      exitCode: 0,
      stdout: "ok\n",
      error: undefined,
    });
    expect(asyncErrorCalls.map((call) => call.command)).toEqual([
      "D:\\Missing\\cmd.exe",
      "cmd.exe",
    ]);

    const syncApiCalls: string[] = [];
    const syncFallback = spawnSyncFormalProcess(["pnpm", "--version"], {
      platform: "win32",
      env: { ComSpec: "D:\\Missing\\cmd.exe" },
      spawnSyncImpl: (command: string) => {
        syncApiCalls.push(command);
        if (command === "D:\\Missing\\cmd.exe") {
          return { status: null, stdout: "", stderr: "", error: enoent };
        }
        return { status: 0, stdout: "10.0.0\n", stderr: "", error: undefined };
      },
    });
    expect(syncFallback).toMatchObject({ status: 0, stdout: "10.0.0\n" });
    expect(syncApiCalls).toEqual(["D:\\Missing\\cmd.exe", "cmd.exe"]);
  });

  it("keeps non-batch Windows executables (go, node, java) direct without cmd.exe", () => {
    const goLaunch = resolveFormalCommandLaunch(
      [
        "go",
        "test",
        "-tags",
        "formal_trace",
        "-count=1",
        "./internal/provider/native",
        "-run",
        "^TestRunCommunicationFormalTrace$",
      ],
      { platform: "win32", env: {} },
    );
    expect(goLaunch).toEqual({
      command: "go",
      args: [
        "test",
        "-tags",
        "formal_trace",
        "-count=1",
        "./internal/provider/native",
        "-run",
        "^TestRunCommunicationFormalTrace$",
      ],
      shell: false,
      windowsVerbatimArguments: false,
    });

    const nodeLaunch = resolveFormalCommandLaunch(["node", "script.mjs"], {
      platform: "win32",
      execPath: "C:\\node\\node.exe",
      env: {},
    });
    expect(nodeLaunch).toEqual({
      command: "C:\\node\\node.exe",
      args: ["script.mjs"],
      shell: false,
      windowsVerbatimArguments: false,
    });
  });

  it("rejects cmd.exe shell metacharacters before spawning any .cmd/.bat process", async () => {
    const unsafeTokens = [
      "foo&calc.exe",
      "foo|whoami",
      "foo^bar",
      "%COMSPEC%",
      "!PATH!",
      'say"hi',
      "a<b",
      "a>b",
      "`whoami`",
      "line1\nline2",
      "line1\rline2",
      "nul\u0000byte",
    ];

    for (const token of unsafeTokens) {
      let spawnCount = 0;
      const result = await spawnRecorder(["pnpm", "exec", token], {
        platform: "win32",
        env: {},
        spawnImpl: () => {
          spawnCount += 1;
          return createFakeChild(1);
        },
      });
      expect(spawnCount, `token ${JSON.stringify(token)}`).toBe(0);
      expect(result.exitCode).toBeNull();
      expect(result.timedOut).toBe(false);
      expect(result.error).toMatch(/Unsafe Windows cmd\.exe metacharacter/);
    }
  });

  it("converts synchronous spawn throws (Node 26 EINVAL / ENOENT) and async error events into structured results", async () => {
    const einval = Object.assign(new Error("spawn EINVAL"), { code: "EINVAL" });
    const syncThrowResult = await spawnRecorder(["pnpm", "--version"], {
      platform: "win32",
      env: {},
      spawnImpl: () => {
        throw einval;
      },
    });
    expect(syncThrowResult).toEqual({
      stdout: "",
      stderr: "",
      output: "",
      exitCode: null,
      timedOut: false,
      error: "spawn EINVAL",
    });

    const syncProbeResult = spawnSyncFormalProcess(["java.cmd", "-version"], {
      platform: "win32",
      env: {},
      spawnSyncImpl: () => {
        throw einval;
      },
    });
    expect(syncProbeResult.status).toBeNull();
    expect(syncProbeResult.error).toBe(einval);

    // Async spawn error without a subsequent close event settles cleanly instead of hanging.
    const asyncErrorResult = await spawnFormalProcess(["missing-bin"], {
      platform: "linux",
      spawnImpl: () => {
        const child = createFakeChild(undefined);
        queueMicrotask(() => {
          child.emit(
            "error",
            Object.assign(new Error("spawn missing-bin ENOENT"), {
              code: "ENOENT",
            }),
          );
        });
        return child;
      },
    });
    expect(asyncErrorResult).toEqual({
      stdout: "",
      stderr: "",
      output: "",
      exitCode: null,
      timedOut: false,
      error: "spawn missing-bin ENOENT",
    });
  });

  it("terminates real grandchild processes holding inherited pipes on timeout well under 500ms", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "linger-formal-timeout-"));
    const grandPidPath = path.join(tempDir, "grand.pid");
    let grandPid: number | undefined;
    try {
      const parentScript = [
        'const { spawn } = require("node:child_process");',
        'const fs = require("node:fs");',
        'const grand = spawn(process.execPath, ["-e", "setTimeout(() => {}, 900)"], { stdio: "inherit" });',
        `fs.writeFileSync(${JSON.stringify(grandPidPath)}, String(grand.pid));`,
        "setTimeout(() => {}, 900);",
      ].join("\n");

      const started = Date.now();
      const result = await spawnRecorder(
        [process.execPath, "-e", parentScript],
        {
          timeoutMs: 150,
        },
      );
      const elapsedMs = Date.now() - started;

      expect(result.timedOut).toBe(true);
      expect(elapsedMs).toBeLessThan(500);

      const rawPid = readFileSync(grandPidPath, "utf8").trim();
      grandPid = Number(rawPid);
      expect(Number.isSafeInteger(grandPid) && grandPid > 0).toBe(true);

      const deadline = Date.now() + 200;
      while (Date.now() < deadline && isPidAlive(grandPid)) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(isPidAlive(grandPid)).toBe(false);
    } finally {
      if (grandPid && isPidAlive(grandPid)) {
        try {
          process.kill(grandPid, "SIGKILL");
        } catch {
          // Ignore cleanup errors.
        }
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("settles boundedly on timeout when kill() returns false and close never fires", async () => {
    const fakeChild = createFakeChild(98765, false);
    const started = Date.now();
    const result = await spawnRecorder(["node", "-e", "0"], {
      platform: "linux",
      timeoutMs: 80,
      spawnImpl: () => fakeChild,
    });
    const elapsedMs = Date.now() - started;

    expect(result).toEqual({
      stdout: "",
      stderr: "",
      output: "",
      exitCode: null,
      timedOut: true,
      error: undefined,
    });
    expect(fakeChild.killSignals).toContain("SIGTERM");
    expect(fakeChild.killSignals).toContain("SIGKILL");
    expect(elapsedMs).toBeLessThan(400);
  });

  it("invokes taskkill /T /F /PID <pid> with windowsHide: true and defers root SIGKILL fallback on win32 timeout", async () => {
    const calls: RecordedSpawnCall[] = [];
    const targetChild = createFakeChild(4321);
    let killSignalsAtTaskkillSpawn: Array<string | undefined> = [];
    const result = await spawnRecorder(["pnpm", "exec", "vitest"], {
      platform: "win32",
      env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      timeoutMs: 50,
      spawnImpl: (
        command: string,
        args: string[],
        options: Record<string, unknown>,
      ) => {
        calls.push({ command, args, options });
        if (command === "C:\\Windows\\System32\\taskkill.exe") {
          killSignalsAtTaskkillSpawn = [...targetChild.killSignals];
          return createFakeChild(4322);
        }
        return targetChild;
      },
    });

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(killSignalsAtTaskkillSpawn).toEqual([]);
    expect(targetChild.killSignals).toEqual(["SIGKILL"]);
    const taskkillCall = calls.find(
      (call) => call.command === "C:\\Windows\\System32\\taskkill.exe",
    );
    expect(taskkillCall).toEqual({
      command: "C:\\Windows\\System32\\taskkill.exe",
      args: ["/T", "/F", "/PID", "4321"],
      options: {
        stdio: "ignore",
        shell: false,
        windowsHide: true,
      },
    });
  });

  it("prefers direct Node execution of tla-ts cli.js and resolves hoisted parent node_modules", () => {
    const manifest = loadManifest();
    const cmd = createTlaTsCommand(manifest.tlaTs.models[0], manifest);
    expect(cmd[0]).toBe(process.execPath);
    expect(cmd[1]).toBe(
      path.join(REPO_ROOT, "node_modules", "tla", "dist", "cli.js"),
    );
    expect(cmd[1].endsWith(".cmd")).toBe(false);

    const tempRoot = mkdtempSync(path.join(tmpdir(), "linger-tla-hoisted-"));
    try {
      const hoistedCli = path.join(
        tempRoot,
        "node_modules",
        "tla",
        "dist",
        "cli.js",
      );
      mkdirSync(path.dirname(hoistedCli), { recursive: true });
      writeFileSync(hoistedCli, "#!/usr/bin/env node\n", "utf8");

      const childWorkspace = path.join(tempRoot, "packages", "sub-workspace");
      mkdirSync(childWorkspace, { recursive: true });
      // Ensure a directory literally named cli.js in the child is ignored in favor of the hoisted file.
      mkdirSync(
        path.join(childWorkspace, "node_modules", "tla", "dist", "cli.js"),
        {
          recursive: true,
        },
      );

      const hoistedCmd = createTlaTsCommand(
        { id: "sample", script: "models/sample.tla.ts" },
        manifest,
        {
          repoRoot: childWorkspace,
          platform: "win32",
          execPath: "C:\\Program Files\\nodejs\\node.exe",
        },
      );
      expect(hoistedCmd).toEqual([
        "C:\\Program Files\\nodejs\\node.exe",
        hoistedCli,
        path.resolve(childWorkspace, "models/sample.tla.ts"),
        "-noTE",
        "-frame",
        "-seed",
        String(manifest.tlaTs.seed),
        "-fp",
        String(manifest.tlaTs.fingerprintPolynomial),
      ]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
