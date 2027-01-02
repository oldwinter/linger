import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertSafeUxV3GitControlFiles,
  resolveSafeUxV3GitDirs,
} from "../herdr-core/ux-v3-git-guard.js";
import { silentLog } from "../test-support.js";
import { CompanionGateway } from "./gateway.js";
import {
  buildHardenedGitSubprocessEnv,
  createGitHardeningSession,
  hasBrokenGitDirFile,
  isRegisteredLinkedWorktreeSync,
  probeDynamicGitConfigOverrides,
  validateRepoDotGitBoundary,
} from "./git-hardening.js";
import {
  validateDirectoryDirectEntries,
  validateReftableTablesList,
  validateWorkspaceGitControlFiles,
} from "./git-hardening-metadata.js";
import { PairingManager, ensureHostId } from "./pairing.js";
import {
  inspectWorkspaceGit,
  type ResolvedWorkspaceRoot,
} from "./workspace-inspector.js";

function runSetupGit(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Tester",
      GIT_AUTHOR_EMAIL: "tester@linger.dev",
      GIT_COMMITTER_NAME: "Tester",
      GIT_COMMITTER_EMAIL: "tester@linger.dev",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function initRepo(
  baseDir: string,
  name: string,
  files: Readonly<Record<string, string>>,
  extraInitArgs: readonly string[] = [],
): string {
  const repoDir = path.join(baseDir, name);
  mkdirSync(repoDir, { recursive: true });
  runSetupGit(repoDir, ["init", "-b", "main", ...extraInitArgs]);
  runSetupGit(repoDir, ["config", "commit.gpgsign", "false"]);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(repoDir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
    runSetupGit(repoDir, ["add", "--", relPath]);
  }
  runSetupGit(repoDir, ["commit", "-m", "feat: seed"]);
  return realpathSync.native(repoDir);
}

function makeWs(repoDir: string, id: string): ResolvedWorkspaceRoot {
  const rootReal = realpathSync.native(repoDir);
  return {
    id,
    name: path.basename(rootReal),
    rootReal,
    rootBasename: path.basename(rootReal),
    source: "configured",
  };
}

function tryMkfifo(fifoPath: string): boolean {
  if (process.platform === "win32") return false;
  try {
    execFileSync("mkfifo", [fifoPath]);
    return true;
  } catch {
    return false;
  }
}

function supportsReftableInit(baseDir: string): boolean {
  const probeDir = path.join(baseDir, "reftable-cap-probe");
  mkdirSync(probeDir, { recursive: true });
  try {
    runSetupGit(probeDir, ["init", "--ref-format=reftable", "-b", "main"]);
    return existsSync(path.join(probeDir, ".git", "reftable", "tables.list"));
  } catch {
    return false;
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

const unsafe403 = { ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" };

describe("Issue #3682: reftable tables.list traversal, .git/* & info/* scan, .gitignore/.gitattributes workspace scan, strict pointer parsing, and P3 hardening", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeTempDir(prefix = "linger-3682-"): string {
    const dir = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), prefix)),
    );
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  async function assertBlockedFastZeroSpawns(
    repoDir: string,
    label: string,
    secretToken?: string,
  ): Promise<void> {
    const t0 = Date.now();
    const boundary = await validateRepoDotGitBoundary(repoDir);
    expect(boundary.ok, `${label}: validateRepoDotGitBoundary`).toBe(false);

    const session = createGitHardeningSession();
    const probe = await probeDynamicGitConfigOverrides(repoDir, {
      probeSession: session,
    });
    expect(probe.ok, `${label}: probeDynamicGitConfigOverrides`).toBe(false);
    expect(session.probeSpawns, `${label}: 0 probe spawns`).toBe(0);

    const insp = await inspectWorkspaceGit(makeWs(repoDir, `ws_${label}`), {});
    expect(insp, `${label}: inspectWorkspaceGit 403`).toMatchObject(unsafe403);
    if (secretToken) {
      expect(JSON.stringify(insp)).not.toContain(secretToken);
    }

    await expect(
      assertSafeUxV3GitControlFiles(repoDir),
      `${label}: assertSafeUxV3GitControlFiles`,
    ).rejects.toThrow();
    await expect(
      resolveSafeUxV3GitDirs(repoDir),
      `${label}: resolveSafeUxV3GitDirs`,
    ).rejects.toThrow();

    expect(Date.now() - t0, `${label}: fast fail < 500ms`).toBeLessThan(500);
  }

  async function startCompanion(baseDir: string, repoDir: string) {
    const gwDir = path.join(baseDir, `gw-${cleanups.length}`);
    mkdirSync(gwDir, { recursive: true });
    const hostId = ensureHostId(gwDir);

    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    const upstreamPort = await new Promise<number>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () =>
        resolve((upstream.address() as AddressInfo).port),
      );
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          upstream.close(() => resolve());
          upstream.closeAllConnections();
        }),
    );

    const gwRef: { current?: CompanionGateway } = {};
    const pairing = new PairingManager({
      directory: gwDir,
      hostId,
      getHostName: () => "Host3682",
      getTlsFingerprint: () => "",
      getTenantId: () => "tenant_3682",
      mintDeviceSession: async () => ({
        sessionCookie: "sess_3682",
        sessionMode: "dedicated",
        tenantId: "tenant_3682",
      }),
      onDeviceRevoked: (id) => gwRef.current?.revokeDeviceConnections(id),
      log: silentLog,
    });
    const gateway = new CompanionGateway({
      bindHost: "127.0.0.1",
      port: 0,
      tls: false,
      pairing,
      hostId,
      getHostName: () => "Host3682",
      desktopVersion: "0.18.0",
      hostname: "host-3682.local",
      getAddresses: () => ({
        lan: ["127.0.0.1"],
        tailscale: [],
        allIps: ["127.0.0.1"],
      }),
      getTeamHubBaseUrl: () => `http://127.0.0.1:${upstreamPort}`,
      getDocumentRuntimeUrl: () => `http://127.0.0.1:${upstreamPort}`,
      getStatusSnapshot: () => ({
        computer_id: "comp_3682",
        daemon_connection: "online",
        runtime_state: "ready",
        active_operations: 0,
        prevent_sleep: false,
        local_server_phase: "ready",
        local_models_degraded: false,
        server_url_mode: "local",
      }),
      getWorkspaceRoots: () => [{ path: repoDir, name: "WS3682" }],
      log: silentLog,
    });
    gwRef.current = gateway;
    const port = await gateway.start();
    cleanups.push(() => gateway.stop());

    const win = pairing.openPairingWindow();
    const pairRes = await fetch(`http://127.0.0.1:${port}/companion/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: win.pair_secret,
        device_name: "Phone",
        platform: "ios",
        app_version: "1.0.0",
      }),
    });
    expect(pairRes.status).toBe(200);
    const { token } = (await pairRes.json()) as { token: string };
    const listRes = await fetch(
      `http://127.0.0.1:${port}/companion/v1/workspaces`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(listRes.status).toBe(200);
    const { workspaces } = (await listRes.json()) as {
      workspaces: readonly { readonly id: string }[];
    };
    const wsId = workspaces[0]!.id;
    return {
      async getGit(): Promise<Response> {
        return fetch(
          `http://127.0.0.1:${port}/companion/v1/workspaces/${encodeURIComponent(wsId)}/git`,
          { headers: { authorization: `Bearer ${token}` } },
        );
      },
    };
  }

  it("P1-1: blocks reftable tables.list ../ traversal, external FIFO, control bytes, and invalid entries in both main repo and linked worktrees while preserving benign Reftable repos", async () => {
    const baseDir = makeTempDir("linger-3682-p1-1-");
    expect(supportsReftableInit(baseDir)).toBe(true);

    const secretBranch = "secret-rt-branch-3682";
    const victimRt = initRepo(
      baseDir,
      "victim-rt",
      { "secret.txt": "TOP_SECRET_3682\n" },
      ["--ref-format=reftable"],
    );
    runSetupGit(victimRt, ["branch", secretBranch]);
    const victimRef = readdirSync(path.join(victimRt, ".git", "reftable")).find(
      (n) => n.endsWith(".ref"),
    )!;
    expect(victimRef).toBeDefined();

    // 1. Benign Reftable main repo + linked worktree pass all surfaces.
    const benignRt = initRepo(
      baseDir,
      "benign-rt",
      { "app.ts": "export const ok = true;\n" },
      ["--ref-format=reftable"],
    );
    const benignWtRaw = path.join(baseDir, "benign-rt-wt");
    runSetupGit(benignRt, ["worktree", "add", "-b", "feat/rt-ok", benignWtRaw]);
    const benignWt = realpathSync.native(benignWtRaw);

    expect((await validateRepoDotGitBoundary(benignRt)).ok).toBe(true);
    expect((await validateRepoDotGitBoundary(benignWt)).ok).toBe(true);
    await expect(
      assertSafeUxV3GitControlFiles(benignRt),
    ).resolves.toBeUndefined();
    await expect(
      assertSafeUxV3GitControlFiles(benignWt),
    ).resolves.toBeUndefined();
    const benignInsp = await inspectWorkspaceGit(makeWs(benignRt, "ws_rt"), {});
    expect(benignInsp).toMatchObject({
      ok: true,
      data: { is_git: true, branch: "main" },
    });
    const benignWtInsp = await inspectWorkspaceGit(
      makeWs(benignWt, "ws_rt_wt"),
      {},
    );
    expect(benignWtInsp).toMatchObject({
      ok: true,
      data: { is_git: true, branch: "feat/rt-ok" },
    });

    const companion = await startCompanion(baseDir, benignRt);
    const httpRes = await companion.getGit();
    expect(httpRes.status).toBe(200);
    expect(await httpRes.json()).toMatchObject({
      is_git: true,
      branch: "main",
    });

    // 2. Main repo tables.list ../ traversal to victim .ref (zero symlink, zero hardlink).
    const attackTrav = initRepo(baseDir, "attack-rt-trav", { "a.txt": "1\n" }, [
      "--ref-format=reftable",
    ]);
    writeFileSync(
      path.join(attackTrav, ".git", "reftable", "tables.list"),
      `../../../victim-rt/.git/reftable/${victimRef}\n`,
    );
    await assertBlockedFastZeroSpawns(
      attackTrav,
      "main_tables_list_traversal",
      secretBranch,
    );

    // 3. Main repo tables.list ../ traversal to external FIFO (no hang).
    if (process.platform !== "win32") {
      const extFifo = path.join(baseDir, "ext-reftable.fifo");
      expect(tryMkfifo(extFifo)).toBe(true);

      const attackFifo = initRepo(
        baseDir,
        "attack-rt-fifo",
        { "a.txt": "1\n" },
        ["--ref-format=reftable"],
      );
      writeFileSync(
        path.join(attackFifo, ".git", "reftable", "tables.list"),
        "../../../ext-reftable.fifo\n",
      );
      await assertBlockedFastZeroSpawns(attackFifo, "main_tables_list_fifo");

      // 4. Linked worktree tables.list ../ traversal to victim .ref AND external FIFO.
      const wtMain = initRepo(baseDir, "wt-main-rt", { "a.txt": "1\n" }, [
        "--ref-format=reftable",
      ]);
      const wtLinkedRaw = path.join(baseDir, "wt-linked-rt");
      runSetupGit(wtMain, ["worktree", "add", "-b", "feat/wt", wtLinkedRaw]);
      const wtLinked = realpathSync.native(wtLinkedRaw);
      const wtAdminName = readdirSync(
        path.join(wtMain, ".git", "worktrees"),
      )[0]!;
      const wtTablesList = path.join(
        wtMain,
        ".git",
        "worktrees",
        wtAdminName,
        "reftable",
        "tables.list",
      );
      const origWtTables = path.join(baseDir, "orig-wt-tables.list");
      cpSync(wtTablesList, origWtTables);

      writeFileSync(
        wtTablesList,
        `../../../../../victim-rt/.git/reftable/${victimRef}\n`,
      );
      await assertBlockedFastZeroSpawns(
        wtLinked,
        "wt_tables_list_traversal_from_wt",
        secretBranch,
      );
      await assertBlockedFastZeroSpawns(
        wtMain,
        "wt_tables_list_traversal_from_main",
        secretBranch,
      );

      writeFileSync(wtTablesList, "../../../../../ext-reftable.fifo\n");
      await assertBlockedFastZeroSpawns(
        wtLinked,
        "wt_tables_list_fifo_from_wt",
      );
      await assertBlockedFastZeroSpawns(
        wtMain,
        "wt_tables_list_fifo_from_main",
      );

      cpSync(origWtTables, wtTablesList);
      expect((await validateRepoDotGitBoundary(wtLinked)).ok).toBe(true);
    }

    // 5. Direct unit assertions on malformed tables.list contents (CR, NUL, blank lines, whitespace, leading dot, missing ref).
    const unitRt = initRepo(baseDir, "unit-rt-tables", { "a.txt": "1\n" }, [
      "--ref-format=reftable",
    ]);
    const rtDir = path.join(unitRt, ".git", "reftable");
    const realRef = readdirSync(rtDir).find((n) => n.endsWith(".ref"))!;
    const tablesPath = path.join(rtDir, "tables.list");
    for (const badContent of [
      `${realRef}\r\n`,
      `${realRef}\0\n`,
      "\n",
      `${realRef}\n\n`,
      `${realRef}\n\n${realRef}\n`,
      ` ${realRef}\n`,
      `${realRef} \n`,
      "../escape.ref\n",
      "sub/escape.ref\n",
      ".hidden.ref\n",
      "missing-file.ref\n",
      `${realRef}\n`.repeat(5000),
    ]) {
      writeFileSync(tablesPath, badContent);
      expect(
        (await validateReftableTablesList(rtDir)).ok,
        `rejects bad tables.list: ${JSON.stringify(badContent.slice(0, 40))}`,
      ).toBe(false);
    }
    writeFileSync(tablesPath, `${realRef}\n`);
    expect((await validateReftableTablesList(rtDir)).ok).toBe(true);
  });

  it("P1-2: scans all direct entries under .git/*, .git/info/*, worktrees/<wt>/*, and worktrees/<wt>/info/* blocking symlinks, hardlinks, and FIFOs on sharedindex/shallow/sparse-checkout/grafts/CHERRY_PICK_HEAD/REVERT_HEAD", async () => {
    const baseDir = makeTempDir("linger-3682-p1-2-");
    const outsideTarget = path.join(baseDir, "outside-secret.txt");
    writeFileSync(outsideTarget, "HOST_SECRET_3682\n");
    const outsideDir = path.join(baseDir, "outside-dir");
    mkdirSync(outsideDir, { recursive: true });

    const targets: readonly {
      readonly rel: readonly string[];
      readonly label: string;
    }[] = [
      {
        rel: ["sharedindex.0123456789abcdef0123456789abcdef01234567"],
        label: "sharedindex",
      },
      { rel: ["shallow"], label: "shallow" },
      { rel: ["info", "sparse-checkout"], label: "info_sparse_checkout" },
      { rel: ["info", "grafts"], label: "info_grafts" },
      { rel: ["CHERRY_PICK_HEAD"], label: "CHERRY_PICK_HEAD" },
      { rel: ["REVERT_HEAD"], label: "REVERT_HEAD" },
    ];

    // 1. Main repo attacks: hardlink, symlink, FIFO on every admin file.
    for (const target of targets) {
      // Hardlink
      const hlRepo = initRepo(baseDir, `hl-main-${target.label}`, {
        "a.txt": "1\n",
      });
      const hlPath = path.join(hlRepo, ".git", ...target.rel);
      mkdirSync(path.dirname(hlPath), { recursive: true });
      linkSync(outsideTarget, hlPath);
      await assertBlockedFastZeroSpawns(hlRepo, `main_hl_${target.label}`);

      if (process.platform !== "win32") {
        // Symlink
        const symRepo = initRepo(baseDir, `sym-main-${target.label}`, {
          "a.txt": "1\n",
        });
        const symPath = path.join(symRepo, ".git", ...target.rel);
        mkdirSync(path.dirname(symPath), { recursive: true });
        symlinkSync(outsideTarget, symPath);
        await assertBlockedFastZeroSpawns(symRepo, `main_sym_${target.label}`);

        // FIFO
        const fifoRepo = initRepo(baseDir, `fifo-main-${target.label}`, {
          "a.txt": "1\n",
        });
        const fifoPath = path.join(fifoRepo, ".git", ...target.rel);
        mkdirSync(path.dirname(fifoPath), { recursive: true });
        expect(tryMkfifo(fifoPath)).toBe(true);
        await assertBlockedFastZeroSpawns(
          fifoRepo,
          `main_fifo_${target.label}`,
        );
      }
    }

    // 2. Symlinked directory directly inside .git/ is rejected.
    if (process.platform !== "win32") {
      const symDirRepo = initRepo(baseDir, "sym-dir-main", { "a.txt": "1\n" });
      symlinkSync(outsideDir, path.join(symDirRepo, ".git", "rr-cache"));
      await assertBlockedFastZeroSpawns(symDirRepo, "main_sym_dir_rr_cache");
    }

    // 3. Linked worktree attacks under worktrees/<wt>/* and worktrees/<wt>/info/*.
    for (const target of targets) {
      const mainRepo = initRepo(baseDir, `wt-main-${target.label}`, {
        "a.txt": "1\n",
      });
      const wtRaw = path.join(baseDir, `wt-linked-${target.label}`);
      runSetupGit(mainRepo, [
        "worktree",
        "add",
        "-b",
        `feat/${target.label}`,
        wtRaw,
      ]);
      const wtDir = realpathSync.native(wtRaw);
      const wtAdminName = readdirSync(
        path.join(mainRepo, ".git", "worktrees"),
      )[0]!;
      const adminPath = path.join(
        mainRepo,
        ".git",
        "worktrees",
        wtAdminName,
        ...target.rel,
      );
      mkdirSync(path.dirname(adminPath), { recursive: true });

      linkSync(outsideTarget, adminPath);
      await assertBlockedFastZeroSpawns(wtDir, `wt_hl_${target.label}_from_wt`);
      await assertBlockedFastZeroSpawns(
        mainRepo,
        `wt_hl_${target.label}_from_main`,
      );
      rmSync(adminPath, { force: true });

      if (process.platform !== "win32") {
        symlinkSync(outsideTarget, adminPath);
        await assertBlockedFastZeroSpawns(
          wtDir,
          `wt_sym_${target.label}_from_wt`,
        );
        rmSync(adminPath, { force: true });

        expect(tryMkfifo(adminPath)).toBe(true);
        await assertBlockedFastZeroSpawns(
          wtDir,
          `wt_fifo_${target.label}_from_wt`,
        );
        await assertBlockedFastZeroSpawns(
          mainRepo,
          `wt_fifo_${target.label}_from_main`,
        );
        rmSync(adminPath, { force: true });
      }
    }

    // 4. Entry-cap fail-closed check on validateDirectoryDirectEntries.
    const capRepo = initRepo(baseDir, "cap-admin-repo", { "a.txt": "1\n" });
    expect(
      (
        await validateDirectoryDirectEntries(
          path.join(capRepo, ".git"),
          path.join(capRepo, ".git"),
          "git directory",
          process.platform,
          2,
        )
      ).ok,
    ).toBe(false);

    // 5. Benign single-link admin files and benign directories remain allowed.
    const benignRepo = initRepo(baseDir, "benign-admin-files", {
      "a.txt": "1\n",
    });
    const benignHead = runSetupGit(benignRepo, ["rev-parse", "HEAD"]).trim();
    const benignWtRaw = path.join(baseDir, "benign-admin-wt");
    runSetupGit(benignRepo, [
      "worktree",
      "add",
      "-b",
      "feat/benign",
      benignWtRaw,
    ]);
    const benignWt = realpathSync.native(benignWtRaw);
    const benignAdmin = path.join(
      benignRepo,
      ".git",
      "worktrees",
      readdirSync(path.join(benignRepo, ".git", "worktrees"))[0]!,
    );

    for (const dir of [path.join(benignRepo, ".git"), benignAdmin]) {
      mkdirSync(path.join(dir, "info"), { recursive: true });
      mkdirSync(path.join(dir, "rr-cache"), { recursive: true });
      writeFileSync(
        path.join(dir, "sharedindex.0123456789abcdef0123456789abcdef01234567"),
        "benign\n",
      );
      writeFileSync(path.join(dir, "shallow"), `${benignHead}\n`);
      writeFileSync(path.join(dir, "CHERRY_PICK_HEAD"), `${benignHead}\n`);
      writeFileSync(path.join(dir, "REVERT_HEAD"), `${benignHead}\n`);
      writeFileSync(path.join(dir, "MERGE_HEAD"), `${benignHead}\n`);
      writeFileSync(path.join(dir, "ORIG_HEAD"), `${benignHead}\n`);
      writeFileSync(
        path.join(dir, "FETCH_HEAD"),
        `${benignHead}\t\tbranch 'main'\n`,
      );
      writeFileSync(path.join(dir, "info", "sparse-checkout"), "/*\n");
      writeFileSync(path.join(dir, "info", "grafts"), "");
    }

    expect((await validateRepoDotGitBoundary(benignRepo)).ok).toBe(true);
    expect((await validateRepoDotGitBoundary(benignWt)).ok).toBe(true);
    await expect(
      assertSafeUxV3GitControlFiles(benignRepo),
    ).resolves.toBeUndefined();
    await expect(
      assertSafeUxV3GitControlFiles(benignWt),
    ).resolves.toBeUndefined();
  });

  it("P1-3: blocks root .gitignore, nested sub/.gitignore, nested sub/.gitattributes, and node_modules/.gitignore hardlinks/symlinks/FIFOs across Companion and Herdr while preserving benign control files and symlinked subdirs", async () => {
    const baseDir = makeTempDir("linger-3682-p1-3-");
    const hostOracleFile = path.join(baseDir, "host-oracle.txt");
    writeFileSync(hostOracleFile, "probe-match.txt\n* binary\n");

    const cases: readonly {
      readonly relPath: string;
      readonly label: string;
    }[] = [
      { relPath: ".gitignore", label: "root_gitignore" },
      { relPath: "sub/.gitignore", label: "nested_gitignore" },
      { relPath: "sub/deep/.gitignore", label: "deep_gitignore" },
      { relPath: "sub/.gitattributes", label: "nested_gitattributes" },
      { relPath: "sub/deep/.gitattributes", label: "deep_gitattributes" },
      { relPath: "node_modules/.gitignore", label: "node_modules_gitignore" },
    ];

    for (const c of cases) {
      // Hardlink oracle
      const hlRepo = initRepo(baseDir, `p1-3-hl-${c.label}`, {
        "a.txt": "1\n",
      });
      const hlTarget = path.join(hlRepo, c.relPath);
      mkdirSync(path.dirname(hlTarget), { recursive: true });
      linkSync(hostOracleFile, hlTarget);
      await assertBlockedFastZeroSpawns(hlRepo, `hl_${c.label}`);

      if (process.platform !== "win32") {
        // Symlink
        const symRepo = initRepo(baseDir, `p1-3-sym-${c.label}`, {
          "a.txt": "1\n",
        });
        const symTarget = path.join(symRepo, c.relPath);
        mkdirSync(path.dirname(symTarget), { recursive: true });
        symlinkSync(hostOracleFile, symTarget);
        await assertBlockedFastZeroSpawns(symRepo, `sym_${c.label}`);

        // FIFO DoS
        const fifoRepo = initRepo(baseDir, `p1-3-fifo-${c.label}`, {
          "a.txt": "1\n",
        });
        const fifoTarget = path.join(fifoRepo, c.relPath);
        mkdirSync(path.dirname(fifoTarget), { recursive: true });
        expect(tryMkfifo(fifoTarget)).toBe(true);
        await assertBlockedFastZeroSpawns(fifoRepo, `fifo_${c.label}`);
      }
    }

    // Budget fail-closed checks on validateWorkspaceGitControlFiles.
    const budgetRepo = initRepo(baseDir, "p1-3-budget", {
      "d1/d2/d3/a.txt": "1\n",
    });
    expect(
      (
        await validateWorkspaceGitControlFiles(budgetRepo, process.platform, {
          maxDirs: 2,
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await validateWorkspaceGitControlFiles(budgetRepo, process.platform, {
          maxDepth: 1,
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await validateWorkspaceGitControlFiles(budgetRepo, process.platform, {
          maxEntries: 1,
        })
      ).ok,
    ).toBe(false);

    // Benign single-link root & nested .gitignore/.gitattributes + symlinked subdir pointing outside are allowed.
    const benignRepo = initRepo(baseDir, "p1-3-benign", {
      ".gitignore": "*.log\n",
      ".gitattributes": "*.md text\n",
      "sub/.gitignore": "*.tmp\n",
      "sub/.gitattributes": "*.txt text\n",
      "sub/app.txt": "hello\n",
    });
    if (process.platform !== "win32") {
      const extDir = path.join(baseDir, "ext-linked-dir");
      mkdirSync(extDir, { recursive: true });
      // Even if external target dir has a FIFO .gitignore, scanner must NOT follow symlinked subdir.
      expect(tryMkfifo(path.join(extDir, ".gitignore"))).toBe(true);
      symlinkSync(extDir, path.join(benignRepo, "linked-subdir"));
    }

    expect((await validateRepoDotGitBoundary(benignRepo)).ok).toBe(true);
    await expect(
      assertSafeUxV3GitControlFiles(benignRepo),
    ).resolves.toBeUndefined();
    await expect(resolveSafeUxV3GitDirs(benignRepo)).resolves.toBeDefined();
    const insp = await inspectWorkspaceGit(makeWs(benignRepo, "ws_p13_ok"), {});
    expect(insp).toMatchObject({
      ok: true,
      data: { is_git: true, branch: "main" },
    });
  });

  it("P1-5: rejects trailing-space, double-space, tab, leading-space, multi-line, and NUL .git/commondir pointers and malformed alternates with 0 spawns and < 500ms latency while allowing benign LF/CRLF pointers", async () => {
    const baseDir = makeTempDir("linger-3682-p1-5-");
    const templateRepo = initRepo(baseDir, "template-p1-5", { "a.txt": "1\n" });

    // Outside hostile gitdir whose config includes a FIFO (would hang git for 3000ms if opened!).
    const hostileOutsideGd = path.join(baseDir, "hostile-outside-gd");
    cpSync(path.join(templateRepo, ".git"), hostileOutsideGd, {
      recursive: true,
    });
    if (process.platform !== "win32") {
      const outsideFifo = path.join(baseDir, "outside-include.fifo");
      expect(tryMkfifo(outsideFifo)).toBe(true);
      writeFileSync(
        path.join(hostileOutsideGd, "config"),
        `[include]\n\tpath = ${outsideFifo}\n`,
        { flag: "a" },
      );
    }

    // 1. Exact #3682 trailing-space .git desync: decoy `./gd` + symlink `./gd ` -> hostileOutsideGd.
    const trailingSpaceWs = path.join(baseDir, "ws-trailing-space");
    mkdirSync(trailingSpaceWs, { recursive: true });
    cpSync(path.join(templateRepo, ".git"), path.join(trailingSpaceWs, "gd"), {
      recursive: true,
    });
    if (process.platform !== "win32") {
      symlinkSync(hostileOutsideGd, path.join(trailingSpaceWs, "gd "));
    }
    writeFileSync(path.join(trailingSpaceWs, ".git"), "gitdir: ./gd \n");
    expect(await hasBrokenGitDirFile(trailingSpaceWs)).toBe(false);
    await assertBlockedFastZeroSpawns(trailingSpaceWs, "dotgit_trailing_space");

    // 2. All malformed .git gitdir: variants.
    const badDotGitVariants: readonly {
      readonly name: string;
      readonly raw: string;
    }[] = [
      { name: "double-space", raw: "gitdir:  ./gd\n" },
      { name: "space-tab", raw: "gitdir: \t./gd\n" },
      { name: "tab-after-colon", raw: "gitdir:\t./gd\n" },
      { name: "no-space", raw: "gitdir:./gd\n" },
      { name: "leading-space", raw: " gitdir: ./gd\n" },
      { name: "trailing-tab", raw: "gitdir: ./gd\t\n" },
      { name: "multiline", raw: "gitdir: ./gd\nextra\n" },
      { name: "double-newline", raw: "gitdir: ./gd\n\n" },
      { name: "bare-cr", raw: "gitdir: ./gd\r" },
      { name: "nul-byte", raw: "gitdir: ./gd\0\n" },
    ];
    for (const v of badDotGitVariants) {
      const ws = path.join(baseDir, `ws-dotgit-${v.name}`);
      mkdirSync(ws, { recursive: true });
      cpSync(path.join(templateRepo, ".git"), path.join(ws, "gd"), {
        recursive: true,
      });
      writeFileSync(path.join(ws, ".git"), v.raw);
      expect(await hasBrokenGitDirFile(ws), `${v.name}: not broken`).toBe(
        false,
      );
      await assertBlockedFastZeroSpawns(ws, `dotgit_${v.name}`);
    }

    // 3. Malformed commondir variants (trailing space, leading space, multiline, bare CR).
    for (const [name, raw] of [
      ["trailing-space", "../.. \n"],
      ["leading-space", " ../..\n"],
      ["multiline", "../..\nextra\n"],
      ["bare-cr", "../..\r"],
    ] as const) {
      const m = initRepo(baseDir, `cd-main-${name}`, { "a.txt": "1\n" });
      const wtRaw = path.join(baseDir, `cd-wt-${name}`);
      runSetupGit(m, ["worktree", "add", "-b", `feat/${name}`, wtRaw]);
      const wtDir = realpathSync.native(wtRaw);
      const wtAdmin = path.join(
        m,
        ".git",
        "worktrees",
        readdirSync(path.join(m, ".git", "worktrees"))[0]!,
      );
      writeFileSync(path.join(wtAdmin, "commondir"), raw);
      await assertBlockedFastZeroSpawns(wtDir, `commondir_${name}_wt`);
      await assertBlockedFastZeroSpawns(m, `commondir_${name}_main`);
    }

    // 4. Malformed objects/info/alternates variants (trailing space, leading space, ' #outside', literal \r, C-quoted, NUL).
    const altBase = initRepo(baseDir, "alt-test-repo", { "a.txt": "1\n" });
    const selfObjects = path.join(altBase, ".git", "objects");
    const altFile = path.join(selfObjects, "info", "alternates");
    mkdirSync(path.dirname(altFile), { recursive: true });
    for (const [name, content] of [
      ["trailing-space", `${selfObjects} \n`],
      ["leading-space", ` ${selfObjects}\n`],
      ["space-hash", " #outside\n"],
      ["literal-cr", `${selfObjects}\r\n`],
      ["c-quoted", `"${selfObjects}"\n`],
      ["nul-byte", `${selfObjects}\0\n`],
      ["whitespace-line", "   \n"],
    ] as const) {
      writeFileSync(altFile, content);
      await assertBlockedFastZeroSpawns(altBase, `alternates_${name}`);
    }

    // Benign alternates: column-0 # comment + empty line + verified self objects dir -> ALLOWED.
    writeFileSync(altFile, `# valid comment\n\n${selfObjects}\n`);
    expect((await validateRepoDotGitBoundary(altBase)).ok).toBe(true);

    // 5. Benign LF, CRLF, and EOF-without-newline .git and LF/CRLF commondir -> ALLOWED.
    for (const [name, suffix] of [
      ["lf", "\n"],
      ["crlf", "\r\n"],
      ["no-nl", ""],
    ] as const) {
      const ws = path.join(baseDir, `ws-benign-dotgit-${name}`);
      mkdirSync(ws, { recursive: true });
      cpSync(path.join(templateRepo, ".git"), path.join(ws, "gd"), {
        recursive: true,
      });
      writeFileSync(path.join(ws, ".git"), `gitdir: ./gd${suffix}`);
      expect(
        (await validateRepoDotGitBoundary(ws)).ok,
        `benign .git ${name}`,
      ).toBe(true);
      await expect(resolveSafeUxV3GitDirs(ws)).resolves.toBeDefined();
    }

    const crlfMain = initRepo(baseDir, "crlf-cd-main", { "a.txt": "1\n" });
    const crlfWtRaw = path.join(baseDir, "crlf-cd-wt");
    runSetupGit(crlfMain, ["worktree", "add", "-b", "feat/crlf", crlfWtRaw]);
    const crlfWt = realpathSync.native(crlfWtRaw);
    const crlfAdmin = path.join(
      crlfMain,
      ".git",
      "worktrees",
      readdirSync(path.join(crlfMain, ".git", "worktrees"))[0]!,
    );
    writeFileSync(path.join(crlfAdmin, "commondir"), "../..\r\n");
    expect((await validateRepoDotGitBoundary(crlfWt)).ok).toBe(true);
    expect((await validateRepoDotGitBoundary(crlfMain)).ok).toBe(true);
  });

  it("P3-1 & P3-2: isRegisteredLinkedWorktreeSync accepts Reftable linked worktrees and buildHardenedGitSubprocessEnv sets GIT_PAGER=cat", async () => {
    const baseDir = makeTempDir("linger-3682-p3-");
    expect(supportsReftableInit(baseDir)).toBe(true);

    // P3-1: Real Reftable linked worktree recognized from both main repo and linked worktree hints.
    const rtMain = initRepo(baseDir, "p3-rt-main", { "a.txt": "1\n" }, [
      "--ref-format=reftable",
    ]);
    const rtWtRaw = path.join(baseDir, "p3-rt-wt");
    runSetupGit(rtMain, ["worktree", "add", "-b", "feat/p3-rt", rtWtRaw]);
    const rtWt = realpathSync.native(rtWtRaw);

    const isDisallowedRoot = (dir: string) =>
      path.resolve(dir) === path.parse(dir).root;
    expect(
      isRegisteredLinkedWorktreeSync(
        rtMain,
        rtWt,
        process.platform,
        isDisallowedRoot,
      ),
    ).toBe(true);
    expect(
      isRegisteredLinkedWorktreeSync(
        rtWt,
        rtWt,
        process.platform,
        isDisallowedRoot,
      ),
    ).toBe(true);

    // Also works when refs/ is absent and only objects/ + reftable/tables.list exist.
    rmSync(path.join(rtMain, ".git", "refs"), { recursive: true, force: true });
    expect(
      isRegisteredLinkedWorktreeSync(
        rtMain,
        rtWt,
        process.platform,
        isDisallowedRoot,
      ),
    ).toBe(true);
    expect(
      isRegisteredLinkedWorktreeSync(
        rtWt,
        rtWt,
        process.platform,
        isDisallowedRoot,
      ),
    ).toBe(true);

    // Rejects malformed trailing-space .git pointer in isRegisteredLinkedWorktreeSync.
    const wtGitFile = path.join(rtWt, ".git");
    const origWtGit = realpathSync.native(
      path.join(
        rtMain,
        ".git",
        "worktrees",
        readdirSync(path.join(rtMain, ".git", "worktrees"))[0]!,
      ),
    );
    writeFileSync(wtGitFile, `gitdir: ${origWtGit} \n`);
    expect(
      isRegisteredLinkedWorktreeSync(
        rtWt,
        rtWt,
        process.platform,
        isDisallowedRoot,
      ),
    ).toBe(false);

    // P3-2: buildHardenedGitSubprocessEnv sets GIT_PAGER=cat alongside core.pager=cat.
    const normalRepo = initRepo(baseDir, "p3-env-repo", { "a.txt": "1\n" });
    const subEnv = await buildHardenedGitSubprocessEnv(normalRepo, {
      env: { ...process.env, GIT_PAGER: "/evil/pager" },
    });
    expect(subEnv.ok).toBe(true);
    if (subEnv.ok) {
      expect(subEnv.env.GIT_PAGER).toBe("cat");
      const count = Number(subEnv.env.GIT_CONFIG_COUNT);
      expect(count).toBeGreaterThan(0);
      let hasCorePagerCat = false;
      for (let i = 0; i < count; i += 1) {
        if (
          subEnv.env[`GIT_CONFIG_KEY_${i}`] === "core.pager" &&
          subEnv.env[`GIT_CONFIG_VALUE_${i}`] === "cat"
        ) {
          hasCorePagerCat = true;
          break;
        }
      }
      expect(hasCorePagerCat).toBe(true);
    }
  });
});
