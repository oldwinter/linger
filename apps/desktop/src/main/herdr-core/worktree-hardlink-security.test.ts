import { execFileSync } from "node:child_process";
import fs, {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  inspectWorkspaceGit,
  isDisallowedAutoWorkspaceRoot,
  isHardlinkedRegularFile,
  listWorkspaceTree,
  readWorkspaceFile,
  resolveConfinedTarget,
  resolveConfinedTargetAsync,
  type ResolvedWorkspaceRoot,
} from "../companion/workspace-inspector.js";
import {
  isValidOpenedRegularFileIdentity,
  readConfinedRegularFileAsync,
} from "../companion/workspace-path-guard.js";
import { isDisallowedWindowsWorkspaceRoot } from "../workspace-grants.js";
import { readLocalImageStoreFile } from "./conversation-v2.js";
import { HerdrCoreLocalBridge } from "./local-bridge.js";
import { HerdrCoreWorktreeService } from "./worktree-service.js";

const OUTSIDE_SECRET = "OUTSIDE_HARDLINK_SECRET_TOKEN_ALPHA";
const ENV_SECRET = "ENV_HARDLINK_SECRET_TOKEN_BETA";
const GIT_CONFIG_SECRET = "git-hardlink-secret-token-gamma";
const TRAILING_GIT_SECRET = "TRAILING_SPACE_GIT_SECRET_DELTA";
const VALID_IMAGE_HEX = "0123456789abcdef0123456789abcdef";
const HARDLINK_IMAGE_NAME = `${VALID_IMAGE_HEX}.png`;
const BENIGN_IMAGE_NAME = "fedcba9876543210fedcba9876543210.png";

function runGit(cwd: string, args: readonly string[]): void {
  execFileSync("git", [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdio: "ignore",
  });
}

function assertNoSecretLeaked(payload: string): void {
  expect(payload).not.toContain(OUTSIDE_SECRET);
  expect(payload).not.toContain(ENV_SECRET);
  expect(payload).not.toContain(GIT_CONFIG_SECRET);
  expect(payload).not.toContain(TRAILING_GIT_SECRET);
}

interface SecurityFixture {
  readonly baseDir: string;
  readonly repoDir: string;
  readonly repoReal: string;
  readonly outsideSecretFile: string;
  readonly imagesDir: string;
  readonly service: HerdrCoreWorktreeService;
  readonly ws: ResolvedWorkspaceRoot;
}

function createFixture(options?: {
  readonly hardlinkGitConfig?: boolean;
}): SecurityFixture {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "herdr-hardlink-sec-"));
  const repoDir = path.join(baseDir, "repo");
  const outsideDir = path.join(baseDir, "outside");
  const imagesDir = path.join(baseDir, "images");
  const stateDir = path.join(baseDir, "state");

  mkdirSync(path.join(repoDir, "src", "nested"), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(imagesDir, { recursive: true });

  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["config", "commit.gpgsign", "false"]);
  runGit(repoDir, ["config", "linger.secretToken", GIT_CONFIG_SECRET]);

  const outsideSecretFile = path.join(outsideDir, "outside-secret.txt");
  writeFileSync(
    outsideSecretFile,
    `${OUTSIDE_SECRET}\nline 2\nline 3\nline 4\nline 5\n`,
  );
  writeFileSync(path.join(repoDir, ".env"), `${ENV_SECRET}\nMODE=prod\n`);
  writeFileSync(
    path.join(repoDir, "README.md"),
    "# Benign Workspace\nline 2\nline 3\nline 4\nline 5\nline 6\n",
  );
  writeFileSync(
    path.join(repoDir, "src", "index.ts"),
    "export const version = 1;\n",
  );
  writeFileSync(
    path.join(repoDir, "tracked-hl.txt"),
    "initial benign content\n",
  );
  writeFileSync(
    path.join(repoDir, "tracked-staged-hl.txt"),
    "initial staged content\n",
  );

  runGit(repoDir, [
    "add",
    "README.md",
    "src/index.ts",
    "tracked-hl.txt",
    "tracked-staged-hl.txt",
  ]);
  runGit(repoDir, ["commit", "-m", "feat: initial fixture"]);

  // Untracked hardlinks targeting outside workspace, .env, and (when requested) .git/config.
  linkSync(outsideSecretFile, path.join(repoDir, "safe-outside.txt"));
  linkSync(path.join(repoDir, ".env"), path.join(repoDir, "safe-env.txt"));
  if (options?.hardlinkGitConfig !== false) {
    linkSync(
      path.join(repoDir, ".git", "config"),
      path.join(repoDir, "safe-git-config.txt"),
    );
  }

  // Tracked unstaged hardlink: unlink original and replace with hardlink to outside secret.
  unlinkSync(path.join(repoDir, "tracked-hl.txt"));
  linkSync(outsideSecretFile, path.join(repoDir, "tracked-hl.txt"));

  // Tracked staged hardlink: replace with hardlink and stage the change.
  unlinkSync(path.join(repoDir, "tracked-staged-hl.txt"));
  linkSync(outsideSecretFile, path.join(repoDir, "tracked-staged-hl.txt"));
  runGit(repoDir, ["add", "tracked-staged-hl.txt"]);

  // Benign tracked edit alongside the hardlinks to verify selective diff scrubbing.
  writeFileSync(
    path.join(repoDir, "src", "index.ts"),
    "export const version = 2;\n",
  );

  // Image store: one hardlinked secret masquerading as a PNG and one benign regular PNG.
  linkSync(outsideSecretFile, path.join(imagesDir, HARDLINK_IMAGE_NAME));
  writeFileSync(
    path.join(imagesDir, BENIGN_IMAGE_NAME),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );

  const repoReal = realpathSync.native(repoDir);
  const service = new HerdrCoreWorktreeService({
    stateDir,
    detectPr: async () => null,
  });
  const ws: ResolvedWorkspaceRoot = {
    id: "ws_hardlink_sec",
    name: "repo",
    rootReal: repoReal,
    rootBasename: "repo",
    source: "configured",
  };
  return {
    baseDir,
    repoDir,
    repoReal,
    outsideSecretFile,
    imagesDir,
    service,
    ws,
  };
}

describe("hardlink confinement, root guards, trailing-space tree filter, and git diffPath validation", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("blocks hardlinked regular files across all six surfaces while allowing benign files and POSIX directories", async () => {
    const fixture = createFixture();
    cleanups.push(() =>
      rmSync(fixture.baseDir, { recursive: true, force: true }),
    );
    const bridge = new HerdrCoreLocalBridge({
      worktreeService: fixture.service,
      imageStoreDir: fixture.imagesDir,
    });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    const headers = { authorization: `Bearer ${bridge.token()}` };

    // Regular-file-only helper contract: directories (nlink >= 2 on POSIX) remain allowed.
    expect(isHardlinkedRegularFile(lstatSync(fixture.repoReal))).toBe(false);
    expect(
      isHardlinkedRegularFile(lstatSync(path.join(fixture.repoReal, "src"))),
    ).toBe(false);
    expect(
      isHardlinkedRegularFile(
        lstatSync(path.join(fixture.repoReal, "README.md")),
      ),
    ).toBe(false);
    expect(
      isHardlinkedRegularFile(
        lstatSync(path.join(fixture.repoReal, "safe-outside.txt")),
      ),
    ).toBe(true);

    const hardlinkTargets = [
      "safe-outside.txt",
      "safe-env.txt",
      "safe-git-config.txt",
      "tracked-hl.txt",
      "tracked-staged-hl.txt",
    ] as const;

    // Optional symlink-to-hardlink check on platforms permitting unprivileged symlinks.
    const extraHardlinkAlias: string[] = [];
    if (process.platform !== "win32") {
      symlinkSync(
        path.join(fixture.repoDir, "safe-outside.txt"),
        path.join(fixture.repoDir, "symlink-to-hl.txt"),
      );
      extraHardlinkAlias.push("symlink-to-hl.txt");
    }

    const allHardlinkRelPaths = [...hardlinkTargets, ...extraHardlinkAlias];

    for (const rel of allHardlinkRelPaths) {
      // Surface 6: resolveConfinedTarget sync & async parity.
      const syncConfined = resolveConfinedTarget(fixture.repoReal, rel);
      const asyncConfined = await resolveConfinedTargetAsync(
        fixture.repoReal,
        rel,
      );
      expect(syncConfined, `resolveConfinedTarget(${rel})`).toEqual(
        asyncConfined,
      );
      expect(syncConfined, `resolveConfinedTarget(${rel})`).toMatchObject({
        ok: false,
        status: 403,
        code: "FORBIDDEN_PATH",
      });

      // Surface 1: HerdrCoreWorktreeService.inspectFile (full + streaming).
      const directFull = fixture.service.inspectFile(fixture.repoDir, rel);
      expect(directFull, `inspectFile full ${rel}`).toMatchObject({
        ok: false,
        status: 403,
        code: "FORBIDDEN_PATH",
      });
      const directStream = await fixture.service.inspectFile(
        fixture.repoDir,
        rel,
        undefined,
        { startLine: 1, lineCount: 5 },
      );
      expect(directStream, `inspectFile stream ${rel}`).toMatchObject({
        ok: false,
        status: 403,
        code: "FORBIDDEN_PATH",
      });

      // Live HTTP /herdr-core/worktrees/file (full + streaming).
      for (const suffix of ["", "&start_line=1&line_count=5"]) {
        const httpRes = await fetch(
          `http://127.0.0.1:${port}/herdr-core/worktrees/file?path=${encodeURIComponent(fixture.repoDir)}&rel_path=${encodeURIComponent(rel)}${suffix}`,
          { headers },
        );
        const body = await httpRes.text();
        expect(httpRes.status, `HTTP file ${rel}${suffix}`).toBe(403);
        expect(body).toContain("FORBIDDEN_PATH");
        assertNoSecretLeaked(body);
      }

      // Surface 2: readWorkspaceFile (TOCTOU-hardened fd-level check).
      const wsRead = await readWorkspaceFile(fixture.ws, rel);
      expect(wsRead, `readWorkspaceFile ${rel}`).toMatchObject({
        ok: false,
        status: 403,
        code: "FORBIDDEN_PATH",
      });

      // Surface 4: inspectWorkspaceGit & HTTP /herdr-core/worktrees/status?diff_path=...
      for (const staged of [false, true]) {
        const gitDirect = await inspectWorkspaceGit(fixture.ws, {
          diffPath: rel,
          staged,
        });
        expect(
          gitDirect,
          `inspectWorkspaceGit ${rel} staged=${staged}`,
        ).toMatchObject({
          ok: false,
          status: 403,
          code: "FORBIDDEN_PATH",
        });

        const httpGit = await fetch(
          `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(fixture.repoDir)}&diff_path=${encodeURIComponent(rel)}&staged=${staged ? "true" : "false"}`,
          { headers },
        );
        const httpGitBody = await httpGit.text();
        expect(
          httpGit.status,
          `HTTP status diff_path=${rel} staged=${staged}`,
        ).toBe(403);
        expect(httpGitBody).toContain("FORBIDDEN_PATH");
        assertNoSecretLeaked(httpGitBody);
      }
    }

    // While .git/config is hardlinked (nlink > 1), whole-repo git inspection fails closed.
    const blockedWhole = await inspectWorkspaceGit(fixture.ws, {});
    expect(blockedWhole).toMatchObject({
      ok: false,
      status: 403,
      code: "UNSAFE_GIT_CONFIG",
    });
    assertNoSecretLeaked(JSON.stringify(blockedWhole));

    // Surface 3: listWorkspaceTree (flat + recursive search) and HTTP /herdr-core/worktrees/tree
    // must never mark hardlinked files as restricted: false.
    const treeFlat = await listWorkspaceTree(fixture.ws, "", "");
    expect(treeFlat.ok).toBe(true);
    if (treeFlat.ok) {
      for (const rel of allHardlinkRelPaths) {
        const entry = treeFlat.data.entries.find((e) => e.path === rel);
        if (entry) {
          expect(entry.restricted, `flat tree ${rel}`).toBe(true);
        }
      }
      expect(
        treeFlat.data.entries.find((e) => e.path === "README.md")?.restricted,
      ).toBe(false);
      expect(treeFlat.data.entries.find((e) => e.path === "src")?.kind).toBe(
        "dir",
      );
    }

    const treeSearch = await listWorkspaceTree(fixture.ws, "", "safe-");
    expect(treeSearch.ok).toBe(true);
    if (treeSearch.ok) {
      expect(treeSearch.data.entries.length).toBeGreaterThan(0);
      for (const entry of treeSearch.data.entries) {
        expect(entry.restricted, `search tree ${entry.path}`).toBe(true);
      }
    }

    const httpTree = await fetch(
      `http://127.0.0.1:${port}/herdr-core/worktrees/tree?path=${encodeURIComponent(fixture.repoDir)}`,
      { headers },
    );
    expect(httpTree.status).toBe(200);
    const httpTreeJson = (await httpTree.json()) as {
      readonly entries: readonly {
        readonly path: string;
        readonly restricted: boolean;
      }[];
    };
    for (const rel of allHardlinkRelPaths) {
      const entry = httpTreeJson.entries.find((e) => e.path === rel);
      if (entry) {
        expect(entry.restricted, `HTTP tree ${rel}`).toBe(true);
      }
    }

    // Restore .git/config to nlink === 1 while keeping tracked working-tree hardlinks so
    // Surface 4 whole-repo diff scrubbing can be verified against benign tracked edits.
    unlinkSync(path.join(fixture.repoDir, "safe-git-config.txt"));

    // Surface 4 whole-repo diff (without diff_path) must scrub tracked hardlinks (unstaged & staged)
    // while preserving benign tracked edits.
    const wholeUnstaged = await inspectWorkspaceGit(fixture.ws, {});
    expect(wholeUnstaged.ok).toBe(true);
    if (wholeUnstaged.ok) {
      expect(wholeUnstaged.data.diff).toContain("export const version = 2;");
      assertNoSecretLeaked(wholeUnstaged.data.diff);
    }

    const wholeStaged = await inspectWorkspaceGit(fixture.ws, { staged: true });
    expect(wholeStaged.ok).toBe(true);
    if (wholeStaged.ok) {
      assertNoSecretLeaked(wholeStaged.data.diff);
    }

    const httpWholeStatus = await fetch(
      `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(fixture.repoDir)}`,
      { headers },
    );
    expect(httpWholeStatus.status).toBe(200);
    const httpWholeBody = await httpWholeStatus.text();
    expect(httpWholeBody).toContain("export const version = 2;");
    assertNoSecretLeaked(httpWholeBody);

    // Surface 5: readLocalImageStoreFile & HTTP /herdr-core/image/<name>
    // reject hardlinked image files with 404 and zero leaked bytes.
    const hlImage = await readLocalImageStoreFile(
      HARDLINK_IMAGE_NAME,
      fixture.imagesDir,
    );
    expect(hlImage).toMatchObject({
      ok: false,
      status: 404,
      code: "NOT_FOUND",
    });

    const httpHlImage = await fetch(
      `http://127.0.0.1:${port}/herdr-core/image/${HARDLINK_IMAGE_NAME}`,
      { headers },
    );
    const httpHlImageBody = await httpHlImage.text();
    expect(httpHlImage.status).toBe(404);
    assertNoSecretLeaked(httpHlImageBody);

    // Benign controls: regular files (nlink === 1), directories (nlink >= 2 on POSIX),
    // normal tracked diffs, and benign images all continue to succeed.
    expect(resolveConfinedTarget(fixture.repoReal, "")).toMatchObject({
      ok: true,
    });
    expect(
      await resolveConfinedTargetAsync(fixture.repoReal, "src"),
    ).toMatchObject({ ok: true });

    const benignFull = fixture.service.inspectFile(
      fixture.repoDir,
      "README.md",
    );
    expect(benignFull.ok).toBe(true);
    if (benignFull.ok) {
      expect(benignFull.data.content).toContain("# Benign Workspace");
    }

    const benignStream = await fixture.service.inspectFile(
      fixture.repoDir,
      "README.md",
      undefined,
      { startLine: 1, lineCount: 3 },
    );
    expect(benignStream.ok).toBe(true);
    if (benignStream.ok) {
      expect(benignStream.data.returnedLines).toBe(3);
      expect(benignStream.data.hasMore).toBe(true);
    }

    const benignWsRead = await readWorkspaceFile(fixture.ws, "src/index.ts");
    expect(benignWsRead.ok).toBe(true);
    if (benignWsRead.ok) {
      expect(benignWsRead.data.content).toContain("export const version = 2;");
    }

    const benignSubTree = await listWorkspaceTree(fixture.ws, "src", "");
    expect(benignSubTree.ok).toBe(true);
    if (benignSubTree.ok) {
      expect(benignSubTree.data.entries.map((e) => e.path)).toContain(
        "src/index.ts",
      );
    }

    const benignGitDiff = await inspectWorkspaceGit(fixture.ws, {
      diffPath: "src/index.ts",
    });
    expect(benignGitDiff.ok).toBe(true);
    if (benignGitDiff.ok) {
      expect(benignGitDiff.data.diff).toContain("export const version = 2;");
    }

    const benignImage = await readLocalImageStoreFile(
      BENIGN_IMAGE_NAME,
      fixture.imagesDir,
    );
    expect(benignImage.ok).toBe(true);
    if (benignImage.ok) {
      expect(benignImage.mime).toBe("image/png");
      expect(benignImage.data.byteLength).toBe(8);
    }

    const httpBenignImage = await fetch(
      `http://127.0.0.1:${port}/herdr-core/image/${BENIGN_IMAGE_NAME}`,
      { headers },
    );
    expect(httpBenignImage.status).toBe(200);
    expect(httpBenignImage.headers.get("content-type")).toBe("image/png");
  });

  it("blocks UNC subpaths, Windows device roots, and raw POSIX system roots in auto and Windows root guards", () => {
    const tempWorkspace = mkdtempSync(
      path.join(os.tmpdir(), "herdr-root-guard-"),
    );
    cleanups.push(() =>
      rmSync(tempWorkspace, { recursive: true, force: true }),
    );

    const blockedWindowsAndUnc = [
      "\\\\localhost\\c$\\Windows",
      "\\\\127.0.0.1\\c$\\Windows",
      "\\\\server\\share",
      "\\\\server\\share\\sub",
      "//localhost/c$/Windows",
      "\\\\?\\UNC\\localhost\\c$\\Windows",
      "\\\\?\\UNC\\server\\share\\sub",
      "\\\\?\\C:\\Windows",
      "\\\\.\\C:\\Windows",
      "C:\\Windows.",
    ] as const;

    for (const candidate of blockedWindowsAndUnc) {
      expect(
        isDisallowedAutoWorkspaceRoot(candidate),
        `auto root ${candidate}`,
      ).toBe(true);
      expect(
        isDisallowedWindowsWorkspaceRoot(candidate),
        `windows root ${candidate}`,
      ).toBe(true);
    }

    for (const posixBlocked of [
      "/",
      "/etc",
      "/etc/passwd",
      "/var",
      "/var/log",
      "/proc",
      "/sys",
      "/dev",
      "/root",
      "/System",
      "/Library",
    ]) {
      expect(
        isDisallowedAutoWorkspaceRoot(posixBlocked),
        `posix auto root ${posixBlocked}`,
      ).toBe(true);
    }

    expect(isDisallowedAutoWorkspaceRoot(tempWorkspace)).toBe(false);
    expect(
      isDisallowedAutoWorkspaceRoot("C:\\Users\\alice\\code\\linger"),
    ).toBe(false);
    expect(
      isDisallowedWindowsWorkspaceRoot("C:\\Users\\alice\\code\\linger"),
    ).toBe(false);
  });

  it("skips trailing-space .git directories in listWorkspaceTree flat listing and recursive search", async () => {
    const fixture = createFixture();
    const trailingGitDir = path.join(fixture.repoReal, ".git ");
    const fsTrailingGitDir =
      process.platform === "win32"
        ? `\\\\?\\${trailingGitDir}`
        : trailingGitDir;

    cleanups.push(() => {
      rmSync(fsTrailingGitDir, { recursive: true, force: true });
      rmSync(fixture.baseDir, { recursive: true, force: true });
    });

    mkdirSync(fsTrailingGitDir, { recursive: true });
    writeFileSync(
      path.join(fsTrailingGitDir, "config"),
      `${TRAILING_GIT_SECRET}\n`,
    );

    const flat = await listWorkspaceTree(fixture.ws, "", "");
    expect(flat.ok).toBe(true);
    if (flat.ok) {
      const flatSerialized = JSON.stringify(flat.data.entries);
      expect(
        flat.data.entries.some((e) => e.name.trim().toLowerCase() === ".git"),
      ).toBe(false);
      assertNoSecretLeaked(flatSerialized);
    }

    const search = await listWorkspaceTree(fixture.ws, "", "config");
    expect(search.ok).toBe(true);
    if (search.ok) {
      expect(
        search.data.entries.some((e) => e.path.toLowerCase().includes(".git")),
      ).toBe(false);
      assertNoSecretLeaked(JSON.stringify(search.data.entries));
    }
  });

  it("rejects whitespace-only diffPath with 400 INVALID_PATH while preserving undefined and empty defaults", async () => {
    const fixture = createFixture({ hardlinkGitConfig: false });
    cleanups.push(() =>
      rmSync(fixture.baseDir, { recursive: true, force: true }),
    );
    const bridge = new HerdrCoreLocalBridge({
      worktreeService: fixture.service,
    });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    const headers = { authorization: `Bearer ${bridge.token()}` };

    for (const wsOnly of ["   ", "\t", " \t "]) {
      const direct = await inspectWorkspaceGit(fixture.ws, {
        diffPath: wsOnly,
      });
      expect(
        direct,
        `inspectWorkspaceGit ${JSON.stringify(wsOnly)}`,
      ).toMatchObject({
        ok: false,
        status: 400,
        code: "INVALID_PATH",
      });
    }

    const httpSpaces = await fetch(
      `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(fixture.repoDir)}&diff_path=%20%20%20`,
      { headers },
    );
    const httpSpacesBody = await httpSpaces.text();
    expect(httpSpaces.status).toBe(400);
    expect(httpSpacesBody).toContain("INVALID_PATH");

    const httpTab = await fetch(
      `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(fixture.repoDir)}&diff_path=%09`,
      { headers },
    );
    const httpTabBody = await httpTab.text();
    expect(httpTab.status).toBe(400);
    expect(httpTabBody).toContain("INVALID_PATH");

    const defaultUndef = await inspectWorkspaceGit(fixture.ws, {
      diffPath: undefined,
    });
    expect(defaultUndef.ok).toBe(true);
    if (defaultUndef.ok) {
      expect(defaultUndef.data.diff).toContain("export const version = 2;");
    }

    const defaultEmpty = await inspectWorkspaceGit(fixture.ws, {
      diffPath: "",
    });
    expect(defaultEmpty.ok).toBe(true);
    if (defaultEmpty.ok) {
      expect(defaultEmpty.data.diff).toContain("export const version = 2;");
    }

    const httpDefault = await fetch(
      `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(fixture.repoDir)}&diff_path=`,
      { headers },
    );
    expect(httpDefault.status).toBe(200);
  });

  it("enforces 64-bit BigInt dev/ino identity (including signed bit-63 NTFS FileIds) across all open paths", async () => {
    const HIGH_64_INO_A = (1n << 54n) + 1n;
    const HIGH_64_INO_B = (1n << 54n) + 2n;
    const HIGH_64_INO_MATCH = (1n << 54n) + 7n;
    const NTFS_BIT63_INO_A = BigInt.asIntN(64, 0x800000000000002an);
    const NTFS_BIT63_INO_B = BigInt.asIntN(64, 0x800000000000002bn);
    expect(Number(HIGH_64_INO_A)).toBe(Number(HIGH_64_INO_B));
    expect(NTFS_BIT63_INO_A).toBe(-9223372036854775766n);
    expect(NTFS_BIT63_INO_B).toBe(-9223372036854775765n);

    interface IdPair {
      readonly dev: bigint;
      readonly ino: bigint;
    }
    const makeBigIntFileStat = (base: BigIntStats, id: IdPair): BigIntStats =>
      Object.assign(
        Object.create(Object.getPrototypeOf(base) as object),
        base,
        { dev: id.dev, ino: id.ino, nlink: 1n },
      ) as BigIntStats;

    const fixture = createFixture();
    cleanups.push(() =>
      rmSync(fixture.baseDir, { recursive: true, force: true }),
    );
    const readmeReal = path.join(fixture.repoReal, "README.md");
    const realReadmeBig = fs.lstatSync(readmeReal, { bigint: true });
    const benignImgPath = path.join(fixture.imagesDir, BENIGN_IMAGE_NAME);
    const realImgBig = fs.lstatSync(benignImgPath, { bigint: true });

    for (const [pre, post, want] of [
      [{ dev: 0n, ino: 0n }, { dev: 0n, ino: 0n }, false],
      [{ dev: -1n, ino: 1001n }, { dev: -1n, ino: 1001n }, false],
      [
        { dev: 42n, ino: HIGH_64_INO_A },
        { dev: 42n, ino: HIGH_64_INO_B },
        false,
      ],
      [
        { dev: 42n, ino: HIGH_64_INO_MATCH },
        { dev: 42n, ino: HIGH_64_INO_MATCH },
        true,
      ],
      [
        { dev: 42n, ino: NTFS_BIT63_INO_A },
        { dev: 42n, ino: NTFS_BIT63_INO_A },
        true,
      ],
      [
        { dev: 42n, ino: NTFS_BIT63_INO_A },
        { dev: 42n, ino: NTFS_BIT63_INO_B },
        false,
      ],
    ] as const) {
      expect(
        isValidOpenedRegularFileIdentity(
          makeBigIntFileStat(realReadmeBig, pre),
          makeBigIntFileStat(realReadmeBig, post),
        ),
      ).toBe(want);
    }

    // 1. worktree-service.ts:inspectFile (full read AND streaming readLineRange)
    const origLstatSync = fs.lstatSync;
    const origFstatSync = fs.fstatSync;
    const origCloseSync = fs.closeSync;
    const runWithSyncStats = async <T>(
      pre: IdPair,
      post: IdPair,
      fn: () => Promise<T>,
    ): Promise<{ readonly result: T; readonly closedCount: number }> => {
      const closeSpy = vi
        .spyOn(fs, "closeSync")
        .mockImplementation((fd: number) => origCloseSync(fd));
      const lstatSpy = vi
        .spyOn(fs, "lstatSync")
        .mockImplementation((p: fs.PathLike, opts?: fs.StatSyncOptions) =>
          opts?.bigint && path.resolve(String(p)) === readmeReal
            ? makeBigIntFileStat(realReadmeBig, pre)
            : origLstatSync(p, opts),
        );
      const fstatSpy = vi
        .spyOn(fs, "fstatSync")
        .mockImplementation(
          (fd: number, opts?: { readonly bigint?: boolean }) =>
            opts?.bigint
              ? makeBigIntFileStat(realReadmeBig, post)
              : origFstatSync(fd),
        );
      try {
        return { result: await fn(), closedCount: closeSpy.mock.calls.length };
      } finally {
        lstatSpy.mockRestore();
        fstatSpy.mockRestore();
        closeSpy.mockRestore();
      }
    };

    const rejectCases = [
      {
        label: "different ino",
        pre: { dev: 10n, ino: 1001n },
        post: { dev: 10n, ino: 1002n },
        opens: true,
      },
      {
        label: "different dev",
        pre: { dev: 10n, ino: 1001n },
        post: { dev: 11n, ino: 1001n },
        opens: true,
      },
      {
        label: "64-bit IEEE-754 collision",
        pre: { dev: 10n, ino: HIGH_64_INO_A },
        post: { dev: 10n, ino: HIGH_64_INO_B },
        opens: true,
      },
      {
        label: "bit-63 NTFS mismatch",
        pre: { dev: 42n, ino: NTFS_BIT63_INO_A },
        post: { dev: 42n, ino: NTFS_BIT63_INO_B },
        opens: true,
      },
      {
        label: "post-open zero ino",
        pre: { dev: 10n, ino: 1001n },
        post: { dev: 10n, ino: 0n },
        opens: true,
      },
      {
        label: "pre/post (0n, 0n)",
        pre: { dev: 0n, ino: 0n },
        post: { dev: 0n, ino: 0n },
        opens: false,
      },
    ] as const;

    for (const tc of rejectCases) {
      const { result, closedCount } = await runWithSyncStats(
        tc.pre,
        tc.post,
        async () => ({
          full: fixture.service.inspectFile(fixture.repoDir, "README.md"),
          stream: await fixture.service.inspectFile(
            fixture.repoDir,
            "README.md",
            undefined,
            { startLine: 1, lineCount: 3 },
          ),
        }),
      );
      expect(result.full, `inspectFile full (${tc.label})`).toMatchObject({
        ok: false,
        status: 403,
        code: "FORBIDDEN_PATH",
      });
      expect(result.stream, `inspectFile stream (${tc.label})`).toMatchObject({
        ok: false,
        status: 403,
        code: "FORBIDDEN_PATH",
      });
      expect(JSON.stringify(result)).not.toContain("# Benign Workspace");
      expect(closedCount, `closeSync (${tc.label})`).toBe(tc.opens ? 2 : 0);
    }

    const bit63Id: IdPair = { dev: 42n, ino: NTFS_BIT63_INO_A };
    const { result: syncBit63 } = await runWithSyncStats(
      bit63Id,
      bit63Id,
      async () => ({
        full: fixture.service.inspectFile(fixture.repoDir, "README.md"),
        stream: await fixture.service.inspectFile(
          fixture.repoDir,
          "README.md",
          undefined,
          { startLine: 1, lineCount: 3 },
        ),
      }),
    );
    expect(syncBit63.full.ok).toBe(true);
    if (syncBit63.full.ok)
      expect(syncBit63.full.data.content).toContain("# Benign Workspace");
    expect(syncBit63.stream.ok).toBe(true);
    if (syncBit63.stream.ok)
      expect(syncBit63.stream.data.content).toContain("# Benign Workspace");

    // 2. readWorkspaceFile / readConfinedRegularFileAsync & 3. readLocalImageStoreFile
    const origFspLstat = fsp.lstat.bind(fsp);
    const origFspOpen = fsp.open.bind(fsp);
    const runWithAsyncStats = async <T>(
      targetPath: string,
      baseStat: BigIntStats,
      pre: IdPair,
      post: IdPair,
      fn: () => Promise<T>,
    ): Promise<{ readonly result: T; readonly closedCount: number }> => {
      let closedCount = 0;
      const targetDirReal = fs.realpathSync(path.dirname(targetPath));
      const targetLeaf = path.basename(targetPath);
      const matchesTarget = (p: fs.PathLike): boolean => {
        const raw = String(p);
        if (path.resolve(raw) === targetPath) return true;
        if (
          process.platform === "linux" &&
          raw.startsWith("/proc/self/fd/") &&
          path.basename(raw) === targetLeaf
        ) {
          try {
            return fs.readlinkSync(path.dirname(raw)) === targetDirReal;
          } catch {
            return false;
          }
        }
        return false;
      };
      const lstatSpy = vi
        .spyOn(fsp, "lstat")
        .mockImplementation(
          (p: fs.PathLike, opts?: { readonly bigint?: boolean }) =>
            opts?.bigint && matchesTarget(p)
              ? Promise.resolve(makeBigIntFileStat(baseStat, pre))
              : origFspLstat(p, opts as never),
        );
      const openSpy = vi.spyOn(fsp, "open").mockImplementation(async (p, f) => {
        const realHandle = await origFspOpen(p, f);
        if (!matchesTarget(p)) return realHandle;
        const origStat = realHandle.stat.bind(realHandle);
        const origClose = realHandle.close.bind(realHandle);
        realHandle.stat = ((opts?: { readonly bigint?: boolean }) =>
          opts?.bigint
            ? Promise.resolve(makeBigIntFileStat(baseStat, post))
            : origStat(opts as never)) as typeof realHandle.stat;
        realHandle.close = async () => {
          closedCount += 1;
          return origClose();
        };
        return realHandle;
      });
      try {
        return { result: await fn(), closedCount };
      } finally {
        lstatSpy.mockRestore();
        openSpy.mockRestore();
      }
    };

    for (const tc of rejectCases) {
      const { result: directRes, closedCount: c1 } = await runWithAsyncStats(
        readmeReal,
        realReadmeBig,
        tc.pre,
        tc.post,
        () => readConfinedRegularFileAsync(readmeReal, 4096),
      );
      expect(
        directRes,
        `readConfinedRegularFileAsync (${tc.label})`,
      ).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN_PATH" });
      expect(c1).toBe(tc.opens ? 1 : 0);

      const { result: wsRes } = await runWithAsyncStats(
        readmeReal,
        realReadmeBig,
        tc.pre,
        tc.post,
        () => readWorkspaceFile(fixture.ws, "README.md"),
      );
      expect(wsRes, `readWorkspaceFile (${tc.label})`).toMatchObject({
        ok: false,
        status: 403,
        code: "FORBIDDEN_PATH",
      });

      const { result: imgRes, closedCount: c2 } = await runWithAsyncStats(
        benignImgPath,
        realImgBig,
        tc.pre,
        tc.post,
        () => readLocalImageStoreFile(BENIGN_IMAGE_NAME, fixture.imagesDir),
      );
      expect(imgRes, `readLocalImageStoreFile (${tc.label})`).toMatchObject({
        ok: false,
        status: 404,
        code: "NOT_FOUND",
      });
      expect(c2).toBe(tc.opens ? 1 : 0);
    }

    for (const id of [{ dev: 42n, ino: HIGH_64_INO_MATCH }, bit63Id] as const) {
      const { result: directOk, closedCount: cDirect } =
        await runWithAsyncStats(readmeReal, realReadmeBig, id, id, () =>
          readConfinedRegularFileAsync(readmeReal, 4096),
        );
      expect(directOk.ok).toBe(true);
      expect(cDirect).toBe(1);

      const { result: wsOk, closedCount: cWs } = await runWithAsyncStats(
        readmeReal,
        realReadmeBig,
        id,
        id,
        () => readWorkspaceFile(fixture.ws, "README.md"),
      );
      expect(wsOk.ok).toBe(true);
      if (wsOk.ok) expect(wsOk.data.content).toContain("# Benign Workspace");
      expect(cWs).toBe(1);

      const { result: imgOk, closedCount: cImg } = await runWithAsyncStats(
        benignImgPath,
        realImgBig,
        id,
        id,
        () => readLocalImageStoreFile(BENIGN_IMAGE_NAME, fixture.imagesDir),
      );
      expect(imgOk.ok).toBe(true);
      if (imgOk.ok) {
        expect(imgOk.mime).toBe("image/png");
        expect(imgOk.data.byteLength).toBe(8);
      }
      expect(cImg).toBe(1);
    }
  });
});
