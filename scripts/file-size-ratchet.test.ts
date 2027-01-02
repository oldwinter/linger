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
  assertWritableBaselineTarget,
  buildIsolatedGitEnv,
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
  parseCliArgs,
  parseJsonStrict,
  pruneFileSizeBaseline,
  resolveCiPrBaseRef,
  runCli,
  updateFileSizeBaseline,
  validateBaseline,
  writeBaselineAtomically,
} from "./file-size-ratchet.mjs";

const CLI_PATH = path.join(DEFAULT_REPO_ROOT, "scripts/file-size-ratchet.mjs");
const DIR_SYMLINK_TYPE = process.platform === "win32" ? "junction" : "dir";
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
): void {
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(
    baselinePath,
    formatBaselineJson({
      version: BASELINE_VERSION,
      newFileMaxLines: NEW_FILE_MAX_LINES,
      legacyGrowthMargin: LEGACY_GROWTH_MARGIN,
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

function runIsolatedGit(
  repoDir: string,
  args: string[],
  baseEnv: NodeJS.ProcessEnv = process.env,
): string {
  const effectiveArgs =
    args[0] === "init" ? ["init", "--template=", ...args.slice(1)] : args;
  return execFileSync(
    "git",
    [
      "-c",
      "core.excludesFile=",
      "-c",
      "commit.gpgsign=false",
      ...effectiveArgs,
    ],
    {
      cwd: repoDir,
      encoding: "utf8",
      env: buildIsolatedGitEnv(baseEnv),
    },
  );
}

function stripPathEnv(
  baseEnv: NodeJS.ProcessEnv,
  emptyDir: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key.toUpperCase() === "PATH") continue;
    env[key] = value;
  }
  env.PATH = emptyDir;
  return env;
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

  it("strips ALL case-insensitive GIT_* env vars including mixed-case Git_Index_File and GIT_TEMPLATE_DIR", () => {
    const cleaned = buildIsolatedGitEnv({
      PATH: "/usr/bin",
      GIT_DIR: "/other/.git",
      git_dir: "/other-lower/.git",
      GIT_WORK_TREE: "/other",
      GIT_INDEX_FILE: "/other/.git/index",
      Git_Index_File: "/mixed-case/.git/index",
      GIT_TEMPLATE_DIR: "/malicious/template",
      Git_Template_Dir: "/mixed/template",
      GIT_COMMON_DIR: "/other/.git",
      GIT_OBJECT_DIRECTORY: "/other/.git/objects",
      GIT_ALTERNATE_OBJECT_DIRECTORIES: "/alt/objects",
      GIT_CONFIG_PARAMETERS: "'core.excludesFile=/bad'",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.excludesFile",
      GIT_CONFIG_VALUE_0: "/bad",
      GIT_CONFIG_GLOBAL: "/bad/gitconfig",
      Git_Config_Global: "/mixed/gitconfig",
      GIT_CONFIG_SYSTEM: "/bad/system",
      GIT_CUSTOM_ANYTHING: "should-be-stripped",
    });
    expect(cleaned.PATH).toBe("/usr/bin");
    for (const key of Object.keys(cleaned)) {
      if (key.toUpperCase().startsWith("GIT_")) {
        expect(["GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"]).toContain(key);
      }
    }
    expect(cleaned.Git_Index_File).toBeUndefined();
    expect(cleaned.GIT_TEMPLATE_DIR).toBeUndefined();
    expect(cleaned.GIT_CUSTOM_ANYTHING).toBeUndefined();
    expect(cleaned.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(cleaned.GIT_CONFIG_GLOBAL).toBe(
      process.platform === "win32" ? "NUL" : "/dev/null",
    );
  });

  it("normalizes Windows backslash paths consistently for path filtering and evaluation against canonical POSIX baselines", () => {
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

    const canonicalBaseline = validateBaseline({
      version: 1,
      newFileMaxLines: 500,
      legacyGrowthMargin: 50,
      files: {
        "apps/web/src/legacy.tsx": 1100,
        "packages/service-kit/src/big.ts": 1200,
      },
    });

    const evaluated = evaluateFileSizeRatchet(
      {
        "apps\\web\\src\\legacy.tsx": 1150,
        "packages\\service-kit\\src\\big.ts": 1251,
      },
      canonicalBaseline,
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

  it("matches generated headers ONLY in leading file-header comments within lines 1-10, never inside string literals or after code", () => {
    expect(
      hasGeneratedHeader("// Code generated by sqlc. DO NOT EDIT.\n"),
    ).toBe(true);
    expect(
      hasGeneratedHeader("/* @generated */\r\nexport const a = 1;\r\n"),
    ).toBe(true);
    expect(
      hasGeneratedHeader(
        "\uFEFF\n/*\n * auto-generated catalog\n */\nexport const x = 1;\n",
      ),
    ).toBe(true);
    expect(
      hasGeneratedHeader("// license\n// DO NOT EDIT\nexport const a = 1;\n"),
    ).toBe(true);

    // Negative cases: string literals, template strings, code before comment, or banner after line 10.
    expect(hasGeneratedHeader('export const warning = "DO NOT EDIT";\n')).toBe(
      false,
    );
    expect(
      hasGeneratedHeader(
        'const marker = "Code generated by tool";\nexport default marker;\n',
      ),
    ).toBe(false);
    expect(
      hasGeneratedHeader(
        "const tpl = `\n// Code generated. DO NOT EDIT.\n`;\n",
      ),
    ).toBe(false);
    expect(hasGeneratedHeader("export const x = 1;\n// DO NOT EDIT\n")).toBe(
      false,
    );
    expect(hasGeneratedHeader('/* note */ const s = "DO NOT EDIT";\n')).toBe(
      false,
    );
    const afterLine10 = `${Array.from({ length: 10 }, (_, i) => `// line ${i + 1}`).join("\n")}\n// Code generated later\n`;
    expect(hasGeneratedHeader(afterLine10)).toBe(false);
  });

  it("strictly validates baseline schema v1 parameters, raw POSIX keys, duplicate JSON keys, sort order, and > 500 integer counts", () => {
    expect(NEW_FILE_MAX_LINES).toBe(500);
    expect(() => validateBaseline(null)).toThrow(/JSON object/);
    expect(() =>
      validateBaseline({
        version: 2,
        newFileMaxLines: 500,
        legacyGrowthMargin: 50,
        files: {},
      }),
    ).toThrow(/version/);
    expect(() =>
      validateBaseline({
        version: 1,
        newFileMaxLines: 500,
        legacyGrowthMargin: 5000,
        files: {},
      }),
    ).toThrow(/legacyGrowthMargin/);
    expect(() =>
      validateBaseline({
        version: 1,
        newFileMaxLines: 1000,
        legacyGrowthMargin: 50,
        files: {},
      }),
    ).toThrow(/newFileMaxLines/);
    expect(() =>
      validateBaseline({
        version: 1,
        newFileMaxLines: 500,
        legacyGrowthMargin: 50,
        files: { "apps/../etc/passwd": 1200 },
      }),
    ).toThrow(/Invalid baseline path key/);
    expect(() =>
      validateBaseline({
        version: 1,
        newFileMaxLines: 500,
        legacyGrowthMargin: 50,
        files: { "apps/./a.ts": 1200 },
      }),
    ).toThrow(/Invalid baseline path key/);
    expect(() =>
      validateBaseline({
        version: 1,
        newFileMaxLines: 500,
        legacyGrowthMargin: 50,
        files: { "/apps/a.ts": 1200 },
      }),
    ).toThrow(/Invalid baseline path key/);
    expect(() =>
      validateBaseline({
        version: 1,
        newFileMaxLines: 500,
        legacyGrowthMargin: 50,
        files: { "C:/apps/a.ts": 1200 },
      }),
    ).toThrow(/Invalid baseline path key/);
    expect(() =>
      validateBaseline({
        version: 1,
        newFileMaxLines: 500,
        legacyGrowthMargin: 50,
        files: { "apps\\a.ts": 1200 },
      }),
    ).toThrow(/Invalid baseline path key/);
    expect(() =>
      validateBaseline({
        version: 1,
        newFileMaxLines: 500,
        legacyGrowthMargin: 50,
        files: { "scripts/a.ts": 1200 },
      }),
    ).toThrow(/Invalid baseline path key/);
    expect(() =>
      validateBaseline({
        version: 1,
        newFileMaxLines: 500,
        legacyGrowthMargin: 50,
        files: { constructor: 1200 },
      }),
    ).toThrow(/Invalid baseline path key/);
    expect(() =>
      validateBaseline({
        version: 1,
        newFileMaxLines: 500,
        legacyGrowthMargin: 50,
        files: { "apps/b.ts": 1200, "apps/a.ts": 1100 },
      }),
    ).toThrow(/strictly sorted/);
    expect(() =>
      validateBaseline({
        version: 1,
        newFileMaxLines: 500,
        legacyGrowthMargin: 50,
        files: { "apps/a.ts": 500 },
      }),
    ).toThrow(/integer > 500/);
    expect(() =>
      validateBaseline({
        version: 1,
        newFileMaxLines: 500,
        legacyGrowthMargin: 50,
        files: { "apps/a.ts": 450 },
      }),
    ).toThrow(/integer > 500/);

    // Duplicate JSON keys (top-level, inside files, CRLF, and Unicode escapes) must be rejected.
    expect(() =>
      parseJsonStrict(
        '{\r\n  "version": 1,\r\n  "version": 1,\r\n  "files": {}\r\n}\r\n',
      ),
    ).toThrow(/Duplicate JSON key: "version"/);
    expect(() =>
      parseJsonStrict('{"files":{"apps/a.ts":1100,"apps/\\u0061.ts":2000}}'),
    ).toThrow(/Duplicate JSON key: "apps\/a\.ts"/);

    const dir = makeTempDir("file-size-ratchet-dup-json-");
    writeRepoFile(dir, "apps/a.ts", makeLines(1200));
    const dupFilesBaseline = path.join(dir, "dup-files.json");
    fs.writeFileSync(
      dupFilesBaseline,
      '{\r\n  "version": 1,\r\n  "newFileMaxLines": 500,\r\n  "legacyGrowthMargin": 50,\r\n  "files": {\r\n    "apps/a.ts": 1100,\r\n    "apps/a.ts": 2000\r\n  }\r\n}\r\n',
      "utf8",
    );
    expect(() => loadBaseline(dupFilesBaseline)).toThrow(
      /Duplicate JSON key: "apps\/a\.ts"/,
    );
    expect(() =>
      checkFileSizeRatchet({ rootDir: dir, baselinePath: dupFilesBaseline }),
    ).toThrow(/Duplicate JSON key: "apps\/a\.ts"/);

    const dupTopBaseline = path.join(dir, "dup-top.json");
    fs.writeFileSync(
      dupTopBaseline,
      '{\n  "version": 1,\n  "newFileMaxLines": 500,\n  "legacyGrowthMargin": 50,\n  "legacyGrowthMargin": 50,\n  "files": {}\n}\n',
      "utf8",
    );
    expect(() => loadBaseline(dupTopBaseline)).toThrow(
      /Duplicate JSON key: "legacyGrowthMargin"/,
    );
  });
});

describe("file-size-ratchet fixture enforcement", () => {
  it("fails closed on nonexistent, empty, empty-apps, missing-required-root, and sparse/skip-worktree roots without wiping baseline", () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    writeBaseline(baselinePath, {
      "apps/web/src/legacy.ts": 1400,
      "packages/service-kit/src/big.ts": 1200,
    });
    const beforeRaw = fs.readFileSync(baselinePath, "utf8");

    // 1) Nonexistent --root
    const missingRoot = path.join(dir, "does-not-exist");
    expect(() =>
      checkFileSizeRatchet({ rootDir: missingRoot, baselinePath }),
    ).toThrow(/not accessible/);
    expect(() =>
      updateFileSizeBaseline({ rootDir: missingRoot, baselinePath }),
    ).toThrow(/not accessible/);

    // 2) Empty --root (neither apps/ nor packages/)
    const emptyRoot = makeTempDir("file-size-ratchet-empty-");
    expect(() =>
      checkFileSizeRatchet({ rootDir: emptyRoot, baselinePath }),
    ).toThrow(/neither apps\/ nor packages\//);
    expect(() =>
      updateFileSizeBaseline({ rootDir: emptyRoot, baselinePath }),
    ).toThrow(/neither apps\/ nor packages\//);

    // 3) --root with ONLY an empty apps/ dir (must fail closed for BOTH --check and --update)
    const emptyAppsRoot = makeTempDir("file-size-ratchet-empty-apps-");
    fs.mkdirSync(path.join(emptyAppsRoot, "apps"), { recursive: true });
    const appsOnlyBaseline = path.join(dir, "apps-only-baseline.json");
    writeBaseline(appsOnlyBaseline, { "apps/web/src/legacy.ts": 1400 });
    const appsOnlyBefore = fs.readFileSync(appsOnlyBaseline, "utf8");
    expect(() =>
      checkFileSizeRatchet({
        rootDir: emptyAppsRoot,
        baselinePath: appsOnlyBaseline,
      }),
    ).toThrow(/yielded 0 production source files/);
    expect(() =>
      updateFileSizeBaseline({
        rootDir: emptyAppsRoot,
        baselinePath: appsOnlyBaseline,
      }),
    ).toThrow(/yielded 0 production source files/);

    const checkEmptyAppsCli = captureIo();
    expect(
      runCli(
        ["--root", emptyAppsRoot, "--baseline", appsOnlyBaseline],
        checkEmptyAppsCli.io,
      ),
    ).toBe(1);
    expect(checkEmptyAppsCli.stderr).toContain(
      "yielded 0 production source files",
    );

    const updateEmptyAppsCli = captureIo();
    expect(
      runCli(
        ["--update", "--root", emptyAppsRoot, "--baseline", appsOnlyBaseline],
        updateEmptyAppsCli.io,
      ),
    ).toBe(1);
    expect(fs.readFileSync(appsOnlyBaseline, "utf8")).toBe(appsOnlyBefore);

    // 4) Partial checkout with only packages/ present while baseline expects both apps/ and packages/
    const partialRoot = makeTempDir("file-size-ratchet-partial-");
    writeRepoFile(
      partialRoot,
      "packages/service-kit/src/big.ts",
      makeLines(1200),
    );
    expect(() =>
      checkFileSizeRatchet({ rootDir: partialRoot, baselinePath }),
    ).toThrow(/Required scan root "apps\/" referenced by baseline is missing/);
    expect(() =>
      updateFileSizeBaseline({ rootDir: partialRoot, baselinePath }),
    ).toThrow(/Required scan root "apps\/" referenced by baseline is missing/);
    expect(fs.readFileSync(baselinePath, "utf8")).toBe(beforeRaw);

    // 5) Git sparse / skip-worktree entry under scan roots must fail closed
    const sparseRoot = makeTempDir("file-size-ratchet-sparse-");
    runIsolatedGit(sparseRoot, ["init", "-q"]);
    writeRepoFile(sparseRoot, "apps/web/src/legacy.ts", makeLines(1400));
    writeRepoFile(sparseRoot, "apps/web/src/other.ts", makeLines(20));
    writeRepoFile(
      sparseRoot,
      "packages/service-kit/src/big.ts",
      makeLines(1200),
    );
    runIsolatedGit(sparseRoot, ["add", "."]);
    runIsolatedGit(sparseRoot, [
      "update-index",
      "--skip-worktree",
      "apps/web/src/legacy.ts",
    ]);
    expect(() =>
      checkFileSizeRatchet({
        rootDir: sparseRoot,
        baselinePath,
        scanMode: "git",
      }),
    ).toThrow(/Sparse checkout \/ skip-worktree entry detected/);
    expect(() =>
      updateFileSizeBaseline({
        rootDir: sparseRoot,
        baselinePath,
        scanMode: "git",
      }),
    ).toThrow(/Sparse checkout \/ skip-worktree entry detected/);
    expect(fs.readFileSync(baselinePath, "utf8")).toBe(beforeRaw);
  });

  it("in auto mode fails closed when .git (dir or worktree file) exists and git cannot execute, while plain non-Git fixtures still work", () => {
    const emptyBinDir = makeTempDir("file-size-ratchet-no-git-bin-");
    const noGitEnv = stripPathEnv(process.env, emptyBinDir);

    // (a1) Standard Git repo (.git directory) when git binary is unavailable in PATH -> fail closed on BOTH --check and --update.
    const gitRepoDir = makeTempDir("file-size-ratchet-auto-git-dir-");
    const gitBaseline = path.join(gitRepoDir, "baseline.json");
    writeBaseline(gitBaseline, { "apps/web/src/legacy.ts": 1400 });
    const gitBaselineBefore = fs.readFileSync(gitBaseline, "utf8");
    runIsolatedGit(gitRepoDir, ["init", "-q"]);
    writeRepoFile(gitRepoDir, "apps/web/src/legacy.ts", makeLines(1200));
    runIsolatedGit(gitRepoDir, ["add", "apps/web/src/legacy.ts"]);

    const checkNoGit = spawnSync(
      process.execPath,
      [CLI_PATH, "--root", gitRepoDir, "--baseline", gitBaseline],
      { encoding: "utf8", env: noGitEnv },
    );
    expect(checkNoGit.status).toBe(1);
    expect(checkNoGit.stderr).toContain("refusing filesystem fallback");

    const updateNoGit = spawnSync(
      process.execPath,
      [CLI_PATH, "--update", "--root", gitRepoDir, "--baseline", gitBaseline],
      { encoding: "utf8", env: noGitEnv },
    );
    expect(updateNoGit.status).toBe(1);
    expect(updateNoGit.stderr).toContain("refusing filesystem fallback");
    expect(fs.readFileSync(gitBaseline, "utf8")).toBe(gitBaselineBefore);

    // (a2) Git worktree (.git pointer file) when git binary is unavailable -> fail closed on BOTH --check and --update.
    const worktreeDir = makeTempDir("file-size-ratchet-auto-worktree-");
    const worktreeBaseline = path.join(worktreeDir, "baseline.json");
    writeBaseline(worktreeBaseline, { "apps/web/src/legacy.ts": 1400 });
    const worktreeBaselineBefore = fs.readFileSync(worktreeBaseline, "utf8");
    fs.writeFileSync(
      path.join(worktreeDir, ".git"),
      `gitdir: ${path.join(gitRepoDir, ".git").replaceAll("\\", "/")}\n`,
      "utf8",
    );
    writeRepoFile(worktreeDir, "apps/web/src/legacy.ts", makeLines(1200));

    const checkWorktreeNoGit = spawnSync(
      process.execPath,
      [CLI_PATH, "--root", worktreeDir, "--baseline", worktreeBaseline],
      { encoding: "utf8", env: noGitEnv },
    );
    expect(checkWorktreeNoGit.status).toBe(1);
    expect(checkWorktreeNoGit.stderr).toContain("refusing filesystem fallback");

    const updateWorktreeNoGit = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "--update",
        "--root",
        worktreeDir,
        "--baseline",
        worktreeBaseline,
      ],
      { encoding: "utf8", env: noGitEnv },
    );
    expect(updateWorktreeNoGit.status).toBe(1);
    expect(updateWorktreeNoGit.stderr).toContain(
      "refusing filesystem fallback",
    );
    expect(fs.readFileSync(worktreeBaseline, "utf8")).toBe(
      worktreeBaselineBefore,
    );

    // (a3) Corrupted .git pointer file fails closed even when git binary IS available.
    const brokenGitDir = makeTempDir("file-size-ratchet-broken-git-");
    const brokenBaseline = path.join(brokenGitDir, "baseline.json");
    writeBaseline(brokenBaseline, { "apps/web/src/legacy.ts": 1400 });
    fs.writeFileSync(
      path.join(brokenGitDir, ".git"),
      "gitdir: /nonexistent/corrupted/gitdir\n",
      "utf8",
    );
    writeRepoFile(brokenGitDir, "apps/web/src/legacy.ts", makeLines(1200));
    expect(() =>
      checkFileSizeRatchet({
        rootDir: brokenGitDir,
        baselinePath: brokenBaseline,
      }),
    ).toThrow(/refusing filesystem fallback/);

    // (b) Plain non-Git fixture directory (no .git entry) continues to work in auto mode even without git in PATH.
    const plainDir = makeTempDir("file-size-ratchet-plain-auto-");
    const plainBaseline = path.join(plainDir, "baseline.json");
    writeBaseline(plainBaseline, { "apps/web/src/legacy.ts": 1400 });
    writeRepoFile(plainDir, "apps/web/src/legacy.ts", makeLines(1200));

    const checkPlain = spawnSync(
      process.execPath,
      [CLI_PATH, "--root", plainDir, "--baseline", plainBaseline],
      { encoding: "utf8", env: noGitEnv },
    );
    expect(checkPlain.status).toBe(0);
    expect(checkPlain.stdout).toContain("file-size-ratchet: PASS");

    const updatePlain = spawnSync(
      process.execPath,
      [CLI_PATH, "--update", "--root", plainDir, "--baseline", plainBaseline],
      { encoding: "utf8", env: noGitEnv },
    );
    expect(updatePlain.status).toBe(0);
    expect(loadBaseline(plainBaseline).files["apps/web/src/legacy.ts"]).toBe(
      1200,
    );
  });

  it("passes new production files <= 500 lines and fails 501-line new files (including ones with DO NOT EDIT string literal)", () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    writeBaseline(baselinePath, {});
    writeRepoFile(dir, "apps/web/src/ok.ts", makeLines(500));
    writeRepoFile(
      dir,
      "packages/service-kit/src/ok.go",
      makeLines(499, "\r\n"),
    );

    const passRes = checkFileSizeRatchet({ rootDir: dir, baselinePath });
    expect(passRes.ok).toBe(true);
    expect(passRes.scannedCount).toBe(2);
    expect(passRes.violations).toEqual([]);

    // String literal containing "DO NOT EDIT" in line 1 must NOT exempt a 501-line production file.
    writeRepoFile(
      dir,
      "apps/web/src/too-big.tsx",
      `export const notice = "DO NOT EDIT";\n${makeLines(500)}`,
    );
    const failRes = checkFileSizeRatchet({ rootDir: dir, baselinePath });
    expect(failRes.ok).toBe(false);
    expect(failRes.violations).toEqual([
      {
        path: "apps/web/src/too-big.tsx",
        kind: "new_file_exceeds_limit",
        lines: 501,
        baselineLines: null,
        maxLines: 500,
        overage: 1,
      },
    ]);
    const report = formatCheckReport(failRes);
    expect(report).toContain("apps/web/src/too-big.tsx: 501 lines");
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

  it("passes cleanly when legacy monoliths are deleted or shrunk <= 500 lines in a populated repo", () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    writeBaseline(baselinePath, {
      "apps/web/src/deleted-monolith.ts": 2200,
      "apps/web/src/shrunk-monolith.ts": 1600,
    });
    writeRepoFile(dir, "apps/web/src/shrunk-monolith.ts", makeLines(450));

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
        lines: 450,
      },
    ]);
  });

  it("exempts generated headers, tests, benchmarks, acceptance harnesses, app scripts, and test-only helper packages while keeping production files guarded", () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    writeBaseline(baselinePath, {});

    const bigBody = makeLines(1600);
    const exemptFiles: Record<string, string> = {
      "apps/teamhub/internal/app/wordlist.go": `// Code generated by tool. DO NOT EDIT.\n${bigBody}`,
      "apps/teamhub/internal/app/foo_gen.go": bigBody,
      "apps/teamhub/internal/app/unit_test.go": bigBody,
      "apps/computer/local-daemon/cmd/linger-computer-daemon/orphan_scope_fixture.go":
        bigBody,
      "apps/computer/local-daemon/internal/kitfixture/paths.go": bigBody,
      "apps/computer/local-daemon/internal/platform/readonlygit/gittest/drivers.go":
        bigBody,
      "apps/computer/local-daemon/internal/testgorace/gorace.go": bigBody,
      "apps/teamhub/internal/mobilegateway/testserver/main.go": bigBody,
      "apps/web/src/feature.test.ts": bigBody,
      "apps/web/src/feature.spec.tsx": bigBody,
      "apps/web/src/__tests__/helper.ts": bigBody,
      "apps/web/src/__mocks__/client.ts": bigBody,
      "apps/web/src/test/harness.ts": bigBody,
      "apps/node-services/tests/helper.ts": bigBody,
      "apps/node-services/src/channels/model.tear.ts": bigBody,
      "apps/node-services/scripts/profile-evolution-benchmark.ts": bigBody,
      "apps/voice-runtime/acceptance/live-scenarios/scenarios.ts": bigBody,
      "apps/computer/benchmarks/eval.ts": bigBody,
      "apps/web/scripts/ui-button-audit/runner.ts": bigBody,
      "apps/desktop/src/main/local-server.test.helpers.ts": bigBody,
      "apps/teamhub-cli/src/files/windows-file-lock.test-helper.ts": bigBody,
      "apps/web/src/features/rooms/chat/room-chat.fixtures.tsx": bigBody,
      "apps/web/src/features/local-models/local-models-test-support.ts":
        bigBody,
      "apps/desktop/src/main/test-support.ts": bigBody,
      "apps/web/vitest.config.ts": bigBody,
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
    // Real production files with similar names must remain guarded.
    writeRepoFile(
      dir,
      "apps/teamhub/internal/benchmark/service.go",
      makeLines(20),
    );
    writeRepoFile(
      dir,
      "apps/computer/local-daemon/internal/process/lineage_stub.go",
      makeLines(20),
    );
    writeRepoFile(
      dir,
      "apps/desktop/src/main/point-chat/controller-helpers.ts",
      makeLines(20),
    );

    const res = checkFileSizeRatchet({ rootDir: dir, baselinePath });
    expect(res.ok).toBe(true);
    expect(res.scannedCount).toBe(3);
    expect(res.exemptGeneratedCount).toBe(1);

    // Exact prefix counterexample: unrelated production dirs sharing a segment name
    // (like apps/web/src/testserver/runtime.ts) MUST remain guarded, never exempted.
    expect(isTargetSourcePath("apps/web/src/testserver/runtime.ts")).toBe(true);
    expect(isTargetSourcePath("apps/web/src/kitfixture/runtime.ts")).toBe(true);
    expect(isTargetSourcePath("apps/web/src/gittest/runtime.ts")).toBe(true);
    expect(isTargetSourcePath("apps/web/src/testgorace/runtime.ts")).toBe(true);

    writeRepoFile(dir, "apps/web/src/testserver/runtime.ts", makeLines(501));
    const counterRes = checkFileSizeRatchet({ rootDir: dir, baselinePath });
    expect(counterRes.ok).toBe(false);
    expect(counterRes.violations).toEqual([
      {
        path: "apps/web/src/testserver/runtime.ts",
        kind: "new_file_exceeds_limit",
        lines: 501,
        baselineLines: null,
        maxLines: 500,
        overage: 1,
      },
    ]);
  });

  it("rejects symlinked scan roots and symlinked directory ancestors escaping root in both fs and git modes", () => {
    const outsideDir = makeTempDir("file-size-ratchet-outside-");
    writeRepoFile(outsideDir, "escaped.ts", makeLines(1500));

    // Case 1: apps/ itself is a symlink (junction on win32) escaping root.
    const rootWithLinkedApps = makeTempDir("file-size-ratchet-sym-apps-");
    const baseline1 = path.join(rootWithLinkedApps, "baseline.json");
    writeBaseline(baseline1, {});
    fs.symlinkSync(
      outsideDir,
      path.join(rootWithLinkedApps, "apps"),
      DIR_SYMLINK_TYPE,
    );
    expect(() =>
      checkFileSizeRatchet({
        rootDir: rootWithLinkedApps,
        baselinePath: baseline1,
      }),
    ).toThrow(/Scan root must not be a symlink/);

    // Case 2: nested symlinked directory inside apps/ escaping root in fs walk.
    const rootWithNestedLink = makeTempDir("file-size-ratchet-sym-nested-");
    const baseline2 = path.join(rootWithNestedLink, "baseline.json");
    writeBaseline(baseline2, {});
    writeRepoFile(rootWithNestedLink, "apps/web/src/ok.ts", makeLines(10));
    fs.symlinkSync(
      outsideDir,
      path.join(rootWithNestedLink, "apps/web/src/escape"),
      DIR_SYMLINK_TYPE,
    );
    expect(() =>
      checkFileSizeRatchet({
        rootDir: rootWithNestedLink,
        baselinePath: baseline2,
        scanMode: "fs",
      }),
    ).toThrow(/escapes repository root/);

    // Case 3: Git-indexed path whose parent directory was replaced with a symlink escaping root.
    const gitRoot = makeTempDir("file-size-ratchet-sym-git-");
    const baseline3 = path.join(gitRoot, "baseline.json");
    writeBaseline(baseline3, {});
    runIsolatedGit(gitRoot, ["init", "-q"]);
    writeRepoFile(gitRoot, "apps/web/src/sub/escaped.ts", makeLines(10));
    runIsolatedGit(gitRoot, ["add", "apps/web/src/sub/escaped.ts"]);
    fs.rmSync(path.join(gitRoot, "apps/web/src/sub"), {
      recursive: true,
      force: true,
    });
    fs.symlinkSync(
      outsideDir,
      path.join(gitRoot, "apps/web/src/sub"),
      DIR_SYMLINK_TYPE,
    );
    expect(() =>
      checkFileSizeRatchet({
        rootDir: gitRoot,
        baselinePath: baseline3,
        scanMode: "git",
      }),
    ).toThrow(/Symlink directory ancestor rejected/);
  });

  it("respects repo .gitignore while isolating against mixed-case Git_Index_File, malicious GIT_TEMPLATE_DIR, and global excludesFile", () => {
    const dir = makeTempDir("file-size-ratchet-git-");
    const baselinePath = path.join(dir, "baseline.json");
    writeBaseline(baselinePath, {});

    // Malicious template dir containing info/exclude hiding all *.ts files must NOT leak into git init.
    const poisonDir = makeTempDir("file-size-ratchet-poison-");
    const badTemplateDir = path.join(poisonDir, "template");
    fs.mkdirSync(path.join(badTemplateDir, "info"), { recursive: true });
    fs.writeFileSync(
      path.join(badTemplateDir, "info", "exclude"),
      "*.ts\n",
      "utf8",
    );

    runIsolatedGit(dir, ["init", "-q"], {
      ...process.env,
      GIT_TEMPLATE_DIR: badTemplateDir,
      Git_Index_File: path.join(poisonDir, "nonexistent-mixed-index"),
    });
    const repoInfoExclude = path.join(dir, ".git", "info", "exclude");
    if (fs.existsSync(repoInfoExclude)) {
      expect(fs.readFileSync(repoInfoExclude, "utf8")).not.toContain("*.ts");
    }

    writeRepoFile(dir, ".gitignore", "apps/web/scratch-ignored/\n");
    writeRepoFile(dir, "apps/web/src/tracked.ts", makeLines(50));
    runIsolatedGit(dir, ["add", ".gitignore", "apps/web/src/tracked.ts"], {
      ...process.env,
      Git_Index_File: path.join(poisonDir, "nonexistent-mixed-index"),
    });

    // Ignored giant file must be skipped; untracked non-ignored giant file must fail.
    writeRepoFile(dir, "apps/web/scratch-ignored/huge.ts", makeLines(1500));
    expect(
      checkFileSizeRatchet({ rootDir: dir, baselinePath, scanMode: "git" }).ok,
    ).toBe(true);

    writeRepoFile(dir, "apps/web/src/untracked-huge.ts", makeLines(505));

    // Poison subprocess env with mixed-case Git_Index_File, GIT_TEMPLATE_DIR, GIT_DIR, and global excludesFile hiding *.ts.
    const globalIgnore = path.join(poisonDir, "global-ignore");
    const globalConfig = path.join(poisonDir, "global-config");
    fs.writeFileSync(globalIgnore, "*.ts\n", "utf8");
    fs.writeFileSync(
      globalConfig,
      `[core]\n\texcludesFile = ${globalIgnore.replaceAll("\\", "/")}\n`,
      "utf8",
    );
    const cli = spawnSync(
      process.execPath,
      [CLI_PATH, "--root", dir, "--baseline", baselinePath, "--json"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_DIR: path.join(poisonDir, "nonexistent.git"),
          GIT_INDEX_FILE: path.join(poisonDir, "nonexistent-index"),
          Git_Index_File: path.join(poisonDir, "nonexistent-mixed-index"),
          GIT_TEMPLATE_DIR: badTemplateDir,
          GIT_CONFIG_GLOBAL: globalConfig,
        },
      },
    );
    expect(cli.status).toBe(1);
    expect(JSON.parse(cli.stdout)).toMatchObject({
      ok: false,
      violations: [
        expect.objectContaining({ path: "apps/web/src/untracked-huge.ts" }),
      ],
    });
  });

  it("enforces monotonic downward --update, writes atomically with exclusive wx fd, preserves pre-existing EEXIST files, and rejects symlinked baseline targets", () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    writeBaseline(baselinePath, {
      "apps/a.ts": 1500,
      "apps/b.ts": 1300,
      "apps/deleted.ts": 1800,
      "packages/z.go": 1400,
    });

    // Shrink a.ts, bring b.ts <= 500, keep z.go unchanged, delete deleted.ts -> monotonic update succeeds.
    writeRepoFile(dir, "apps/a.ts", makeLines(1200));
    writeRepoFile(dir, "apps/b.ts", makeLines(450));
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
    expect(writtenRaw).not.toContain("\r");
    expect(writtenRaw).toBe(formatBaselineJson(loadBaseline(baselinePath)));
    expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual(
      [],
    );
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

    // Exclusive wx openSync must NOT unlink a pre-existing file at tmpPath when EEXIST occurs.
    const preExistingTmp = path.join(dir, "preexisting.tmp");
    fs.writeFileSync(preExistingTmp, "do-not-delete\n", "utf8");
    expect(() =>
      writeBaselineAtomically(baselinePath, "{}\n", preExistingTmp),
    ).toThrow(/EEXIST/);
    expect(fs.readFileSync(preExistingTmp, "utf8")).toBe("do-not-delete\n");

    // Symlinked baseline target must be rejected without modifying the target file.
    const victimDir = makeTempDir("file-size-ratchet-victim-");
    const victimFile = path.join(victimDir, "victim.json");
    const sentinel = '{"sentinel":true}\n';
    fs.writeFileSync(victimFile, sentinel, "utf8");
    const symlinkBaseline = path.join(dir, "symlink-baseline.json");
    let createdFileSymlink = false;
    try {
      fs.symlinkSync(victimFile, symlinkBaseline, "file");
      createdFileSymlink = true;
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err ? err.code : undefined;
      if (
        process.platform !== "win32" ||
        (code !== "EPERM" && code !== "EACCES")
      ) {
        throw err;
      }
    }
    if (createdFileSymlink) {
      expect(() =>
        updateFileSizeBaseline({
          rootDir: dir,
          baselinePath: symlinkBaseline,
          allowIncrease: true,
        }),
      ).toThrow(/Refusing to write through symlinked baseline/);
      expect(fs.readFileSync(victimFile, "utf8")).toBe(sentinel);
    } else {
      expect(() =>
        assertWritableBaselineTarget(symlinkBaseline, () => ({
          isSymbolicLink: () => true,
          isFile: () => false,
        })),
      ).toThrow(/Refusing to write through symlinked baseline/);
    }
  });

  it("enforces strictly downward-only --prune alias (never adds or relaxes entries and forbids --allow-increase)", () => {
    expect(() => parseCliArgs(["--prune", "--allow-increase"])).toThrow(
      /--allow-increase cannot be used with --prune/,
    );
    expect(() => parseCliArgs(["--check", "--prune"])).toThrow(
      /Cannot combine --check and --prune/,
    );
    expect(() => parseCliArgs(["--update", "--prune"])).toThrow(
      /Cannot combine --update and --prune/,
    );

    const dir = makeTempDir("file-size-ratchet-prune-");
    const baselinePath = path.join(dir, "baseline.json");
    writeBaseline(baselinePath, {
      "apps/a.ts": 900,
      "apps/b.ts": 700,
      "apps/deleted.ts": 650,
      "apps/in-margin.ts": 800,
    });

    // Shrink a.ts, bring b.ts <= 500, delete deleted.ts, grow in-margin.ts within +50 margin.
    writeRepoFile(dir, "apps/a.ts", makeLines(750));
    writeRepoFile(dir, "apps/b.ts", makeLines(480));
    writeRepoFile(dir, "apps/in-margin.ts", makeLines(820));

    const pruned = pruneFileSizeBaseline({ rootDir: dir, baselinePath });
    expect(pruned.ok).toBe(true);
    expect(pruned.written).toBe(true);
    expect(pruned.lowered).toEqual([
      { path: "apps/a.ts", previousLines: 900, currentLines: 750 },
    ]);
    expect(pruned.removed.map((r) => r.path).sort(compareCodepoint)).toEqual([
      "apps/b.ts",
      "apps/deleted.ts",
    ]);
    expect(pruned.added).toEqual([]);
    expect(pruned.increased).toEqual([]);
    // in-margin.ts stays frozen at 800 (never raised to 820).
    expect(loadBaseline(baselinePath).files).toEqual({
      "apps/a.ts": 750,
      "apps/in-margin.ts": 800,
    });

    // Adding a new >500 file or exceeding +50 margin must refuse --prune and leave disk untouched.
    writeRepoFile(dir, "apps/new-over.ts", makeLines(520));
    writeRepoFile(dir, "apps/in-margin.ts", makeLines(851));
    const cliRefused = captureIo();
    expect(
      runCli(
        ["--prune", "--root", dir, "--baseline", baselinePath],
        cliRefused.io,
      ),
    ).toBe(1);
    expect(cliRefused.stderr).toContain("REFUSED --prune");
    expect(loadBaseline(baselinePath).files).toEqual({
      "apps/a.ts": 750,
      "apps/in-margin.ts": 800,
    });

    expect(() =>
      pruneFileSizeBaseline({
        rootDir: dir,
        baselinePath,
        allowIncrease: true,
      }),
    ).toThrow(/--allow-increase cannot be used with --prune/);
  });

  it("validates CLI flags strictly (rejecting conflicting modes and missing or flag-like values)", () => {
    expect(() => parseCliArgs(["--check", "--update"])).toThrow(
      /Cannot combine --check and --update/,
    );
    expect(() => parseCliArgs(["--update", "--check"])).toThrow(
      /Cannot combine --check and --update/,
    );
    expect(() => parseCliArgs(["--root"])).toThrow(/--root requires a value/);
    expect(() => parseCliArgs(["--root", "--json"])).toThrow(
      /--root requires a value/,
    );
    expect(() => parseCliArgs(["--baseline"])).toThrow(
      /--baseline requires a value/,
    );
    expect(() => parseCliArgs(["--baseline", "--update"])).toThrow(
      /--baseline requires a value/,
    );
    expect(() => parseCliArgs(["--allow-increase"])).toThrow(
      /--allow-increase requires --update/,
    );
    expect(() => parseCliArgs(["--head", "HEAD"])).toThrow(
      /--head requires --base/,
    );
    expect(() => parseCliArgs(["--base", "main", "--prune"])).toThrow(
      /--base requires --check/,
    );
    expect(() => parseCliArgs(["--strict-all", "--prune"])).toThrow(
      /--strict-all requires --check/,
    );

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

    const conflict = captureIo();
    expect(runCli(["--check", "--update"], conflict.io)).toBe(2);
    expect(conflict.stderr).toContain("Cannot combine");

    const missingVal = captureIo();
    expect(runCli(["--root", "--json"], missingVal.io)).toBe(2);
    expect(missingVal.stderr).toContain("--root requires a value");

    const okRun = captureIo();
    expect(
      runCli(["--root", dir, "--baseline", baselinePath, "--json"], okRun.io),
    ).toBe(0);
    expect(JSON.parse(okRun.stdout)).toMatchObject({
      ok: true,
      scannedCount: 1,
    });

    writeRepoFile(dir, "apps/web/src/over.ts", makeLines(502));
    const failRun = captureIo();
    expect(
      runCli(["--root", dir, "--baseline", baselinePath], failRun.io),
    ).toBe(1);
    expect(failRun.stderr).toContain("apps/web/src/over.ts");
  });

  it("scopes --base PR mode to touched files, warns without blocking untouched drift, fails closed on bad refs, and enforces full repo without --base or with --strict-all", () => {
    const repo = makeTempDir("file-size-ratchet-base-scope-");
    const baselinePath = path.join(repo, "baseline.json");
    runIsolatedGit(repo, ["init", "-q", "-b", "main"]);
    runIsolatedGit(repo, ["config", "user.name", "Test"]);
    runIsolatedGit(repo, ["config", "user.email", "test@example.invalid"]);

    // Main commit already contains an untouched baseline drift (520 LOC unbaselined)
    // plus a frozen monolith at 700 LOC.
    writeRepoFile(repo, "apps/web/src/untouched-drift.ts", makeLines(520));
    writeRepoFile(repo, "apps/web/src/frozen-monolith.ts", makeLines(700));
    writeRepoFile(repo, "apps/web/src/clean.ts", makeLines(20));
    writeBaseline(baselinePath, {
      "apps/web/src/frozen-monolith.ts": 700,
    });
    runIsolatedGit(repo, ["add", "."]);
    runIsolatedGit(repo, ["commit", "-q", "-m", "chore: base with drift"]);
    const baseSha = runIsolatedGit(repo, ["rev-parse", "HEAD"]).trim();

    // Case 2: PR touches only a clean file; untouched drift emits non-blocking WARNING and exit 0.
    writeRepoFile(repo, "apps/web/src/clean.ts", makeLines(30));
    const warnRun = captureIo();
    expect(
      runCli(
        [
          "--check",
          "--base",
          baseSha,
          "--root",
          repo,
          "--baseline",
          baselinePath,
        ],
        warnRun.io,
      ),
    ).toBe(0);
    expect(warnRun.stdout).toContain("PASS with 1 warning(s)");
    expect(warnRun.stdout).toContain("[WARN] apps/web/src/untouched-drift.ts");

    const warnJsonRun = captureIo();
    expect(
      runCli(
        [
          "--check",
          "--base",
          baseSha,
          "--root",
          repo,
          "--baseline",
          baselinePath,
          "--json",
        ],
        warnJsonRun.io,
      ),
    ).toBe(0);
    expect(JSON.parse(warnJsonRun.stdout)).toMatchObject({
      ok: true,
      scopeMode: "pr-touched",
      violations: [],
      warnings: [
        expect.objectContaining({
          path: "apps/web/src/untouched-drift.ts",
          scope: "untouched_baseline_drift",
        }),
      ],
    });

    // Case 5: without --base OR with --strict-all, untouched drift still strictly exits 1.
    const fullStrict = captureIo();
    expect(
      runCli(
        ["--check", "--root", repo, "--baseline", baselinePath],
        fullStrict.io,
      ),
    ).toBe(1);
    expect(fullStrict.stderr).toContain("apps/web/src/untouched-drift.ts");

    const baseStrictAll = captureIo();
    expect(
      runCli(
        [
          "--check",
          "--base",
          baseSha,
          "--strict-all",
          "--root",
          repo,
          "--baseline",
          baselinePath,
          "--json",
        ],
        baseStrictAll.io,
      ),
    ).toBe(1);
    expect(JSON.parse(baseStrictAll.stdout)).toMatchObject({
      ok: false,
      scopeMode: "all",
      strictAll: true,
      warnings: [],
      violations: [
        expect.objectContaining({ path: "apps/web/src/untouched-drift.ts" }),
      ],
    });

    // Case 1: PR introduces a new >500 LOC file -> blocked (exit 1) while untouched drift remains a warning.
    writeRepoFile(repo, "apps/web/src/pr-new-big.ts", makeLines(510));
    const touchedNewFail = captureIo();
    expect(
      runCli(
        [
          "--check",
          "--base",
          baseSha,
          "--root",
          repo,
          "--baseline",
          baselinePath,
          "--json",
        ],
        touchedNewFail.io,
      ),
    ).toBe(1);
    expect(JSON.parse(touchedNewFail.stdout)).toMatchObject({
      ok: false,
      violations: [
        expect.objectContaining({
          path: "apps/web/src/pr-new-big.ts",
          kind: "new_file_exceeds_limit",
        }),
      ],
      warnings: [
        expect.objectContaining({ path: "apps/web/src/untouched-drift.ts" }),
      ],
    });
    fs.rmSync(path.join(repo, "apps/web/src/pr-new-big.ts"));

    // Case 3: PR grows an already-frozen baseline file past +50 margin -> blocked (exit 1).
    writeRepoFile(repo, "apps/web/src/frozen-monolith.ts", makeLines(751));
    const touchedLegacyFail = captureIo();
    expect(
      runCli(
        [
          "--check",
          "--base",
          baseSha,
          "--root",
          repo,
          "--baseline",
          baselinePath,
          "--json",
        ],
        touchedLegacyFail.io,
      ),
    ).toBe(1);
    expect(JSON.parse(touchedLegacyFail.stdout)).toMatchObject({
      ok: false,
      violations: [
        expect.objectContaining({
          path: "apps/web/src/frozen-monolith.ts",
          kind: "legacy_file_exceeds_limit",
          overage: 1,
        }),
      ],
    });
    writeRepoFile(repo, "apps/web/src/frozen-monolith.ts", makeLines(700));

    // Case 4: invalid --base ref fails closed with exit 1.
    const badBaseRun = captureIo();
    expect(
      runCli(
        [
          "--check",
          "--base",
          "refs/heads/nonexistent-ratchet-base",
          "--root",
          repo,
          "--baseline",
          baselinePath,
        ],
        badBaseRun.io,
      ),
    ).toBe(1);
    expect(badBaseRun.stderr).toContain("Failed to resolve git merge-base");
  });

  it("resolves CI PR base refs from GITHUB_BASE_REF across origin, fork, shallow merge-commit, and local fallbacks", () => {
    const repo = makeTempDir("file-size-ratchet-ci-base-");
    const baselinePath = path.join(repo, "baseline.json");
    runIsolatedGit(repo, ["init", "-q", "-b", "main"]);
    runIsolatedGit(repo, ["config", "user.name", "Test"]);
    runIsolatedGit(repo, ["config", "user.email", "test@example.invalid"]);

    writeRepoFile(repo, "apps/web/src/base.ts", makeLines(20));
    writeBaseline(baselinePath, {});
    runIsolatedGit(repo, ["add", "."]);
    runIsolatedGit(repo, ["commit", "-q", "-m", "chore: initial upstream"]);
    const upstreamSha = runIsolatedGit(repo, ["rev-parse", "HEAD"]).trim();

    // Advance main with an untouched drifted file (> 500 LOC) to simulate concurrent main merge.
    writeRepoFile(repo, "apps/web/src/untouched-drift.ts", makeLines(520));
    runIsolatedGit(repo, ["add", "."]);
    runIsolatedGit(repo, ["commit", "-q", "-m", "feat: concurrent main drift"]);
    const forkMainSha = runIsolatedGit(repo, ["rev-parse", "HEAD"]).trim();

    // PR branch touches only a clean file.
    runIsolatedGit(repo, ["checkout", "-q", "-b", "feat/pr"]);
    writeRepoFile(repo, "apps/web/src/clean-pr.ts", makeLines(30));
    runIsolatedGit(repo, ["add", "."]);
    runIsolatedGit(repo, ["commit", "-q", "-m", "feat: clean pr file"]);

    // 1) Unset GITHUB_BASE_REF -> null (strict full-repo mode fails on untouched drift).
    expect(resolveCiPrBaseRef(repo, {})).toBeNull();
    expect(resolveCiPrBaseRef(repo, { GITHUB_BASE_REF: "   " })).toBeNull();
    expect(() =>
      resolveCiPrBaseRef(repo, { GITHUB_BASE_REF: "--upload-pack=evil" }),
    ).toThrow(/Invalid GITHUB_BASE_REF/);

    // 2) Local branch fallback when no remote refs exist.
    expect(resolveCiPrBaseRef(repo, { GITHUB_BASE_REF: "main" })).toBe(
      "refs/heads/main",
    );

    // 3) Unresolvable GITHUB_BASE_REF returns null (fail-closed into strict mode).
    expect(
      resolveCiPrBaseRef(repo, { GITHUB_BASE_REF: "nonexistent-branch" }),
    ).toBeNull();

    // 4) origin/main present (standard GitHub Actions checkout) -> resolves origin/main.
    runIsolatedGit(repo, [
      "update-ref",
      "refs/remotes/origin/main",
      forkMainSha,
    ]);
    const originResolved = resolveCiPrBaseRef(repo, {
      GITHUB_BASE_REF: "main",
    });
    expect(originResolved).toBe("origin/main");

    // Live-test pattern under GITHUB_BASE_REF=main: untouched drift warns and passes,
    // while PR-touched overage still fails.
    const prPass = checkFileSizeRatchet({
      rootDir: repo,
      baselinePath,
      base: originResolved ?? undefined,
    });
    expect(prPass.ok).toBe(true);
    expect(prPass.scopeMode).toBe("pr-touched");
    expect(prPass.violations).toEqual([]);
    expect(prPass.warnings).toEqual([
      expect.objectContaining({
        path: "apps/web/src/untouched-drift.ts",
        scope: "untouched_baseline_drift",
      }),
    ]);

    writeRepoFile(repo, "apps/web/src/pr-oversized.ts", makeLines(515));
    const prFail = checkFileSizeRatchet({
      rootDir: repo,
      baselinePath,
      base: originResolved ?? undefined,
    });
    expect(prFail.ok).toBe(false);
    expect(prFail.violations).toEqual([
      expect.objectContaining({
        path: "apps/web/src/pr-oversized.ts",
        kind: "new_file_exceeds_limit",
      }),
    ]);
    fs.rmSync(path.join(repo, "apps/web/src/pr-oversized.ts"));

    // 5) Fork setup where origin/main tracks older upstream and oldwinter/main tracks fork main
    // -> selects closer merge-base oldwinter/main.
    runIsolatedGit(repo, [
      "update-ref",
      "refs/remotes/origin/main",
      upstreamSha,
    ]);
    runIsolatedGit(repo, [
      "update-ref",
      "refs/remotes/oldwinter/main",
      forkMainSha,
    ]);
    expect(resolveCiPrBaseRef(repo, { GITHUB_BASE_REF: "main" })).toBe(
      "oldwinter/main",
    );

    // 6) Shallow PR merge-commit checkout without remote refs -> resolves HEAD^1.
    const prSha = runIsolatedGit(repo, ["rev-parse", "HEAD"]).trim();
    runIsolatedGit(repo, ["checkout", "-q", "--detach", forkMainSha]);
    runIsolatedGit(repo, ["merge", "--no-ff", "--no-edit", prSha]);
    runIsolatedGit(repo, ["update-ref", "-d", "refs/remotes/origin/main"]);
    runIsolatedGit(repo, ["update-ref", "-d", "refs/remotes/oldwinter/main"]);
    runIsolatedGit(repo, ["branch", "-D", "main"]);
    expect(resolveCiPrBaseRef(repo, { GITHUB_BASE_REF: "main" })).toBe(
      "HEAD^1",
    );
    const mergePass = checkFileSizeRatchet({
      rootDir: repo,
      baselinePath,
      base: "HEAD^1",
    });
    expect(mergePass.ok).toBe(true);
    expect(mergePass.violations).toEqual([]);
    expect(mergePass.warnings).toHaveLength(1);
  });
});

describe("live repository G1 file-size ratchet self-check", () => {
  it("passes with zero violations against the live repository and committed baseline", () => {
    const ciBaseRef = resolveCiPrBaseRef(DEFAULT_REPO_ROOT);
    const result = checkFileSizeRatchet({
      rootDir: DEFAULT_REPO_ROOT,
      baselinePath: DEFAULT_BASELINE_PATH,
      ...(ciBaseRef ? { base: ciBaseRef } : {}),
    });
    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.scopeMode).toBe(ciBaseRef ? "pr-touched" : "all");
    if (!ciBaseRef) {
      expect(result.warnings).toEqual([]);
    }
    expect(result.newFileMaxLines).toBe(500);
    expect(result.scannedCount).toBeGreaterThan(1000);
    expect(result.baselineCount).toBeGreaterThan(0);

    // Normalize CRLF -> LF on read so check passes under Windows core.autocrlf=true
    // while verifying canonical formatter output remains LF-only.
    const rawBaseline = fs
      .readFileSync(DEFAULT_BASELINE_PATH, "utf8")
      .replaceAll("\r\n", "\n");
    const parsed = loadBaseline(DEFAULT_BASELINE_PATH);
    const canonical = formatBaselineJson(parsed);
    expect(canonical).not.toContain("\r");
    expect(rawBaseline).toBe(canonical);
    const keys = Object.keys(parsed.files);
    expect(keys).toEqual([...keys].sort(compareCodepoint));
    for (const [filePath, count] of Object.entries(parsed.files)) {
      expect(count, filePath).toBeGreaterThan(parsed.newFileMaxLines);
    }

    const cliArgs = ciBaseRef
      ? [CLI_PATH, "--check", "--base", ciBaseRef]
      : [CLI_PATH];
    const cli = spawnSync(process.execPath, cliArgs, {
      cwd: DEFAULT_REPO_ROOT,
      encoding: "utf8",
    });
    expect(cli.status, cli.stderr).toBe(0);
    expect(cli.stdout).toContain("file-size-ratchet: PASS");
    expect(cli.stderr).toBe("");
  });
});
