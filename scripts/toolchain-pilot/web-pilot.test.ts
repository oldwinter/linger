import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

import { quoteWindowsArg, summarizeNumbers } from "./process-metrics.mjs";
import {
  formatHumanReport,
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
  it("parses valid CLI flags and rejects invalid arguments", () => {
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

  it("summarizes numeric distributions and quotes Windows arguments safely", () => {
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
  });

  it("detects deterministic issues on an isolated fixture with oxlint and ast-grep", async () => {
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
          "const collator = new Intl.Collator('en', { numeric: true });",
          "export function sortNames(names: string[]): string[] {",
          "  return names.toSorted((a, b) => collator.compare(a, b));",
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
      expect(formatHumanReport(oxlintReport)).toContain("- oxlint:");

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
