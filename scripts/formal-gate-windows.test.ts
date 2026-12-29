import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  constructor(pid: number | undefined) {
    super();
    this.pid = pid;
  }

  kill(): boolean {
    return true;
  }
}

function createFakeChild(pid?: number): FakeChildProcess {
  return new FakeChildProcess(pid);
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

  it("matches all 27/27 real repository mutations on CRLF .tla checkouts and normalizes output to LF", () => {
    const gateManifest = loadManifest();
    const tempDir = mkdtempSync(path.join(tmpdir(), "linger-formal-crlf-"));
    let totalMutations = 0;
    const perModelCounts: Record<string, number> = {};

    try {
      for (const entry of gateManifest.models) {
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

    expect(perModelCounts).toEqual({
      "document-durability": 4,
      "runner-operation-lifecycle": 9,
      "run-communication-safety": 14,
    });
    expect(totalMutations).toBe(27);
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
  it("invokes pnpm.cjs directly via node when npm_execpath points to an existing pnpm JS entrypoint", async () => {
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
      command: "cmd.exe",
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
      "(a)",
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

  it("prefers direct Node execution of tla-ts cli.js over tla.cmd in createTlaTsCommand", () => {
    const manifest = loadManifest();
    const cmd = createTlaTsCommand(manifest.tlaTs.models[0], manifest);
    expect(cmd[0]).toBe(process.execPath);
    expect(cmd[1]).toBe(
      path.join(REPO_ROOT, "node_modules", "tla", "dist", "cli.js"),
    );
    expect(cmd[1].endsWith(".cmd")).toBe(false);
  });
});
