import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_MAX_ARGV_CHARS,
  DEFAULT_MAX_SHARD_FILES,
  DEFAULT_TARGETS,
  MIN_PARALLEL_RAM_BYTES,
  collectLintableFiles,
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseLintArgs", () => {
  it("does not mistake value-taking flags for positional file targets", () => {
    const parsed = parseLintArgs([
      "--max-warnings=0",
      "--cache",
      "--cache-location",
      "../../.cache/web-eslintcache",
      "--cache-strategy",
      "content",
      "--max-warnings",
      "0",
      "--format",
      "stylish",
      "--rule",
      "no-console: off",
      "--ignore-pattern",
      "dist/**",
      "--ext",
      ".ts,.tsx",
      "--concurrency",
      "off",
    ]);

    expect(parsed.delegateDirect).toBe(false);
    expect(parsed.positionalTargets).toEqual([]);
    expect(parsed.cacheEnabled).toBe(true);
    expect(parsed.cacheLocation).toBe("../../.cache/web-eslintcache");
    expect(parsed.forwardedFlags).not.toContain("--cache-location");
    expect(parsed.forwardedFlags).not.toContain("../../.cache/web-eslintcache");
    expect(parsed.forwardedFlags).toContain("--cache");
    expect(parsed.forwardedFlags).toContain("--cache-strategy");
    expect(parsed.forwardedFlags).toContain("content");
  });

  it("handles inline --cache-location=<path> and --no-cache overrides", () => {
    const parsed = parseLintArgs([
      "--cache",
      "--cache-location=../../.cache/custom",
      "--no-cache",
    ]);

    expect(parsed.delegateDirect).toBe(false);
    expect(parsed.cacheEnabled).toBe(false);
    expect(parsed.cacheLocation).toBe("../../.cache/custom");
    expect(parsed.forwardedFlags).toEqual(["--cache", "--no-cache"]);
  });

  it("delegates directly when explicit positional targets or -- targets are provided", () => {
    const explicit = parseLintArgs([
      "--max-warnings=0",
      "--cache-location",
      "../../.cache/web-eslintcache",
      "src/main.tsx",
    ]);
    expect(explicit.delegateDirect).toBe(true);
    expect(explicit.positionalTargets).toEqual(["src/main.tsx"]);

    const afterSeparator = parseLintArgs([
      "--max-warnings=0",
      "--",
      "--weird-file.ts",
    ]);
    expect(afterSeparator.delegateDirect).toBe(true);
    expect(afterSeparator.positionalTargets).toEqual(["--weird-file.ts"]);
  });

  it("delegates directly for --stdin and single-invocation info/output flags", () => {
    const stdinParsed = parseLintArgs(["--stdin", "--stdin-filename", "a.ts"]);
    expect(stdinParsed.delegateDirect).toBe(true);
    expect(stdinParsed.appendDefaultTargets).toBe(false);

    const printCfg = parseLintArgs(["--print-config", "src/main.tsx"]);
    expect(printCfg.delegateDirect).toBe(true);
    expect(printCfg.appendDefaultTargets).toBe(false);

    const outputOnly = parseLintArgs(["-o", "report.json"]);
    expect(outputOnly.delegateDirect).toBe(true);
    expect(outputOnly.appendDefaultTargets).toBe(true);

    const helpParsed = parseLintArgs(["--help"]);
    expect(helpParsed.delegateDirect).toBe(true);
    expect(helpParsed.appendDefaultTargets).toBe(false);
  });
});

describe("planShards", () => {
  it("produces a complete, pairwise-disjoint partition respecting file and argv caps", () => {
    const root = makeTempDir("lint-web-shards-");
    const created: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      created.push(
        `src/features/alpha/very-long-component-name-${String(i).padStart(2, "0")}.tsx`,
      );
    }
    for (let i = 0; i < 15; i += 1) {
      created.push(
        `src/features/beta/sub/file-${String(i).padStart(2, "0")}.ts`,
      );
    }
    created.push(
      "src/main.tsx",
      "e2e/smoke.spec.ts",
      "scripts/tool.mjs",
      "vite.config.ts",
    );
    // Ignored / non-lintable files must not be counted or emitted.
    writeFiles(root, [
      ...created,
      "src/features/alpha/styles.css",
      "src/dist/generated.js",
      "src/node_modules/pkg/index.js",
    ]);

    const targets = ["src", "e2e", "scripts", "vite.config.ts"];
    const allExpected = collectLintableFiles(root, targets).sort();
    expect(allExpected).toEqual([...created].sort());

    const shards = planShards(root, {
      targets,
      maxShardFiles: 12,
      maxArgvChars: 320,
    });
    expect(shards.length).toBeGreaterThan(3);

    const seen = new Set<string>();
    let totalCount = 0;
    for (const shard of shards) {
      expect(shard.fileCount).toBeLessThanOrEqual(12);
      expect(shard.argvChars).toBeLessThanOrEqual(320);
      const covered = collectLintableFiles(root, shard.paths);
      expect(covered.length).toBe(shard.fileCount);
      totalCount += covered.length;
      for (const file of covered) {
        expect(seen.has(file), `duplicate file ${file}`).toBe(false);
        seen.add(file);
      }
    }

    expect(totalCount).toBe(allExpected.length);
    expect([...seen].sort()).toEqual(allExpected);
  });

  it("covers 100% of real apps/web lint targets with zero duplicates and safe argv lengths", () => {
    const allWebFiles = collectLintableFiles(webRoot, DEFAULT_TARGETS).sort();
    expect(allWebFiles.length).toBeGreaterThan(1000);

    const shards = planShards(webRoot, {
      targets: DEFAULT_TARGETS,
      maxShardFiles: DEFAULT_MAX_SHARD_FILES,
      maxArgvChars: DEFAULT_MAX_ARGV_CHARS,
    });
    expect(shards.length).toBeGreaterThanOrEqual(2);

    const covered = new Set<string>();
    for (const shard of shards) {
      expect(shard.fileCount).toBeGreaterThan(0);
      expect(shard.fileCount).toBeLessThanOrEqual(DEFAULT_MAX_SHARD_FILES);
      expect(shard.argvChars).toBeLessThanOrEqual(DEFAULT_MAX_ARGV_CHARS);
      for (const file of collectLintableFiles(webRoot, shard.paths)) {
        expect(covered.has(file), `duplicate coverage for ${file}`).toBe(false);
        covered.add(file);
      }
    }

    expect([...covered].sort()).toEqual(allWebFiles);
  });
});

describe("prepareShardCacheDir", () => {
  it("migrates a legacy single-file cache to a directory and prunes stale shard caches", () => {
    const root = makeTempDir("lint-web-cache-");
    const legacyFile = path.join(root, ".cache/web-eslintcache");
    fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
    fs.writeFileSync(legacyFile, '{"legacy":true}', "utf8");

    const cacheDir = prepareShardCacheDir(root, ".cache/web-eslintcache", 3);
    expect(cacheDir).toBe(legacyFile);
    expect(fs.statSync(cacheDir).isDirectory()).toBe(true);

    // Seed current + stale shard cache files plus an unrelated file.
    fs.writeFileSync(path.join(cacheDir, shardCacheFileName(0)), "ok", "utf8");
    fs.writeFileSync(path.join(cacheDir, shardCacheFileName(1)), "ok", "utf8");
    fs.writeFileSync(
      path.join(cacheDir, shardCacheFileName(2)),
      "stale",
      "utf8",
    );
    fs.writeFileSync(
      path.join(cacheDir, shardCacheFileName(5)),
      "stale",
      "utf8",
    );
    fs.writeFileSync(path.join(cacheDir, "README.txt"), "keep", "utf8");

    prepareShardCacheDir(root, ".cache/web-eslintcache", 2);
    expect(fs.readdirSync(cacheDir).sort()).toEqual([
      "README.txt",
      "shard-00.eslintcache",
      "shard-01.eslintcache",
    ]);
  });

  it("defaults to an isolated .eslintcache-shards directory when --cache-location is omitted", () => {
    const root = makeTempDir("lint-web-cache-default-");
    const cacheDir = prepareShardCacheDir(root, undefined, 2);
    expect(cacheDir).toBe(path.join(root, ".eslintcache-shards"));
    expect(fs.statSync(cacheDir).isDirectory()).toBe(true);
  });
});

describe("resolveConcurrency", () => {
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
});

describe("resolveEslintBin", () => {
  it("resolves an existing eslint CLI entrypoint under ESLint v10 package exports", () => {
    const binPath = resolveEslintBin();
    expect(binPath.endsWith(".js")).toBe(true);
    expect(fs.existsSync(binPath)).toBe(true);
  });
});

describe("runWebLint execution & failure propagation", () => {
  it("isolates per-shard cache paths and propagates non-zero exit when any shard fails", async () => {
    const root = makeTempDir("lint-web-run-");
    writeFiles(root, [
      "src/a/one.ts",
      "src/a/two.ts",
      "src/b/three.ts",
      "src/b/four.ts",
      "src/c/five.ts",
      "src/c/six.ts",
    ]);

    const invocationsLog = path.join(root, "invocations.jsonl");
    const fakeEslint = path.join(root, "fake-eslint.mjs");
    fs.writeFileSync(
      fakeEslint,
      `
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(invocationsLog)}, JSON.stringify(args) + "\\n");
const failTarget = process.env.FAKE_ESLINT_FAIL_ON || "";
if (failTarget && args.some((arg) => arg.includes(failTarget))) {
  process.stderr.write("lint error in " + failTarget + "\\n");
  process.exit(1);
}
process.exit(0);
`,
      "utf8",
    );

    const outChunks: string[] = [];
    const errChunks: string[] = [];
    const fakeStdout = {
      write: (s: string) => {
        outChunks.push(s);
        return true;
      },
    };
    const fakeStderr = {
      write: (s: string) => {
        errChunks.push(s);
        return true;
      },
    };

    // Legacy file at cache location should be migrated cleanly to a directory.
    const cacheLoc = path.join(root, ".cache/web-eslintcache");
    fs.mkdirSync(path.dirname(cacheLoc), { recursive: true });
    fs.writeFileSync(cacheLoc, "legacy", "utf8");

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
      env: {
        ...process.env,
        WEB_LINT_CONCURRENCY: "2",
        FAKE_ESLINT_FAIL_ON: "src/b",
      },
      totalMemBytes: 32 * 1024 ** 3,
      eslintBin: fakeEslint,
      targets: ["src"],
      maxShardFiles: 2,
      stdout: fakeStdout as unknown as NodeJS.WriteStream,
      stderr: fakeStderr as unknown as NodeJS.WriteStream,
    });

    expect(code).toBe(1);
    expect(errChunks.join("")).toContain("lint error in src/b");

    const calls = fs
      .readFileSync(invocationsLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(calls.length).toBe(3);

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

  it("delegates verbatim to a single ESLint invocation when given an explicit file path", () => {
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

    // Exercise CLI entrypoint end-to-end with an explicit file target via helper.
    const wrapper = path.join(root, "run.mjs");
    fs.writeFileSync(
      wrapper,
      `
import { runWebLint } from ${JSON.stringify(path.join(repoRoot, "scripts/lint-web.mjs"))};
const code = await runWebLint({
  argv: ["--max-warnings=0", "src/main.tsx"],
  cwd: ${JSON.stringify(root)},
  eslintBin: ${JSON.stringify(fakeEslint)},
});
process.exit(code);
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
