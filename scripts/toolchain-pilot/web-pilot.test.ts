import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

import {
  buildWindowsProbeScript,
  parseDarwinTimeStderr,
  parseWindowsProbeOutput,
  quoteWindowsArg,
  runMeasuredProcess,
  summarizeNumbers,
} from "./process-metrics.mjs";
import {
  formatHumanReport,
  parseAstGrepOutput,
  parseCliArgs,
  PILOT_CONFIGS,
  resolveWebToolBinaries,
  runCli,
  runPilot,
} from "./run-web-pilot.mjs";

const PILOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RULES_DIR = path.join(PILOT_DIR, "rules");

function runAstGrepTestSuite() {
  const bins = resolveWebToolBinaries();
  return execFileSync(
    bins.astGrepCommand,
    [...bins.astGrepPrefixArgs, "test", "-c", PILOT_CONFIGS.astGrep],
    {
      cwd: path.resolve(PILOT_DIR, "../.."),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
}

describe("web toolchain pilot CLI and configuration", () => {
  it("parses valid CLI flags and rejects invalid arguments including --target with eslint", async () => {
    expect(parseCliArgs([])).toMatchObject({
      tool: "all",
      benchmark: false,
      runs: 1,
      threads: 2,
      includeEslint: false,
      json: false,
    });
    expect(
      parseCliArgs([
        "--tool",
        "oxlint",
        "--benchmark",
        "--runs",
        "3",
        "--threads",
        "4",
        "--json",
      ]),
    ).toMatchObject({
      tool: "oxlint",
      benchmark: true,
      runs: 3,
      threads: 4,
      json: true,
    });
    expect(parseCliArgs(["--benchmark"]).runs).toBe(2);
    expect(() => parseCliArgs(["--tool", "biome"])).toThrow(/Invalid --tool/);
    expect(() => parseCliArgs(["--runs", "0"])).toThrow(/positive integer/);
    expect(() => parseCliArgs(["--unknown-flag"])).toThrow(/Unknown argument/);
    expect(() =>
      parseCliArgs(["--tool", "eslint", "--target", "apps/web/src"]),
    ).toThrow(/--target is not supported/);
    expect(() =>
      parseCliArgs([
        "--tool",
        "all",
        "--include-eslint",
        "--target",
        "apps/web/src",
      ]),
    ).toThrow(/--target is not supported/);
    await expect(
      runPilot({
        ...parseCliArgs(["--tool", "eslint"]),
        target: os.tmpdir(),
      }),
    ).rejects.toThrow(/--target is not supported/);
  });

  it("validates web-oxlint.json, web-knip.json, and all 4 ast-grep rule YAMLs", () => {
    const oxlintCfg = JSON.parse(
      fs.readFileSync(PILOT_CONFIGS.oxlint, "utf8"),
    ) as {
      plugins: string[];
      categories: Record<string, string>;
      rules: Record<string, unknown>;
    };
    expect(oxlintCfg.plugins).toEqual(
      expect.arrayContaining(["typescript", "react", "import", "jsx-a11y"]),
    );
    expect(oxlintCfg.categories).toMatchObject({
      correctness: "error",
      suspicious: "warn",
      perf: "warn",
    });
    // Type-aware rules stay explicitly owned by ESLint during the pilot.
    expect(oxlintCfg.rules["typescript/no-floating-promises"]).toBe("off");
    expect(oxlintCfg.rules["typescript/no-misused-promises"]).toBe("off");

    const knipCfg = JSON.parse(fs.readFileSync(PILOT_CONFIGS.knip, "utf8")) as {
      entry: string[];
      project: string[];
    };
    expect(knipCfg.entry).toContain("src/main.tsx!");
    expect(knipCfg.project.length).toBeGreaterThan(0);

    const expectedRules = [
      "no-repeated-collator.yml",
      "no-dangerously-set-inner-html.yml",
      "no-zero-arg-zustand-store.yml",
      "no-wait-for-timeout-in-tests.yml",
    ];
    for (const fileName of expectedRules) {
      const content = fs.readFileSync(path.join(RULES_DIR, fileName), "utf8");
      const docs = parseAllDocuments(content);
      expect(docs.length, fileName).toBeGreaterThan(0);
      for (const doc of docs) {
        expect(doc.errors, fileName).toEqual([]);
        const ruleObj = doc.toJS() as { id?: string; language?: string };
        expect(ruleObj.id, fileName).toBeTruthy();
        expect(ruleObj.language, fileName).toBeTruthy();
      }
    }
  });

  it("passes 100% of ast-grep rule valid/invalid test cases", () => {
    const output = runAstGrepTestSuite();
    expect(output).toContain("0 failed");
  });

  it("fails explicitly on non-zero ast-grep exit with empty or malformed stdout", async () => {
    expect(() =>
      parseAstGrepOutput("", 3, {
        exitCode: 6,
        stderr: "Error: Cannot read configuration.",
      }),
    ).toThrow(
      /ast-grep failed \(exit 6\) with empty stdout.*Cannot read configuration/,
    );

    expect(() =>
      parseAstGrepOutput("not-json", 3, {
        exitCode: 2,
        stderr: "unexpected crash",
      }),
    ).toThrow(/ast-grep returned invalid JSON \(exit 2\).*unexpected crash/);

    expect(
      parseAstGrepOutput("", 3, { exitCode: 0, stderr: "" }),
    ).toMatchObject({
      scannedFiles: 3,
      findingsTotal: 0,
      errors: 0,
      warnings: 0,
    });

    const missingConfig = path.join(PILOT_DIR, "nonexistent-sgconfig.yml");
    await expect(
      runPilot({
        ...parseCliArgs(["--tool", "ast-grep", "--target", PILOT_DIR]),
        astGrepConfig: missingConfig,
      }),
    ).rejects.toThrow(/ast-grep failed \(exit \d+\) with empty stdout/);
  });

  it("strips macOS /usr/bin/time -l accounting blocks without corrupting child stderr", () => {
    const darwinStats = [
      "        0.42 real         0.21 user         0.04 sys",
      "           52428800  maximum resident set size",
      "                  0  average shared memory size",
      "              12345  page reclaims",
      "           41943040  peak memory footprint",
      "",
    ].join("\n");

    const normal = parseDarwinTimeStderr(
      `warning: check failed\n${darwinStats}`,
    );
    expect(normal).toEqual({
      stderr: "warning: check failed\n",
      peakRssBytes: 52_428_800,
    });

    const noTrailingNewline = parseDarwinTimeStderr(
      `partial error line${darwinStats}`,
    );
    expect(noTrailingNewline).toEqual({
      stderr: "partial error line",
      peakRssBytes: 52_428_800,
    });

    const emptyChildStderr = parseDarwinTimeStderr(darwinStats);
    expect(emptyChildStderr).toEqual({
      stderr: "",
      peakRssBytes: 52_428_800,
    });

    const unrelatedChildText =
      "child logged 999 maximum resident set size without header\n";
    expect(parseDarwinTimeStderr(unrelatedChildText)).toEqual({
      stderr: unrelatedChildText,
      peakRssBytes: null,
    });
  });

  it("summarizes numbers, quotes Windows args, and validates Windows probe contracts", () => {
    expect(summarizeNumbers([10, 30, 20])).toEqual({
      count: 3,
      min: 10,
      max: 30,
      median: 20,
      mean: 20,
    });
    expect(summarizeNumbers([12, 18])).toEqual({
      count: 2,
      min: 12,
      max: 18,
      median: 15,
      mean: 15,
    });
    expect(summarizeNumbers([null, Number.NaN])).toEqual({
      count: 0,
      min: null,
      max: null,
      median: null,
      mean: null,
    });
    expect(quoteWindowsArg("plain-arg")).toBe("plain-arg");
    expect(quoteWindowsArg("path with space")).toBe('"path with space"');
    expect(quoteWindowsArg("")).toBe('""');

    const probeScript = buildWindowsProbeScript();
    expect(probeScript).toContain("CREATE_SUSPENDED | CREATE_NO_WINDOW");
    expect(probeScript).toContain(
      "if (!AssignProcessToJobObject(job, pi.hProcess))",
    );
    expect(probeScript).toContain("Marshal.GetLastWin32Error()");
    expect(probeScript).toContain("TerminateProcess(pi.hProcess, 1)");
    expect(probeScript).toContain("ResumeThread(pi.hThread)");

    expect(
      parseWindowsProbeOutput({
        exitCode: 0,
        stdout: "0,123.4,10485760,20971520,15728640,31457280\r\n",
        stderr: "",
      }),
    ).toEqual({
      exitCode: 0,
      durationMs: 123.4,
      peakSelfRssBytes: 10_485_760,
      peakTreeRssBytes: 20_971_520,
      peakProcCommitBytes: 15_728_640,
      peakJobCommitBytes: 31_457_280,
    });
    expect(() =>
      parseWindowsProbeOutput({
        exitCode: 1,
        stdout: "",
        stderr: "AssignProcessToJobObject failed: Win32 error 5",
      }),
    ).toThrow(/AssignProcessToJobObject failed: Win32 error 5/);
  });

  it.skipIf(process.platform !== "win32")(
    "measures a real Windows child-process tree peak RSS via suspended Job Object and fails closed on spawn errors",
    async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "linger-win-job-rss-"),
      );
      try {
        const grandchildScript = path.join(tempDir, "grandchild.cjs");
        const parentScript = path.join(tempDir, "parent.cjs");
        fs.writeFileSync(
          grandchildScript,
          [
            "const buf = Buffer.alloc(48 * 1024 * 1024, 1);",
            "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);",
            "process.stdout.write(String(buf[0]));",
          ].join("\n"),
          "utf8",
        );
        fs.writeFileSync(
          parentScript,
          [
            'const { spawnSync } = require("node:child_process");',
            'const res = spawnSync(process.execPath, [process.argv[2]], { encoding: "utf8", windowsHide: true });',
            'process.stdout.write(`${process.env.PILOT_TEST_MARKER}|${process.env.PILOT_EXE ?? "clean"}|${process.cwd()}|${res.stdout}`);',
            'process.stderr.write("child-stderr-ok");',
            "process.exit(res.status ?? 1);",
          ].join("\n"),
          "utf8",
        );

        const measured = await runMeasuredProcess(
          process.execPath,
          [parentScript, grandchildScript],
          {
            cwd: tempDir,
            env: { ...process.env, PILOT_TEST_MARKER: "env-ok" },
            measureMemory: true,
          },
        );
        expect(measured.exitCode).toBe(0);
        expect(measured.stdout).toBe(`env-ok|clean|${tempDir}|1`);
        expect(measured.stderr).toBe("child-stderr-ok");
        expect(measured.peakRssMiB).toBeGreaterThan(
          measured.peakSelfRssMiB ?? 0,
        );
        expect(measured.peakRssMiB).toBeGreaterThanOrEqual(40);

        await expect(
          runMeasuredProcess(
            path.join(tempDir, "missing-executable-xyz.exe"),
            [],
            { cwd: tempDir, measureMemory: true },
          ),
        ).rejects.toThrow(/CreateProcessW failed: Win32 error/);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  it("detects deterministic issues on an isolated fixture with oxlint and ast-grep and reports exitCode", async () => {
    const fixtureDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "linger-web-pilot-fixture-"),
    );
    try {
      fs.writeFileSync(
        path.join(fixtureDir, "sample.tsx"),
        [
          "export function Unsafe({ html }: { html: string }) {",
          "  const unusedLocal = 42;",
          "  const store = useExampleStore();",
          "  const sorted = ['b', 'a'].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));",
          "  return <div dangerouslySetInnerHTML={{ __html: html }}>{String(store)}{sorted.join(',')}</div>;",
          "}",
          "declare function useExampleStore(selector?: (s: unknown) => unknown): unknown;",
          "",
        ].join("\n"),
        "utf8",
      );
      fs.writeFileSync(
        path.join(fixtureDir, "clean.ts"),
        [
          "export interface StoreContract {",
          "  useExampleStore(): string;",
          "}",
          "declare function useResolvedStore(): string;",
          "declare function useContextThemeStore(): string;",
          "const collator = new Intl.Collator('en', { numeric: true });",
          "export function sortNames(names: string[]): string[] {",
          "  const resolved = `${useResolvedStore()}-${useContextThemeStore()}`;",
          "  return [...names, resolved].toSorted((a, b) => collator.compare(a, b));",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      fs.writeFileSync(
        path.join(fixtureDir, "flaky.spec.ts"),
        [
          "export async function runCase(page: { waitForTimeout(ms: number): Promise<void> }) {",
          "  await page.waitForTimeout(500);",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      const astReport = await runPilot(
        parseCliArgs(["--tool", "ast-grep", "--target", fixtureDir, "--json"]),
      );
      expect(astReport.schemaVersion).toBe(1);
      expect(astReport.results).toHaveLength(1);
      const astEntry = astReport.results[0];
      expect(astEntry.scannedFiles).toBe(3);
      expect(astEntry.findingsTotal).toBe(4);
      expect(astEntry.details.byRule).toEqual({
        "no-dangerously-set-inner-html": 1,
        "no-repeated-collator-tsx": 1,
        "no-wait-for-timeout-in-tests": 1,
        "no-zero-arg-zustand-store-tsx": 1,
      });
      const astHuman = formatHumanReport(astReport);
      expect(astHuman).toContain("- ast-grep:");
      expect(astHuman).toContain("exitCode=1");

      const oxlintReport = await runPilot(
        parseCliArgs([
          "--tool",
          "oxlint",
          "--target",
          fixtureDir,
          "--threads",
          "2",
          "--json",
        ]),
      );
      const oxlintEntry = oxlintReport.results[0];
      expect(oxlintEntry.scannedFiles).toBe(3);
      expect(oxlintEntry.errors).toBeGreaterThanOrEqual(1);
      expect(formatHumanReport(oxlintReport)).toContain("exitCode=");

      let cliStdout = "";
      let cliStderr = "";
      const code = await runCli(["--help"], {
        stdout: { write: (s: string) => void (cliStdout += s) },
        stderr: { write: (s: string) => void (cliStderr += s) },
      });
      expect(code).toBe(0);
      expect(cliStdout).toContain("--benchmark");
      expect(cliStderr).toBe("");
    } finally {
      fs.rmSync(fixtureDir, { recursive: true, force: true });
    }
  });
});
