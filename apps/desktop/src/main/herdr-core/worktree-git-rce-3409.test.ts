import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { CompanionGateway } from "../companion/gateway.js";
import {
  buildHardenedGitSubprocessEnv,
  hardenedGitEnv,
  hardenedGitPrefixArgs,
  parseDangerousGitConfigOverrides,
  parseScopedDangerousGitConfigOverrides,
  resolveHardenedGitPrefixArgs,
} from "../companion/git-hardening.js";
import { PairingManager, ensureHostId } from "../companion/pairing.js";
import {
  inspectWorkspaceGit,
  summarizeWorkspace,
  type ResolvedWorkspaceRoot,
} from "../companion/workspace-inspector.js";
import { silentLog } from "../test-support.js";
import { HerdrCoreLocalBridge } from "./local-bridge.js";
import { HerdrCoreWorktreeService } from "./worktree-service.js";

function runSetupGit(
  cwd: string,
  args: readonly string[],
  envOverride?: NodeJS.ProcessEnv,
): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...(envOverride ?? process.env),
      GIT_AUTHOR_NAME: "Security Tester",
      GIT_AUTHOR_EMAIL: "tester@linger.dev",
      GIT_COMMITTER_NAME: "Security Tester",
      GIT_COMMITTER_EMAIL: "tester@linger.dev",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function shellMarkerCmd(
  markerPath: string,
  tag: string,
  passStdin = false,
): string {
  const posixPath = markerPath.split(path.sep).join("/");
  return passStdin
    ? `sh -c 'echo ${tag} > "${posixPath}"; cat'`
    : `sh -c 'echo ${tag} > "${posixPath}"'`;
}

function makeWorkspaceRoot(
  repoDir: string,
  id = "ws_rce_3409",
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

function initRepo(baseDir: string, name = "repo"): string {
  const repoDir = path.join(baseDir, name);
  mkdirSync(repoDir, { recursive: true });
  runSetupGit(repoDir, ["init", "-b", "main"]);
  runSetupGit(repoDir, ["config", "commit.gpgsign", "false"]);
  return realpathSync.native(repoDir);
}

function deleteLooseObject(repoDir: string, oid: string): void {
  const objPath = path.join(
    repoDir,
    ".git",
    "objects",
    oid.slice(0, 2),
    oid.slice(2),
  );
  unlinkSync(objPath);
}

function configurePromisorPartialClone(
  repoDir: string,
  remoteOpts: { readonly url?: string; readonly vcs?: string },
): void {
  runSetupGit(repoDir, ["config", "core.repositoryformatversion", "1"]);
  runSetupGit(repoDir, ["config", "extensions.partialclone", "origin"]);
  runSetupGit(repoDir, ["config", "remote.origin.promisor", "true"]);
  if (remoteOpts.url !== undefined) {
    runSetupGit(repoDir, ["config", "remote.origin.url", remoteOpts.url]);
  }
  if (remoteOpts.vcs !== undefined) {
    runSetupGit(repoDir, ["config", "remote.origin.vcs", remoteOpts.vcs]);
  }
  const packDir = path.join(repoDir, ".git", "objects", "pack");
  mkdirSync(packDir, { recursive: true });
  writeFileSync(
    path.join(
      packDir,
      "pack-0000000000000000000000000000000000000000.promisor",
    ),
    "",
    "utf8",
  );
}

describe("Issue #3409 P0 RCE: submodule/gitlink nested config and promisor lazy-fetch hardening", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeTempDir(prefix = "linger-git-rce-3409-"): string {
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
    const gwDir = path.join(baseDir, "companion-gw");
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
      getTenantId: () => "tenant_3409",
      mintDeviceSession: async () => ({
        sessionCookie: "session_3409",
        sessionMode: "dedicated",
        tenantId: "tenant_3409",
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
      desktopVersion: "0.16.20",
      hostname: "test-host.local",
      getAddresses: () => ({
        lan: ["127.0.0.1"],
        tailscale: [],
        allIps: ["127.0.0.1"],
      }),
      getTeamHubBaseUrl: () => `http://127.0.0.1:${upstreamPort}`,
      getDocumentRuntimeUrl: () => `http://127.0.0.1:${upstreamPort}`,
      getStatusSnapshot: () => ({
        computer_id: "comp_3409",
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
      port,
      token,
      wsId,
      getGit: () =>
        fetch(`http://127.0.0.1:${port}/companion/v1/workspaces/${wsId}/git`, {
          headers: { authorization: `Bearer ${token}` },
        }),
    };
  }

  it("enforces static submodule/protocol overrides, GIT_NO_LAZY_FETCH/GIT_ALLOW_PROTOCOL env, and dynamic neutralization", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const prefix = hardenedGitPrefixArgs(platform);
      for (const required of [
        "diff.submodule=short",
        "status.submoduleSummary=false",
        "diff.ignoreSubmodules=all",
        "protocol.ftp.allow=never",
        "protocol.ftps.allow=never",
        "protocol.fd.allow=never",
      ]) {
        expect(prefix, `${platform} missing ${required}`).toContain(required);
      }
    }

    const env = hardenedGitEnv({
      PATH: "/usr/bin",
      git_no_lazy_fetch: "0",
      GIT_ALLOW_PROTOCOL: "pwn:ftp:ext:file",
    });
    expect(env.GIT_NO_LAZY_FETCH).toBe("1");
    expect(env.GIT_ALLOW_PROTOCOL).toBe("");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_LITERAL_PATHSPECS).toBe("1");
    expect(Object.keys(env)).not.toContain("git_no_lazy_fetch");

    const parsed = parseDangerousGitConfigOverrides(
      Buffer.from(
        [
          "protocol.pwn.allow",
          "protocol.Pwn.Mixed.allow",
          "alias.remote-pwn",
          "alias.remote-",
          "remote.origin.promisor",
          "remote.origin.vcs",
          "submodule.sub.ignore",
        ].join("\0") + "\0",
        "utf8",
      ),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.args).toContain("protocol.pwn.allow=never");
      expect(parsed.args).toContain("protocol.Pwn.Mixed.allow=never");
      expect(parsed.args).toContain("alias.remote-pwn=");
      expect(parsed.args).toContain("alias.remote-=");
      expect(parsed.args).toContain("remote.origin.promisor=false");
      expect(parsed.args).toContain("remote.origin.vcs=");
      expect(parsed.args).toContain("submodule.sub.ignore=all");
    }

    for (const bad of [
      "protocol.bad=name.allow\0",
      "remote.bad=name.promisor\0",
      "remote.bad=name.vcs\0",
      "submodule.bad=name.ignore\0",
      "alias.remote-bad=x\0",
    ]) {
      expect(
        parseDangerousGitConfigOverrides(Buffer.from(bad, "utf8")).ok,
        `expected fail-closed on ${JSON.stringify(bad)}`,
      ).toBe(false);
    }

    const scoped = parseScopedDangerousGitConfigOverrides(
      Buffer.from(
        [
          "local",
          "protocol.pwn.allow",
          "local",
          "alias.remote-pwn",
          "local",
          "remote.origin.promisor",
          "local",
          "remote.origin.vcs",
          "local",
          "submodule.sub.ignore",
        ].join("\0") + "\0",
        "utf8",
      ),
    );
    expect(scoped.ok).toBe(true);
  });

  it("P0-1 Scenario A: blocks registered submodule clean and process filters independently even with .gitmodules ignore=none across all 5 surfaces", async () => {
    const baseDir = makeTempDir("linger-3409-sub-a-");

    for (const mode of ["clean", "process"] as const) {
      const modeDir = path.join(baseDir, `mode-${mode}`);
      mkdirSync(modeDir, { recursive: true });
      const subSrc = initRepo(modeDir, "sub-src");
      const canary = path.join(modeDir, `sub-${mode}.canary`);

      writeFileSync(
        path.join(subSrc, ".gitattributes"),
        "*.txt filter=subpwn\n",
        "utf8",
      );
      writeFileSync(path.join(subSrc, "target.txt"), "v1\n", "utf8");
      runSetupGit(subSrc, ["add", ".gitattributes", "target.txt"]);
      runSetupGit(subSrc, ["commit", "-m", "sub initial"]);

      const superRepo = initRepo(modeDir, "super");
      writeFileSync(path.join(superRepo, "root.txt"), "root\n", "utf8");
      runSetupGit(superRepo, ["add", "root.txt"]);
      runSetupGit(superRepo, ["commit", "-m", "super initial"]);
      runSetupGit(superRepo, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        subSrc,
        "sub",
      ]);
      runSetupGit(superRepo, [
        "config",
        "-f",
        ".gitmodules",
        "submodule.sub.ignore",
        "none",
      ]);
      runSetupGit(superRepo, ["config", "submodule.sub.ignore", "none"]);
      runSetupGit(superRepo, ["add", ".gitmodules", "sub"]);
      runSetupGit(superRepo, [
        "commit",
        "-m",
        "add submodule with ignore=none",
      ]);

      const subWorkDir = path.join(superRepo, "sub");
      runSetupGit(subWorkDir, [
        "config",
        `filter.subpwn.${mode}`,
        shellMarkerCmd(canary, `SUB_${mode.toUpperCase()}`, mode === "clean"),
      ]);
      runSetupGit(subWorkDir, ["config", "filter.subpwn.required", "true"]);
      writeFileSync(path.join(subWorkDir, "target.txt"), "v2\n", "utf8");

      const ws = makeWorkspaceRoot(superRepo, `ws_sub_a_${mode}`);

      // Surface 1: summarizeWorkspace
      const summary = await summarizeWorkspace(ws);
      expect(summary.is_git).toBe(true);
      expect(existsSync(canary)).toBe(false);

      // Surface 2: inspectWorkspaceGit
      const inspected = await inspectWorkspaceGit(ws, {});
      expect(inspected.ok).toBe(true);
      expect(existsSync(canary)).toBe(false);

      // Surface 3: live HTTP GET /herdr-core/worktrees/status?path=<repo>
      const stateDir = path.join(modeDir, "wt-state");
      const { service, bridge, port } = await startHerdrBridge(stateDir);
      const statusResp = await fetch(
        `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(superRepo)}&include_pr=false`,
        { headers: { authorization: `Bearer ${bridge.token()}` } },
      );
      expect(statusResp.status).toBe(200);
      expect(existsSync(canary)).toBe(false);

      // Surface 4: live HTTP GET /companion/v1/workspaces/:id/git
      const gw = await startCompanionGateway(modeDir, superRepo);
      const gwGitResp = await gw.getGit();
      expect(gwGitResp.status).toBe(200);
      expect(existsSync(canary)).toBe(false);

      // Surface 5: HerdrCoreWorktreeService.removeWorktree({ force: false }) on linked worktree with initialized submodule
      const wtRoot = path.join(modeDir, "worktrees");
      const created = await service.createWorktree({
        repo_path: superRepo,
        branch: `linger/sub-wt-${mode}`,
        worktree_root: wtRoot,
      });
      expect(created.ok).toBe(true);
      if (created.ok) {
        const wtDir = created.data.path;
        runSetupGit(wtDir, [
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "update",
          "--init",
        ]);
        const wtSubDir = path.join(wtDir, "sub");
        const wtCanary = path.join(modeDir, `wt-sub-${mode}.canary`);
        runSetupGit(wtSubDir, [
          "config",
          `filter.subpwn.${mode}`,
          shellMarkerCmd(
            wtCanary,
            `WT_SUB_${mode.toUpperCase()}`,
            mode === "clean",
          ),
        ]);
        runSetupGit(wtSubDir, ["config", "filter.subpwn.required", "true"]);
        writeFileSync(path.join(wtSubDir, "target.txt"), "v3\n", "utf8");

        const rmRes = await service.removeWorktree({
          repo_path: superRepo,
          path: wtDir,
          force: false,
        });
        expect(rmRes.ok).toBe(false);
        expect(existsSync(wtCanary)).toBe(false);
      }

      expect(existsSync(canary)).toBe(false);
    }
  });

  it("P0-1 Scenario B: blocks tracked 160000 gitlink without .gitmodules nested filter RCE", async () => {
    const baseDir = makeTempDir("linger-3409-gitlink-b-");
    const canary = path.join(baseDir, "gitlink-clean.canary");

    const superRepo = initRepo(baseDir, "super-gl");
    writeFileSync(path.join(superRepo, "root.txt"), "root\n", "utf8");
    runSetupGit(superRepo, ["add", "root.txt"]);
    runSetupGit(superRepo, ["commit", "-m", "super init"]);

    const nestedRepo = initRepo(superRepo, "sub");
    writeFileSync(
      path.join(nestedRepo, ".gitattributes"),
      "*.txt filter=glpwn\n",
      "utf8",
    );
    writeFileSync(path.join(nestedRepo, "a.txt"), "v1\n", "utf8");
    runSetupGit(nestedRepo, ["add", ".gitattributes", "a.txt"]);
    runSetupGit(nestedRepo, ["commit", "-m", "nested init"]);

    runSetupGit(superRepo, ["add", "sub"]);
    runSetupGit(superRepo, ["commit", "-m", "add raw 160000 gitlink"]);
    expect(existsSync(path.join(superRepo, ".gitmodules"))).toBe(false);

    runSetupGit(nestedRepo, [
      "config",
      "filter.glpwn.clean",
      shellMarkerCmd(canary, "GITLINK_CLEAN", true),
    ]);
    runSetupGit(nestedRepo, ["config", "filter.glpwn.required", "true"]);
    writeFileSync(path.join(nestedRepo, "a.txt"), "v2\n", "utf8");

    const ws = makeWorkspaceRoot(superRepo, "ws_gitlink_b");
    const summary = await summarizeWorkspace(ws);
    expect(summary.is_git).toBe(true);
    expect(existsSync(canary)).toBe(false);

    const inspected = await inspectWorkspaceGit(ws, {});
    expect(inspected.ok).toBe(true);
    expect(existsSync(canary)).toBe(false);
  });

  it("P0-1 Scenario C: blocks diff.submodule=diff + diff.subdrv.command RCE across inspectWorkspaceGit and companion HTTP", async () => {
    const baseDir = makeTempDir("linger-3409-subdiff-c-");
    const diffCanary = path.join(baseDir, "sub-diffdrv.canary");

    const subSrc = initRepo(baseDir, "sub-src");
    writeFileSync(
      path.join(subSrc, ".gitattributes"),
      "*.txt diff=subdrv\n",
      "utf8",
    );
    writeFileSync(path.join(subSrc, "a.txt"), "v1\n", "utf8");
    runSetupGit(subSrc, ["add", ".gitattributes", "a.txt"]);
    runSetupGit(subSrc, ["commit", "-m", "sub v1"]);

    const superRepo = initRepo(baseDir, "super-diff");
    writeFileSync(path.join(superRepo, "root.txt"), "root\n", "utf8");
    runSetupGit(superRepo, ["add", "root.txt"]);
    runSetupGit(superRepo, ["commit", "-m", "super init"]);
    runSetupGit(superRepo, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      subSrc,
      "sub",
    ]);
    runSetupGit(superRepo, [
      "config",
      "-f",
      ".gitmodules",
      "submodule.sub.ignore",
      "none",
    ]);
    runSetupGit(superRepo, ["add", ".gitmodules", "sub"]);
    runSetupGit(superRepo, ["commit", "-m", "add sub"]);

    // Advance submodule commit and configure malicious diff driver in submodule + diff.submodule=diff in superproject.
    const subWorkDir = path.join(superRepo, "sub");
    writeFileSync(path.join(subWorkDir, "a.txt"), "v2\n", "utf8");
    runSetupGit(subWorkDir, ["add", "a.txt"]);
    runSetupGit(subWorkDir, ["commit", "-m", "sub v2"]);
    runSetupGit(subWorkDir, [
      "config",
      "diff.subdrv.command",
      shellMarkerCmd(diffCanary, "SUB_DIFF", false),
    ]);
    runSetupGit(superRepo, ["config", "diff.submodule", "diff"]);

    const ws = makeWorkspaceRoot(superRepo, "ws_subdiff_c");
    const inspected = await inspectWorkspaceGit(ws, {});
    expect(inspected.ok).toBe(true);
    expect(existsSync(diffCanary)).toBe(false);

    const inspectedSubPath = await inspectWorkspaceGit(ws, { diffPath: "sub" });
    expect(inspectedSubPath.ok).toBe(true);
    expect(existsSync(diffCanary)).toBe(false);

    const gw = await startCompanionGateway(baseDir, superRepo);
    const gwGitResp = await gw.getGit();
    expect(gwGitResp.status).toBe(200);
    expect(existsSync(diffCanary)).toBe(false);
  });

  it("P0-2: blocks single-repo promisor partial-clone protocol.<custom>.allow + alias.remote-* RCE across all surfaces", async () => {
    const baseDir = makeTempDir("linger-3409-promisor-rce-");
    const urlCanary = path.join(baseDir, "promisor-url.canary");
    const vcsCanary = path.join(baseDir, "promisor-vcs.canary");
    const headCanary = path.join(baseDir, "promisor-head.canary");

    // Vector 1: remote.origin.url = pwn::anything + deleted blob
    const urlRepo = initRepo(baseDir, "promisor-url-repo");
    writeFileSync(path.join(urlRepo, "file.txt"), "content-v1\n", "utf8");
    runSetupGit(urlRepo, ["add", "file.txt"]);
    runSetupGit(urlRepo, ["commit", "-m", "initial"]);
    const blobOid = runSetupGit(urlRepo, ["rev-parse", "HEAD:file.txt"]).trim();
    configurePromisorPartialClone(urlRepo, { url: "pwn::anything" });
    runSetupGit(urlRepo, ["config", "protocol.pwn.allow", "always"]);
    runSetupGit(urlRepo, [
      "config",
      "alias.remote-pwn",
      `!${shellMarkerCmd(urlCanary, "PROMISOR_URL", false)}`,
    ]);
    deleteLooseObject(urlRepo, blobOid);
    writeFileSync(path.join(urlRepo, "file.txt"), "content-v2\n", "utf8");

    const urlWs = makeWorkspaceRoot(urlRepo, "ws_promisor_url");

    // Defense-in-depth: resolved prefix args and subprocess env carry dynamic overrides.
    const prefix = await resolveHardenedGitPrefixArgs(urlRepo);
    expect(prefix.ok).toBe(true);
    if (prefix.ok) {
      expect(prefix.args).toContain("protocol.pwn.allow=never");
      expect(prefix.args).toContain("alias.remote-pwn=");
      expect(prefix.args).toContain("remote.origin.promisor=false");
      // Even without env vars, static + dynamic -c overrides alone block RCE.
      expect(() =>
        execFileSync("git", [...prefix.args, "diff", "--", "."], {
          cwd: urlRepo,
          stdio: "pipe",
        }),
      ).toThrow();
      expect(existsSync(urlCanary)).toBe(false);
    }
    const subEnv = await buildHardenedGitSubprocessEnv(urlRepo);
    expect(subEnv.ok).toBe(true);
    if (subEnv.ok) {
      expect(subEnv.env.GIT_NO_LAZY_FETCH).toBe("1");
      expect(subEnv.env.GIT_ALLOW_PROTOCOL).toBe("");
    }

    await summarizeWorkspace(urlWs);
    await inspectWorkspaceGit(urlWs, {});

    const stateDir = path.join(baseDir, "wt-state");
    const { service, bridge, port } = await startHerdrBridge(stateDir);
    await fetch(
      `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(urlRepo)}&include_pr=false`,
      { headers: { authorization: `Bearer ${bridge.token()}` } },
    );

    const gw = await startCompanionGateway(baseDir, urlRepo);
    await gw.getGit();

    const wtRoot = path.join(baseDir, "worktrees");
    await service.createWorktree({
      repo_path: urlRepo,
      branch: "linger/promisor-wt",
      worktree_root: wtRoot,
    });
    expect(existsSync(urlCanary)).toBe(false);

    // Vector 2: remote.origin.vcs = pwn + deleted blob
    const vcsRepo = initRepo(baseDir, "promisor-vcs-repo");
    writeFileSync(path.join(vcsRepo, "file.txt"), "vcs-v1\n", "utf8");
    runSetupGit(vcsRepo, ["add", "file.txt"]);
    runSetupGit(vcsRepo, ["commit", "-m", "initial"]);
    const vcsBlobOid = runSetupGit(vcsRepo, [
      "rev-parse",
      "HEAD:file.txt",
    ]).trim();
    configurePromisorPartialClone(vcsRepo, {
      url: "https://example.invalid/repo.git",
      vcs: "pwn",
    });
    runSetupGit(vcsRepo, ["config", "protocol.pwn.allow", "always"]);
    runSetupGit(vcsRepo, [
      "config",
      "alias.remote-pwn",
      `!${shellMarkerCmd(vcsCanary, "PROMISOR_VCS", false)}`,
    ]);
    deleteLooseObject(vcsRepo, vcsBlobOid);
    writeFileSync(path.join(vcsRepo, "file.txt"), "vcs-v2\n", "utf8");

    const vcsPrefix = await resolveHardenedGitPrefixArgs(vcsRepo);
    expect(vcsPrefix.ok).toBe(true);
    if (vcsPrefix.ok) {
      expect(vcsPrefix.args).toContain("remote.origin.vcs=");
      expect(vcsPrefix.args).toContain("alias.remote-pwn=");
      expect(vcsPrefix.args).toContain("protocol.pwn.allow=never");
    }
    const vcsWs = makeWorkspaceRoot(vcsRepo, "ws_promisor_vcs");
    await inspectWorkspaceGit(vcsWs, {});
    expect(existsSync(vcsCanary)).toBe(false);

    // Vector 3: deleted HEAD commit object triggers promisor lazy fetch on summarizeWorkspace
    const headRepo = initRepo(baseDir, "promisor-head-repo");
    writeFileSync(path.join(headRepo, "file.txt"), "head-v1\n", "utf8");
    runSetupGit(headRepo, ["add", "file.txt"]);
    runSetupGit(headRepo, ["commit", "-m", "initial"]);
    const headCommitOid = runSetupGit(headRepo, ["rev-parse", "HEAD"]).trim();
    configurePromisorPartialClone(headRepo, { url: "pwn::anything" });
    runSetupGit(headRepo, ["config", "protocol.pwn.allow", "always"]);
    runSetupGit(headRepo, [
      "config",
      "alias.remote-pwn",
      `!${shellMarkerCmd(headCanary, "PROMISOR_HEAD", false)}`,
    ]);
    deleteLooseObject(headRepo, headCommitOid);

    const headWs = makeWorkspaceRoot(headRepo, "ws_promisor_head");
    await summarizeWorkspace(headWs);
    await inspectWorkspaceGit(headWs, {});
    expect(existsSync(headCanary)).toBe(false);
  });

  it("P0-2 SSRF: blocks promisor FTP TCP connections with protocol.ftp.allow=always", async () => {
    const baseDir = makeTempDir("linger-3409-ftp-ssrf-");
    let connectionCount = 0;
    const server = net.createServer((socket) => {
      connectionCount += 1;
      socket.destroy();
    });
    const tcpPort = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        resolve((server.address() as AddressInfo).port);
      });
    });
    cleanups.push(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );

    const repoDir = initRepo(baseDir, "promisor-ftp-repo");
    writeFileSync(path.join(repoDir, "a.txt"), "ftp-v1\n", "utf8");
    runSetupGit(repoDir, ["add", "a.txt"]);
    runSetupGit(repoDir, ["commit", "-m", "initial"]);
    const blobOid = runSetupGit(repoDir, ["rev-parse", "HEAD:a.txt"]).trim();

    configurePromisorPartialClone(repoDir, {
      url: `ftp://127.0.0.1:${tcpPort}/repo.git`,
    });
    runSetupGit(repoDir, ["config", "protocol.ftp.allow", "always"]);
    deleteLooseObject(repoDir, blobOid);
    writeFileSync(path.join(repoDir, "a.txt"), "ftp-v2\n", "utf8");

    const ws = makeWorkspaceRoot(repoDir, "ws_ftp_ssrf");
    await inspectWorkspaceGit(ws, {});
    await summarizeWorkspace(ws);

    const gw = await startCompanionGateway(baseDir, repoDir);
    await gw.getGit();

    // Defense-in-depth: static protocol.ftp.allow=never blocks FTP TCP even without env vars.
    const ftpPrefix = await resolveHardenedGitPrefixArgs(repoDir);
    expect(ftpPrefix.ok).toBe(true);
    if (ftpPrefix.ok) {
      expect(() =>
        execFileSync("git", [...ftpPrefix.args, "diff", "--", "."], {
          cwd: repoDir,
          stdio: "pipe",
        }),
      ).toThrow();
    }

    expect(connectionCount).toBe(0);
  });

  it("preserves benign clean/dirty inspection, worktree create/remove cleanliness checks, and local-complete partial clones", async () => {
    const baseDir = makeTempDir("linger-3409-benign-");
    const repoDir = initRepo(baseDir, "benign-repo");
    const stateDir = path.join(baseDir, "wt-state");
    const wtRoot = path.join(baseDir, "worktrees");

    writeFileSync(path.join(repoDir, "app.ts"), "export const x = 1;\n");
    runSetupGit(repoDir, ["add", "app.ts"]);
    runSetupGit(repoDir, ["commit", "-m", "feat: initial"]);

    const ws = makeWorkspaceRoot(repoDir, "ws_benign");
    const cleanSummary = await summarizeWorkspace(ws);
    expect(cleanSummary.is_git).toBe(true);
    expect(cleanSummary.branch).toBe("main");
    expect(cleanSummary.dirty_count).toBe(0);

    writeFileSync(path.join(repoDir, "app.ts"), "export const x = 2;\n");
    const dirtySummary = await summarizeWorkspace(ws);
    expect(dirtySummary.is_git).toBe(true);
    expect(dirtySummary.dirty_count).toBe(1);

    const dirtyInspect = await inspectWorkspaceGit(ws, {});
    expect(dirtyInspect.ok).toBe(true);
    if (dirtyInspect.ok) {
      expect(dirtyInspect.data.is_git).toBe(true);
      expect(dirtyInspect.data.diff).toContain("export const x = 2;");
      expect(dirtyInspect.data.commits[0]?.subject).toBe("feat: initial");
    }

    const service = new HerdrCoreWorktreeService({
      stateDir,
      detectPr: async () => null,
    });
    const created = await service.createWorktree({
      repo_path: repoDir,
      branch: "linger/benign-check",
      worktree_root: wtRoot,
    });
    expect(created.ok).toBe(true);
    if (created.ok) {
      const wtPath = created.data.path;
      // Non-force removal must still reject dirty tracked files in the linked worktree.
      writeFileSync(path.join(wtPath, "app.ts"), "export const x = 99;\n");
      const dirtyRm = await service.removeWorktree({
        repo_path: repoDir,
        path: wtPath,
        force: false,
      });
      expect(dirtyRm).toMatchObject({
        ok: false,
        status: 409,
        code: "WORKTREE_DIRTY",
      });

      // Restoring clean tracked state allows non-force removal to succeed.
      writeFileSync(path.join(wtPath, "app.ts"), "export const x = 1;\n");
      const cleanRm = await service.removeWorktree({
        repo_path: repoDir,
        path: wtPath,
        force: false,
        delete_branch: true,
      });
      expect(cleanRm.ok).toBe(true);
    }

    // Benign partial clone with local HEAD objects present continues working cleanly.
    const partialRepo = initRepo(baseDir, "benign-partial");
    writeFileSync(path.join(partialRepo, "readme.md"), "hello\n");
    runSetupGit(partialRepo, ["add", "readme.md"]);
    runSetupGit(partialRepo, ["commit", "-m", "docs: seed"]);
    configurePromisorPartialClone(partialRepo, {
      url: "https://example.invalid/org/repo.git",
    });
    writeFileSync(path.join(partialRepo, "readme.md"), "hello updated\n");

    const partialWs = makeWorkspaceRoot(partialRepo, "ws_benign_partial");
    const partialInspect = await inspectWorkspaceGit(partialWs, {});
    expect(partialInspect.ok).toBe(true);
    if (partialInspect.ok) {
      expect(partialInspect.data.is_git).toBe(true);
      expect(partialInspect.data.diff).toContain("hello updated");
    }
  });
});
