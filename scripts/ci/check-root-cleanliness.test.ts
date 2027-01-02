import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  ALLOWED_ROOT_ENTRIES,
  BLOCKED_PR_MEDIA_EXTENSIONS,
  checkRootCleanliness,
  findBlockedPrMediaAdditions,
  findUnexpectedRootEntries,
  parseArgs,
  PR_MEDIA_GUARDED_PREFIXES,
} from "./check-root-cleanliness.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const CLI_PATH = path.join(REPO_ROOT, "scripts/ci/check-root-cleanliness.mjs");

function makeGitFixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "linger-root-cleanliness-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
      encoding: "utf8",
    }).trim();

  git("init", "-q");
  git("config", "core.autocrlf", "false");
  writeFileSync(path.join(dir, ".gitignore"), ".env\nnode_modules/\n");
  writeFileSync(path.join(dir, "AGENTS.md"), "# Agents\n");
  mkdirSync(path.join(dir, "docs/evidence/legacy"), { recursive: true });
  writeFileSync(path.join(dir, "docs/evidence/legacy/old.png"), "legacy-png");
  mkdirSync(path.join(dir, "docs/pr-assets"), { recursive: true });
  writeFileSync(path.join(dir, "docs/pr-assets/old.webm"), "legacy-webm");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  const baseSha = git("rev-parse", "HEAD");
  return { dir, git, baseSha };
}

describe("check-root-cleanliness pure evaluators", () => {
  it("accepts registered root entries and reports unregistered files or directories", () => {
    expect(
      findUnexpectedRootEntries([
        "AGENTS.md",
        "docs/readme.md",
        "scripts/a.mjs",
      ]),
    ).toEqual([]);
    expect(
      findUnexpectedRootEntries([
        "AGENTS.md",
        "stray-notes.md",
        "scratch\\temp.ts",
        "./extra-dir/file.txt",
      ]),
    ).toEqual(["extra-dir", "scratch", "stray-notes.md"]);
  });

  it("blocks configured binary media extensions case-insensitively only under guarded prefixes", () => {
    expect(PR_MEDIA_GUARDED_PREFIXES).toEqual([
      "docs/evidence/",
      "docs/pr-assets/",
    ]);
    expect(BLOCKED_PR_MEDIA_EXTENSIONS).toEqual(
      expect.arrayContaining([
        ".png",
        ".jpg",
        ".jpeg",
        ".webp",
        ".gif",
        ".mp4",
        ".webm",
      ]),
    );

    const blocked = findBlockedPrMediaAdditions([
      "docs/evidence/new-shot.PNG",
      "docs/evidence/sub/clip.mp4",
      "docs\\pr-assets\\demo.WebM",
      "docs/pr-assets/photo.jpg",
      "docs/pr-assets/anim.gif",
      "docs/pr-assets/preview.webp",
      "docs/evidence/notes.md",
      "assets/logo.png",
      "apps/web/public/banner.webp",
    ]);
    expect(blocked).toEqual([
      "docs/evidence/new-shot.PNG",
      "docs/evidence/sub/clip.mp4",
      "docs/pr-assets/anim.gif",
      "docs/pr-assets/demo.WebM",
      "docs/pr-assets/photo.jpg",
      "docs/pr-assets/preview.webp",
    ]);
  });

  it("parses CLI arguments and rejects unknown flags", () => {
    expect(
      parseArgs([
        "--root",
        "/repo",
        "--base",
        "main",
        "--head",
        "HEAD",
        "--json",
      ]),
    ).toEqual({
      rootDir: "/repo",
      base: "main",
      head: "HEAD",
      json: true,
      help: false,
    });
    expect(() => parseArgs(["--bogus"])).toThrow(/Unknown argument/);
    expect(() => parseArgs(["--base"])).toThrow(/requires a value/);
    expect(() => parseArgs(["--head", "HEAD"])).toThrow(
      /--head requires --base/,
    );
  });
});

describe("check-root-cleanliness git integration", () => {
  it("blocks new root clutter and new PR binary media while leaving historical media untouched", () => {
    const { dir, git, baseSha } = makeGitFixture();
    try {
      // Modifying a non-media file and leaving historical media alone passes.
      mkdirSync(path.join(dir, "docs/evidence/new"), { recursive: true });
      writeFileSync(
        path.join(dir, "docs/evidence/new/summary.md"),
        "# Summary\n",
      );
      // Ignored local files at root must not trigger violations.
      writeFileSync(path.join(dir, ".env"), "SECRET=1\n");
      git("add", "docs/evidence/new/summary.md");
      git("commit", "-q", "-m", "docs update");
      const cleanHead = git("rev-parse", "HEAD");

      const cleanCommit = checkRootCleanliness({
        rootDir: dir,
        base: baseSha,
        head: cleanHead,
      });
      expect(cleanCommit.ok).toBe(true);
      expect(cleanCommit.unexpectedRootEntries).toEqual([]);
      expect(cleanCommit.blockedMediaAdditions).toEqual([]);

      // Adding an unregistered root file and new PR media must fail.
      writeFileSync(path.join(dir, "scratch-dump.md"), "stray\n");
      writeFileSync(path.join(dir, "docs/evidence/new/shot.png"), "png-bytes");
      writeFileSync(
        path.join(dir, "docs/pr-assets/walkthrough.mp4"),
        "mp4-bytes",
      );
      git("add", ".");
      git("commit", "-q", "-m", "add clutter and media");
      const dirtyHead = git("rev-parse", "HEAD");

      const dirtyCommit = checkRootCleanliness({
        rootDir: dir,
        base: baseSha,
        head: dirtyHead,
      });
      expect(dirtyCommit.ok).toBe(false);
      expect(dirtyCommit.unexpectedRootEntries).toEqual(["scratch-dump.md"]);
      expect(dirtyCommit.blockedMediaAdditions).toEqual([
        "docs/evidence/new/shot.png",
        "docs/pr-assets/walkthrough.mp4",
      ]);

      // Untracked files do not fail commit mode (used by repository-gate fixtures).
      writeFileSync(path.join(dir, "untracked-harness.log"), "log\n");
      const commitIgnoresUntracked = checkRootCleanliness({
        rootDir: dir,
        base: baseSha,
        head: cleanHead,
      });
      expect(commitIgnoresUntracked.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("catches untracked root clutter and staged/untracked PR media in worktree mode", () => {
    const { dir, baseSha } = makeGitFixture();
    try {
      writeFileSync(path.join(dir, "local-stray.txt"), "stray\n");
      writeFileSync(path.join(dir, "docs/pr-assets/untracked.webp"), "webp");

      const res = checkRootCleanliness({
        rootDir: dir,
        base: baseSha,
      });
      expect(res.ok).toBe(false);
      expect(res.mode).toBe("worktree");
      expect(res.unexpectedRootEntries).toEqual(["local-stray.txt"]);
      expect(res.blockedMediaAdditions).toEqual([
        "docs/pr-assets/untracked.webp",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes on the real repository via both API and cross-platform CLI", () => {
    expect(ALLOWED_ROOT_ENTRIES.size).toBe(51);
    const res = checkRootCleanliness({ rootDir: REPO_ROOT });
    expect(res.violations).toEqual([]);
    expect(res.ok).toBe(true);

    const cli = spawnSync(
      process.execPath,
      [CLI_PATH, "--root", REPO_ROOT, "--json"],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
      },
    );
    expect(cli.status).toBe(0);
    const parsed = JSON.parse(cli.stdout) as {
      ok: boolean;
      violations: string[];
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.violations).toEqual([]);
  });

  it("rejects --head without --base and fails closed without stack traces on invalid git refs", () => {
    expect(() =>
      checkRootCleanliness({ rootDir: REPO_ROOT, head: "HEAD" }),
    ).toThrow(/head requires base/);

    const missingBase = spawnSync(
      process.execPath,
      [CLI_PATH, "--root", REPO_ROOT, "--head", "HEAD"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    expect(missingBase.status).toBe(2);
    expect(missingBase.stderr).toContain("--head requires --base");
    expect(missingBase.stdout).toBe("");

    const badRef = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "--root",
        REPO_ROOT,
        "--base",
        "refs/heads/does-not-exist-9f8e7d",
        "--head",
        "HEAD",
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    expect(badRef.status).toBe(1);
    expect(badRef.stderr).toContain("Root cleanliness check error:");
    expect(badRef.stderr).not.toMatch(/^\s+at\s+/m);
  });
});
