import { execFileSync, spawn } from "node:child_process";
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
  SHARD_CACHE_MARKER,
  assertTargetsExist,
  collectLintableFiles,
  estimateBaseCommandLineChars,
  estimateCommandLineChars,
  isLegacyEslintCacheFile,
  parseLintArgs,
  planShards,
  prepareShardCacheDir,
  resolveConcurrency,
  resolveEslintBin,
  runWebLint,
  shardCacheFileName,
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
      "../../.cache/web-eslintcache",
      "--cache-strategy",
      "content",
    ]);
    expect(ci.delegateDirect).toBe(false);
    expect(ci.cacheEnabled).toBe(true);
    expect(ci.cacheLocation).toBe("../../.cache/web-eslintcache");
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

  it("delegates to single-process ESLint for --cache=false, --no-cache, --cache-file, and --cache-location without --cache", () => {
    for (const argv of [
      ["--max-warnings=0", "--cache=false", "--cache-location", "foo"],
      ["--max-warnings=0", "--no-cache", "--cache-location", "foo"],
      ["--max-warnings=0", "--cache", "--cache-file", "foo"],
      ["--max-warnings=0", "--cache-location", "foo"],
      ["--max-warnings=0", "--cache", "--no-cache"],
    ]) {
      const parsed = parseLintArgs(argv);
      expect(parsed.delegateDirect, argv.join(" ")).toBe(true);
      expect(parsed.appendDefaultTargets, argv.join(" ")).toBe(true);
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
      ["--max-warnings=0", "--ext", ".ts"],
      ["--max-warnings=0", "--ignore-pattern", "e2e/**"],
      ["--max-warnings=0", "--rule", "no-console: off"],
      ["--max-warnings=0", "-c", "eslint.config.mjs"],
      ["--max-warnings=0", "-o", "report.json"],
      ["--max-warnings=0", "--unknown-flag"],
    ]) {
      const parsed = parseLintArgs(argv);
      expect(parsed.delegateDirect, argv.join(" ")).toBe(true);
      expect(parsed.appendDefaultTargets, argv.join(" ")).toBe(true);
    }
  });

  it("delegates verbatim without appending default targets for explicit targets, --, and meta flags", () => {
    for (const argv of [
      ["--max-warnings=0", "src/main.tsx"],
      ["--max-warnings=0", "--format", "json", "src/main.tsx"],
      ["--max-warnings=0", "--", "--weird-file.ts"],
      ["--stdin", "--stdin-filename", "a.ts"],
      ["--print-config", "src/main.tsx"],
      ["--help"],
      ["--version"],
    ]) {
      const parsed = parseLintArgs(argv);
      expect(parsed.delegateDirect, argv.join(" ")).toBe(true);
      expect(parsed.appendDefaultTargets, argv.join(" ")).toBe(false);
    }
  });
});

describe("planShards & target parity", () => {
  it("fails closed when any default target is missing", () => {
    const root = makeTempDir("lint-web-missing-");
    writeFiles(root, ["src/main.tsx"]);

    expect(() => assertTargetsExist(root, ["src", "vite.config.ts"])).toThrow(
      /Missing default @linger\/web lint target.*vite\.config\.ts/,
    );
    expect(() =>
      planShards(root, { targets: ["src", "vite.config.ts"] }),
    ).toThrow(/vite\.config\.ts/);
  });

  it("includes nested coverage/ directories while skipping recursive dist/ and node_modules/", () => {
    const root = makeTempDir("lint-web-coverage-");
    const expected = [
      "src/features/demo/coverage/sample.ts",
      "src/features/demo/coverage/nested/helper.tsx",
      "src/main.tsx",
    ];
    writeFiles(root, [
      ...expected,
      "src/features/demo/styles.css",
      "src/dist/generated.js",
      "src/node_modules/pkg/index.js",
    ]);

    const discovered = collectLintableFiles(root, ["src"]).sort();
    expect(discovered).toEqual([...expected].sort());

    const shards = planShards(root, { targets: ["src"], maxShardFiles: 2 });
    const covered = shards.flatMap((shard) =>
      collectLintableFiles(root, shard.paths),
    );
    expect(covered.sort()).toEqual([...expected].sort());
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
      "C:\\Users\\runneradmin\\actions-runner\\_work\\linger\\linger\\.cache\\web-eslintcache";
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
    const cacheDir = path.resolve(webRoot, "../../.cache/web-eslintcache");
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

describe("prepareShardCacheDir & legacy cache validation", () => {
  it("migrates verified legacy ESLint cache files and refuses unrelated files", () => {
    const root = makeTempDir("lint-web-cache-");

    // Valid flatted ESLint cache array migrates cleanly to a managed directory.
    const legacyPath = path.join(root, ".cache/web-eslintcache");
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    fs.writeFileSync(
      legacyPath,
      JSON.stringify([{ "/repo/apps/web/src/main.tsx": "1" }, { hash: "abc" }]),
      "utf8",
    );
    expect(isLegacyEslintCacheFile(legacyPath)).toBe(true);

    const cacheDir = prepareShardCacheDir(root, ".cache/web-eslintcache", 2);
    expect(fs.statSync(cacheDir).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, SHARD_CACHE_MARKER))).toBe(true);

    // Managed directory prunes stale shard-*.eslintcache files only.
    fs.writeFileSync(path.join(cacheDir, shardCacheFileName(0)), "ok", "utf8");
    fs.writeFileSync(path.join(cacheDir, shardCacheFileName(1)), "ok", "utf8");
    fs.writeFileSync(
      path.join(cacheDir, shardCacheFileName(4)),
      "stale",
      "utf8",
    );
    fs.writeFileSync(path.join(cacheDir, "shard-123"), "keep", "utf8");
    prepareShardCacheDir(root, ".cache/web-eslintcache", 2);
    expect(fs.readdirSync(cacheDir).sort()).toEqual([
      SHARD_CACHE_MARKER,
      "shard-00.eslintcache",
      "shard-01.eslintcache",
      "shard-123",
    ]);

    // Unrelated file is NEVER deleted or replaced.
    const unrelatedFile = path.join(root, "important.txt");
    fs.writeFileSync(unrelatedFile, "do not delete me\n", "utf8");
    expect(isLegacyEslintCacheFile(unrelatedFile)).toBe(false);
    expect(() => prepareShardCacheDir(root, "important.txt", 2)).toThrow(
      /Refusing to replace non-ESLint file/,
    );
    expect(fs.readFileSync(unrelatedFile, "utf8")).toBe("do not delete me\n");

    // Unmanaged non-empty directory without marker NEVER gets pruned.
    const userDir = path.join(root, "user-dir");
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(
      path.join(userDir, "shard-99.eslintcache"),
      "user",
      "utf8",
    );
    fs.writeFileSync(path.join(userDir, "shard-123"), "user", "utf8");
    prepareShardCacheDir(root, "user-dir", 1);
    expect(fs.readdirSync(userDir).sort()).toEqual([
      "shard-123",
      "shard-99.eslintcache",
    ]);
    expect(fs.existsSync(path.join(userDir, SHARD_CACHE_MARKER))).toBe(false);
  });

  it("defaults to an isolated shard cache directory when --cache-location is omitted", () => {
    const root = makeTempDir("lint-web-cache-default-");
    const cacheDir = prepareShardCacheDir(root, undefined, 2);
    expect(cacheDir).toBe(path.join(root, DEFAULT_SHARD_CACHE_DIR_NAME));
    expect(fs.statSync(cacheDir).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, SHARD_CACHE_MARKER))).toBe(true);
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
  it("never modifies or deletes unrelated cache files when delegated (--cache=false / --no-cache / --cache-file)", async () => {
    const root = makeTempDir("lint-web-no-touch-");
    writeFiles(root, ["src/main.tsx"]);

    const unrelatedFile = path.join(root, "keep-me.txt");
    fs.writeFileSync(unrelatedFile, "precious user file\n", "utf8");
    const existingDir = path.join(root, "existing-dir");
    fs.mkdirSync(existingDir, { recursive: true });
    fs.writeFileSync(path.join(existingDir, "shard-123"), "keep", "utf8");

    const callsLog = path.join(root, "calls.jsonl");
    const fakeEslint = path.join(root, "fake-eslint.mjs");
    fs.writeFileSync(
      fakeEslint,
      `
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
process.exit(0);
`,
      "utf8",
    );

    for (const argv of [
      ["--max-warnings=0", "--cache=false", "--cache-location", "keep-me.txt"],
      ["--max-warnings=0", "--no-cache", "--cache-location", "existing-dir"],
      ["--max-warnings=0", "--cache", "--cache-file", "keep-me.txt"],
    ]) {
      const code = await runWebLint({
        argv,
        cwd: root,
        eslintBin: fakeEslint,
        targets: ["src"],
      });
      expect(code).toBe(0);
    }

    expect(fs.statSync(unrelatedFile).isFile()).toBe(true);
    expect(fs.readFileSync(unrelatedFile, "utf8")).toBe("precious user file\n");
    expect(fs.readdirSync(existingDir)).toEqual(["shard-123"]);

    const calls = fs
      .readFileSync(callsLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(calls.length).toBe(3);
    for (const call of calls) {
      expect(call.at(-1)).toBe("src");
    }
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

    // Build a >1 MiB multibyte UTF-8 payload (4-byte emoji + 3-byte symbols)
    // written in deliberately misaligned odd-byte chunks across pipe boundaries.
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
  // Split mid-UTF-8-sequence (odd chunk size) to catch per-chunk string decoding bugs.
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
        ".cache/web-eslintcache",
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

    const cacheLoc = path.join(root, ".cache/web-eslintcache");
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

  it("terminates and awaits sibling child processes when another shard hits spawn ENOENT", async () => {
    const root = makeTempDir("lint-web-enoent-");
    writeFiles(root, [
      "src/a/one.ts",
      "src/a/two.ts",
      "src/b/three.ts",
      "src/b/four.ts",
    ]);

    const pidFile = path.join(root, "sibling.pid");
    const sleeper = path.join(root, "sleeper.mjs");
    fs.writeFileSync(
      sleeper,
      `
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");
setTimeout(() => {}, 30_000);
`,
      "utf8",
    );

    let spawnCount = 0;
    const waitBuf = new Int32Array(new SharedArrayBuffer(4));
    const controlledSpawn: typeof spawn = (command, args, options) => {
      spawnCount += 1;
      if (spawnCount === 1) {
        return spawn(command, args, options);
      }
      // Wait until the real sibling OS child has booted and written its PID so
      // we deterministically prove live sibling termination on ENOENT.
      const deadline = Date.now() + 5_000;
      while (!fs.existsSync(pidFile) && Date.now() < deadline) {
        Atomics.wait(waitBuf, 0, 0, 20);
      }
      // Trigger a genuine OS ENOENT spawn error on the second concurrent shard.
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
        eslintBin: sleeper,
        targets: ["src"],
        maxShardFiles: 2,
        stdout: outCap.writer,
        stderr: errCap.writer,
        spawnFn: controlledSpawn,
      }),
    ).rejects.toMatchObject({ code: "ENOENT" });

    // The sibling OS child must have booted and already be terminated & reaped.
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
process.exit(0);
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
