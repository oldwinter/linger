import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  BASELINE_VERSION,
  DEFAULT_BASELINE_PATH,
  DEFAULT_REPO_ROOT,
  LEGACY_GROWTH_MARGIN,
  NEW_FILE_MAX_LINES,
  checkFileSizeRatchet,
  compareCodepoint,
  countLines,
  evaluateFileSizeRatchet,
  formatBaselineJson,
  formatCheckReport,
  hasGeneratedHeader,
  isTargetSourcePath,
  loadBaseline,
  normalizeRepoPath,
  runCli,
  updateFileSizeBaseline,
  validateBaseline,
} from "./file-size-ratchet.mjs";

const CLI_PATH = path.join(DEFAULT_REPO_ROOT, "scripts/file-size-ratchet.mjs");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "file-size-ratchet-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeLines(
  count: number,
  newline = "\n",
  prefix = "const x = 1;",
): string {
  if (count === 0) return "";
  return (
    Array.from({ length: count }, (_, i) => `${prefix} // ${i + 1}`).join(
      newline,
    ) + newline
  );
}

function writeRepoFile(
  rootDir: string,
  relPath: string,
  content: string,
): void {
  const absPath = path.join(rootDir, relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, "utf8");
}

function writeBaseline(
  baselinePath: string,
  files: Record<string, number>,
  options: { newFileMaxLines?: number; legacyGrowthMargin?: number } = {},
): void {
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(
    baselinePath,
    formatBaselineJson({
      version: BASELINE_VERSION,
      newFileMaxLines: options.newFileMaxLines ?? NEW_FILE_MAX_LINES,
      legacyGrowthMargin: options.legacyGrowthMargin ?? LEGACY_GROWTH_MARGIN,
      files,
    }),
    "utf8",
  );
}

interface CapturedIo {
  stdout: string;
  stderr: string;
  io: {
    stdout: { write: (chunk: string) => void };
    stderr: { write: (chunk: string) => void };
  };
}

function captureIo(): CapturedIo {
  const state: CapturedIo = {
    stdout: "",
    stderr: "",
    io: {
      stdout: {
        write(chunk: string) {
          state.stdout += chunk;
        },
      },
      stderr: {
        write(chunk: string) {
          state.stderr += chunk;
        },
      },
    },
  };
  return state;
}

describe("file-size-ratchet pure helpers", () => {
  it("counts lines consistently across LF, CRLF, CR, empty, and non-trailing-newline inputs", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("\n")).toBe(1);
    expect(countLines("\r\n")).toBe(1);
    expect(countLines("\r")).toBe(1);
    expect(countLines("\n\n")).toBe(2);
    expect(countLines("\r\n\r\n")).toBe(2);
    expect(countLines("a")).toBe(1);
    expect(countLines("a\n")).toBe(1);
    expect(countLines("a\r\n")).toBe(1);
    expect(countLines("a\nb")).toBe(2);
    expect(countLines("a\nb\n")).toBe(2);
    expect(countLines("a\r\nb\r\n")).toBe(2);
    expect(countLines("a\nb\n\n")).toBe(3);
    expect(countLines("a\r\nb\r\n\r\n")).toBe(3);
    expect(countLines(makeLines(1000, "\n"))).toBe(1000);
    expect(countLines(makeLines(1000, "\r\n"))).toBe(1000);
  });

  it("normalizes Windows backslash paths consistently for path filtering, baseline validation, and evaluation", () => {
    expect(normalizeRepoPath("apps\\web\\src\\app.tsx")).toBe(
      "apps/web/src/app.tsx",
    );
    expect(normalizeRepoPath(".\\packages\\service-kit\\src\\a.ts")).toBe(
      "packages/service-kit/src/a.ts",
    );
    expect(isTargetSourcePath("apps\\web\\src\\app.tsx")).toBe(true);
    expect(isTargetSourcePath("apps\\teamhub\\internal\\app\\srv.go")).toBe(
      true,
    );
    expect(isTargetSourcePath("apps\\web\\src\\i18n\\locales\\en.ts")).toBe(
      false,
    );
    expect(isTargetSourcePath("apps\\web\\src\\app.test.tsx")).toBe(false);
    expect(isTargetSourcePath("scripts\\file-size-ratchet.mjs")).toBe(false);

    const validated = validateBaseline({
      version: 1,
      newFileMaxLines: 1000,
      legacyGrowthMargin: 50,
      files: {
        "packages\\service-kit\\src\\big.ts": 1200,
        "apps\\web\\src\\legacy.tsx": 1100,
      },
    });
    expect(Object.keys(validated.files)).toEqual([
      "apps/web/src/legacy.tsx",
      "packages/service-kit/src/big.ts",
    ]);

    const evaluated = evaluateFileSizeRatchet(
      {
        "apps\\web\\src\\legacy.tsx": 1150,
        "packages\\service-kit\\src\\big.ts": 1251,
      },
      validated,
    );
    expect(evaluated.ok).toBe(false);
    expect(evaluated.violations).toEqual([
      {
        path: "packages/service-kit/src/big.ts",
        kind: "legacy_file_exceeds_limit",
        lines: 1251,
        baselineLines: 1200,
        maxLines: 1250,
        overage: 1,
      },
    ]);
  });

  it("detects generated headers within the first 10 lines only", () => {
    expect(
      hasGeneratedHeader("// Code generated by sqlc. DO NOT EDIT.\n"),
    ).toBe(true);
    expect(
      hasGeneratedHeader("/* @generated */\r\nexport const a = 1;\r\n"),
    ).toBe(true);
    expect(
      hasGeneratedHeader("// auto-generated catalog\nexport const x = 1;\n"),
    ).toBe(true);
    const afterLine10 = `${makeLines(10)}// Code generated later\n`;
    expect(hasGeneratedHeader(afterLine10)).toBe(false);
  });

  it("rejects malformed or reserved-key baseline schemas", () => {
    expect(() => validateBaseline(null)).toThrow(/JSON object/);
    expect(() =>
      validateBaseline({
        version: 2,
        newFileMaxLines: 1000,
        legacyGrowthMargin: 50,
        files: {},
      }),
    ).toThrow(/version/);
    expect(() =>
      validateBaseline({
        version: 1,
        newFileMaxLines: 1000,
        legacyGrowthMargin: 50,
        files: { "apps/a.ts": 1200, "apps\\a.ts": 1200 },
      }),
    ).toThrow(/Duplicate/);
    expect(() =>
      validateBaseline({
        version: 1,
        newFileMaxLines: 1000,
        legacyGrowthMargin: 50,
        files: { constructor: 1200 },
      }),
    ).toThrow(/Invalid baseline path key/);
  });
});

describe("file-size-ratchet fixture enforcement", () => {
  it("passes new production files <= 1000 lines and fails 1001-line new files with actionable diagnostics", () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    writeBaseline(baselinePath, {});
    writeRepoFile(dir, "apps/web/src/ok.ts", makeLines(1000));
    writeRepoFile(
      dir,
      "packages/service-kit/src/ok.go",
      makeLines(999, "\r\n"),
    );

    const passRes = checkFileSizeRatchet({ rootDir: dir, baselinePath });
    expect(passRes.ok).toBe(true);
    expect(passRes.scannedCount).toBe(2);
    expect(passRes.violations).toEqual([]);

    writeRepoFile(dir, "apps/web/src/too-big.tsx", makeLines(1001));
    const failRes = checkFileSizeRatchet({ rootDir: dir, baselinePath });
    expect(failRes.ok).toBe(false);
    expect(failRes.violations).toEqual([
      {
        path: "apps/web/src/too-big.tsx",
        kind: "new_file_exceeds_limit",
        lines: 1001,
        baselineLines: null,
        maxLines: 1000,
        overage: 1,
      },
    ]);
    const report = formatCheckReport(failRes);
    expect(report).toContain("apps/web/src/too-big.tsx: 1001 lines");
    expect(report).toContain("(+1)");
    expect(report).toContain("pure sub-modules");
  });

  it("enforces legacy frozen baseline (+50 slack), permits shrinking, and rejects baseline + 51", () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    const target = "apps/teamhub/internal/app/legacy.go";
    writeBaseline(baselinePath, { [target]: 1400 });

    writeRepoFile(dir, target, makeLines(1400));
    expect(checkFileSizeRatchet({ rootDir: dir, baselinePath }).ok).toBe(true);

    writeRepoFile(dir, target, makeLines(1450));
    expect(checkFileSizeRatchet({ rootDir: dir, baselinePath }).ok).toBe(true);

    writeRepoFile(dir, target, makeLines(1200));
    const shrunk = checkFileSizeRatchet({ rootDir: dir, baselinePath });
    expect(shrunk.ok).toBe(true);
    expect(shrunk.ratchetDownCandidates).toEqual([
      { path: target, baselineLines: 1400, lines: 1200 },
    ]);

    writeRepoFile(dir, target, makeLines(1451));
    const grown = checkFileSizeRatchet({ rootDir: dir, baselinePath });
    expect(grown.ok).toBe(false);
    expect(grown.violations).toEqual([
      {
        path: target,
        kind: "legacy_file_exceeds_limit",
        lines: 1451,
        baselineLines: 1400,
        maxLines: 1450,
        overage: 1,
      },
    ]);
  });

  it("passes cleanly when a legacy baseline file is deleted or shrunk <= 1000 lines (zero false positives)", () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    writeBaseline(baselinePath, {
      "apps/web/src/deleted-monolith.ts": 2200,
      "apps/web/src/shrunk-monolith.ts": 1600,
    });
    writeRepoFile(dir, "apps/web/src/shrunk-monolith.ts", makeLines(850));

    const res = checkFileSizeRatchet({ rootDir: dir, baselinePath });
    expect(res.ok).toBe(true);
    expect(res.violations).toEqual([]);
    expect(res.staleBaselineEntries).toEqual([
      { path: "apps/web/src/deleted-monolith.ts", baselineLines: 2200 },
    ]);
    expect(res.ratchetDownCandidates).toEqual([
      {
        path: "apps/web/src/shrunk-monolith.ts",
        baselineLines: 1600,
        lines: 850,
      },
    ]);
  });

  it("exempts generated headers, test files, generated/vendor/i18n/locale/message paths even > 1500 lines", () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    writeBaseline(baselinePath, {});

    const bigBody = makeLines(1600);
    const exemptFiles: Record<string, string> = {
      "apps/teamhub/internal/app/wordlist.go": `// Code generated by tool. DO NOT EDIT.\n${bigBody}`,
      "apps/teamhub/internal/app/foo_gen.go": bigBody,
      "apps/teamhub/internal/app/unit_test.go": bigBody,
      "apps/web/src/feature.test.ts": bigBody,
      "apps/web/src/feature.spec.tsx": bigBody,
      "apps/web/src/__tests__/helper.ts": bigBody,
      "apps/web/src/test/harness.ts": bigBody,
      "apps/node-services/tests/helper.ts": bigBody,
      "apps/node-services/src/channels/model.tear.ts": bigBody,
      "apps/web/src/i18n/messages.ts": bigBody,
      "apps/web/src/locales/en.ts": bigBody,
      "apps/web/src/features/demo/demo.messages.ts": bigBody,
      "packages/contracts-go/schema.go": bigBody,
      "apps/teamhub/internal/proto/api.pb.go": bigBody,
      "apps/teamhub/internal/store/queries.sql.go": bigBody,
      "apps/web/src/types.d.ts": bigBody,
      "apps/node-services/src/catalog.generated.ts": bigBody,
      "apps/web/node_modules/pkg/index.ts": bigBody,
      "apps/web/dist/bundle.ts": bigBody,
      "apps/teamhub/testdata/big.go": bigBody,
      "apps/node-services/fixtures/big.ts": bigBody,
    };
    for (const [relPath, content] of Object.entries(exemptFiles)) {
      writeRepoFile(dir, relPath, content);
    }
    writeRepoFile(dir, "apps/web/src/real.ts", makeLines(20));

    const res = checkFileSizeRatchet({ rootDir: dir, baselinePath });
    expect(res.ok).toBe(true);
    expect(res.scannedCount).toBe(1);
    expect(res.exemptGeneratedCount).toBe(1);
  });

  it("respects .gitignore in git repositories while scanning tracked and untracked non-ignored files", () => {
    const dir = makeTempDir("file-size-ratchet-git-");
    const baselinePath = path.join(dir, "baseline.json");
    writeBaseline(baselinePath, {});

    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.invalid",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.invalid",
        },
      });
    git("init", "-q");
    writeRepoFile(dir, ".gitignore", "apps/web/scratch-ignored/\n");
    writeRepoFile(dir, "apps/web/src/tracked.ts", makeLines(50));
    git("add", ".");
    git("commit", "-q", "-m", "init");

    // Ignored giant file must be skipped; untracked non-ignored giant file must fail.
    writeRepoFile(dir, "apps/web/scratch-ignored/huge.ts", makeLines(1500));
    expect(
      checkFileSizeRatchet({ rootDir: dir, baselinePath, scanMode: "git" }).ok,
    ).toBe(true);

    writeRepoFile(dir, "apps/web/src/untracked-huge.ts", makeLines(1005));
    const fail = checkFileSizeRatchet({
      rootDir: dir,
      baselinePath,
      scanMode: "git",
    });
    expect(fail.ok).toBe(false);
    expect(fail.violations.map((v) => v.path)).toEqual([
      "apps/web/src/untracked-huge.ts",
    ]);
  });

  it("enforces monotonic downward --update and refuses baseline increases without --allow-increase", () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    writeBaseline(baselinePath, {
      "apps/a.ts": 1500,
      "apps/b.ts": 1300,
      "apps/deleted.ts": 1800,
      "packages/z.go": 1400,
    });

    // Shrink a.ts, bring b.ts <= 1000, keep z.go unchanged, delete deleted.ts -> monotonic update succeeds.
    writeRepoFile(dir, "apps/a.ts", makeLines(1200));
    writeRepoFile(dir, "apps/b.ts", makeLines(950));
    writeRepoFile(dir, "packages/z.go", makeLines(1400));

    const down = updateFileSizeBaseline({ rootDir: dir, baselinePath });
    expect(down.ok).toBe(true);
    expect(down.written).toBe(true);
    expect(down.lowered).toEqual([
      { path: "apps/a.ts", previousLines: 1500, currentLines: 1200 },
    ]);
    expect(down.removed.map((r) => r.path).sort(compareCodepoint)).toEqual([
      "apps/b.ts",
      "apps/deleted.ts",
    ]);
    const writtenRaw = fs.readFileSync(baselinePath, "utf8");
    expect(writtenRaw).toBe(formatBaselineJson(loadBaseline(baselinePath)));
    expect(Object.keys(loadBaseline(baselinePath).files)).toEqual([
      "apps/a.ts",
      "packages/z.go",
    ]);
    expect(loadBaseline(baselinePath).files["apps/a.ts"]).toBe(1200);

    // Growing existing file or introducing a new monolith must be blocked without --allow-increase.
    writeRepoFile(dir, "apps/a.ts", makeLines(1210));
    writeRepoFile(dir, "apps/new-big.ts", makeLines(1100));
    const blocked = updateFileSizeBaseline({ rootDir: dir, baselinePath });
    expect(blocked.ok).toBe(false);
    expect(blocked.written).toBe(false);
    expect(blocked.blockedIncreases).toEqual([
      {
        path: "apps/a.ts",
        previousLines: 1200,
        currentLines: 1210,
        kind: "existing_increased",
      },
      {
        path: "apps/new-big.ts",
        previousLines: null,
        currentLines: 1100,
        kind: "new_file",
      },
    ]);
    // Disk baseline must remain untouched after refused update.
    expect(loadBaseline(baselinePath).files["apps/a.ts"]).toBe(1200);
    expect(loadBaseline(baselinePath).files["apps/new-big.ts"]).toBeUndefined();

    // Passing --allow-increase explicitly permits intentional re-baselining.
    const allowed = updateFileSizeBaseline({
      rootDir: dir,
      baselinePath,
      allowIncrease: true,
    });
    expect(allowed.ok).toBe(true);
    expect(allowed.written).toBe(true);
    expect(loadBaseline(baselinePath).files).toEqual({
      "apps/a.ts": 1210,
      "apps/new-big.ts": 1100,
      "packages/z.go": 1400,
    });
  });

  it("handles CLI flags, exit codes, and JSON output cleanly", () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    writeBaseline(baselinePath, {});
    writeRepoFile(dir, "apps/web/src/ok.ts", makeLines(20));

    const help = captureIo();
    expect(runCli(["--help"], help.io)).toBe(0);
    expect(help.stdout).toContain("Usage: node scripts/file-size-ratchet.mjs");

    const unknown = captureIo();
    expect(runCli(["--nope"], unknown.io)).toBe(2);
    expect(unknown.stderr).toContain("Unknown argument");

    const okRun = captureIo();
    expect(
      runCli(["--root", dir, "--baseline", baselinePath, "--json"], okRun.io),
    ).toBe(0);
    expect(JSON.parse(okRun.stdout)).toMatchObject({
      ok: true,
      scannedCount: 1,
    });

    writeRepoFile(dir, "apps/web/src/over.ts", makeLines(1002));
    const failRun = captureIo();
    expect(
      runCli(["--root", dir, "--baseline", baselinePath], failRun.io),
    ).toBe(1);
    expect(failRun.stderr).toContain("apps/web/src/over.ts");
  });
});

describe("live repository G1 file-size ratchet self-check", () => {
  it("passes with zero violations against the live repository and committed baseline", () => {
    const result = checkFileSizeRatchet({
      rootDir: DEFAULT_REPO_ROOT,
      baselinePath: DEFAULT_BASELINE_PATH,
    });
    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.scannedCount).toBeGreaterThan(1000);
    expect(result.baselineCount).toBeGreaterThan(0);

    const rawBaseline = fs.readFileSync(DEFAULT_BASELINE_PATH, "utf8");
    const parsed = loadBaseline(DEFAULT_BASELINE_PATH);
    expect(rawBaseline).toBe(formatBaselineJson(parsed));
    const keys = Object.keys(parsed.files);
    expect(keys).toEqual([...keys].sort(compareCodepoint));
    for (const [filePath, count] of Object.entries(parsed.files)) {
      expect(count, filePath).toBeGreaterThan(parsed.newFileMaxLines);
    }

    const cli = spawnSync(process.execPath, [CLI_PATH], {
      cwd: DEFAULT_REPO_ROOT,
      encoding: "utf8",
    });
    expect(cli.status).toBe(0);
    expect(cli.stdout).toContain("file-size-ratchet: PASS");
    expect(cli.stderr).toBe("");
  });
});
