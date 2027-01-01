import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  canonicalizeSegmentForSecurityCheck,
  hasGitInternalSegment,
  hasSensitiveDirectorySegment,
  hasWindowsAdsPath,
  inspectWorkspaceGit,
  isSensitiveFilePath,
  listWorkspaceTree,
  normalizeWorkspaceRelPath,
  readWorkspaceFile,
  resolveConfinedTarget,
  resolveConfinedTargetAsync,
  type ResolvedWorkspaceRoot,
} from "../companion/workspace-inspector.js";
import { HerdrCoreLocalBridge } from "./local-bridge.js";
import { HerdrCoreWorktreeService } from "./worktree-service.js";

const ENV_SECRET = "TOP_SECRET_ENV_VALUE_3195=hunter2";
const PEM_SECRET =
  "-----BEGIN PRIVATE KEY-----\nPRIVATE_KEY_BODY_3195\n-----END PRIVATE KEY-----";
const GIT_CONFIG_SECRET =
  "[core]\n\trepositoryformatversion = 0\n\tsecretToken = git-config-secret-3195";
const NAMED_ADS_SECRET = "NAMED_ADS_SECRET_3195=do_not_leak";
const HIDDEN_README_ADS = "HIDDEN_README_ADS_3195=secret_stream";

interface Fixture {
  readonly baseDir: string;
  readonly repoDir: string;
  readonly repoReal: string;
  readonly outsideFile: string;
  readonly service: HerdrCoreWorktreeService;
  readonly ws: ResolvedWorkspaceRoot;
}

function createFixture(): Fixture {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "herdr-ntfs-ads-"));
  const repoDir = path.join(baseDir, "repo");
  const outsideDir = path.join(baseDir, "outside");
  const stateDir = path.join(baseDir, "state");

  mkdirSync(path.join(repoDir, ".git"), { recursive: true });
  mkdirSync(path.join(repoDir, "src"), { recursive: true });
  mkdirSync(path.join(repoDir, "a", "b"), { recursive: true });
  mkdirSync(path.join(repoDir, "sub", "dir"), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  writeFileSync(path.join(repoDir, ".env"), `${ENV_SECRET}\nSECOND_LINE=1\n`);
  writeFileSync(path.join(repoDir, "sub", ".env"), `${ENV_SECRET}\n`);
  writeFileSync(path.join(repoDir, "sub", "dir", ".env"), `${ENV_SECRET}\n`);
  writeFileSync(path.join(repoDir, "private.pem"), `${PEM_SECRET}\n`);
  writeFileSync(path.join(repoDir, ".git", "config"), `${GIT_CONFIG_SECRET}\n`);
  writeFileSync(
    path.join(repoDir, "README.md"),
    "# Safe Readme\nline 2\nline 3\nline 4\nline 5\nline 6\n",
  );
  writeFileSync(
    path.join(repoDir, "src", "index.ts"),
    "export const ok = true;\nexport const count = 2;\n",
  );
  writeFileSync(path.join(repoDir, "a", "b", "c.json"), '{\n  "ok": true\n}\n');
  writeFileSync(
    path.join(repoDir, "config.prod.ts"),
    "export const mode = 'prod';\n",
  );
  writeFileSync(path.join(repoDir, ".gitignore"), "node_modules/\ndist/\n");
  writeFileSync(path.join(repoDir, ".env.example"), "PUBLIC_EXAMPLE=demo\n");

  const outsideFile = path.join(outsideDir, "outside.txt");
  writeFileSync(outsideFile, "OUTSIDE_SECRET_3195\n");

  if (process.platform === "win32") {
    writeFileSync(path.join(repoDir, ".env:secret"), `${NAMED_ADS_SECRET}\n`);
    writeFileSync(
      path.join(repoDir, ".env:foo:$DATA"),
      `${NAMED_ADS_SECRET}\n`,
    );
    writeFileSync(
      path.join(repoDir, "private.pem:Zone.Identifier"),
      "[ZoneTransfer]\nZoneId=3\n",
    );
    writeFileSync(
      path.join(repoDir, "README.md:hidden"),
      `${HIDDEN_README_ADS}\n`,
    );
  }

  const repoReal = realpathSync.native(repoDir);
  const service = new HerdrCoreWorktreeService({
    stateDir,
    detectPr: async () => null,
  });
  const ws: ResolvedWorkspaceRoot = {
    id: "ws_ntfs_ads_test",
    name: "repo",
    rootReal: repoReal,
    rootBasename: "repo",
    source: "configured",
  };
  return { baseDir, repoDir, repoReal, outsideFile, service, ws };
}

function assertNoSecretLeaked(text: string): void {
  expect(text).not.toContain(ENV_SECRET);
  expect(text).not.toContain("PRIVATE_KEY_BODY_3195");
  expect(text).not.toContain("git-config-secret-3195");
  expect(text).not.toContain(NAMED_ADS_SECRET);
  expect(text).not.toContain(HIDDEN_README_ADS);
  expect(text).not.toContain("OUTSIDE_SECRET_3195");
}

describe("Windows NTFS ADS and native realpath confinement", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("blocks all three NTFS ADS bypass payloads across inspectFile and HTTP full/streaming routes", async () => {
    const fixture = createFixture();
    cleanups.push(() =>
      rmSync(fixture.baseDir, { recursive: true, force: true }),
    );
    const bridge = new HerdrCoreLocalBridge({
      worktreeService: fixture.service,
    });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    const headers = { authorization: `Bearer ${bridge.token()}` };

    const exactPayloads = [
      ".env::$DATA",
      "private.pem::$DATA",
      ".git::$INDEX_ALLOCATION/config",
    ] as const;

    for (const payload of exactPayloads) {
      const fullDirect = fixture.service.inspectFile(fixture.repoDir, payload);
      expect(fullDirect.ok, `direct full ${payload}`).toBe(false);
      if (!fullDirect.ok) {
        expect([400, 403]).toContain(fullDirect.status);
      }

      const streamDirect = await fixture.service.inspectFile(
        fixture.repoDir,
        payload,
        undefined,
        { startLine: 1, lineCount: 5 },
      );
      expect(streamDirect.ok, `direct stream ${payload}`).toBe(false);
      if (!streamDirect.ok) {
        expect([400, 403]).toContain(streamDirect.status);
      }

      const httpFull = await fetch(
        `http://127.0.0.1:${port}/herdr-core/worktrees/file?path=${encodeURIComponent(fixture.repoDir)}&rel_path=${encodeURIComponent(payload)}`,
        { headers },
      );
      const httpFullBody = await httpFull.text();
      expect([400, 403], `http full ${payload}`).toContain(httpFull.status);
      assertNoSecretLeaked(httpFullBody);

      const httpStream = await fetch(
        `http://127.0.0.1:${port}/herdr-core/worktrees/file?path=${encodeURIComponent(fixture.repoDir)}&rel_path=${encodeURIComponent(payload)}&start_line=1&line_count=5`,
        { headers },
      );
      const httpStreamBody = await httpStream.text();
      expect([400, 403], `http stream ${payload}`).toContain(httpStream.status);
      assertNoSecretLeaked(httpStreamBody);

      const companionRead = await readWorkspaceFile(fixture.ws, payload);
      expect(companionRead.ok, `companion read ${payload}`).toBe(false);

      const companionDiff = await inspectWorkspaceGit(fixture.ws, {
        diffPath: payload,
      });
      expect(companionDiff.ok, `companion diff ${payload}`).toBe(false);
    }

    const treeBlocked = await listWorkspaceTree(
      fixture.ws,
      ".git::$INDEX_ALLOCATION",
      "",
    );
    expect(treeBlocked.ok).toBe(false);
    if (!treeBlocked.ok) {
      expect([400, 403]).toContain(treeBlocked.status);
    }
  });

  it("blocks extended ADS, backslash, URL-encoded, trailing dot/space, and mixed-case evasions", async () => {
    const fixture = createFixture();
    cleanups.push(() =>
      rmSync(fixture.baseDir, { recursive: true, force: true }),
    );
    const bridge = new HerdrCoreLocalBridge({
      worktreeService: fixture.service,
    });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    const headers = { authorization: `Bearer ${bridge.token()}` };

    const adversarialRelPaths = [
      ".env:secret",
      ".env:foo:$DATA",
      "private.pem:Zone.Identifier",
      "README.md::$DATA",
      "README.md:hidden",
      "sub/.env::$DATA",
      "sub/dir::$INDEX_ALLOCATION/.env",
      ".git:$INDEX_ALLOCATION/config",
      ".git::$INDEX_ALLOCATION\\config",
      ".env.",
      ".env ",
      ".env. .",
      "private.pem.",
      "private.pem ",
      ".git./config",
      ".git /config",
      ".ENV",
      "PRIVATE.PEM",
      ".GIT/config",
    ];

    for (const rel of adversarialRelPaths) {
      const fullRes = fixture.service.inspectFile(fixture.repoDir, rel);
      expect(fullRes.ok, `full inspectFile ${JSON.stringify(rel)}`).toBe(false);
      if (!fullRes.ok) {
        expect([400, 403]).toContain(fullRes.status);
      }

      const streamRes = await fixture.service.inspectFile(
        fixture.repoDir,
        rel,
        undefined,
        { startLine: 1, lineCount: 5 },
      );
      expect(streamRes.ok, `stream inspectFile ${JSON.stringify(rel)}`).toBe(
        false,
      );
      if (!streamRes.ok) {
        expect([400, 403]).toContain(streamRes.status);
      }

      const companionRes = await readWorkspaceFile(fixture.ws, rel);
      expect(companionRes.ok, `readWorkspaceFile ${JSON.stringify(rel)}`).toBe(
        false,
      );
    }

    // Raw URL-encoded ADS and backslash payloads over HTTP bridge.
    const encodedQueries = [
      ".env%3A%3A%24DATA",
      "private.pem%3A%3A%24DATA",
      ".git%3A%3A%24INDEX_ALLOCATION/config",
      ".git%3A%3A%24INDEX_ALLOCATION%5Cconfig",
      ".env%3Asecret",
      "README.md%3Ahidden",
      ".env.",
      ".env%20",
      ".git./config",
      ".git%20/config",
    ];

    for (const encodedRel of encodedQueries) {
      for (const suffix of ["", "&start_line=1&line_count=5"]) {
        const res = await fetch(
          `http://127.0.0.1:${port}/herdr-core/worktrees/file?path=${encodeURIComponent(fixture.repoDir)}&rel_path=${encodedRel}${suffix}`,
          { headers },
        );
        const text = await res.text();
        expect([400, 403], `encoded ${encodedRel}${suffix}`).toContain(
          res.status,
        );
        assertNoSecretLeaked(text);
      }
    }

    // ADS on the worktree root path parameter itself must be blocked on Windows.
    if (process.platform === "win32") {
      for (const badRoot of [
        `${fixture.repoDir}\\.git::$INDEX_ALLOCATION`,
        `${fixture.repoDir}\\sub::$INDEX_ALLOCATION`,
      ]) {
        const res = fixture.service.inspectFile(badRoot, "config");
        expect(res.ok, `badRoot ${badRoot}`).toBe(false);
        if (!res.ok) {
          expect([400, 403]).toContain(res.status);
        }
      }
    }
  });

  it("enforces defense-in-depth segment canonicalization and ADS detection across platforms", () => {
    expect(canonicalizeSegmentForSecurityCheck(".env::$DATA")).toBe(".env");
    expect(canonicalizeSegmentForSecurityCheck("private.pem::$DATA")).toBe(
      "private.pem",
    );
    expect(canonicalizeSegmentForSecurityCheck(".git::$INDEX_ALLOCATION")).toBe(
      ".git",
    );
    expect(canonicalizeSegmentForSecurityCheck(".env. .")).toBe(".env");
    expect(canonicalizeSegmentForSecurityCheck("private.pem.")).toBe(
      "private.pem",
    );
    expect(canonicalizeSegmentForSecurityCheck(".git ")).toBe(".git");

    expect(hasWindowsAdsPath("C:\\repo\\file.txt", "win32")).toBe(false);
    expect(hasWindowsAdsPath("\\\\?\\C:\\repo\\file.txt", "win32")).toBe(false);
    expect(hasWindowsAdsPath("C:\\repo\\.env::$DATA", "win32")).toBe(true);
    expect(
      hasWindowsAdsPath("C:\\repo\\.git::$INDEX_ALLOCATION", "win32"),
    ).toBe(true);
    expect(hasWindowsAdsPath("/tmp/2026-01-01T10:00:00", "linux")).toBe(false);

    for (const sensitive of [
      ".env::$DATA",
      "private.pem::$DATA",
      ".env:secret",
      ".env:foo:$DATA",
      "private.pem:Zone.Identifier",
      "sub/.env::$DATA",
      "sub/dir::$INDEX_ALLOCATION/.env",
      ".git::$INDEX_ALLOCATION/config",
      ".env.",
      ".env ",
      ".env. .",
      "private.pem.",
      "private.pem ",
      ".git./config",
      ".git /config",
      ".ENV",
      "PRIVATE.PEM",
      ".GIT/config",
    ]) {
      expect(isSensitiveFilePath(sensitive), sensitive).toBe(true);
    }

    for (const gitPath of [
      ".git::$INDEX_ALLOCATION/config",
      ".git:$INDEX_ALLOCATION/config",
      ".git./config",
      ".git /config",
      "sub/.GIT./HEAD",
    ]) {
      expect(hasGitInternalSegment(gitPath), gitPath).toBe(true);
      expect(hasSensitiveDirectorySegment(gitPath), gitPath).toBe(true);
    }

    for (const badRel of [
      ".env::$DATA",
      "README.md::$DATA",
      "README.md:hidden",
      "sub/file:stream",
      ".env.",
      "private.pem.",
      "sub/.env /x",
      ".git./config",
      ".git /config",
    ]) {
      const norm = normalizeWorkspaceRelPath(badRel);
      expect(
        norm.ok,
        `normalizeWorkspaceRelPath(${JSON.stringify(badRel)})`,
      ).toBe(false);
    }

    for (const safe of [
      "README.md",
      "src/app.ts",
      "config.prod.ts",
      ".gitignore",
      ".env.example",
      "a/b/c.json",
    ]) {
      expect(isSensitiveFilePath(safe), `safe ${safe}`).toBe(false);
      expect(normalizeWorkspaceRelPath(safe), `norm ${safe}`).toEqual({
        ok: true,
        relPath: safe,
      });
    }
  });

  it("maintains strict sync vs async confinement parity across benign, ADS, symlink, and Windows root forms", async () => {
    const fixture = createFixture();
    cleanups.push(() =>
      rmSync(fixture.baseDir, { recursive: true, force: true }),
    );

    const benignPaths = [
      "",
      "README.md",
      "src/index.ts",
      "a/b/c.json",
      "config.prod.ts",
      ".gitignore",
      ".env.example",
    ];
    const adversarialPaths = [
      ".env::$DATA",
      "private.pem::$DATA",
      ".git::$INDEX_ALLOCATION/config",
      ".env:secret",
      "README.md:hidden",
      ".env.",
      "private.pem.",
      ".git./config",
      ".git /config",
      "../outside/outside.txt",
      ".git/config",
    ];

    for (const rel of [...benignPaths, ...adversarialPaths]) {
      const syncRes = resolveConfinedTarget(fixture.repoReal, rel);
      const asyncRes = await resolveConfinedTargetAsync(fixture.repoReal, rel);
      expect(syncRes, `parity for ${JSON.stringify(rel)}`).toEqual(asyncRes);
    }

    if (process.platform === "win32") {
      const lowerRoot =
        fixture.repoReal[0]!.toLowerCase() + fixture.repoReal.slice(1);
      const extendedRoot = `\\\\?\\${fixture.repoReal}`;
      for (const rootVariant of [lowerRoot, extendedRoot]) {
        const syncRes = resolveConfinedTarget(rootVariant, "src/index.ts");
        const asyncRes = await resolveConfinedTargetAsync(
          rootVariant,
          "src/index.ts",
        );
        expect(syncRes).toEqual(asyncRes);
        expect(syncRes.ok).toBe(true);
        if (syncRes.ok) {
          expect(syncRes.relFromRoot).toBe("src/index.ts");
        }
      }

      // Directory junction into .git must be blocked identically by sync and async.
      const gitJunction = path.join(fixture.repoDir, "git-junc");
      symlinkSync(path.join(fixture.repoDir, ".git"), gitJunction, "junction");
      const syncJunc = resolveConfinedTarget(
        fixture.repoReal,
        "git-junc/config",
      );
      const asyncJunc = await resolveConfinedTargetAsync(
        fixture.repoReal,
        "git-junc/config",
      );
      expect(syncJunc).toEqual(asyncJunc);
      expect(syncJunc).toMatchObject({
        ok: false,
        status: 403,
        code: "FORBIDDEN_PATH",
      });

      // Directory junction to outside directory must be blocked identically.
      const escapeJunction = path.join(fixture.repoDir, "escape-junc");
      symlinkSync(
        path.dirname(fixture.outsideFile),
        escapeJunction,
        "junction",
      );
      const syncEsc = resolveConfinedTarget(
        fixture.repoReal,
        "escape-junc/outside.txt",
      );
      const asyncEsc = await resolveConfinedTargetAsync(
        fixture.repoReal,
        "escape-junc/outside.txt",
      );
      expect(syncEsc).toEqual(asyncEsc);
      expect(syncEsc).toMatchObject({
        ok: false,
        status: 403,
        code: "PATH_OUTSIDE_WORKSPACE",
      });
    }
  });

  it("preserves 200 OK full and streaming line-range reads for benign workspace files", async () => {
    const fixture = createFixture();
    cleanups.push(() =>
      rmSync(fixture.baseDir, { recursive: true, force: true }),
    );
    const bridge = new HerdrCoreLocalBridge({
      worktreeService: fixture.service,
    });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    const headers = { authorization: `Bearer ${bridge.token()}` };

    const benignCases = [
      {
        rel: "README.md",
        expectedSnippet: "# Safe Readme",
        expectedLines: 5,
        expectedHasMore: true,
      },
      {
        rel: "src/index.ts",
        expectedSnippet: "export const ok = true;",
        expectedLines: 2,
        expectedHasMore: false,
      },
      {
        rel: "a/b/c.json",
        expectedSnippet: '"ok": true',
        expectedLines: 3,
        expectedHasMore: false,
      },
      {
        rel: "config.prod.ts",
        expectedSnippet: "export const mode = 'prod';",
        expectedLines: 1,
        expectedHasMore: false,
      },
      {
        rel: ".gitignore",
        expectedSnippet: "node_modules/",
        expectedLines: 2,
        expectedHasMore: false,
      },
      {
        rel: ".env.example",
        expectedSnippet: "PUBLIC_EXAMPLE=demo",
        expectedLines: 1,
        expectedHasMore: false,
      },
    ] as const;

    for (const c of benignCases) {
      const fullRes = await fetch(
        `http://127.0.0.1:${port}/herdr-core/worktrees/file?path=${encodeURIComponent(fixture.repoDir)}&rel_path=${encodeURIComponent(c.rel)}`,
        { headers },
      );
      expect(fullRes.status, `full ${c.rel}`).toBe(200);
      const fullJson = (await fullRes.json()) as {
        readonly path: string;
        readonly content: string;
      };
      expect(fullJson.path).toBe(c.rel);
      expect(fullJson.content).toContain(c.expectedSnippet);

      const streamRes = await fetch(
        `http://127.0.0.1:${port}/herdr-core/worktrees/file?path=${encodeURIComponent(fixture.repoDir)}&rel_path=${encodeURIComponent(c.rel)}&start_line=1&line_count=5`,
        { headers },
      );
      expect(streamRes.status, `stream ${c.rel}`).toBe(200);
      const streamJson = (await streamRes.json()) as {
        readonly path: string;
        readonly content: string;
        readonly startLine: number;
        readonly returnedLines: number;
        readonly hasMore: boolean;
      };
      expect(streamJson.path).toBe(c.rel);
      expect(streamJson.content).toContain(c.expectedSnippet);
      expect(streamJson.startLine).toBe(1);
      expect(streamJson.returnedLines).toBe(c.expectedLines);
      expect(streamJson.hasMore).toBe(c.expectedHasMore);
    }
  });

  it("rejects leading/trailing whitespace and dot aliases before normalization in normalizeWorkspaceRelPath and resolveConfinedTarget*", async () => {
    const fixture = createFixture();
    cleanups.push(() =>
      rmSync(fixture.baseDir, { recursive: true, force: true }),
    );

    const invalidWhitespaceAndDotPaths = [
      ".env ",
      ".git ",
      ".env.",
      "sub/.env ",
      "sub/ .env",
      "README.md ",
      "README.md.",
      ".git /config",
      ".git./config",
      " .env",
      "   ",
    ] as const;

    for (const bad of invalidWhitespaceAndDotPaths) {
      const norm = normalizeWorkspaceRelPath(bad);
      expect(
        norm,
        `normalizeWorkspaceRelPath(${JSON.stringify(bad)})`,
      ).toMatchObject({
        ok: false,
        status: 400,
        code: "INVALID_PATH",
      });

      const syncRes = resolveConfinedTarget(fixture.repoReal, bad);
      expect(
        syncRes,
        `resolveConfinedTarget(${JSON.stringify(bad)})`,
      ).toMatchObject({
        ok: false,
        status: 400,
        code: "INVALID_PATH",
      });

      const asyncRes = await resolveConfinedTargetAsync(fixture.repoReal, bad);
      expect(
        asyncRes,
        `resolveConfinedTargetAsync(${JSON.stringify(bad)})`,
      ).toEqual(syncRes);
    }

    // Root shorthands and benign paths remain accepted.
    expect(normalizeWorkspaceRelPath("")).toEqual({ ok: true, relPath: "" });
    expect(normalizeWorkspaceRelPath(".")).toEqual({ ok: true, relPath: "" });
    expect(normalizeWorkspaceRelPath(undefined)).toEqual({
      ok: true,
      relPath: "",
    });
    expect(resolveConfinedTarget(fixture.repoReal, "")).toEqual(
      await resolveConfinedTargetAsync(fixture.repoReal, ""),
    );
    expect(resolveConfinedTarget(fixture.repoReal, ".")).toEqual(
      await resolveConfinedTargetAsync(fixture.repoReal, "."),
    );
    for (const benign of [
      "README.md",
      "src/index.ts",
      "a/b/c.json",
      ".gitignore",
      ".env.example",
    ]) {
      expect(normalizeWorkspaceRelPath(benign)).toEqual({
        ok: true,
        relPath: benign,
      });
      const syncOk = resolveConfinedTarget(fixture.repoReal, benign);
      const asyncOk = await resolveConfinedTargetAsync(
        fixture.repoReal,
        benign,
      );
      expect(syncOk.ok, benign).toBe(true);
      expect(syncOk).toEqual(asyncOk);
    }
  });
});
