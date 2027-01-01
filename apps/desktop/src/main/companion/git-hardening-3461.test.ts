import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { HerdrCoreLocalBridge } from "../herdr-core/local-bridge.js";
import { HerdrCoreUxV3Service } from "../herdr-core/ux-v3.js";
import { HerdrCoreWorktreeService } from "../herdr-core/worktree-service.js";
import { silentLog } from "../test-support.js";
import { CompanionGateway } from "./gateway.js";
import {
  createGitHardeningSession,
  probeDynamicGitConfigOverrides,
  verifyConfinedGitTopLevel,
  verifyConfinedWorktreeMainRoot,
} from "./git-hardening.js";
import { PairingManager, ensureHostId } from "./pairing.js";
import {
  discoverWorkspaceRoots,
  inspectWorkspaceGit,
  summarizeWorkspace,
  type ResolvedWorkspaceRoot,
} from "./workspace-inspector.js";

function runSetupGit(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Security Tester",
      GIT_AUTHOR_EMAIL: "tester@linger.dev",
      GIT_COMMITTER_NAME: "Security Tester",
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
  separateGitDir?: string,
): string {
  const repoDir = path.join(baseDir, name);
  mkdirSync(separateGitDir ? baseDir : repoDir, { recursive: true });
  runSetupGit(
    separateGitDir ? baseDir : repoDir,
    separateGitDir
      ? ["init", "-b", "main", `--separate-git-dir=${separateGitDir}`, repoDir]
      : ["init", "-b", "main"],
  );
  runSetupGit(repoDir, ["config", "commit.gpgsign", "false"]);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(repoDir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
    runSetupGit(repoDir, ["add", "--", relPath]);
  }
  runSetupGit(repoDir, ["commit", "-m", "feat: initial seed"]);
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

describe("Issue #3461 P1-1 & P1-2: .git gitdir/symlink/hardlink and .git/commondir confinement", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeTempDir(prefix = "linger-3461-"): string {
    const dir = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), prefix)),
    );
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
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
      getHostName: () => "Host3461",
      getTlsFingerprint: () => "",
      getTenantId: () => "tenant_3461",
      mintDeviceSession: async () => ({
        sessionCookie: "sess_3461",
        sessionMode: "dedicated",
        tenantId: "tenant_3461",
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
      getHostName: () => "Host3461",
      desktopVersion: "0.17.0",
      hostname: "host-3461.local",
      getAddresses: () => ({
        lan: ["127.0.0.1"],
        tailscale: [],
        allIps: ["127.0.0.1"],
      }),
      getTeamHubBaseUrl: () => `http://127.0.0.1:${upstreamPort}`,
      getDocumentRuntimeUrl: () => `http://127.0.0.1:${upstreamPort}`,
      getStatusSnapshot: () => ({
        computer_id: "comp_3461",
        daemon_connection: "online",
        runtime_state: "ready",
        active_operations: 0,
        prevent_sleep: false,
        local_server_phase: "ready",
        local_models_degraded: false,
        server_url_mode: "local",
      }),
      getWorkspaceRoots: () => [{ path: repoDir, name: "Untrusted WS" }],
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
      async getGit(qs = ""): Promise<Response> {
        return fetch(
          `http://127.0.0.1:${port}/companion/v1/workspaces/${encodeURIComponent(wsId)}/git${qs}`,
          { headers: { authorization: `Bearer ${token}` } },
        );
      },
    };
  }

  async function startHerdr(stateDir: string) {
    const opened: string[] = [];
    const service = new HerdrCoreWorktreeService({
      stateDir,
      detectPr: async () => null,
      runAppCommand: async (_cmd, args) => {
        opened.push(args.join(" "));
      },
      openPath: async (dir) => {
        opened.push(dir);
        return "";
      },
    });
    const bridge = new HerdrCoreLocalBridge({ worktreeService: service });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    return { service, bridge, port, opened };
  }

  async function assertHostileWorkspaceBlocked(options: {
    readonly baseDir: string;
    readonly wsDir: string;
    readonly victimRepo: string;
    readonly victimWt: string;
    readonly victimSecretBranch: string;
    readonly victimSecretOid: string;
    readonly secretNeedles: readonly string[];
    readonly label: string;
  }): Promise<void> {
    const {
      baseDir,
      wsDir,
      victimRepo,
      victimWt,
      victimSecretBranch,
      victimSecretOid,
      secretNeedles,
      label,
    } = options;
    const unsafe403 = { ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" };
    const ws = makeWs(wsDir, `ws_${label}`);

    // 1. Probe executes 0 git spawns and rejects fail-closed.
    const session = createGitHardeningSession();
    const probe = await probeDynamicGitConfigOverrides(wsDir, {
      probeSession: session,
    });
    expect(probe.ok, `${label}: probe ok`).toBe(false);
    expect(session.probeSpawns, `${label}: 0 git spawns`).toBe(0);

    // 2. Companion summary & inspector (unstaged + staged) fail closed with 403.
    expect((await summarizeWorkspace(ws)).is_git, `${label}: summary`).toBe(
      false,
    );
    for (const staged of [false, true]) {
      const insp = await inspectWorkspaceGit(ws, { staged });
      expect(insp, `${label}: inspect staged=${staged}`).toMatchObject(
        unsafe403,
      );
      const serialized = JSON.stringify(insp);
      for (const needle of secretNeedles) {
        expect(serialized).not.toContain(needle);
      }
    }

    // 3. Live Companion HTTP /git and /git?staged=true return 403 with 0 leaks.
    const gw = await startCompanion(baseDir, wsDir);
    for (const qs of ["", "?staged=true"]) {
      const resp = await gw.getGit(qs);
      const body = await resp.text();
      expect(resp.status, `${label}: HTTP ${qs}`).toBe(403);
      expect(body).toContain("UNSAFE_GIT_CONFIG");
      for (const needle of secretNeedles) {
        expect(body).not.toContain(needle);
      }
    }

    // 4. HerdrCoreWorktreeService blocks list, create, remove (normal + force),
    // status, and openInApp authorization escalation.
    const stateDir = path.join(baseDir, `wt-state-${label}-${cleanups.length}`);
    const { service, opened } = await startHerdr(stateDir);

    expect(
      await service.listWorktrees(wsDir),
      `${label}: listWorktrees`,
    ).toMatchObject(unsafe403);
    expect(
      await service.createWorktree({
        repo_path: wsDir,
        branch: "linger/pwn-3461",
        worktree_root: path.join(baseDir, `evil-wt-${label}`),
      }),
      `${label}: createWorktree`,
    ).toMatchObject(unsafe403);
    for (const force of [false, true]) {
      expect(
        await service.removeWorktree({
          repo_path: wsDir,
          path: victimWt,
          force,
        }),
        `${label}: removeWorktree force=${force}`,
      ).toMatchObject(unsafe403);
    }
    expect(
      await service.inspectStatus(wsDir, { includePr: false }),
      `${label}: inspectStatus`,
    ).toMatchObject(unsafe403);

    // bindTerminal on hostile ws must never pollute ledger with victim repo_path
    // or authorize openInApp on victimRepo.
    await service.bindTerminal(wsDir, `term-${label}`);
    expect(
      await service.openInApp({ app: "vscode", path: victimRepo }),
      `${label}: openInApp victim`,
    ).toMatchObject({ ok: false, code: "PATH_NOT_ALLOWED" });
    expect(opened).toEqual([]);
    expect(existsSync(victimWt), `${label}: victimWt intact`).toBe(true);

    // 5. ux-v3 checkLanded refuses hostile workspace and leaks no victim OID.
    const uxState = path.join(baseDir, `ux-state-${label}-${cleanups.length}`);
    mkdirSync(uxState, { recursive: true });
    const ux = new HerdrCoreUxV3Service({
      stateDir: uxState,
      homeDir: uxState,
    });
    let thrown: unknown;
    try {
      await ux.checkLanded(wsDir, victimSecretBranch, "main");
    } catch (err) {
      thrown = err;
    }
    expect(thrown, `${label}: ux.checkLanded rejected`).toBeInstanceOf(Error);
    expect(String(thrown)).not.toContain(victimSecretOid);
  }

  it("Group 1 (P1-1): blocks hostile .git gitfile (abs/rel/worktree/sep-gitdir), symlink, hardlink, FIFO, and nested subdir", async () => {
    const baseDir = makeTempDir("linger-3461-p1-1-");
    const victimRepo = initRepo(baseDir, "victim", {
      "secret.txt": "VICTIM_BASE_3461\n",
    });
    runSetupGit(victimRepo, ["checkout", "-b", "secret-branch-3461"]);
    writeFileSync(
      path.join(victimRepo, "secret.txt"),
      "VICTIM_COMMIT_SECRET_3461\n",
    );
    runSetupGit(victimRepo, ["add", "secret.txt"]);
    runSetupGit(victimRepo, ["commit", "-m", "secret branch commit"]);
    const victimSecretOid = runSetupGit(victimRepo, [
      "rev-parse",
      "secret-branch-3461",
    ]).trim();
    runSetupGit(victimRepo, ["checkout", "main"]);
    writeFileSync(
      path.join(victimRepo, "secret.txt"),
      "VICTIM_STAGED_SECRET_3461\n",
    );
    runSetupGit(victimRepo, ["add", "secret.txt"]);

    const victimWtRaw = path.join(baseDir, "victim-legit-wt");
    runSetupGit(victimRepo, [
      "worktree",
      "add",
      "-b",
      "feat/victim-wt",
      victimWtRaw,
    ]);
    const victimWt = realpathSync.native(victimWtRaw);
    const victimWtGitDir = runSetupGit(victimWt, [
      "rev-parse",
      "--absolute-git-dir",
    ]).trim();

    // Separate-git-dir victims (both with and without core.worktree).
    const sepVictimData = path.join(baseDir, "victim-sep-data");
    const sepVictimRepo = initRepo(
      baseDir,
      "victim-sep-repo",
      { "sep.txt": "VICTIM_SEP_SECRET_3461\n" },
      sepVictimData,
    );
    runSetupGit(sepVictimRepo, ["config", "core.worktree", sepVictimRepo]);
    const sepVictimNoCwData = path.join(baseDir, "victim-sep-nocw-data");
    initRepo(
      baseDir,
      "victim-sep-nocw",
      { "sep.txt": "VICTIM_SEP_NOCW_3461\n" },
      sepVictimNoCwData,
    );

    const needles = [
      "VICTIM_STAGED_SECRET_3461",
      "VICTIM_COMMIT_SECRET_3461",
      "VICTIM_SEP_SECRET_3461",
      "VICTIM_SEP_NOCW_3461",
      victimSecretOid,
    ];

    const makeWsDir = (name: string) => {
      const dir = path.join(baseDir, name);
      mkdirSync(dir, { recursive: true });
      return realpathSync.native(dir);
    };

    // 1a. Absolute gitfile pointing to victim/.git
    const wsAbs = makeWsDir("ws-abs-gitfile");
    writeFileSync(
      path.join(wsAbs, ".git"),
      `gitdir: ${path.join(victimRepo, ".git")}\n`,
    );
    await assertHostileWorkspaceBlocked({
      baseDir,
      wsDir: wsAbs,
      victimRepo,
      victimWt,
      victimSecretBranch: "secret-branch-3461",
      victimSecretOid,
      secretNeedles: needles,
      label: "abs_gitfile",
    });

    // 1b. Relative gitfile pointing to ../victim/.git
    const wsRel = makeWsDir("ws-rel-gitfile");
    writeFileSync(path.join(wsRel, ".git"), "gitdir: ../victim/.git\n");
    await assertHostileWorkspaceBlocked({
      baseDir,
      wsDir: wsRel,
      victimRepo,
      victimWt,
      victimSecretBranch: "secret-branch-3461",
      victimSecretOid,
      secretNeedles: needles,
      label: "rel_gitfile",
    });

    // 1c. Gitfile pointing to victim's linked worktree admin dir (wrong back-pointer)
    const wsWtHijack = makeWsDir("ws-wt-hijack");
    writeFileSync(path.join(wsWtHijack, ".git"), `gitdir: ${victimWtGitDir}\n`);
    await assertHostileWorkspaceBlocked({
      baseDir,
      wsDir: wsWtHijack,
      victimRepo,
      victimWt,
      victimSecretBranch: "secret-branch-3461",
      victimSecretOid,
      secretNeedles: needles,
      label: "wt_hijack",
    });

    // 1d. Gitfiles pointing to separate-git-dir victims (with & without core.worktree)
    for (const [slug, targetData] of [
      ["sep_cw", sepVictimData],
      ["sep_nocw", sepVictimNoCwData],
    ] as const) {
      const wsSep = makeWsDir(`ws-${slug}`);
      writeFileSync(path.join(wsSep, ".git"), `gitdir: ${targetData}\n`);
      expect(await probeDynamicGitConfigOverrides(wsSep)).toMatchObject({
        ok: false,
      });
      expect(
        await inspectWorkspaceGit(makeWs(wsSep, `ws_${slug}`), {
          staged: true,
        }),
      ).toMatchObject({ ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" });
    }

    // 1e. Symlink .git -> victim/.git and -> victimWt/.git
    if (process.platform !== "win32") {
      const wsSymDir = makeWsDir("ws-sym-dir");
      symlinkSync(path.join(victimRepo, ".git"), path.join(wsSymDir, ".git"));
      await assertHostileWorkspaceBlocked({
        baseDir,
        wsDir: wsSymDir,
        victimRepo,
        victimWt,
        victimSecretBranch: "secret-branch-3461",
        victimSecretOid,
        secretNeedles: needles,
        label: "sym_dotgit",
      });

      const wsSymFile = makeWsDir("ws-sym-file");
      symlinkSync(path.join(victimWt, ".git"), path.join(wsSymFile, ".git"));
      expect(await probeDynamicGitConfigOverrides(wsSymFile)).toMatchObject({
        ok: false,
      });
    }

    // 1f. Hardlink .git linked to victimWt/.git (nlink === 2)
    const wsHardlink = makeWsDir("ws-hardlink-dotgit");
    linkSync(path.join(victimWt, ".git"), path.join(wsHardlink, ".git"));
    await assertHostileWorkspaceBlocked({
      baseDir,
      wsDir: wsHardlink,
      victimRepo,
      victimWt,
      victimSecretBranch: "secret-branch-3461",
      victimSecretOid,
      secretNeedles: needles,
      label: "hardlink_dotgit",
    });

    // 1g. FIFO .git fails fast (< 1s) without hanging
    const wsFifo = makeWsDir("ws-fifo-dotgit");
    if (tryMkfifo(path.join(wsFifo, ".git"))) {
      const t0 = Date.now();
      expect(await probeDynamicGitConfigOverrides(wsFifo)).toMatchObject({
        ok: false,
      });
      expect(Date.now() - t0).toBeLessThan(1_000);
    }

    // 1h. Subdirectory inside hostile workspace also fails closed
    const wsSub = path.join(wsAbs, "nested", "sub");
    mkdirSync(wsSub, { recursive: true });
    expect(await probeDynamicGitConfigOverrides(wsSub)).toMatchObject({
      ok: false,
    });
    expect(
      await verifyConfinedWorktreeMainRoot(wsSub, victimRepo, victimRepo),
    ).toBeUndefined();

    // Victim worktree list must contain ONLY victimRepo + victimWt (zero attacker worktrees).
    const victimWtList = runSetupGit(victimRepo, [
      "worktree",
      "list",
      "--porcelain",
    ]);
    expect(victimWtList).not.toContain("pwn-3461");
    expect(existsSync(victimWt)).toBe(true);
  });

  it("Group 2 (P1-2): unconditionally blocks .git/ directory commondir targeting normal or --separate-git-dir victims", async () => {
    const baseDir = makeTempDir("linger-3461-p1-2-");

    // Victim A: normal repo with staged secret + linked worktree.
    const victimNormal = initRepo(baseDir, "victim-normal", {
      "app.ts": "export const v = 1;\n",
    });
    runSetupGit(victimNormal, ["checkout", "-b", "secret-normal-3461"]);
    writeFileSync(
      path.join(victimNormal, "app.ts"),
      "export const s = 'VICTIM_NORMAL_COMMIT_3461';\n",
    );
    runSetupGit(victimNormal, ["add", "app.ts"]);
    runSetupGit(victimNormal, ["commit", "-m", "secret normal"]);
    const normalOid = runSetupGit(victimNormal, [
      "rev-parse",
      "secret-normal-3461",
    ]).trim();
    runSetupGit(victimNormal, ["checkout", "main"]);
    writeFileSync(
      path.join(victimNormal, "app.ts"),
      "export const s = 'VICTIM_NORMAL_STAGED_3461';\n",
    );
    runSetupGit(victimNormal, ["add", "app.ts"]);
    const victimNormalWtRaw = path.join(baseDir, "victim-normal-wt");
    runSetupGit(victimNormal, [
      "worktree",
      "add",
      "-b",
      "feat/normal-wt",
      victimNormalWtRaw,
    ]);
    const victimNormalWt = realpathSync.native(victimNormalWtRaw);

    // Victim B: --separate-git-dir repo WITH core.worktree = victimSepRepo + staged secret + linked worktree.
    const victimSepData = path.join(baseDir, "victim-sep-gitdir");
    const victimSepRepo = initRepo(
      baseDir,
      "victim-sep",
      { "sep.ts": "export const sep = 1;\n" },
      victimSepData,
    );
    runSetupGit(victimSepRepo, ["config", "core.worktree", victimSepRepo]);
    runSetupGit(victimSepRepo, ["checkout", "-b", "secret-sep-3461"]);
    writeFileSync(
      path.join(victimSepRepo, "sep.ts"),
      "export const s = 'VICTIM_SEP_COMMIT_3461';\n",
    );
    runSetupGit(victimSepRepo, ["add", "sep.ts"]);
    runSetupGit(victimSepRepo, ["commit", "-m", "secret sep"]);
    const sepOid = runSetupGit(victimSepRepo, [
      "rev-parse",
      "secret-sep-3461",
    ]).trim();
    runSetupGit(victimSepRepo, ["checkout", "main"]);
    writeFileSync(
      path.join(victimSepRepo, "sep.ts"),
      "export const s = 'VICTIM_SEP_STAGED_3461';\n",
    );
    runSetupGit(victimSepRepo, ["add", "sep.ts"]);
    const victimSepWtRaw = path.join(baseDir, "victim-sep-wt");
    runSetupGit(victimSepRepo, [
      "worktree",
      "add",
      "-b",
      "feat/sep-wt",
      victimSepWtRaw,
    ]);
    const victimSepWt = realpathSync.native(victimSepWtRaw);

    // Attack 2a: ws/.git/ dir with HEAD + commondir = victimNormal/.git
    const wsCommonNormal = path.join(baseDir, "ws-commondir-normal");
    mkdirSync(path.join(wsCommonNormal, ".git"), { recursive: true });
    writeFileSync(
      path.join(wsCommonNormal, ".git", "HEAD"),
      "ref: refs/heads/main\n",
    );
    writeFileSync(
      path.join(wsCommonNormal, ".git", "commondir"),
      `${path.join(victimNormal, ".git")}\n`,
    );
    await assertHostileWorkspaceBlocked({
      baseDir,
      wsDir: realpathSync.native(wsCommonNormal),
      victimRepo: victimNormal,
      victimWt: victimNormalWt,
      victimSecretBranch: "secret-normal-3461",
      victimSecretOid: normalOid,
      secretNeedles: [
        "VICTIM_NORMAL_STAGED_3461",
        "VICTIM_NORMAL_COMMIT_3461",
        normalOid,
      ],
      label: "commondir_normal",
    });

    // Attack 2b: ws/.git/ dir with HEAD + commondir = victimSepData (with core.worktree!)
    const wsCommonSep = path.join(baseDir, "ws-commondir-sep");
    mkdirSync(path.join(wsCommonSep, ".git"), { recursive: true });
    writeFileSync(
      path.join(wsCommonSep, ".git", "HEAD"),
      "ref: refs/heads/main\n",
    );
    writeFileSync(
      path.join(wsCommonSep, ".git", "commondir"),
      `${realpathSync.native(victimSepData)}\n`,
    );
    await assertHostileWorkspaceBlocked({
      baseDir,
      wsDir: realpathSync.native(wsCommonSep),
      victimRepo: victimSepRepo,
      victimWt: victimSepWt,
      victimSecretBranch: "secret-sep-3461",
      victimSecretOid: sepOid,
      secretNeedles: [
        "VICTIM_SEP_STAGED_3461",
        "VICTIM_SEP_COMMIT_3461",
        sepOid,
      ],
      label: "commondir_sep",
    });

    // Attack 2c: in-workspace gitfile -> ./local-gd with forged commondir & gitdir back-pointer
    const wsForgedLocal = path.join(baseDir, "ws-forged-local-commondir");
    const localGd = path.join(wsForgedLocal, "local-gd");
    mkdirSync(localGd, { recursive: true });
    const wsForgedReal = realpathSync.native(wsForgedLocal);
    writeFileSync(path.join(wsForgedReal, ".git"), "gitdir: ./local-gd\n");
    writeFileSync(path.join(localGd, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      path.join(localGd, "commondir"),
      `${path.join(victimNormal, ".git")}\n`,
    );
    writeFileSync(
      path.join(localGd, "gitdir"),
      `${path.join(wsForgedReal, ".git")}\n`,
    );
    await assertHostileWorkspaceBlocked({
      baseDir,
      wsDir: wsForgedReal,
      victimRepo: victimNormal,
      victimWt: victimNormalWt,
      victimSecretBranch: "secret-normal-3461",
      victimSecretOid: normalOid,
      secretNeedles: [
        "VICTIM_NORMAL_STAGED_3461",
        "VICTIM_NORMAL_COMMIT_3461",
        normalOid,
      ],
      label: "forged_local_commondir",
    });
  });

  it("Group 3 (Benign controls): preserves normal repo, linked worktree, --separate-git-dir (with decoy ancestor .git), and nested submodules", async () => {
    const baseDir = makeTempDir("linger-3461-benign-");
    const stateDir = path.join(baseDir, "wt-state");
    const uxState = path.join(baseDir, "ux-state");
    mkdirSync(uxState, { recursive: true });
    const { service } = await startHerdr(stateDir);
    const ux = new HerdrCoreUxV3Service({
      stateDir: uxState,
      homeDir: uxState,
    });

    // 3a. Normal repo + staged diff + worktree create/list/remove + ux checkLanded/checkpoint.
    const normalRepo = initRepo(baseDir, "normal-repo", {
      "src/index.ts": "export const x = 1;\n",
    });
    writeFileSync(
      path.join(normalRepo, "src/index.ts"),
      "export const x = 2;\n",
    );
    runSetupGit(normalRepo, ["add", "src/index.ts"]);
    const normalInsp = await inspectWorkspaceGit(
      makeWs(normalRepo, "ws_norm"),
      { staged: true },
    );
    expect(normalInsp).toMatchObject({ ok: true, data: { is_git: true } });
    if (normalInsp.ok) expect(normalInsp.data.diff).toContain("x = 2");
    expect((await ux.checkLanded(normalRepo, "main", "main")).landed).toBe(
      true,
    );
    const cp = await ux.createCheckpoint(normalRepo, "t1", "m1");
    expect(cp.captured_file_count).toBeGreaterThanOrEqual(1);

    // 3b. Legitimate linked worktree created via HerdrCoreWorktreeService.
    const wtRoot = path.join(baseDir, "managed-wts");
    const created = await service.createWorktree({
      repo_path: normalRepo,
      branch: "linger/benign-wt",
      worktree_root: wtRoot,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const wtDir = realpathSync.native(created.data.path);
    const wtList = await service.listWorktrees(wtDir);
    expect(wtList.ok).toBe(true);
    if (wtList.ok) expect(wtList.data.length).toBeGreaterThanOrEqual(2);
    expect(
      await service.inspectStatus(wtDir, { includePr: false }),
    ).toMatchObject({ ok: true, data: { is_git: true } });
    expect(
      (await ux.checkLanded(wtDir, "linger/benign-wt", "main")).landed,
    ).toBe(true);
    expect(
      await verifyConfinedGitTopLevel(path.join(wtDir, "src"), wtDir),
    ).toBe(wtDir);
    expect(
      await service.removeWorktree({ repo_path: normalRepo, path: wtDir }),
    ).toMatchObject({ ok: true });

    // 3c. Legitimate --separate-git-dir repo (under decoy parent with empty .git dir like /tmp/.git).
    const decoyParent = path.join(baseDir, "decoy-tmp");
    mkdirSync(path.join(decoyParent, ".git"), { recursive: true });
    const sepData = path.join(decoyParent, "sep-data");
    const sepRepo = initRepo(
      decoyParent,
      "sep-repo",
      { "main.ts": "export const sep = 1;\n" },
      sepData,
    );
    runSetupGit(sepRepo, ["config", "core.worktree", sepRepo]);
    writeFileSync(path.join(sepRepo, "main.ts"), "export const sep = 2;\n");
    const sepInsp = await inspectWorkspaceGit(makeWs(sepRepo, "ws_sep"), {});
    expect(sepInsp).toMatchObject({ ok: true, data: { is_git: true } });
    if (sepInsp.ok) expect(sepInsp.data.diff).toContain("sep = 2");
    const sepWt = await service.createWorktree({
      repo_path: sepRepo,
      branch: "linger/sep-wt",
      worktree_root: path.join(decoyParent, "sep-wts"),
    });
    expect(sepWt.ok).toBe(true);
    if (sepWt.ok) {
      expect(
        (await ux.checkLanded(sepWt.data.path, "linger/sep-wt", "main")).landed,
      ).toBe(true);
    }

    // 3d. Legitimate nested submodule (super -> mid -> leaf).
    const leafSrc = initRepo(baseDir, "leaf-src", {
      "leaf.ts": "export const leaf = 1;\n",
    });
    const midSrc = initRepo(baseDir, "mid-src", {
      "mid.ts": "export const mid = 1;\n",
    });
    runSetupGit(midSrc, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      pathToFileURL(leafSrc).href,
      "leaf",
    ]);
    runSetupGit(midSrc, ["commit", "-m", "add leaf submodule"]);

    const superRepo = initRepo(baseDir, "super-repo", {
      "root.ts": "export const root = 1;\n",
    });
    runSetupGit(superRepo, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      pathToFileURL(midSrc).href,
      "mid",
    ]);
    runSetupGit(superRepo, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "update",
      "--init",
      "--recursive",
    ]);
    runSetupGit(superRepo, ["commit", "-m", "add nested submodule"]);

    const midCheckout = realpathSync.native(path.join(superRepo, "mid"));
    const leafCheckout = realpathSync.native(
      path.join(superRepo, "mid", "leaf"),
    );
    writeFileSync(
      path.join(leafCheckout, "leaf.ts"),
      "export const leaf = 2;\n",
    );
    for (const subDir of [midCheckout, leafCheckout]) {
      expect(await probeDynamicGitConfigOverrides(subDir)).toMatchObject({
        ok: true,
      });
      expect(
        await inspectWorkspaceGit(
          makeWs(subDir, `ws_${path.basename(subDir)}`),
          {},
        ),
      ).toMatchObject({ ok: true, data: { is_git: true } });
      expect(
        await service.inspectStatus(subDir, { includePr: false }),
      ).toMatchObject({ ok: true, data: { is_git: true } });
      expect((await ux.checkLanded(subDir, "main", "main")).landed).toBe(true);
      const discovered = await discoverWorkspaceRoots({
        getConfiguredRoots: () => [{ path: subDir, source: "herdr" }],
      });
      expect(discovered[0]?.rootReal).toBe(subDir);
    }
  });
});
