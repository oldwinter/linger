import { execFileSync } from "node:child_process";
import {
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
import { HerdrCoreWorktreeService } from "../herdr-core/worktree-service.js";
import { silentLog } from "../test-support.js";
import { CompanionGateway } from "./gateway.js";
import {
  createGitHardeningSession,
  probeDynamicGitConfigOverrides,
  verifyConfinedGitTopLevel,
} from "./git-hardening.js";
import { validateRepoLocalCoreWorktree } from "./git-hardening-worktree.js";
import { PairingManager, ensureHostId } from "./pairing.js";
import {
  discoverWorkspaceRoots,
  inspectWorkspaceGit,
  readWorkspaceFile,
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

function initRepoWithFiles(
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
  runSetupGit(repoDir, ["commit", "-m", "feat: seed placeholder files"]);
  return realpathSync.native(repoDir);
}

function makeWorkspaceRoot(
  repoDir: string,
  id = "ws_core_worktree_3438",
): ResolvedWorkspaceRoot {
  const repoReal = realpathSync.native(repoDir);
  return {
    id,
    name: path.basename(repoReal),
    rootReal: repoReal,
    rootBasename: path.basename(repoReal),
    source: "configured",
  };
}

describe("Issue #3438 P1: core.worktree host read and resolveGitTopLevel root escape confinement", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeTempDir(prefix = "linger-core-wt-3438-"): string {
    const dir = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), prefix)),
    );
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  async function startHerdrBridge(stateDir: string) {
    const service = new HerdrCoreWorktreeService({
      stateDir,
      detectPr: async () => null,
    });
    const bridge = new HerdrCoreLocalBridge({ worktreeService: service });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    return { service, bridge, port };
  }

  async function startCompanionGateway(baseDir: string, repoDir: string) {
    const gwDir = path.join(baseDir, `companion-gw-${cleanups.length}`);
    mkdirSync(gwDir, { recursive: true });
    const hostId = ensureHostId(gwDir);

    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    const upstreamPort = await new Promise<number>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => {
        resolve((upstream.address() as AddressInfo).port);
      });
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          upstream.close(() => resolve());
          upstream.closeAllConnections();
        }),
    );

    const gatewayRef: { current?: CompanionGateway } = {};
    const pairing = new PairingManager({
      directory: gwDir,
      hostId,
      getHostName: () => "Test Host",
      getTlsFingerprint: () => "",
      getTenantId: () => "tenant_3438",
      mintDeviceSession: async () => ({
        sessionCookie: "session_3438",
        sessionMode: "dedicated",
        tenantId: "tenant_3438",
      }),
      onDeviceRevoked: (id) => gatewayRef.current?.revokeDeviceConnections(id),
      log: silentLog,
    });
    const gateway = new CompanionGateway({
      bindHost: "127.0.0.1",
      port: 0,
      tls: false,
      pairing,
      hostId,
      getHostName: () => "Test Host",
      desktopVersion: "0.17.0",
      hostname: "test-host.local",
      getAddresses: () => ({
        lan: ["127.0.0.1"],
        tailscale: [],
        allIps: ["127.0.0.1"],
      }),
      getTeamHubBaseUrl: () => `http://127.0.0.1:${upstreamPort}`,
      getDocumentRuntimeUrl: () => `http://127.0.0.1:${upstreamPort}`,
      getStatusSnapshot: () => ({
        computer_id: "comp_3438",
        daemon_connection: "online",
        runtime_state: "ready",
        active_operations: 0,
        prevent_sleep: false,
        local_server_phase: "ready",
        local_models_degraded: false,
        server_url_mode: "local",
      }),
      getWorkspaceRoots: () => [{ path: repoDir, name: "Target Repo" }],
      log: silentLog,
    });
    gatewayRef.current = gateway;
    const port = await gateway.start();
    cleanups.push(() => gateway.stop());

    const win = pairing.openPairingWindow();
    const pairRes = await fetch(`http://127.0.0.1:${port}/companion/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: win.pair_secret,
        device_name: "Test Phone",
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
    expect(workspaces.length).toBeGreaterThanOrEqual(1);
    const wsId = workspaces[0]!.id;

    return {
      async getGit(diffPath?: string): Promise<Response> {
        const qs = diffPath ? `?path=${encodeURIComponent(diffPath)}` : "";
        return fetch(
          `http://127.0.0.1:${port}/companion/v1/workspaces/${encodeURIComponent(wsId)}/git${qs}`,
          { headers: { authorization: `Bearer ${token}` } },
        );
      },
    };
  }

  async function assertAllSurfacesBlocked403(options: {
    readonly baseDir: string;
    readonly repoDir: string;
    readonly diffPath: string;
    readonly secretNeedles: readonly string[];
    readonly herdrPort: number;
    readonly herdrToken: string;
    readonly label: string;
  }): Promise<void> {
    const ws = makeWorkspaceRoot(options.repoDir, `ws_${options.label}`);
    const unsafe403 = { ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" };

    expect((await summarizeWorkspace(ws)).is_git, `${options.label} sum`).toBe(
      false,
    );
    expect(
      await inspectWorkspaceGit(ws, { diffPath: options.diffPath }),
      `${options.label} inspectWorkspaceGit`,
    ).toMatchObject(unsafe403);
    expect(
      await inspectWorkspaceGit(ws, {}),
      `${options.label} inspectWorkspaceGit(all)`,
    ).toMatchObject(unsafe403);

    const gw = await startCompanionGateway(options.baseDir, options.repoDir);
    const gwResp = await gw.getGit(options.diffPath);
    const gwBody = await gwResp.text();
    expect(gwResp.status, `${options.label} companion HTTP`).toBe(403);
    expect(gwBody).toContain("UNSAFE_GIT_CONFIG");
    for (const needle of options.secretNeedles) {
      expect(gwBody).not.toContain(needle);
    }

    const herdrResp = await fetch(
      `http://127.0.0.1:${options.herdrPort}/herdr-core/worktrees/status?path=${encodeURIComponent(options.repoDir)}&diff_path=${encodeURIComponent(options.diffPath)}&include_pr=false`,
      { headers: { authorization: `Bearer ${options.herdrToken}` } },
    );
    const herdrBody = await herdrResp.text();
    expect(herdrResp.status, `${options.label} herdr HTTP`).toBe(403);
    expect(herdrBody).toContain("UNSAFE_GIT_CONFIG");
    for (const needle of options.secretNeedles) {
      expect(herdrBody).not.toContain(needle);
    }
  }

  function makeBlockAll(
    baseDir: string,
    herdrPort: number,
    herdrToken: string,
  ) {
    return (
      repoDir: string,
      diffPath: string,
      secretNeedles: readonly string[],
      label: string,
    ) =>
      assertAllSurfacesBlocked403({
        baseDir,
        repoDir,
        diffPath,
        secretNeedles,
        herdrPort,
        herdrToken,
        label,
      });
  }

  const appendCfg = (p: string, text: string) =>
    writeFileSync(p, text, { flag: "a" });
  const setWorktree = (repoDir: string, target: string) =>
    runSetupGit(repoDir, ["config", "core.worktree", target]);
  const expectProbe = async (dir: string, ok: boolean, label?: string) =>
    expect(await probeDynamicGitConfigOverrides(dir), label).toMatchObject({
      ok,
    });

  const expectInspectOk = async (
    repoDir: string,
    id: string,
    diffNeedle: string,
    opts?: Parameters<typeof inspectWorkspaceGit>[1],
  ) => {
    const res = await inspectWorkspaceGit(
      makeWorkspaceRoot(repoDir, id),
      opts ?? {},
    );
    expect(res, id).toMatchObject({ ok: true, data: { is_git: true } });
    if (res.ok) expect(res.data.diff, id).toContain(diffNeedle);
    return res;
  };

  async function expectInspect403(
    repoDir: string,
    id: string,
    diffPath?: string,
  ): Promise<void> {
    expect(
      await inspectWorkspaceGit(
        makeWorkspaceRoot(repoDir, id),
        diffPath ? { diffPath } : {},
      ),
      id,
    ).toMatchObject({ ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" });
  }

  async function discoverSingleWorkspace(
    targetPath: string,
  ): Promise<ResolvedWorkspaceRoot> {
    const roots = await discoverWorkspaceRoots({
      getConfiguredRoots: () => [{ path: targetPath, source: "herdr" }],
    });
    expect(roots).toHaveLength(1);
    return roots[0]!;
  }
  const discoverSingleRoot = async (targetPath: string) =>
    (await discoverSingleWorkspace(targetPath)).rootReal;

  it("Group 1: blocks malicious absolute core.worktree (/etc, external dir, symlink, .git, and duplicate entries) with 403 UNSAFE_GIT_CONFIG and zero leak", async () => {
    const baseDir = makeTempDir("linger-3438-abs-");
    const { bridge, port } = await startHerdrBridge(
      path.join(baseDir, "wt-state"),
    );

    const blockAll = makeBlockAll(baseDir, port, bridge.token());

    // 1a. core.worktree = /etc
    const etcRepo = initRepoWithFiles(baseDir, "repo-etc", {
      passwd: "placeholder-passwd\n",
    });
    setWorktree(etcRepo, "/etc");
    await blockAll(
      etcRepo,
      "passwd",
      ["root:x:0:0", "/bin/bash", "/bin/sh", "nobody:"],
      "abs_etc",
    );

    // 1b. core.worktree = $TMPDIR/victim-outside
    const victimOutside = path.join(baseDir, "victim-outside");
    mkdirSync(victimOutside, { recursive: true });
    writeFileSync(
      path.join(victimOutside, "notes.txt"),
      "OUTSIDE_VICTIM_SECRET_3438\n",
      "utf8",
    );
    const outsideRepo = initRepoWithFiles(baseDir, "repo-outside", {
      "notes.txt": "placeholder-notes\n",
    });
    setWorktree(outsideRepo, victimOutside);
    await blockAll(
      outsideRepo,
      "notes.txt",
      ["OUTSIDE_VICTIM_SECRET_3438"],
      "abs_victim_outside",
    );

    // 1c. core.worktree pointing to a symlink inside repo that resolves outside
    const symRepo = initRepoWithFiles(baseDir, "repo-sym-wt", {
      "notes.txt": "placeholder-notes\n",
    });
    symlinkSync(victimOutside, path.join(symRepo, "link-out"));
    setWorktree(symRepo, "../link-out");
    await expectInspect403(symRepo, "ws_sym", "notes.txt");

    // 1d. core.worktree = . (resolves to .git internal metadata directory)
    const dotGitRepo = initRepoWithFiles(baseDir, "repo-dotgit-wt", {
      config: "placeholder\n",
    });
    setWorktree(dotGitRepo, ".");
    await expectInspect403(dotGitRepo, "ws_dotgit");

    // 1e. Duplicate core.worktree entries (first malicious /etc, second benign ..) fail closed
    const dupRepo = initRepoWithFiles(baseDir, "repo-dup-wt", {
      passwd: "placeholder\n",
    });
    appendCfg(
      path.join(dupRepo, ".git/config"),
      "\n[core]\n\tworktree = /etc\n\tworktree = ..\n",
    );
    await expectInspect403(dupRepo, "ws_dup", "passwd");

    // 1f. Empty, nonexistent, and regular-file core.worktree values fail closed
    for (const [slug, wtVal] of [
      ["empty", ""],
      ["nonexistent", path.join(baseDir, "does-not-exist-3438")],
      ["regular-file", path.join(victimOutside, "notes.txt")],
    ] as const) {
      const badRepo = initRepoWithFiles(baseDir, `repo-bad-${slug}`, {
        "notes.txt": "placeholder\n",
      });
      setWorktree(badRepo, wtVal);
      await expectInspect403(badRepo, `ws_${slug}`);
    }

    // 1g. Malicious bare/standalone gitdir with core.worktree pointing to /etc or victim-outside fails closed
    for (const [slug, target] of [
      ["bare-etc", "/etc"],
      ["bare-outside", victimOutside],
    ] as const) {
      const bareDir = path.join(baseDir, `${slug}.git`);
      mkdirSync(bareDir, { recursive: true });
      runSetupGit(bareDir, ["init", "--bare", "-b", "main"]);
      appendCfg(
        path.join(bareDir, "config"),
        `\n[core]\n\tworktree = ${target}\n`,
      );
      await expectProbe(bareDir, false, slug);
    }
  });

  it("Group 2: blocks relative core.worktree (../../.ssh), extensions.worktreeConfig (.git/config.worktree), and include.path setting core.worktree", async () => {
    const baseDir = makeTempDir("linger-3438-variants-");
    const { bridge, port } = await startHerdrBridge(
      path.join(baseDir, "wt-state"),
    );

    const syntheticSshDir = path.join(baseDir, ".ssh");
    mkdirSync(syntheticSshDir, { recursive: true });
    writeFileSync(
      path.join(syntheticSshDir, "config"),
      "Host prod-bastion\n  User deploy\n  IdentityFile ~/.ssh/prod_ed25519\n",
      "utf8",
    );

    const blockAll = makeBlockAll(baseDir, port, bridge.token());

    // 2a. Relative core.worktree = ../../.ssh in .git/config
    const relSshRepo = initRepoWithFiles(baseDir, "repo-rel-ssh", {
      config: "placeholder-ssh-config\n",
    });
    setWorktree(relSshRepo, "../../.ssh");
    await blockAll(
      relSshRepo,
      "config",
      ["prod-bastion", "prod_ed25519"],
      "rel_ssh",
    );

    // 2b. extensions.worktreeConfig = true + .git/config.worktree setting core.worktree = ../../.ssh
    const wtCfgRepo = initRepoWithFiles(baseDir, "repo-wtcfg-ssh", {
      config: "placeholder-ssh-config\n",
    });
    runSetupGit(wtCfgRepo, ["config", "extensions.worktreeConfig", "true"]);
    writeFileSync(
      path.join(wtCfgRepo, ".git/config.worktree"),
      "[core]\n\tworktree = ../../.ssh\n",
    );
    await blockAll(
      wtCfgRepo,
      "config",
      ["prod-bastion", "prod_ed25519"],
      "worktree_config_ssh",
    );

    // 2c. In-repo include.path setting core.worktree = ../../.ssh (and /etc)
    const incSshRepo = initRepoWithFiles(baseDir, "repo-inc-ssh", {
      config: "placeholder-ssh-config\n",
      "evil.gitconfig": "[core]\n\tworktree = ../../.ssh\n",
    });
    appendCfg(
      path.join(incSshRepo, ".git/config"),
      "\n[include]\n\tpath = ../evil.gitconfig\n",
    );
    await blockAll(
      incSshRepo,
      "config",
      ["prod-bastion", "prod_ed25519"],
      "include_path_ssh",
    );

    const incEtcRepo = initRepoWithFiles(baseDir, "repo-inc-etc", {
      passwd: "placeholder-passwd\n",
      "nested/evil.gitconfig": "[core]\n\tworktree = /etc\n",
    });
    appendCfg(
      path.join(incEtcRepo, ".git/config"),
      "\n[include]\n\tpath = ../nested/evil.gitconfig\n",
    );
    await blockAll(incEtcRepo, "passwd", ["root:x:0:0"], "include_path_etc");

    // 2d. Linked worktree with extensions.worktreeConfig = true and worktree-scoped core.worktree = /etc
    const linkedMain = initRepoWithFiles(baseDir, "repo-linked-main", {
      passwd: "placeholder-passwd\n",
    });
    const linkedBadWtRaw = path.join(baseDir, "repo-linked-bad-wt");
    runSetupGit(linkedMain, [
      "worktree",
      "add",
      "-b",
      "feat/wt-bad",
      linkedBadWtRaw,
    ]);
    const linkedBadWt = realpathSync.native(linkedBadWtRaw);
    runSetupGit(linkedMain, ["config", "extensions.worktreeConfig", "true"]);
    const linkedWtGitDir = runSetupGit(linkedBadWt, [
      "rev-parse",
      "--absolute-git-dir",
    ]).trim();
    writeFileSync(
      path.join(linkedWtGitDir, "config.worktree"),
      "[core]\n\tworktree = /etc\n",
    );
    await blockAll(
      linkedBadWt,
      "passwd",
      ["root:x:0:0", "/bin/bash", "/bin/sh"],
      "linked_worktree_config_etc",
    );
  });

  it("Group 3: prevents discoverWorkspaceRoots root escalation to parent-folder or external directories and blocks sibling/parent file reads", async () => {
    const baseDir = makeTempDir("linger-3438-root-esc-");
    const parentFolder = path.join(baseDir, "parent-folder");
    const siblingPrivate = path.join(parentFolder, "sibling-private");
    const victimOutside = path.join(baseDir, "victim-outside");
    mkdirSync(siblingPrivate, { recursive: true });
    mkdirSync(victimOutside, { recursive: true });

    writeFileSync(
      path.join(siblingPrivate, "api-notes.txt"),
      "SIBLING_PRIVATE_API_TOKEN_3438\n",
      "utf8",
    );
    writeFileSync(
      path.join(parentFolder, "secret-doc.txt"),
      "PARENT_SECRET_DOC_3438\n",
      "utf8",
    );
    writeFileSync(
      path.join(victimOutside, "secret-doc.txt"),
      "EXTERNAL_VICTIM_SECRET_3438\n",
      "utf8",
    );

    // 3a. child repo sets core.worktree = parent-folder
    const childRepo = initRepoWithFiles(parentFolder, "untrusted-child", {
      "README.md": "# untrusted child\n",
    });
    runSetupGit(childRepo, ["config", "core.worktree", parentFolder]);
    const childWs = await discoverSingleWorkspace(childRepo);
    expect(childWs.rootReal).toBe(childRepo);
    expect(childWs.rootReal).not.toBe(realpathSync.native(parentFolder));
    for (const target of [
      "sibling-private/api-notes.txt",
      "secret-doc.txt",
      "../sibling-private/api-notes.txt",
      "../secret-doc.txt",
    ]) {
      expect((await readWorkspaceFile(childWs, target)).ok, target).toBe(false);
    }

    // 3b. child repo sets relative core.worktree = ../.. (parent-folder) and external victim-outside
    const relParentChild = initRepoWithFiles(parentFolder, "untrusted-rel", {
      "README.md": "# untrusted rel\n",
    });
    runSetupGit(relParentChild, ["config", "core.worktree", "../.."]);
    const relParentWs = await discoverSingleWorkspace(relParentChild);
    expect(relParentWs.rootReal).toBe(relParentChild);
    expect(
      (await readWorkspaceFile(relParentWs, "sibling-private/api-notes.txt"))
        .ok,
    ).toBe(false);

    const extChildRepo = initRepoWithFiles(parentFolder, "untrusted-ext", {
      "README.md": "# untrusted ext\n",
    });
    runSetupGit(extChildRepo, ["config", "core.worktree", victimOutside]);
    const extWs = await discoverSingleWorkspace(extChildRepo);
    expect(extWs.rootReal).toBe(extChildRepo);
    expect(extWs.rootReal).not.toBe(realpathSync.native(victimOutside));
    expect((await readWorkspaceFile(extWs, "secret-doc.txt")).ok).toBe(false);

    // 3c. Defense-in-depth Layer 2: verifyConfinedGitTopLevel rejects spoofed parent/external/outer-repo/symlink/hardlink targets directly
    for (const target of [
      realpathSync.native(parentFolder),
      realpathSync.native(victimOutside),
      "/etc",
    ]) {
      expect(
        await verifyConfinedGitTopLevel(childRepo, target),
      ).toBeUndefined();
    }

    // Even when parent-folder is itself an outer Git repository, untrusted-child must never escalate to parent-folder.
    const outerParent = initRepoWithFiles(baseDir, "outer-repo-parent", {
      "secret-doc.txt": "OUTER_REPO_SECRET_3438\n",
    });
    const innerChild = initRepoWithFiles(outerParent, "inner-child", {
      "index.ts": "export const ok = true;\n",
    });
    runSetupGit(innerChild, ["config", "core.worktree", outerParent]);
    expect(
      await verifyConfinedGitTopLevel(innerChild, outerParent),
    ).toBeUndefined();
    const innerWs = await discoverSingleWorkspace(innerChild);
    expect(innerWs.rootReal).toBe(innerChild);
    expect((await readWorkspaceFile(innerWs, "secret-doc.txt")).ok).toBe(false);

    // Symlinked and hardlinked .git pointers must be rejected by verifyConfinedGitTopLevel.
    const fakeGitDir = path.join(baseDir, "fake-gitdir");
    mkdirSync(fakeGitDir, { recursive: true });
    const symDotGitRepo = path.join(baseDir, "sym-dotgit");
    mkdirSync(symDotGitRepo, { recursive: true });
    symlinkSync(fakeGitDir, path.join(symDotGitRepo, ".git"));
    expect(
      await verifyConfinedGitTopLevel(
        realpathSync.native(symDotGitRepo),
        realpathSync.native(symDotGitRepo),
      ),
    ).toBeUndefined();

    const hlRepo = path.join(baseDir, "hardlink-dotgit");
    mkdirSync(hlRepo, { recursive: true });
    const hlDotGit = path.join(hlRepo, ".git");
    writeFileSync(hlDotGit, `gitdir: ${fakeGitDir}\n`, "utf8");
    linkSync(hlDotGit, path.join(baseDir, "hardlink-dotgit-alias"));
    expect(
      await verifyConfinedGitTopLevel(
        realpathSync.native(hlRepo),
        realpathSync.native(hlRepo),
      ),
    ).toBeUndefined();
  });

  it("Group 4: preserves benign repos, real git submodules (root + nested), linked worktrees, and explicit self-root core.worktree", async () => {
    const baseDir = makeTempDir("linger-3438-benign-");
    const { bridge, port } = await startHerdrBridge(
      path.join(baseDir, "wt-state"),
    );

    // 4a. Normal repository without core.worktree keeps single-probe fast path
    const normalRepo = initRepoWithFiles(baseDir, "normal-repo", {
      "src/app.ts": "export const version = 1;\n",
    });
    writeFileSync(
      path.join(normalRepo, "src/app.ts"),
      "export const version = 2;\n",
    );
    const probeSession = createGitHardeningSession();
    await expectInspectOk(normalRepo, "ws_normal", "version = 2", {
      probeSession,
    });
    expect(probeSession.probeSpawns).toBe(1);
    expect(await discoverSingleRoot(path.join(normalRepo, "src"))).toBe(
      normalRepo,
    );

    // 4b. Real git submodule checkout (.git/modules/sub/config sets core.worktree = ../../../sub)
    const subSource = initRepoWithFiles(baseDir, "sub-source", {
      "lib.ts": "export const subVal = 1;\n",
      "nested/deep.ts": "export const deep = true;\n",
    });
    const superRepo = initRepoWithFiles(baseDir, "super-repo", {
      "README.md": "# super\n",
    });
    runSetupGit(superRepo, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      pathToFileURL(subSource).href,
      "sub",
    ]);
    runSetupGit(superRepo, ["commit", "-m", "chore: add submodule"]);

    const subCheckout = realpathSync.native(path.join(superRepo, "sub"));
    const subNested = realpathSync.native(path.join(subCheckout, "nested"));
    writeFileSync(
      path.join(subCheckout, "lib.ts"),
      "export const subVal = 2;\n",
    );
    await expectProbe(subCheckout, true);
    await expectProbe(subNested, true);
    await expectInspectOk(subCheckout, "ws_sub", "subVal = 2");
    expect(await discoverSingleRoot(subNested)).toBe(subCheckout);

    const subHerdrResp = await fetch(
      `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(subCheckout)}&include_pr=false`,
      { headers: { authorization: `Bearer ${bridge.token()}` } },
    );
    expect(subHerdrResp.status).toBe(200);
    expect(await subHerdrResp.json()).toMatchObject({ is_git: true });

    // 4c. Real linked worktree (git worktree add)
    const linkedWtRaw = path.join(baseDir, "linked-wt");
    runSetupGit(normalRepo, [
      "worktree",
      "add",
      "-b",
      "feat/wt-3438",
      linkedWtRaw,
    ]);
    const linkedWt = realpathSync.native(linkedWtRaw);
    writeFileSync(
      path.join(linkedWt, "src/app.ts"),
      "export const version = 3;\n",
    );
    const linkedInspect = await expectInspectOk(
      linkedWt,
      "ws_linked",
      "version = 3",
    );
    expect(linkedInspect).toMatchObject({ data: { branch: "feat/wt-3438" } });
    expect(await discoverSingleRoot(path.join(linkedWt, "src"))).toBe(linkedWt);

    // 4d. Benign explicit core.worktree pointing to repo's own root (absolute and relative ..)
    const selfAbsRepo = initRepoWithFiles(baseDir, "self-abs-wt", {
      "src/index.ts": "export const self = 1;\n",
    });
    setWorktree(selfAbsRepo, selfAbsRepo);
    writeFileSync(
      path.join(selfAbsRepo, "src/index.ts"),
      "export const self = 2;\n",
    );
    await expectInspectOk(selfAbsRepo, "ws_self_abs", "self = 2");
    expect(await discoverSingleRoot(path.join(selfAbsRepo, "src"))).toBe(
      selfAbsRepo,
    );

    const selfRelRepo = initRepoWithFiles(baseDir, "self-rel-wt", {
      "README.md": "v1\n",
    });
    setWorktree(selfRelRepo, "..");
    writeFileSync(path.join(selfRelRepo, "README.md"), "v2\n");
    await expectInspectOk(selfRelRepo, "ws_self_rel", "+v2");
  });

  it("Group 5: allows benign --separate-git-dir core.worktree and blocks malicious --separate-git-dir, config.worktree, external include.path, and symlink/hardlink origins", async () => {
    const baseDir = makeTempDir("linger-3438-sep-gitdir-");
    const { service, bridge, port } = await startHerdrBridge(
      path.join(baseDir, "wt-state"),
    );
    const initSep = (
      sub: string,
      files: Readonly<Record<string, string>>,
      repoName = "repo",
      dataName = "gitdata",
    ) => {
      const dir = sub ? path.join(baseDir, sub) : baseDir;
      const dataRaw = path.join(dir, dataName);
      return {
        repoDir: initRepoWithFiles(dir, repoName, files, dataRaw),
        gitDataDir: realpathSync.native(dataRaw),
      };
    };
    const blockAll = makeBlockAll(baseDir, port, bridge.token());

    // 5a. Benign --separate-git-dir + core.worktree = <abs-repo>, linked wt, relative gitdir/origin
    const { repoDir: sepRepo, gitDataDir: sepData } = initSep("benign", {
      "src/app.ts": "export const sep = 1;\n",
    });
    setWorktree(sepRepo, sepRepo);
    writeFileSync(path.join(sepRepo, "src/app.ts"), "export const sep = 2;\n");

    await expectInspectOk(sepRepo, "ws_sep_ok", "sep = 2");
    expect(await discoverSingleRoot(path.join(sepRepo, "src"))).toBe(sepRepo);

    const sepWt = await service.createWorktree({
      repo_path: sepRepo,
      branch: "feat/sep-ok-wt",
      worktree_root: path.join(baseDir, "benign/worktrees"),
    });
    expect(sepWt.ok).toBe(true);
    if (!sepWt.ok) return;
    for (const d of [sepRepo, sepWt.data.path]) {
      expect(
        await service.inspectStatus(d, { includePr: false }),
      ).toMatchObject({ ok: true, data: { is_git: true } });
    }
    for (const d of [
      sepRepo,
      path.join(sepRepo, "src"),
      sepData,
      sepWt.data.path,
    ]) {
      await expectProbe(d, true, d);
    }

    // With extensions.worktreeConfig=true, local core.worktree redirects linked worktrees -> 403 on wt.
    runSetupGit(sepRepo, ["config", "extensions.worktreeConfig", "true"]);
    await expectProbe(sepRepo, true);
    await expectInspect403(sepWt.data.path, "ws_sep_wt_ext_redirect");
    runSetupGit(sepRepo, ["config", "--unset", "extensions.worktreeConfig"]);

    // Relative gitdir + relative core.worktree + relative file:config origin
    writeFileSync(path.join(sepRepo, ".git"), "gitdir: ../gitdata\n");
    setWorktree(sepRepo, "../repo");
    await expectProbe(sepRepo, true);
    for (const relOrigin of ["file:config", "file:../gitdata/config"]) {
      const res = await validateRepoLocalCoreWorktree({
        cwd: sepRepo,
        platform: process.platform,
        env: process.env,
        timeout: 3_000,
        execConfigProbe: async () => ({
          stdout: Buffer.from(
            `local\0${relOrigin}\0core.worktree\n${sepRepo}\0`,
          ),
          stderr: Buffer.alloc(0),
        }),
        decodeProbeEntries: (raw) => ({
          ok: true,
          entries: Buffer.from(raw)
            .toString("utf8")
            .split("\0")
            .filter(Boolean),
        }),
        resolveOriginFile: async () => undefined,
        formatExecDetail: (_e, fallback) => fallback,
      });
      expect(res, relOrigin).toEqual({ ok: true });
    }

    // 5b. Malicious --separate-git-dir core.worktree = /etc or ../victim-outside -> 403
    const victimOut = path.join(baseDir, "victim-outside");
    mkdirSync(victimOut, { recursive: true });
    writeFileSync(
      path.join(victimOut, "notes.txt"),
      "SEP_OUTSIDE_SECRET_3438\n",
    );

    const malEtc = initSep("mal-etc", { passwd: "placeholder\n" });
    setWorktree(malEtc.repoDir, "/etc");
    await blockAll(
      malEtc.repoDir,
      "passwd",
      ["root:x:0:0", "/bin/bash", "/bin/sh"],
      "sep_etc",
    );

    const malOut = initSep(
      "",
      { "notes.txt": "placeholder\n" },
      "sep-mal-out",
      "sep-mal-data",
    );
    setWorktree(malOut.repoDir, "../victim-outside");
    await blockAll(
      malOut.repoDir,
      "notes.txt",
      ["SEP_OUTSIDE_SECRET_3438"],
      "sep_victim_outside",
    );

    // 5c. Malicious --separate-git-dir config.worktree = /etc -> 403
    const malWtCfg = initSep("mal-wtcfg", { passwd: "placeholder\n" });
    runSetupGit(malWtCfg.repoDir, [
      "config",
      "extensions.worktreeConfig",
      "true",
    ]);
    writeFileSync(
      path.join(malWtCfg.gitDataDir, "config.worktree"),
      "[core]\n\tworktree = /etc\n",
    );
    await blockAll(
      malWtCfg.repoDir,
      "passwd",
      ["root:x:0:0", "/bin/bash", "/bin/sh"],
      "sep_wtcfg_etc",
    );

    // 5d. External include.path (abs & rel), symlink dir escape, symlink/hardlink config -> 403
    const extDir = path.join(baseDir, "ext-cfg");
    mkdirSync(extDir, { recursive: true });
    const extInc = initSep("ext-inc", { "README.md": "# ext\n" });
    const extCfg = path.join(extDir, "outside.gitconfig");
    writeFileSync(extCfg, `[core]\n\tworktree = ${extInc.repoDir}\n`);
    appendCfg(
      path.join(extInc.gitDataDir, "config"),
      `\n[include]\n\tpath = ${extCfg}\n`,
    );
    await expectInspect403(extInc.repoDir, "ws_ext_inc");

    const relExtRepo = initRepoWithFiles(baseDir, "ord-rel-ext", {
      "README.md": "# rel\n",
    });
    writeFileSync(
      path.join(baseDir, "rel-out.gitconfig"),
      `[core]\n\tworktree = ${relExtRepo}\n`,
    );
    appendCfg(
      path.join(relExtRepo, ".git/config"),
      "\n[include]\n\tpath = ../../rel-out.gitconfig\n",
    );
    await expectInspect403(relExtRepo, "ws_ord_rel_ext");

    const symDirInc = initSep("sym-dir", { "README.md": "# symdir\n" });
    writeFileSync(
      path.join(extDir, "symdir.gitconfig"),
      `[core]\n\tworktree = ${symDirInc.repoDir}\n`,
    );
    symlinkSync(extDir, path.join(symDirInc.gitDataDir, "escape-dir"));
    appendCfg(
      path.join(symDirInc.gitDataDir, "config"),
      "\n[include]\n\tpath = escape-dir/symdir.gitconfig\n",
    );
    await expectInspect403(symDirInc.repoDir, "ws_symdir");

    const symCfg = initSep("sym-cfg", { "README.md": "# symcfg\n" });
    const realCfg = path.join(symCfg.gitDataDir, "config.real");
    writeFileSync(realCfg, `[core]\n\tworktree = ${symCfg.repoDir}\n`);
    rmSync(path.join(symCfg.gitDataDir, "config"), { force: true });
    symlinkSync(realCfg, path.join(symCfg.gitDataDir, "config"));
    await expectInspect403(symCfg.repoDir, "ws_symcfg");

    const hlCfg = initSep("hl-cfg", { "README.md": "# hlcfg\n" });
    setWorktree(hlCfg.repoDir, hlCfg.repoDir);
    linkSync(
      path.join(hlCfg.gitDataDir, "config"),
      path.join(baseDir, "hl-cfg-alias"),
    );
    await expectInspect403(hlCfg.repoDir, "ws_hlcfg");

    // 5e. R3: ancestor empty `.git` (e.g. `/tmp/.git`) and real outer repo precedence
    const decoyParent = path.join(baseDir, "decoy-parent");
    mkdirSync(path.join(decoyParent, ".git"), { recursive: true });
    const decoySep = initSep("decoy-parent/sub", {
      "a.ts": "export const x = 1;\n",
    });
    setWorktree(decoySep.repoDir, decoySep.repoDir);
    const decoyWt = await service.createWorktree({
      repo_path: decoySep.repoDir,
      branch: "feat/decoy-ancestor-wt",
      worktree_root: path.join(decoyParent, "worktrees"),
    });
    expect(decoyWt.ok).toBe(true);
    await expectProbe(decoySep.gitDataDir, true, "decoy_ancestor_gitdata");
    mkdirSync(path.join(decoySep.gitDataDir, ".git"), { recursive: true });
    await expectProbe(decoySep.gitDataDir, true, "decoy_empty_dotgit_self");

    const outerGit = initRepoWithFiles(baseDir, "outer-git", {
      "outer.txt": "OUTER_SECRET_3438\n",
    });
    const innerOk = initSep("outer-git/inner-ok", { "a.ts": "1\n" });
    setWorktree(innerOk.repoDir, innerOk.repoDir);
    const innerOkWt = await service.createWorktree({
      repo_path: innerOk.repoDir,
      branch: "feat/inner-ok-wt",
      worktree_root: path.join(baseDir, "inner-ok-wts"),
    });
    expect(innerOkWt.ok).toBe(true);
    await expectProbe(innerOk.gitDataDir, true, "outer_repo_inner_sep_ok");

    const innerEvil = initSep("outer-git/inner-evil", { "outer.txt": "x\n" });
    setWorktree(innerEvil.repoDir, outerGit);
    await expectProbe(innerEvil.gitDataDir, false, "outer_repo_evil_gitdata");
    await expectProbe(
      path.join(innerEvil.gitDataDir, "objects"),
      false,
      "outer_repo_evil_gitdata_sub",
    );
    expect(
      await verifyConfinedGitTopLevel(innerEvil.gitDataDir, outerGit),
    ).toBeUndefined();

    const symStandalone = initSep("sym-standalone", { "a.ts": "1\n" });
    setWorktree(symStandalone.repoDir, symStandalone.repoDir);
    symlinkSync(
      innerOk.gitDataDir,
      path.join(symStandalone.gitDataDir, ".git"),
    );
    await expectProbe(symStandalone.gitDataDir, false, "sym_dotgit_standalone");
  });
});
