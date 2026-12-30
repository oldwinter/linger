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
): string {
  const repoDir = path.join(baseDir, name);
  mkdirSync(repoDir, { recursive: true });
  runSetupGit(repoDir, ["init", "-b", "main"]);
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

    const summary = await summarizeWorkspace(ws);
    expect(summary.is_git, `${options.label} summarizeWorkspace`).toBe(false);

    const direct = await inspectWorkspaceGit(ws, {
      diffPath: options.diffPath,
    });
    expect(direct, `${options.label} inspectWorkspaceGit`).toMatchObject({
      ok: false,
      status: 403,
      code: "UNSAFE_GIT_CONFIG",
    });

    const directAll = await inspectWorkspaceGit(ws, {});
    expect(
      directAll,
      `${options.label} inspectWorkspaceGit(all)`,
    ).toMatchObject({
      ok: false,
      status: 403,
      code: "UNSAFE_GIT_CONFIG",
    });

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

  it("Group 1: blocks malicious absolute core.worktree (/etc, external dir, symlink, .git, and duplicate entries) with 403 UNSAFE_GIT_CONFIG and zero leak", async () => {
    const baseDir = makeTempDir("linger-3438-abs-");
    const { bridge, port } = await startHerdrBridge(
      path.join(baseDir, "wt-state"),
    );

    // 1a. core.worktree = /etc
    const etcRepo = initRepoWithFiles(baseDir, "repo-etc", {
      passwd: "placeholder-passwd\n",
    });
    runSetupGit(etcRepo, ["config", "core.worktree", "/etc"]);
    await assertAllSurfacesBlocked403({
      baseDir,
      repoDir: etcRepo,
      diffPath: "passwd",
      secretNeedles: ["root:x:0:0", "/bin/bash", "/bin/sh", "nobody:"],
      herdrPort: port,
      herdrToken: bridge.token(),
      label: "abs_etc",
    });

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
    runSetupGit(outsideRepo, ["config", "core.worktree", victimOutside]);
    await assertAllSurfacesBlocked403({
      baseDir,
      repoDir: outsideRepo,
      diffPath: "notes.txt",
      secretNeedles: ["OUTSIDE_VICTIM_SECRET_3438"],
      herdrPort: port,
      herdrToken: bridge.token(),
      label: "abs_victim_outside",
    });

    // 1c. core.worktree pointing to a symlink inside repo that resolves outside
    const symRepo = initRepoWithFiles(baseDir, "repo-sym-wt", {
      "notes.txt": "placeholder-notes\n",
    });
    symlinkSync(victimOutside, path.join(symRepo, "link-out"));
    runSetupGit(symRepo, ["config", "core.worktree", "../link-out"]);
    expect(
      await inspectWorkspaceGit(makeWorkspaceRoot(symRepo, "ws_sym"), {
        diffPath: "notes.txt",
      }),
    ).toMatchObject({ ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" });

    // 1d. core.worktree = . (resolves to .git internal metadata directory)
    const dotGitRepo = initRepoWithFiles(baseDir, "repo-dotgit-wt", {
      config: "placeholder\n",
    });
    runSetupGit(dotGitRepo, ["config", "core.worktree", "."]);
    expect(
      await inspectWorkspaceGit(makeWorkspaceRoot(dotGitRepo, "ws_dotgit"), {}),
    ).toMatchObject({ ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" });

    // 1e. Duplicate core.worktree entries (first malicious /etc, second benign ..) fail closed
    const dupRepo = initRepoWithFiles(baseDir, "repo-dup-wt", {
      passwd: "placeholder\n",
    });
    writeFileSync(
      path.join(dupRepo, ".git", "config"),
      "\n[core]\n\tworktree = /etc\n\tworktree = ..\n",
      { flag: "a" },
    );
    expect(
      await inspectWorkspaceGit(makeWorkspaceRoot(dupRepo, "ws_dup"), {
        diffPath: "passwd",
      }),
    ).toMatchObject({ ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" });

    // 1f. Empty, nonexistent, and regular-file core.worktree values fail closed
    for (const [slug, wtVal] of [
      ["empty", ""],
      ["nonexistent", path.join(baseDir, "does-not-exist-3438")],
      ["regular-file", path.join(victimOutside, "notes.txt")],
    ] as const) {
      const badRepo = initRepoWithFiles(baseDir, `repo-bad-${slug}`, {
        "notes.txt": "placeholder\n",
      });
      runSetupGit(badRepo, ["config", "core.worktree", wtVal]);
      expect(
        await inspectWorkspaceGit(makeWorkspaceRoot(badRepo, `ws_${slug}`), {}),
        `bad core.worktree (${slug})`,
      ).toMatchObject({ ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" });
    }

    // 1g. Malicious bare/standalone gitdir with core.worktree pointing to /etc or victim-outside fails closed
    for (const [slug, target] of [
      ["bare-etc", "/etc"],
      ["bare-outside", victimOutside],
    ] as const) {
      const bareDir = path.join(baseDir, `${slug}.git`);
      mkdirSync(bareDir, { recursive: true });
      runSetupGit(bareDir, ["init", "--bare", "-b", "main"]);
      writeFileSync(
        path.join(bareDir, "config"),
        `\n[core]\n\tworktree = ${target}\n`,
        { flag: "a" },
      );
      expect(
        await probeDynamicGitConfigOverrides(bareDir),
        `bare gitdir core.worktree (${slug})`,
      ).toMatchObject({ ok: false });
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

    // 2a. Relative core.worktree = ../../.ssh in .git/config
    const relSshRepo = initRepoWithFiles(baseDir, "repo-rel-ssh", {
      config: "placeholder-ssh-config\n",
    });
    runSetupGit(relSshRepo, ["config", "core.worktree", "../../.ssh"]);
    await assertAllSurfacesBlocked403({
      baseDir,
      repoDir: relSshRepo,
      diffPath: "config",
      secretNeedles: ["prod-bastion", "prod_ed25519"],
      herdrPort: port,
      herdrToken: bridge.token(),
      label: "rel_ssh",
    });

    // 2b. extensions.worktreeConfig = true + .git/config.worktree setting core.worktree = ../../.ssh
    const wtCfgRepo = initRepoWithFiles(baseDir, "repo-wtcfg-ssh", {
      config: "placeholder-ssh-config\n",
    });
    runSetupGit(wtCfgRepo, ["config", "extensions.worktreeConfig", "true"]);
    writeFileSync(
      path.join(wtCfgRepo, ".git", "config.worktree"),
      "[core]\n\tworktree = ../../.ssh\n",
      "utf8",
    );
    await assertAllSurfacesBlocked403({
      baseDir,
      repoDir: wtCfgRepo,
      diffPath: "config",
      secretNeedles: ["prod-bastion", "prod_ed25519"],
      herdrPort: port,
      herdrToken: bridge.token(),
      label: "worktree_config_ssh",
    });

    // 2c. In-repo include.path setting core.worktree = ../../.ssh (and /etc)
    const incSshRepo = initRepoWithFiles(baseDir, "repo-inc-ssh", {
      config: "placeholder-ssh-config\n",
      "evil.gitconfig": "[core]\n\tworktree = ../../.ssh\n",
    });
    writeFileSync(
      path.join(incSshRepo, ".git", "config"),
      "\n[include]\n\tpath = ../evil.gitconfig\n",
      { flag: "a" },
    );
    await assertAllSurfacesBlocked403({
      baseDir,
      repoDir: incSshRepo,
      diffPath: "config",
      secretNeedles: ["prod-bastion", "prod_ed25519"],
      herdrPort: port,
      herdrToken: bridge.token(),
      label: "include_path_ssh",
    });

    const incEtcRepo = initRepoWithFiles(baseDir, "repo-inc-etc", {
      passwd: "placeholder-passwd\n",
      "nested/evil.gitconfig": "[core]\n\tworktree = /etc\n",
    });
    writeFileSync(
      path.join(incEtcRepo, ".git", "config"),
      "\n[include]\n\tpath = ../nested/evil.gitconfig\n",
      { flag: "a" },
    );
    await assertAllSurfacesBlocked403({
      baseDir,
      repoDir: incEtcRepo,
      diffPath: "passwd",
      secretNeedles: ["root:x:0:0"],
      herdrPort: port,
      herdrToken: bridge.token(),
      label: "include_path_etc",
    });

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
      "utf8",
    );
    await assertAllSurfacesBlocked403({
      baseDir,
      repoDir: linkedBadWt,
      diffPath: "passwd",
      secretNeedles: ["root:x:0:0", "/bin/bash", "/bin/sh"],
      herdrPort: port,
      herdrToken: bridge.token(),
      label: "linked_worktree_config_etc",
    });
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

    const discoveredParent = await discoverWorkspaceRoots({
      getConfiguredRoots: () => [{ path: childRepo, source: "herdr" }],
    });
    expect(discoveredParent).toHaveLength(1);
    const childWs = discoveredParent[0]!;
    expect(childWs.rootReal).toBe(childRepo);
    expect(childWs.rootReal).not.toBe(realpathSync.native(parentFolder));

    for (const target of [
      "sibling-private/api-notes.txt",
      "secret-doc.txt",
      "../sibling-private/api-notes.txt",
      "../secret-doc.txt",
    ]) {
      const readRes = await readWorkspaceFile(childWs, target);
      expect(readRes.ok, `readWorkspaceFile(${target}) must fail`).toBe(false);
    }

    // 3b. child repo sets relative core.worktree = ../.. (parent-folder) and external victim-outside
    const relParentChild = initRepoWithFiles(parentFolder, "untrusted-rel", {
      "README.md": "# untrusted rel\n",
    });
    runSetupGit(relParentChild, ["config", "core.worktree", "../.."]);
    const discoveredRelParent = await discoverWorkspaceRoots({
      getConfiguredRoots: () => [{ path: relParentChild, source: "herdr" }],
    });
    expect(discoveredRelParent).toHaveLength(1);
    expect(discoveredRelParent[0]!.rootReal).toBe(relParentChild);
    expect(
      (
        await readWorkspaceFile(
          discoveredRelParent[0]!,
          "sibling-private/api-notes.txt",
        )
      ).ok,
    ).toBe(false);

    const extChildRepo = initRepoWithFiles(parentFolder, "untrusted-ext", {
      "README.md": "# untrusted ext\n",
    });
    runSetupGit(extChildRepo, ["config", "core.worktree", victimOutside]);

    const discoveredExt = await discoverWorkspaceRoots({
      getConfiguredRoots: () => [{ path: extChildRepo, source: "herdr" }],
    });
    expect(discoveredExt).toHaveLength(1);
    const extWs = discoveredExt[0]!;
    expect(extWs.rootReal).toBe(extChildRepo);
    expect(extWs.rootReal).not.toBe(realpathSync.native(victimOutside));

    const extRead = await readWorkspaceFile(extWs, "secret-doc.txt");
    expect(extRead.ok).toBe(false);

    // 3c. Defense-in-depth Layer 2: verifyConfinedGitTopLevel rejects spoofed parent/external/outer-repo/symlink/hardlink targets directly
    expect(
      await verifyConfinedGitTopLevel(
        childRepo,
        realpathSync.native(parentFolder),
      ),
    ).toBeUndefined();
    expect(
      await verifyConfinedGitTopLevel(
        childRepo,
        realpathSync.native(victimOutside),
      ),
    ).toBeUndefined();
    expect(await verifyConfinedGitTopLevel(childRepo, "/etc")).toBeUndefined();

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
    const innerRoots = await discoverWorkspaceRoots({
      getConfiguredRoots: () => [{ path: innerChild, source: "herdr" }],
    });
    expect(innerRoots).toHaveLength(1);
    expect(innerRoots[0]!.rootReal).toBe(innerChild);
    expect((await readWorkspaceFile(innerRoots[0]!, "secret-doc.txt")).ok).toBe(
      false,
    );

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
      path.join(normalRepo, "src", "app.ts"),
      "export const version = 2;\n",
      "utf8",
    );
    const probeSession = createGitHardeningSession();
    const normalInspect = await inspectWorkspaceGit(
      makeWorkspaceRoot(normalRepo, "ws_normal"),
      { probeSession },
    );
    expect(normalInspect.ok).toBe(true);
    if (normalInspect.ok) {
      expect(normalInspect.data.is_git).toBe(true);
      expect(normalInspect.data.diff).toContain("version = 2");
    }
    expect(probeSession.probeSpawns).toBe(1);

    const normalRoots = await discoverWorkspaceRoots({
      getConfiguredRoots: () => [
        { path: path.join(normalRepo, "src"), source: "herdr" },
      ],
    });
    expect(normalRoots).toHaveLength(1);
    expect(normalRoots[0]!.rootReal).toBe(normalRepo);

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
      subSource,
      "sub",
    ]);
    runSetupGit(superRepo, ["commit", "-m", "chore: add submodule"]);

    const subCheckout = realpathSync.native(path.join(superRepo, "sub"));
    const subNested = realpathSync.native(path.join(subCheckout, "nested"));
    writeFileSync(
      path.join(subCheckout, "lib.ts"),
      "export const subVal = 2;\n",
      "utf8",
    );

    const subProbeRoot = await probeDynamicGitConfigOverrides(subCheckout);
    expect(subProbeRoot.ok).toBe(true);
    const subProbeNested = await probeDynamicGitConfigOverrides(subNested);
    expect(subProbeNested.ok).toBe(true);

    const subInspect = await inspectWorkspaceGit(
      makeWorkspaceRoot(subCheckout, "ws_sub"),
      {},
    );
    expect(subInspect.ok).toBe(true);
    if (subInspect.ok) {
      expect(subInspect.data.is_git).toBe(true);
      expect(subInspect.data.diff).toContain("subVal = 2");
    }

    const subNestedRoots = await discoverWorkspaceRoots({
      getConfiguredRoots: () => [{ path: subNested, source: "herdr" }],
    });
    expect(subNestedRoots).toHaveLength(1);
    expect(subNestedRoots[0]!.rootReal).toBe(subCheckout);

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
      path.join(linkedWt, "src", "app.ts"),
      "export const version = 3;\n",
      "utf8",
    );
    const linkedInspect = await inspectWorkspaceGit(
      makeWorkspaceRoot(linkedWt, "ws_linked"),
      {},
    );
    expect(linkedInspect.ok).toBe(true);
    if (linkedInspect.ok) {
      expect(linkedInspect.data.is_git).toBe(true);
      expect(linkedInspect.data.branch).toBe("feat/wt-3438");
      expect(linkedInspect.data.diff).toContain("version = 3");
    }
    const linkedRoots = await discoverWorkspaceRoots({
      getConfiguredRoots: () => [
        { path: path.join(linkedWt, "src"), source: "herdr" },
      ],
    });
    expect(linkedRoots).toHaveLength(1);
    expect(linkedRoots[0]!.rootReal).toBe(linkedWt);

    // 4d. Benign explicit core.worktree pointing to repo's own root (absolute and relative ..)
    const selfAbsRepo = initRepoWithFiles(baseDir, "self-abs-wt", {
      "src/index.ts": "export const self = 1;\n",
    });
    runSetupGit(selfAbsRepo, ["config", "core.worktree", selfAbsRepo]);
    writeFileSync(
      path.join(selfAbsRepo, "src", "index.ts"),
      "export const self = 2;\n",
      "utf8",
    );
    const selfAbsInspect = await inspectWorkspaceGit(
      makeWorkspaceRoot(selfAbsRepo, "ws_self_abs"),
      {},
    );
    expect(selfAbsInspect.ok).toBe(true);
    if (selfAbsInspect.ok) {
      expect(selfAbsInspect.data.is_git).toBe(true);
      expect(selfAbsInspect.data.diff).toContain("self = 2");
    }
    const selfAbsRoots = await discoverWorkspaceRoots({
      getConfiguredRoots: () => [
        { path: path.join(selfAbsRepo, "src"), source: "herdr" },
      ],
    });
    expect(selfAbsRoots).toHaveLength(1);
    expect(selfAbsRoots[0]!.rootReal).toBe(selfAbsRepo);

    const selfRelRepo = initRepoWithFiles(baseDir, "self-rel-wt", {
      "README.md": "v1\n",
    });
    runSetupGit(selfRelRepo, ["config", "core.worktree", ".."]);
    writeFileSync(path.join(selfRelRepo, "README.md"), "v2\n", "utf8");
    const selfRelInspect = await inspectWorkspaceGit(
      makeWorkspaceRoot(selfRelRepo, "ws_self_rel"),
      {},
    );
    expect(selfRelInspect.ok).toBe(true);
    if (selfRelInspect.ok) {
      expect(selfRelInspect.data.is_git).toBe(true);
      expect(selfRelInspect.data.diff).toContain("+v2");
    }
  });
});
