import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_MAX_COMMAND_LINE_CHARS,
  DEFAULT_MAX_SHARD_FILES,
  DEFAULT_SHARD_CACHE_DIR_NAME,
  DEFAULT_TARGETS,
  MIN_PARALLEL_RAM_BYTES,
  SHARD_CACHE_MANAGED_BY,
  SHARD_CACHE_MARKER,
  SHARD_CACHE_SCHEMA,
  assertTargetsExist,
  collectLintableFiles,
  estimateBaseCommandLineChars,
  estimateCommandLineChars,
  inspectEslintArgs,
  inspectSafeCachePath,
  isLintableFilePath,
  parseLintArgs,
  planShards,
  prepareShardCacheDir,
  resolveConcurrency,
  resolveEslintBin,
  runWebLint,
  shardCacheFileName,
  writeShardMarker,
} from "./lint-web.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const webRoot = path.join(repoRoot, "apps/web");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(rootDir: string, relPaths: string[]): void {
  for (const relPath of relPaths) {
    const absPath = path.join(rootDir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, "export const x = 1;\n", "utf8");
  }
}

function collectBufferWriter(): {
  chunks: Buffer[];
  writer: NodeJS.WriteStream;
  toBuffer: () => Buffer;
} {
  const chunks: Buffer[] = [];
  const writer = {
    write(chunk: Uint8Array | string): boolean {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    },
  } as unknown as NodeJS.WriteStream;
  return {
    chunks,
    writer,
    toBuffer: () => Buffer.concat(chunks),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseLintArgs (strict safe-flag allowlist)", () => {
  it("enters sharded mode for exact local and CI allowlisted invocations", () => {
    const local = parseLintArgs(["--max-warnings=0"]);
    expect(local.delegateDirect).toBe(false);
    expect(local.cacheEnabled).toBe(false);
    expect(local.forwardedFlags).toEqual(["--max-warnings=0"]);

    const ci = parseLintArgs([
      "--max-warnings=0",
      "--cache",
      "--cache-location",
      "../../.cache/web-eslintcache-v2",
      "--cache-strategy",
      "content",
    ]);
    expect(ci.delegateDirect).toBe(false);
    expect(ci.cacheEnabled).toBe(true);
    expect(ci.cacheLocation).toBe("../../.cache/web-eslintcache-v2");
    expect(ci.forwardedFlags).toEqual([
      "--max-warnings=0",
      "--cache",
      "--cache-strategy",
      "content",
    ]);

    const inlineForm = parseLintArgs([
      "--max-warnings",
      "0",
      "--quiet",
      "--fix-dry-run",
      "--no-color",
      "--cache",
      "--cache-location=../../.cache/custom",
      "--cache-strategy=metadata",
    ]);
    expect(inlineForm.delegateDirect).toBe(false);
    expect(inlineForm.cacheEnabled).toBe(true);
    expect(inlineForm.cacheLocation).toBe("../../.cache/custom");
  });

  it("delegates with prepended default targets for disabled cache flags, missing/whitespace flag values, and dash-prefixed values", () => {
    for (const argv of [
      ["--max-warnings=0", "--cache=false", "--cache-location", "foo"],
      ["--max-warnings=0", "--no-cache", "--cache-location", "foo"],
      ["--max-warnings=0", "--cache", "--cache-file", "foo"],
      ["--max-warnings=0", "--cache-location", "foo"],
      ["--max-warnings=0", "--cache", "--no-cache"],
      ["--max-warnings=0", "--cache-location"],
      ["--max-warnings=0", "--ignore-pattern"],
      ["--max-warnings=0", "--cache", "--cache-location", "   "],
      ["--max-warnings=0", "--cache", "--cache-location=   "],
      ["--max-warnings=0", "--cache", "--cache-location", "--no-cache"],
      ["--max-warnings=0", "--cache", "--cache-location=--no-cache"],
      ["--max-warnings=0", "--cache", "--cache-strategy"],
      ["--max-warnings=0", "--cache-location", "--no-cache", "src/main.tsx"],
      ["--max-warnings=0", "--max-warnings"],
    ]) {
      const parsed = parseLintArgs(argv);
      expect(parsed.delegateDirect, argv.join(" ")).toBe(true);
      expect(parsed.prependDefaultTargets, argv.join(" ")).toBe(true);
      expect(parsed.cacheEnabled, argv.join(" ")).toBe(false);
    }
  });

  it("delegates to single-process ESLint for non-zero --max-warnings and all non-allowlisted flags", () => {
    for (const argv of [
      ["--max-warnings=1"],
      ["--max-warnings", "1"],
      ["--max-warnings=-1"],
      ["--max-warnings=0", "--suppress-all"],
      ["--max-warnings=0", "--format", "json"],
      ["--max-warnings=0", "-f", "compact"],
      ["--max-warnings=0", "--f", "json"],
      ["--max-warnings=0", "--pass-on-no-patterns", "--f", "json"],
      ["--max-warnings=0", "--ext", ".ts"],
      ["--max-warnings=0", "--ignore-pattern", "e2e/**"],
      ["--max-warnings=0", "--ignore-pattern", "-"],
      ["--max-warnings=0", "--fix", "-o", "-"],
      ["--max-warnings=0", "--fix", "--o", "-"],
      ["--max-warnings=0", "--o", "-"],
      ["--max-warnings=0", "--c", "eslint.config.mjs"],
      ["--max-warnings=0", "--help", "--no-help"],
      ["--max-warnings=0", "--help", "--no-h"],
      ["--max-warnings=0", "--version", "--no-v"],
      ["--max-warnings=0", "--help=false"],
      ["--max-warnings=0", "--help= false"],
      ["--max-warnings=0", "--help=  false  "],
      ["--max-warnings=0", "-h=false"],
      ["--max-warnings=0", "--h= false"],
      ["--max-warnings=0", "--v= false"],
      ["--max-warnings=0", "--", "--"],
      ["--max-warnings=0", "--stdin=true"],
      ["--max-warnings=0", "--init=true"],
      ["--max-warnings=0", "--mcp=true"],
      ["--max-warnings=0", "--rule", "no-console: off"],
      ["--max-warnings=0", "-c", "eslint.config.mjs"],
      ["--max-warnings=0", "-o", "report.json"],
      ["--max-warnings=0", "--unknown-flag"],
    ]) {
      const parsed = parseLintArgs(argv);
      expect(parsed.delegateDirect, argv.join(" ")).toBe(true);
      expect(parsed.prependDefaultTargets, argv.join(" ")).toBe(true);
    }
  });

  it("delegates verbatim without prepending default targets for explicit targets, bare -, --, and meta flags", () => {
    for (const argv of [
      ["--max-warnings=0", "src/main.tsx"],
      ["--max-warnings=0", "-"],
      ["--max-warnings=0", "--format", "json", "src/main.tsx"],
      ["--max-warnings=0", "--", "--weird-file.ts"],
      ["--max-warnings=0", "--", "--", "src/main.tsx"],
      ["--stdin", "--stdin-filename", "a.ts"],
      ["--stdin"],
      ["--init"],
      ["--mcp"],
      ["--print-config", "src/main.tsx"],
      ["--help"],
      ["--h"],
      ["--no-h= false"],
      ["--version"],
      ["--v"],
      ["--no-v= false"],
      ["--env-info"],
      ["--inspect-config"],
    ]) {
      const parsed = parseLintArgs(argv);
      expect(parsed.delegateDirect, argv.join(" ")).toBe(true);
      expect(parsed.prependDefaultTargets, argv.join(" ")).toBe(false);
    }

    // Verify real ESLint optionator inspection captures dash-prefixed cache
    // values and handles double-dash aliases, whitespace booleans, repeated `--`,
    // and literal `--stdin` vs `--stdin=true`.
    expect(
      inspectEslintArgs(["--no-cache", "--cache-location", "-", "src/a.js"]),
    ).toEqual({
      parseError: false,
      positionalTargets: ["src/a.js"],
      cacheArgs: [{ flag: "--cache-location", value: "-" }],
      prependDefaultTargets: false,
    });
    expect(
      inspectEslintArgs(["--cache-location", "-.eslintcache", "src/a.js"]),
    ).toEqual({
      parseError: false,
      positionalTargets: ["src/a.js"],
      cacheArgs: [{ flag: "--cache-location", value: "-.eslintcache" }],
      prependDefaultTargets: false,
    });
    expect(
      inspectEslintArgs(["--max-warnings=0", "--fix", "--o", "-"]),
    ).toEqual({
      parseError: false,
      positionalTargets: [],
      cacheArgs: [],
      prependDefaultTargets: true,
    });
    expect(
      inspectEslintArgs([
        "--max-warnings=0",
        "--pass-on-no-patterns",
        "--f",
        "json",
      ]),
    ).toEqual({
      parseError: false,
      positionalTargets: [],
      cacheArgs: [],
      prependDefaultTargets: true,
    });
    expect(inspectEslintArgs(["--max-warnings=0", "--", "--"])).toEqual({
      parseError: false,
      positionalTargets: [],
      cacheArgs: [],
      prependDefaultTargets: true,
    });
    expect(inspectEslintArgs(["--max-warnings=0", "--stdin=true"])).toEqual({
      parseError: false,
      positionalTargets: [],
      cacheArgs: [],
      prependDefaultTargets: true,
    });
    expect(inspectEslintArgs(["--max-warnings=0", "--stdin"])).toEqual({
      parseError: false,
      positionalTargets: [],
      cacheArgs: [],
      prependDefaultTargets: false,
    });
  });
});

describe("planShards & target discovery parity", () => {
  it("fails closed with exitCode 2 when any default target is missing or has zero lintable files", async () => {
    const root = makeTempDir("lint-web-missing-");
    writeFiles(root, ["src/main.tsx"]);
    fs.mkdirSync(path.join(root, "e2e"), { recursive: true });
    fs.writeFileSync(path.join(root, "e2e/README.md"), "# docs only\n", "utf8");

    expect(() => assertTargetsExist(root, ["src", "vite.config.ts"])).toThrow(
      /Missing default @linger\/web lint target.*vite\.config\.ts/,
    );

    expect(() => planShards(root, { targets: ["src", "e2e"] })).toThrow(
      /No lintable files matching target "e2e"/,
    );

    const errCap = collectBufferWriter();
    const missingCode = await runWebLint({
      argv: ["--max-warnings=0"],
      cwd: root,
      targets: ["src", "vite.config.ts"],
      stderr: errCap.writer,
    });
    expect(missingCode).toBe(2);
    expect(errCap.toBuffer().toString("utf8")).toContain("vite.config.ts");

    const emptyErrCap = collectBufferWriter();
    const emptyCode = await runWebLint({
      argv: ["--max-warnings=0"],
      cwd: root,
      targets: ["src", "e2e"],
      stderr: emptyErrCap.writer,
    });
    expect(emptyCode).toBe(2);
    expect(emptyErrCap.toBuffer().toString("utf8")).toContain('"e2e"');
  });

  it("discovers literal dotfiles (src/.js, .ts), nested coverage/, and nested .git/foo.js while skipping recursive dist/ and node_modules/", () => {
    expect(isLintableFilePath("src/.js")).toBe(true);
    expect(isLintableFilePath(".ts")).toBe(true);
    expect(isLintableFilePath("src/.eslintcache")).toBe(false);

    const root = makeTempDir("lint-web-discovery-");
    const expected = [
      ".ts",
      "src/.git/foo.js",
      "src/.js",
      "src/features/demo/coverage/nested/helper.tsx",
      "src/features/demo/coverage/sample.ts",
      "src/main.tsx",
    ];
    writeFiles(root, [
      ...expected,
      "src/features/demo/styles.css",
      "src/dist/generated.js",
      "src/node_modules/pkg/index.js",
    ]);

    const targets = ["src", ".ts"];
    const discovered = collectLintableFiles(root, targets).sort();
    expect(discovered).toEqual([...expected].sort());

    const shards = planShards(root, { targets, maxShardFiles: 2 });
    const covered = shards.flatMap((shard) =>
      collectLintableFiles(root, shard.paths),
    );
    expect(covered.sort()).toEqual([...expected].sort());
  });

  it("detects a real ESLint error in literal dotfile src/.js even when src/ exceeds the shard split threshold", async () => {
    const root = makeTempDir("lint-web-dotfile-split-");
    fs.writeFileSync(
      path.join(root, "eslint.config.mjs"),
      `export default [{ rules: { "no-unused-vars": "error" } }];\n`,
      "utf8",
    );

    const cleanFiles: string[] = [];
    for (let i = 0; i < 301; i += 1) {
      cleanFiles.push(`src/f${String(i).padStart(3, "0")}.js`);
    }
    writeFiles(root, cleanFiles);
    fs.writeFileSync(
      path.join(root, "src/.js"),
      "const unusedDotfileVar = 1;\n",
      "utf8",
    );

    const shards = planShards(root, { targets: ["src"], maxShardFiles: 200 });
    expect(shards.length).toBeGreaterThanOrEqual(2);
    const covered = shards.flatMap((shard) =>
      collectLintableFiles(root, shard.paths),
    );
    expect(covered).toContain("src/.js");
    expect(covered.length).toBe(302);

    const outCap = collectBufferWriter();
    const errCap = collectBufferWriter();
    const exitCode = await runWebLint({
      argv: ["--max-warnings=0"],
      cwd: root,
      targets: ["src"],
      maxShardFiles: 200,
      stdout: outCap.writer,
      stderr: errCap.writer,
    });

    expect(exitCode).toBe(1);
    expect(outCap.toBuffer().toString("utf8")).toContain("unusedDotfileVar");
  });

  it("enforces full Windows CreateProcess command-line budget <= 24,000 chars across deep paths", () => {
    const root = makeTempDir("lint-web-argv-");
    const created: string[] = [];
    for (let i = 0; i < 180; i += 1) {
      created.push(
        `src/features/deep-feature-name/sub-module/very-long-component-filename-for-windows-argv-budget-${String(i).padStart(3, "0")}.tsx`,
      );
    }
    writeFiles(root, created);

    const winExecPath =
      "C:\\hostedtoolcache\\windows\\node\\26.5.0\\x64\\node.exe";
    const winEslintBin =
      "C:\\Users\\runneradmin\\actions-runner\\_work\\linger\\linger\\node_modules\\.pnpm\\eslint@10.5.0_jiti@2.7.0\\node_modules\\eslint\\bin\\eslint.js";
    const winCacheDir =
      "C:\\Users\\runneradmin\\actions-runner\\_work\\linger\\linger\\.cache\\web-eslintcache-v2";
    const forwardedFlags = [
      "--max-warnings=0",
      "--cache",
      "--cache-strategy",
      "content",
    ];
    const baseCommandLineChars = estimateBaseCommandLineChars({
      execPath: winExecPath,
      eslintBin: winEslintBin,
      forwardedFlags,
      cacheDir: winCacheDir,
    });

    const shards = planShards(root, {
      targets: ["src"],
      maxShardFiles: 120,
      maxCommandLineChars: 4_000,
      baseCommandLineChars,
    });
    expect(shards.length).toBeGreaterThan(2);

    const seen = new Set<string>();
    for (let i = 0; i < shards.length; i += 1) {
      const shard = shards[i];
      const fullArgs = [
        winEslintBin,
        ...forwardedFlags,
        "--cache-location",
        path.join(winCacheDir, shardCacheFileName(i)),
        ...shard.paths,
      ];
      const fullCmdLen = estimateCommandLineChars(winExecPath, fullArgs);
      expect(fullCmdLen).toBeLessThanOrEqual(4_000);
      expect(fullCmdLen).toBeLessThanOrEqual(DEFAULT_MAX_COMMAND_LINE_CHARS);

      for (const file of collectLintableFiles(root, shard.paths)) {
        expect(seen.has(file)).toBe(false);
        seen.add(file);
      }
    }
    expect([...seen].sort()).toEqual([...created].sort());
  });

  it("covers 100% of real apps/web lint targets with zero duplicates and full command line <= 24,000 chars", () => {
    const allWebFiles = collectLintableFiles(webRoot, DEFAULT_TARGETS).sort();
    expect(allWebFiles.length).toBeGreaterThan(1000);

    const eslintBin = resolveEslintBin();
    const forwardedFlags = [
      "--max-warnings=0",
      "--cache",
      "--cache-strategy",
      "content",
    ];
    const cacheDir = path.resolve(webRoot, "../../.cache/web-eslintcache-v2");
    const baseCommandLineChars = estimateBaseCommandLineChars({
      execPath: process.execPath,
      eslintBin,
      forwardedFlags,
      cacheDir,
    });

    const shards = planShards(webRoot, {
      targets: DEFAULT_TARGETS,
      maxShardFiles: DEFAULT_MAX_SHARD_FILES,
      maxCommandLineChars: DEFAULT_MAX_COMMAND_LINE_CHARS,
      baseCommandLineChars,
    });
    expect(shards.length).toBeGreaterThanOrEqual(2);

    const covered = new Set<string>();
    for (let i = 0; i < shards.length; i += 1) {
      const shard = shards[i];
      expect(shard.fileCount).toBeGreaterThan(0);
      expect(shard.fileCount).toBeLessThanOrEqual(DEFAULT_MAX_SHARD_FILES);
      const fullArgs = [
        eslintBin,
        ...forwardedFlags,
        "--cache-location",
        path.join(cacheDir, shardCacheFileName(i)),
        ...shard.paths,
      ];
      expect(
        estimateCommandLineChars(process.execPath, fullArgs),
      ).toBeLessThanOrEqual(DEFAULT_MAX_COMMAND_LINE_CHARS);

      for (const file of collectLintableFiles(webRoot, shard.paths)) {
        expect(covered.has(file), `duplicate coverage for ${file}`).toBe(false);
        covered.add(file);
      }
    }

    expect([...covered].sort()).toEqual(allWebFiles);
  });
});

describe("prepareShardCacheDir (fail-closed directory & strict marker safety)", () => {
  it("refuses whitespace-only paths, any existing regular file (including personal JSON arrays), or symlink without mutating disk", () => {
    const root = makeTempDir("lint-web-cache-refuse-file-");

    expect(() => prepareShardCacheDir(root, "   ", 2)).toThrow(
      /empty or whitespace-only/,
    );
    expect(fs.existsSync(path.join(root, "   "))).toBe(false);

    const personalJson = path.join(root, "records.json");
    const personalPayload = JSON.stringify([{ name: "personal record" }]);
    fs.writeFileSync(personalJson, personalPayload, "utf8");
    expect(() => prepareShardCacheDir(root, "records.json", 2)).toThrow(
      /must be a directory/,
    );
    expect(fs.statSync(personalJson).isFile()).toBe(true);
    expect(fs.readFileSync(personalJson, "utf8")).toBe(personalPayload);

    const emptyFile = path.join(root, "empty-file");
    fs.writeFileSync(emptyFile, "", "utf8");
    expect(() => prepareShardCacheDir(root, "empty-file", 2)).toThrow(
      /must be a directory/,
    );
    expect(fs.statSync(emptyFile).isFile()).toBe(true);

    const realDir = path.join(root, "real-dir");
    fs.mkdirSync(realDir, { recursive: true });
    const symlinkDir = path.join(root, "symlink-dir");
    fs.symlinkSync(realDir, symlinkDir);
    expect(() => prepareShardCacheDir(root, "symlink-dir", 2)).toThrow(
      /must be a directory/,
    );
    expect(fs.lstatSync(symlinkDir).isSymbolicLink()).toBe(true);
  });

  it("refuses symlink ancestors across both sharded and direct delegation paths while allowing legitimate os.tmpdir() paths", async () => {
    const root = makeTempDir("lint-web-symlink-ancestor-");
    const outsideDir = makeTempDir("lint-web-symlink-outside-");
    const otherCwd = makeTempDir("lint-web-symlink-other-cwd-");
    writeFiles(root, ["src/main.tsx"]);
    fs.writeFileSync(
      path.join(root, "eslint.config.mjs"),
      "export default [];\n",
      "utf8",
    );

    const existingEmptyDir = path.join(outsideDir, "existing-empty-dir");
    fs.mkdirSync(existingEmptyDir, { recursive: true });

    const symlinkDir = path.join(root, "symlink-dir");
    fs.symlinkSync(outsideDir, symlinkDir);

    const regularFile = path.join(root, "regular-file.txt");
    fs.writeFileSync(regularFile, "keep-me\n", "utf8");

    const blockedRelativeAndAbsPaths = [
      "./symlink-dir/new-cache",
      "./symlink-dir/nested/new-cache",
      "./symlink-dir/existing-empty-dir",
      path.join(root, "symlink-dir/new-cache"),
      "./regular-file.txt/new-cache",
    ];

    for (const cachePath of blockedRelativeAndAbsPaths) {
      expect(
        () => prepareShardCacheDir(root, cachePath, 2),
        `prepareShardCacheDir(${cachePath})`,
      ).toThrow(/Refusing to traverse/);

      // Sharded mode must fail closed with exit 2 without touching outsideDir.
      const shardedErr = collectBufferWriter();
      const shardedCode = await runWebLint({
        argv: ["--max-warnings=0", "--cache", "--cache-location", cachePath],
        cwd: root,
        targets: ["src"],
        stderr: shardedErr.writer,
      });
      expect(shardedCode, `sharded ${cachePath}`).toBe(2);

      // Direct delegation modes (--cache, --no-cache, --cache-file) must fail closed with exit 2.
      for (const directArgv of [
        [
          "--max-warnings=0",
          "--format",
          "json",
          "--cache",
          "--cache-location",
          cachePath,
        ],
        [
          "--max-warnings=0",
          "--no-cache",
          "--cache-location",
          cachePath,
          "src/main.tsx",
        ],
        [
          "--max-warnings=0",
          "--format",
          "json",
          "--cache-file",
          cachePath,
          "src/main.tsx",
        ],
      ]) {
        const directErr = collectBufferWriter();
        const directCode = await runWebLint({
          argv: directArgv,
          cwd: root,
          targets: ["src"],
          stderr: directErr.writer,
        });
        expect(directCode, `direct ${directArgv.join(" ")}`).toBe(2);
      }
    }

    // Even when invoked from an unrelated cwd, absolute path under os.tmpdir()
    // through a user symlink ancestor must still be rejected.
    expect(() =>
      inspectSafeCachePath(path.join(root, "symlink-dir/new-cache"), {
        cwd: otherCwd,
        flag: "--cache-location",
      }),
    ).toThrow(/Refusing to traverse symbolic link ancestor/);

    // Verify ZERO files/directories were created inside outsideDir or regularFile touched.
    expect(fs.readdirSync(outsideDir)).toEqual(["existing-empty-dir"]);
    expect(fs.readdirSync(existingEmptyDir)).toEqual([]);
    expect(fs.readFileSync(regularFile, "utf8")).toBe("keep-me\n");

    // Legitimate deep path under os.tmpdir() (no user symlinks) must be allowed.
    const tmpBase = makeTempDir("lint-web-tmpdir-ok-");
    const deepTmpCache = path.join(tmpBase, "level1", "level2", "new-cache");
    expect(
      inspectSafeCachePath(deepTmpCache, {
        cwd: otherCwd,
        flag: "--cache-location",
      }),
    ).toBeNull();
    const preparedTmp = prepareShardCacheDir(otherCwd, deepTmpCache, 2);
    expect(preparedTmp).toBe(path.resolve(deepTmpCache));
    expect(fs.readdirSync(preparedTmp)).toEqual([SHARD_CACHE_MARKER]);
  });

  it("writes shard markers atomically via temp file + rename and cleans up temp files on failure without corrupting existing marker", () => {
    const dir = makeTempDir("lint-web-atomic-marker-");

    // 1. Successful atomic write produces valid JSON and leaves zero .tmp files.
    writeShardMarker(dir, ["shard-00.eslintcache", "shard-01.eslintcache"]);
    expect(fs.readdirSync(dir)).toEqual([SHARD_CACHE_MARKER]);
    const originalRaw = fs.readFileSync(
      path.join(dir, SHARD_CACHE_MARKER),
      "utf8",
    );
    expect(JSON.parse(originalRaw)).toEqual({
      schema: SHARD_CACHE_SCHEMA,
      managedBy: SHARD_CACHE_MANAGED_BY,
      shards: ["shard-00.eslintcache", "shard-01.eslintcache"],
    });

    // 2. Write failure midway leaves existing marker untouched and cleans up temp file.
    expect(() =>
      writeShardMarker(dir, ["shard-00.eslintcache"], {
        writeFileSync(targetPath) {
          fs.writeFileSync(targetPath, '{"schema":"partial', "utf8");
          throw new Error("simulated ENOSPC during marker write");
        },
      }),
    ).toThrow(/simulated ENOSPC/);
    expect(fs.readdirSync(dir)).toEqual([SHARD_CACHE_MARKER]);
    expect(fs.readFileSync(path.join(dir, SHARD_CACHE_MARKER), "utf8")).toBe(
      originalRaw,
    );

    // 3. Rename failure leaves existing marker untouched and cleans up temp file.
    expect(() =>
      writeShardMarker(dir, ["shard-00.eslintcache"], {
        renameSync() {
          throw new Error("simulated EACCES during marker rename");
        },
      }),
    ).toThrow(/simulated EACCES/);
    expect(fs.readdirSync(dir)).toEqual([SHARD_CACHE_MARKER]);
    expect(fs.readFileSync(path.join(dir, SHARD_CACHE_MARKER), "utf8")).toBe(
      originalRaw,
    );

    // 4. Uses exclusive flag "wx" and on EEXIST (e.g. pre-planted symlink at tmpPath)
    //    throws without following, overwriting, or deleting the pre-existing path.
    const victimDir = makeTempDir("lint-web-atomic-victim-");
    const victimFile = path.join(victimDir, "victim.txt");
    const victimPayload = "untouched-victim-payload\n";
    fs.writeFileSync(victimFile, victimPayload, "utf8");

    let capturedWriteOptions: unknown;
    let plantedTmpPath = "";
    let rmCalledOnEexist = false;
    expect(() =>
      writeShardMarker(dir, ["shard-00.eslintcache"], {
        writeFileSync(targetPath, data, options) {
          capturedWriteOptions = options;
          plantedTmpPath = String(targetPath);
          fs.symlinkSync(victimFile, plantedTmpPath);
          fs.writeFileSync(targetPath, data, options);
        },
        rmSync(targetPath, options) {
          rmCalledOnEexist = true;
          fs.rmSync(targetPath, options);
        },
      }),
    ).toThrow(/EEXIST/);
    expect(capturedWriteOptions).toEqual({ encoding: "utf8", flag: "wx" });
    expect(rmCalledOnEexist).toBe(false);
    expect(fs.lstatSync(plantedTmpPath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(victimFile, "utf8")).toBe(victimPayload);
    expect(fs.readFileSync(path.join(dir, SHARD_CACHE_MARKER), "utf8")).toBe(
      originalRaw,
    );
  });

  it("refuses unmanaged dirs, forged markers, duplicate/non-canonical/path-traversal shards, and unowned files without mutating disk", () => {
    const root = makeTempDir("lint-web-cache-unmanaged-");

    // Non-empty directory without marker -> fail closed, keep shard-00 untouched.
    const unmanagedDir = path.join(root, "unmanaged");
    fs.mkdirSync(unmanagedDir, { recursive: true });
    fs.writeFileSync(
      path.join(unmanagedDir, "shard-00.eslintcache"),
      "user-owned",
      "utf8",
    );
    expect(() => prepareShardCacheDir(root, "unmanaged", 2)).toThrow(
      /non-empty unmanaged directory/,
    );
    expect(
      fs.readFileSync(path.join(unmanagedDir, "shard-00.eslintcache"), "utf8"),
    ).toBe("user-owned");
    expect(fs.existsSync(path.join(unmanagedDir, SHARD_CACHE_MARKER))).toBe(
      false,
    );

    // Malformed / duplicate / non-canonical / traversal marker.shards -> fail closed.
    const badMarkerCases: Array<{ label: string; shards: unknown }> = [
      {
        label: "duplicate",
        shards: ["shard-00.eslintcache", "shard-00.eslintcache"],
      },
      { label: "non-string", shards: [0] },
      { label: "traversal", shards: ["../shard-00.eslintcache"] },
      { label: "non-canonical-pad", shards: ["shard-000.eslintcache"] },
      { label: "single-digit", shards: ["shard-0.eslintcache"] },
    ];
    for (const { label, shards } of badMarkerCases) {
      const dir = path.join(root, `bad-${label}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, SHARD_CACHE_MARKER),
        JSON.stringify({
          schema: SHARD_CACHE_SCHEMA,
          managedBy: SHARD_CACHE_MANAGED_BY,
          shards,
        }),
        "utf8",
      );
      fs.writeFileSync(path.join(dir, "shard-00.eslintcache"), "keep", "utf8");
      expect(
        () => prepareShardCacheDir(root, `bad-${label}`, 1),
        label,
      ).toThrow(/invalid or duplicate shard entry/);
      expect(
        fs.readFileSync(path.join(dir, "shard-00.eslintcache"), "utf8"),
      ).toBe("keep");
    }

    // Valid marker PLUS an unowned extra file -> fail closed, nothing deleted.
    const mixedDir = path.join(root, "mixed");
    fs.mkdirSync(mixedDir, { recursive: true });
    fs.writeFileSync(
      path.join(mixedDir, SHARD_CACHE_MARKER),
      JSON.stringify({
        schema: SHARD_CACHE_SCHEMA,
        managedBy: SHARD_CACHE_MANAGED_BY,
        shards: ["shard-00.eslintcache", "shard-01.eslintcache"],
      }),
      "utf8",
    );
    fs.writeFileSync(path.join(mixedDir, "shard-00.eslintcache"), "ok", "utf8");
    fs.writeFileSync(
      path.join(mixedDir, "shard-123.eslintcache"),
      "unowned",
      "utf8",
    );
    expect(() => prepareShardCacheDir(root, "mixed", 1)).toThrow(
      /unexpected unowned entry "shard-123\.eslintcache"/,
    );
    expect(fs.readdirSync(mixedDir).sort()).toEqual([
      SHARD_CACHE_MARKER,
      "shard-00.eslintcache",
      "shard-123.eslintcache",
    ]);
  });

  it("creates managed directory with strict marker and prunes only previously owned shards on shrink", () => {
    const root = makeTempDir("lint-web-cache-managed-");
    const cacheDir = prepareShardCacheDir(root, ".cache/web-eslintcache-v2", 3);
    expect(fs.statSync(cacheDir).isDirectory()).toBe(true);

    const marker = JSON.parse(
      fs.readFileSync(path.join(cacheDir, SHARD_CACHE_MARKER), "utf8"),
    ) as { schema: string; managedBy: string; shards: string[] };
    expect(marker).toEqual({
      schema: SHARD_CACHE_SCHEMA,
      managedBy: SHARD_CACHE_MANAGED_BY,
      shards: [
        "shard-00.eslintcache",
        "shard-01.eslintcache",
        "shard-02.eslintcache",
      ],
    });

    for (const name of marker.shards) {
      fs.writeFileSync(path.join(cacheDir, name), "cached", "utf8");
    }

    // Shrink from 3 shards to 2 -> prunes shard-02.eslintcache only.
    prepareShardCacheDir(root, ".cache/web-eslintcache-v2", 2);
    expect(fs.readdirSync(cacheDir).sort()).toEqual([
      SHARD_CACHE_MARKER,
      "shard-00.eslintcache",
      "shard-01.eslintcache",
    ]);

    // Default location when --cache-location is omitted.
    const defaultDir = prepareShardCacheDir(root, undefined, 2);
    expect(defaultDir).toBe(path.join(root, DEFAULT_SHARD_CACHE_DIR_NAME));
    expect(fs.existsSync(path.join(defaultDir, SHARD_CACHE_MARKER))).toBe(true);
  });
});

describe("resolveConcurrency & resolveEslintBin", () => {
  it("defaults to 1, allows parallel runs on >=12 GiB hosts, and clamps to 1 on <12 GiB hosts", () => {
    expect(resolveConcurrency({}, 32 * 1024 ** 3)).toBe(1);
    expect(
      resolveConcurrency({ WEB_LINT_CONCURRENCY: "2" }, MIN_PARALLEL_RAM_BYTES),
    ).toBe(2);
    expect(
      resolveConcurrency(
        { WEB_LINT_CONCURRENCY: "2" },
        MIN_PARALLEL_RAM_BYTES - 1,
      ),
    ).toBe(1);
    expect(
      resolveConcurrency({ WEB_LINT_CONCURRENCY: "3" }, 8 * 1024 ** 3),
    ).toBe(1);
    expect(() =>
      resolveConcurrency({ WEB_LINT_CONCURRENCY: "0" }, 32 * 1024 ** 3),
    ).toThrow(/WEB_LINT_CONCURRENCY/);
    expect(() =>
      resolveConcurrency({ WEB_LINT_CONCURRENCY: "auto" }, 32 * 1024 ** 3),
    ).toThrow(/WEB_LINT_CONCURRENCY/);
  });

  it("resolves an existing eslint CLI entrypoint under ESLint v10 package exports", () => {
    const binPath = resolveEslintBin();
    expect(binPath.endsWith(".js")).toBe(true);
    expect(fs.existsSync(binPath)).toBe(true);
  });
});

describe("runWebLint end-to-end hardening", () => {
  it("prepends default targets before raw flags on missing-value flags and rejects whitespace-only --cache-location with exit 2", () => {
    const lintScript = path.join(repoRoot, "scripts/lint-web.mjs");
    for (const extraArgs of [
      ["--max-warnings=0", "--cache-location"],
      ["--max-warnings=0", "--ignore-pattern"],
      ["--max-warnings=0", "--cache", "--cache-location", "--no-cache"],
      ["--max-warnings=0", "--cache", "--cache-location", "   "],
      ["--max-warnings=0", "--format", "json", "--cache-location=   "],
    ]) {
      const result = spawnSync(process.execPath, [lintScript, ...extraArgs], {
        cwd: webRoot,
        encoding: "utf8",
      });
      expect(result.status, extraArgs.join(" ")).toBe(2);
      expect(fs.existsSync(path.join(webRoot, "--no-cache"))).toBe(false);
      expect(fs.existsSync(path.join(webRoot, "   "))).toBe(false);
    }
  });

  it("fails closed with exit 2 on single-process delegation when --cache-location/--cache-file points to an existing file, symlink, or non-empty dir", async () => {
    const root = makeTempDir("lint-web-direct-cache-guard-");
    writeFiles(root, ["src/main.tsx"]);
    fs.writeFileSync(
      path.join(root, "eslint.config.mjs"),
      "export default [];\n",
      "utf8",
    );

    const keepFile = path.join(root, "keep.txt");
    const keepContent = "precious user data\n";
    fs.writeFileSync(keepFile, keepContent, "utf8");

    const symlinkToKeep = path.join(root, "link-to-keep");
    fs.symlinkSync(keepFile, symlinkToKeep);

    const managedDir = prepareShardCacheDir(root, "managed-cache", 2);
    fs.writeFileSync(
      path.join(managedDir, "shard-00.eslintcache"),
      "cached-shard",
      "utf8",
    );

    const unmanagedDir = path.join(root, "user-dir");
    fs.mkdirSync(unmanagedDir, { recursive: true });
    fs.writeFileSync(path.join(unmanagedDir, "shard-123"), "keep", "utf8");

    // Test with REAL ESLint binary (no fake!) to prove native ESLint is never
    // invoked to delete/overwrite keep.txt, symlink target, or existing dirs.
    const blockedCases: string[][] = [
      [
        "--max-warnings=0",
        "--format",
        "json",
        "--cache",
        "--cache-location",
        "keep.txt",
      ],
      ["--max-warnings=0", "--format", "json", "--cache-location", "keep.txt"],
      ["--max-warnings=0", "--cache=false", "--cache-location", "keep.txt"],
      ["--max-warnings=0", "--cache", "--cache-file=keep.txt"],
      [
        "--max-warnings=0",
        "--format",
        "json",
        "--cache",
        "--cache-location",
        "link-to-keep",
      ],
      ["--max-warnings=0", "--cache-location", "link-to-keep", "src/main.tsx"],
      [
        "--max-warnings=0",
        "--format",
        "json",
        "--cache",
        "--cache-location",
        "managed-cache",
      ],
      ["--max-warnings=0", "--no-cache", "--cache-location", "user-dir"],
    ];

    for (const argv of blockedCases) {
      const errCap = collectBufferWriter();
      const code = await runWebLint({
        argv,
        cwd: root,
        targets: ["src"],
        stderr: errCap.writer,
      });
      expect(code, argv.join(" ")).toBe(2);
      expect(errCap.toBuffer().toString("utf8"), argv.join(" ")).toContain(
        "Refusing",
      );
    }

    // Every pre-existing file, symlink, and directory must be byte-for-byte intact.
    expect(fs.lstatSync(keepFile).isFile()).toBe(true);
    expect(fs.readFileSync(keepFile, "utf8")).toBe(keepContent);
    expect(fs.lstatSync(symlinkToKeep).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(symlinkToKeep, "utf8")).toBe(keepContent);
    expect(
      fs.readFileSync(path.join(managedDir, "shard-00.eslintcache"), "utf8"),
    ).toBe("cached-shard");
    expect(fs.readdirSync(unmanagedDir)).toEqual(["shard-123"]);

    // Fresh non-existent cache path is still permitted in delegated mode.
    const freshCache = path.join(root, "fresh-single-cache");
    const callsLog = path.join(root, "fresh-calls.jsonl");
    const fakeEslint = path.join(root, "fake-eslint.mjs");
    fs.writeFileSync(
      fakeEslint,
      `
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
process.exitCode = 0;
`,
      "utf8",
    );
    const freshCode = await runWebLint({
      argv: [
        "--max-warnings=0",
        "--format",
        "json",
        "--cache",
        "--cache-location",
        freshCache,
      ],
      cwd: root,
      eslintBin: fakeEslint,
      targets: ["src"],
    });
    expect(freshCode).toBe(0);
    expect(
      JSON.parse(fs.readFileSync(callsLog, "utf8").trim()) as string[],
    ).toEqual([
      "src",
      "--max-warnings=0",
      "--format",
      "json",
      "--cache",
      "--cache-location",
      freshCache,
    ]);
  });

  it("blocks real ESLint 10.5 from deleting or writing through dash-prefixed cache targets (-, symlink -, -.eslintcache)", async () => {
    const root = makeTempDir("lint-web-dash-cache-");
    writeFiles(root, ["src/a.js"]);
    fs.writeFileSync(
      path.join(root, "eslint.config.mjs"),
      "export default [];\n",
      "utf8",
    );

    // Case 1: existing regular file `-` and `-.eslintcache`
    const dashFile = path.join(root, "-");
    const dashContent = "regular dash file content\n";
    fs.writeFileSync(dashFile, dashContent, "utf8");

    const dotCacheFile = path.join(root, "-.eslintcache");
    const dotCacheContent = "existing dash dot cache\n";
    fs.writeFileSync(dotCacheFile, dotCacheContent, "utf8");

    for (const argv of [
      ["--no-cache", "--cache-location", "-", "src/a.js"],
      ["--cache", "--cache-location", "-", "src/a.js"],
      ["--cache-file", "-", "src/a.js"],
      ["--cache-location", "-.eslintcache", "src/a.js"],
      ["--no-cache", "--cache-location", "-.eslintcache", "src/a.js"],
    ]) {
      const errCap = collectBufferWriter();
      const code = await runWebLint({
        argv,
        cwd: root,
        targets: ["src"],
        stderr: errCap.writer,
      });
      expect(code, argv.join(" ")).toBe(2);
      expect(errCap.toBuffer().toString("utf8"), argv.join(" ")).toContain(
        "Refusing",
      );
    }

    expect(fs.lstatSync(dashFile).isFile()).toBe(true);
    expect(fs.readFileSync(dashFile, "utf8")).toBe(dashContent);
    expect(fs.lstatSync(dotCacheFile).isFile()).toBe(true);
    expect(fs.readFileSync(dotCacheFile, "utf8")).toBe(dotCacheContent);

    // Case 2: symlink `-` pointing to `keep.txt` (real ESLint write-through test)
    fs.rmSync(dashFile);
    const keepTarget = path.join(root, "keep.txt");
    const keepPayload = "28-byte-keep-target-content\n";
    fs.writeFileSync(keepTarget, keepPayload, "utf8");
    fs.symlinkSync(keepTarget, dashFile);

    for (const argv of [
      ["--no-cache", "--cache-location", "-", "src/a.js"],
      ["--cache", "--cache-location", "-", "src/a.js"],
      ["--cache", "--cache-location", "-"],
      ["--cache-file", "-", "src/a.js"],
    ]) {
      const errCap = collectBufferWriter();
      const code = await runWebLint({
        argv,
        cwd: root,
        targets: ["src"],
        stderr: errCap.writer,
      });
      expect(code, argv.join(" ")).toBe(2);
    }

    expect(fs.lstatSync(dashFile).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(keepTarget, "utf8")).toBe(keepPayload);
  });

  it("preserves DEFAULT_TARGETS on --fix -o - and --ignore-pattern - so real ESLint never scans or edits outside.js", async () => {
    const root = makeTempDir("lint-web-dash-opt-value-");
    fs.writeFileSync(
      path.join(root, "eslint.config.mjs"),
      `export default [{ rules: { semi: ["error", "always"] } }];\n`,
      "utf8",
    );
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "src/clean.js"),
      "export const ok = 1;\n",
      "utf8",
    );

    // File outside DEFAULT_TARGETS with a fixable lint violation (`semi`).
    const outsidePath = path.join(root, "outside.js");
    const outsideOriginal = "export const fixableOutside = 1\n";
    fs.writeFileSync(outsidePath, outsideOriginal, "utf8");

    // 1. `--fix -o -` must keep DEFAULT_TARGETS (["src"]) and leave outside.js untouched.
    const fixCode = await runWebLint({
      argv: ["--max-warnings=0", "--fix", "-o", "-"],
      cwd: root,
      targets: ["src"],
    });
    expect(fixCode).toBe(0);
    expect(fs.readFileSync(outsidePath, "utf8")).toBe(outsideOriginal);

    // 2. `--ignore-pattern -` must keep DEFAULT_TARGETS (["src"]) and exit 0
    //    (scanning outside.js would fail on missing semicolon).
    const ignoreCode = await runWebLint({
      argv: ["--max-warnings=0", "--ignore-pattern", "-"],
      cwd: root,
      targets: ["src"],
    });
    expect(ignoreCode).toBe(0);
    expect(fs.readFileSync(outsidePath, "utf8")).toBe(outsideOriginal);
  });

  it("matches real ESLint 10.5 optionator semantics on --f/--o/--c, --no-h/--no-v, whitespace booleans, -- --, and --stdin vs --stdin=true", () => {
    const root = makeTempDir("lint-web-optionator-parity-");
    const defaultCfg = path.join(root, "eslint.config.mjs");
    const customCfg = path.join(root, "custom.config.mjs");
    const cfgBody = `export default [{ files: ["**/*.{js,mjs,ts}"], rules: { semi: ["error", "always"] } }];\n`;
    fs.writeFileSync(defaultCfg, cfgBody, "utf8");
    fs.writeFileSync(customCfg, cfgBody, "utf8");

    // Populate all 11 DEFAULT_TARGETS (10 clean + 1 with a real error in src/err.js
    // for the --pass-on-no-patterns --f json check, plus fixable outside.js).
    const cleanDefaultFiles = [
      "src/clean.js",
      "e2e/spec.js",
      "scripts/helper.js",
      "build-assets.mjs",
      "panel-url-preview.mjs",
      "postcss.config.mjs",
      "static-host.mjs",
      "vite.config.ts",
      "vite.infographic-preview.config.ts",
      "vite.mermaid-preview.config.ts",
      "vitest.config.ts",
    ];
    for (const rel of cleanDefaultFiles) {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, "export const ok = 1;\n", "utf8");
    }

    const outsidePath = path.join(root, "outside.js");
    const outsideOriginal = "export const fixableOutside = 1\n";
    fs.writeFileSync(outsidePath, outsideOriginal, "utf8");

    const scriptPath = path.join(repoRoot, "scripts/lint-web.mjs");
    const runCli = (args: string[], input?: string) =>
      spawnSync(process.execPath, [scriptPath, "--max-warnings=0", ...args], {
        cwd: root,
        encoding: "utf8",
        input,
      });

    // 1. All optionator variants that MUST preserve DEFAULT_TARGETS and leave
    //    outside.js completely untouched (even under --fix --o - and --stdin=true
    //    with broken piped stdin):
    const cleanVariantCases: Array<{ args: string[]; input?: string }> = [
      { args: ["--fix", "--o", "-"] },
      { args: ["--o", "-"] },
      { args: ["--c", customCfg] },
      { args: ["--help", "--no-h"] },
      { args: ["--version", "--no-v"] },
      { args: ["--help= false"] },
      { args: ["--help=  false  "] },
      { args: ["--h= false"] },
      { args: ["--", "--"] },
      { args: ["--stdin=true"], input: "const brokenStdin = 1\n" },
    ];
    for (const { args, input } of cleanVariantCases) {
      const res = runCli(args, input);
      expect(res.status, `${args.join(" ")} stderr=${res.stderr}`).toBe(0);
      expect(
        fs.readFileSync(outsidePath, "utf8"),
        `outside.js modified by ${args.join(" ")}`,
      ).toBe(outsideOriginal);
    }

    // 2. Literal `--stdin` matches eslint/bin/eslint.js:193 — does NOT prepend
    //    DEFAULT_TARGETS and lints piped stdin (failing on missing semicolon).
    const literalStdinRes = runCli(["--stdin"], "const brokenStdin = 1\n");
    expect(literalStdinRes.status).toBe(1);
    expect(literalStdinRes.stdout).toContain("semi");
    expect(fs.readFileSync(outsidePath, "utf8")).toBe(outsideOriginal);

    // 3. `--pass-on-no-patterns --f json` with 1 failing file among the 11
    //    DEFAULT_TARGETS MUST lint all 11 default files and return exit 1
    //    (NOT exit 0 with `[]`).
    fs.writeFileSync(
      path.join(root, "src/clean.js"),
      "export const broken = 1\n",
      "utf8",
    );
    const jsonRes = runCli(["--pass-on-no-patterns", "--f", "json"]);
    expect(jsonRes.status).toBe(1);
    const report = JSON.parse(jsonRes.stdout) as Array<{
      filePath: string;
      errorCount: number;
    }>;
    expect(report).toHaveLength(11);
    const failing = report.filter((entry) => entry.errorCount > 0);
    expect(failing).toHaveLength(1);
    expect(path.basename(failing[0].filePath)).toBe("clean.js");
    expect(
      report.some((entry) => path.basename(entry.filePath) === "outside.js"),
    ).toBe(false);
    expect(fs.readFileSync(outsidePath, "utf8")).toBe(outsideOriginal);
  });

  it("isolates per-shard cache paths, propagates non-zero exit, and preserves 1MB+ multibyte UTF-8 output verbatim", async () => {
    const root = makeTempDir("lint-web-utf8-");
    writeFiles(root, [
      "src/a/one.ts",
      "src/a/two.ts",
      "src/b/three.ts",
      "src/b/four.ts",
      "src/c/five.ts",
      "src/c/six.ts",
    ]);

    const unitText = "\u{1F680}\u2603\u2713-shard-payload-";
    const bigStdout = unitText.repeat(60_000);
    const bigStderr = "\u{1F525}\u26A0-err-payload-".repeat(60_000);
    expect(Buffer.byteLength(bigStdout, "utf8")).toBeGreaterThan(1_048_576);
    expect(Buffer.byteLength(bigStderr, "utf8")).toBeGreaterThan(1_048_576);

    const payloadPath = path.join(root, "payloads.json");
    fs.writeFileSync(
      payloadPath,
      JSON.stringify({ bigStdout, bigStderr }),
      "utf8",
    );

    const invocationsLog = path.join(root, "invocations.jsonl");
    const fakeEslint = path.join(root, "fake-eslint.mjs");
    fs.writeFileSync(
      fakeEslint,
      `
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(invocationsLog)}, JSON.stringify(args) + "\\n");
const { bigStdout, bigStderr } = JSON.parse(fs.readFileSync(${JSON.stringify(payloadPath)}, "utf8"));
if (args.some((a) => a.includes("src/a"))) {
  const buf = Buffer.from(bigStdout, "utf8");
  for (let off = 0; off < buf.length; off += 65537) {
    process.stdout.write(buf.subarray(off, off + 65537));
  }
}
if (args.some((a) => a.includes("src/b"))) {
  const buf = Buffer.from(bigStderr, "utf8");
  for (let off = 0; off < buf.length; off += 65537) {
    process.stderr.write(buf.subarray(off, off + 65537));
  }
  process.exitCode = 1;
} else {
  process.exitCode = 0;
}
`,
      "utf8",
    );

    const outCap = collectBufferWriter();
    const errCap = collectBufferWriter();

    const code = await runWebLint({
      argv: [
        "--max-warnings=0",
        "--cache",
        "--cache-location",
        ".cache/web-eslintcache-v2",
        "--cache-strategy",
        "content",
      ],
      cwd: root,
      env: { ...process.env, WEB_LINT_CONCURRENCY: "2" },
      totalMemBytes: 32 * 1024 ** 3,
      eslintBin: fakeEslint,
      targets: ["src"],
      maxShardFiles: 2,
      stdout: outCap.writer,
      stderr: errCap.writer,
    });

    expect(code).toBe(1);
    expect(outCap.toBuffer().toString("utf8")).toBe(bigStdout);
    expect(errCap.toBuffer().toString("utf8")).toBe(bigStderr);
    expect(outCap.toBuffer().toString("utf8")).not.toContain("\uFFFD");
    expect(errCap.toBuffer().toString("utf8")).not.toContain("\uFFFD");

    const calls = fs
      .readFileSync(invocationsLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(calls.length).toBe(3);

    const cacheLoc = path.join(root, ".cache/web-eslintcache-v2");
    const cachePaths = calls.map((call) => {
      const idx = call.indexOf("--cache-location");
      expect(idx).toBeGreaterThan(-1);
      return call[idx + 1];
    });
    expect(new Set(cachePaths).size).toBe(3);
    for (const cachePath of cachePaths) {
      expect(path.dirname(cachePath)).toBe(cacheLoc);
    }
  });

  it("flushes prior completed shard diagnostics and terminates siblings when a later shard hits spawn ENOENT", async () => {
    const root = makeTempDir("lint-web-enoent-");
    writeFiles(root, [
      "src/a/one.ts",
      "src/a/two.ts",
      "src/b/three.ts",
      "src/b/four.ts",
      "src/c/five.ts",
      "src/c/six.ts",
    ]);

    const pidFile = path.join(root, "sibling.pid");
    const helperBin = path.join(root, "helper.mjs");
    fs.writeFileSync(
      helperBin,
      `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.some((a) => a.includes("src/a"))) {
  process.stdout.write("PRIOR_SHARD_DIAGNOSTIC_OK\\n");
  process.stderr.write("PRIOR_SHARD_WARNING_ERR\\n");
  process.exitCode = 1;
} else {
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");
  setTimeout(() => {}, 30_000);
}
`,
      "utf8",
    );

    let spawnCount = 0;
    const waitBuf = new Int32Array(new SharedArrayBuffer(4));
    const controlledSpawn: typeof spawn = (command, args, options) => {
      spawnCount += 1;
      if (spawnCount <= 2) {
        return spawn(command, args, options);
      }
      const deadline = Date.now() + 5_000;
      while (!fs.existsSync(pidFile) && Date.now() < deadline) {
        Atomics.wait(waitBuf, 0, 0, 20);
      }
      return spawn(
        path.join(root, "definitely-nonexistent-binary-for-enoent-test"),
        args,
        options,
      );
    };

    const outCap = collectBufferWriter();
    const errCap = collectBufferWriter();

    await expect(
      runWebLint({
        argv: ["--max-warnings=0"],
        cwd: root,
        env: { ...process.env, WEB_LINT_CONCURRENCY: "2" },
        totalMemBytes: 32 * 1024 ** 3,
        eslintBin: helperBin,
        targets: ["src"],
        maxShardFiles: 2,
        stdout: outCap.writer,
        stderr: errCap.writer,
        spawnFn: controlledSpawn,
      }),
    ).rejects.toMatchObject({ code: "ENOENT" });

    expect(outCap.toBuffer().toString("utf8")).toContain(
      "PRIOR_SHARD_DIAGNOSTIC_OK",
    );
    expect(errCap.toBuffer().toString("utf8")).toContain(
      "PRIOR_SHARD_WARNING_ERR",
    );

    expect(fs.existsSync(pidFile)).toBe(true);
    const siblingPid = Number.parseInt(
      fs.readFileSync(pidFile, "utf8").trim(),
      10,
    );
    let alive = true;
    try {
      process.kill(siblingPid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });

  it("escalates promptly to SIGKILL on external SIGTERM when a sharded child ignores SIGTERM", async () => {
    const root = makeTempDir("lint-web-sigkill-");
    writeFiles(root, ["src/a/one.ts", "src/a/two.ts"]);

    const grandchildPidFile = path.join(root, "grandchild.pid");
    const stubbornChild = path.join(root, "stubborn.mjs");
    fs.writeFileSync(
      stubbornChild,
      `
import fs from "node:fs";
process.on("SIGTERM", () => {
  // Deliberately ignore SIGTERM to verify bounded SIGKILL escalation.
});
fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid), "utf8");
setTimeout(() => {}, 15_000);
`,
      "utf8",
    );

    const lintWebUrl = pathToFileURL(
      path.join(repoRoot, "scripts/lint-web.mjs"),
    ).href;
    const parentRunner = path.join(root, "parent.mjs");
    fs.writeFileSync(
      parentRunner,
      `
import { runWebLint } from ${JSON.stringify(lintWebUrl)};
const code = await runWebLint({
  argv: ["--max-warnings=0"],
  cwd: ${JSON.stringify(root)},
  eslintBin: ${JSON.stringify(stubbornChild)},
  targets: ["src"],
  maxShardFiles: 2,
  killGraceMs: 400,
});
process.exitCode = code;
`,
      "utf8",
    );

    const parent = spawn(process.execPath, [parentRunner], {
      cwd: root,
      stdio: "ignore",
    });

    const waitDeadline = Date.now() + 5_000;
    while (!fs.existsSync(grandchildPidFile) && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(fs.existsSync(grandchildPidFile)).toBe(true);
    const grandchildPid = Number.parseInt(
      fs.readFileSync(grandchildPidFile, "utf8").trim(),
      10,
    );

    const t0 = Date.now();
    parent.kill("SIGTERM");
    const exitResult = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) => {
      parent.on("close", (code, signal) => resolve({ code, signal }));
    });
    const elapsedMs = Date.now() - t0;

    expect(elapsedMs).toBeLessThan(3_000);
    expect(exitResult.code === 143 || exitResult.signal === "SIGTERM").toBe(
      true,
    );

    let grandchildAlive = true;
    try {
      process.kill(grandchildPid, 0);
    } catch {
      grandchildAlive = false;
    }
    expect(grandchildAlive).toBe(false);
  });

  it("returns signal exit code (143) in direct delegation even when child catches SIGTERM and exits 0", async () => {
    const root = makeTempDir("lint-web-direct-sigterm-");
    writeFiles(root, ["src/main.tsx"]);

    const childPidFile = path.join(root, "direct-child.pid");
    const politeChild = path.join(root, "polite-child.mjs");
    fs.writeFileSync(
      politeChild,
      `
import fs from "node:fs";
process.on("SIGTERM", () => {
  process.exit(0);
});
fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid), "utf8");
setTimeout(() => {}, 15_000);
`,
      "utf8",
    );

    const lintWebUrl = pathToFileURL(
      path.join(repoRoot, "scripts/lint-web.mjs"),
    ).href;
    const parentRunner = path.join(root, "parent-direct.mjs");
    fs.writeFileSync(
      parentRunner,
      `
import { runWebLint } from ${JSON.stringify(lintWebUrl)};
const code = await runWebLint({
  argv: ["--max-warnings=0", "--format", "json"],
  cwd: ${JSON.stringify(root)},
  eslintBin: ${JSON.stringify(politeChild)},
  targets: ["src"],
});
process.exitCode = code;
`,
      "utf8",
    );

    const parent = spawn(process.execPath, [parentRunner], {
      cwd: root,
      stdio: "ignore",
    });

    const waitDeadline = Date.now() + 5_000;
    while (!fs.existsSync(childPidFile) && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(fs.existsSync(childPidFile)).toBe(true);

    parent.kill("SIGTERM");
    const exitResult = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) => {
      parent.on("close", (code, signal) => resolve({ code, signal }));
    });

    expect(exitResult.code).toBe(143);
  });

  it("delegates verbatim via pathToFileURL ESM import when given an explicit file path", () => {
    const root = makeTempDir("lint-web-direct-");
    writeFiles(root, ["src/main.tsx"]);
    const invocationsLog = path.join(root, "direct.jsonl");
    const fakeEslint = path.join(root, "fake-eslint.mjs");
    fs.writeFileSync(
      fakeEslint,
      `
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(invocationsLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
process.exitCode = 0;
`,
      "utf8",
    );

    const lintWebUrl = pathToFileURL(
      path.join(repoRoot, "scripts/lint-web.mjs"),
    ).href;
    const wrapper = path.join(root, "run.mjs");
    fs.writeFileSync(
      wrapper,
      `
import { runWebLint } from ${JSON.stringify(lintWebUrl)};
const code = await runWebLint({
  argv: ["--max-warnings=0", "src/main.tsx"],
  cwd: ${JSON.stringify(root)},
  eslintBin: ${JSON.stringify(fakeEslint)},
});
process.exitCode = code;
`,
      "utf8",
    );

    execFileSync(process.execPath, [wrapper], { cwd: root });
    const calls = fs
      .readFileSync(invocationsLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(calls).toEqual([["--max-warnings=0", "src/main.tsx"]]);
  });
});
