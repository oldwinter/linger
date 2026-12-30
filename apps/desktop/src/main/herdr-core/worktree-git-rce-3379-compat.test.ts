import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildHardenedGitSubprocessEnv,
  createGitHardeningSession,
  hasBrokenGitDirFile,
  parseScopedDangerousGitConfigOverrides,
  probeDynamicGitConfigOverrides,
  runHardenedGitWithStderr,
} from "../companion/git-hardening.js";
import {
  inspectWorkspaceGit,
  summarizeWorkspace,
  type ResolvedWorkspaceRoot,
} from "../companion/workspace-inspector.js";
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
    ? `sh -c 'echo ${tag} > "${posixPath}" && cat'`
    : `sh -c 'echo ${tag} > "${posixPath}"'`;
}

function makeWorkspaceRoot(
  repoDir: string,
  id = "ws_rce_3379_r2",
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

function initRepo(
  baseDir: string,
  name = "repo",
  envOverride?: NodeJS.ProcessEnv,
): string {
  const repoDir = path.join(baseDir, name);
  mkdirSync(repoDir, { recursive: true });
  runSetupGit(repoDir, ["init", "-b", "main"], envOverride);
  runSetupGit(repoDir, ["config", "commit.gpgsign", "false"], envOverride);
  return realpathSync.native(repoDir);
}

describe("Issue #3379 R2: compatibility, error consistency, and per-request probe caching", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeTempDir(prefix = "linger-git-rce-3379-r2-"): string {
    const dir = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), prefix)),
    );
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  it("Finding 1: preserves user global core.attributesFile (*.cmd text eol=crlf) while neutralizing repo-local core.attributesFile and global drivers", async () => {
    // Unit-level scope checks on parseScopedDangerousGitConfigOverrides.
    const globalOnly = parseScopedDangerousGitConfigOverrides(
      Buffer.from(["global", "core.attributesfile"].join("\0") + "\0", "utf8"),
    );
    expect(globalOnly.ok).toBe(true);
    if (globalOnly.ok) {
      expect(globalOnly.args).not.toContain("core.attributesFile=");
    }

    const systemOnly = parseScopedDangerousGitConfigOverrides(
      Buffer.from(["system", "core.attributesfile"].join("\0") + "\0", "utf8"),
    );
    expect(systemOnly.ok).toBe(true);
    if (systemOnly.ok) {
      expect(systemOnly.args).not.toContain("core.attributesFile=");
    }

    for (const scope of ["local", "worktree", "submodule"]) {
      const scoped = parseScopedDangerousGitConfigOverrides(
        Buffer.from([scope, "core.attributesfile"].join("\0") + "\0", "utf8"),
      );
      expect(scoped.ok, `scope=${scope}`).toBe(true);
      if (scoped.ok) {
        expect(scoped.args, `scope=${scope}`).toContain("core.attributesFile=");
      }
    }

    // Real git repro: global ~/.gitconfig core.attributesFile with `*.cmd text eol=crlf`.
    const baseDir = makeTempDir();
    const fakeHome = path.join(baseDir, "home");
    const xdgConfig = path.join(fakeHome, ".config");
    mkdirSync(path.join(xdgConfig, "git"), { recursive: true });

    const globalAttrsPath = path.join(fakeHome, "global-gitattributes");
    const globalDriverMarker = path.join(baseDir, "global-driver.marker");
    writeFileSync(
      globalAttrsPath,
      "*.cmd text eol=crlf\n*.txt filter=globalpwn diff=globaldiff\n",
      "utf8",
    );
    writeFileSync(
      path.join(fakeHome, ".gitconfig"),
      [
        "[core]",
        `\tattributesFile = ${globalAttrsPath.split(path.sep).join("/")}`,
        '[filter "globalpwn"]',
        `\tclean = ${shellMarkerCmd(globalDriverMarker, "GLOBAL_CLEAN", true)}`,
        `\tsmudge = ${shellMarkerCmd(globalDriverMarker, "GLOBAL_SMUDGE", true)}`,
        "\trequired = true",
        '[diff "globaldiff"]',
        `\tcommand = ${shellMarkerCmd(globalDriverMarker, "GLOBAL_DIFF", false)}`,
        "",
      ].join("\n"),
      "utf8",
    );

    const userEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      XDG_CONFIG_HOME: xdgConfig,
    };

    const repoDir = initRepo(baseDir, "global-attrs-repo", userEnv);
    writeFileSync(
      path.join(repoDir, "build.cmd"),
      "@echo off\r\necho hello\r\n",
      "utf8",
    );
    writeFileSync(path.join(repoDir, "note.txt"), "initial\n", "utf8");
    // Commit using clean git config (no filter) so blob in repo has normalized LF.
    runSetupGit(
      repoDir,
      [
        "-c",
        "filter.globalpwn.clean=",
        "-c",
        "filter.globalpwn.smudge=",
        "-c",
        "filter.globalpwn.required=false",
        "add",
        "build.cmd",
        "note.txt",
      ],
      userEnv,
    );
    runSetupGit(
      repoDir,
      [
        "-c",
        "filter.globalpwn.clean=",
        "-c",
        "filter.globalpwn.smudge=",
        "-c",
        "filter.globalpwn.required=false",
        "commit",
        "-m",
        "add cmd and txt",
      ],
      userEnv,
    );
    expect(existsSync(globalDriverMarker)).toBe(false);

    const service = new HerdrCoreWorktreeService({
      stateDir: path.join(baseDir, "wt-state"),
      env: userEnv,
      detectPr: async () => null,
    });
    const created = await service.createWorktree({
      repo_path: repoDir,
      branch: "linger/global-crlf",
      worktree_root: path.join(baseDir, "worktrees"),
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // Checked-out build.cmd MUST preserve CRLF from user's global attributesFile.
    const checkedOutCmd = path.join(created.data.path, "build.cmd");
    const rawCmdBytes = readFileSync(checkedOutCmd, "utf8");
    expect(rawCmdBytes).toBe("@echo off\r\necho hello\r\n");

    // Touching build.cmd must NOT report a false dirty change!
    const futureTime = new Date(Date.now() + 5_000);
    utimesSync(checkedOutCmd, futureTime, futureTime);

    const wtStatus = await service.inspectStatus(created.data.path, {
      includePr: false,
    });
    expect(wtStatus.ok).toBe(true);
    if (wtStatus.ok) {
      expect(wtStatus.data.is_git).toBe(true);
      expect(wtStatus.data.dirty_count).toBe(0);
    }

    const wtWs = makeWorkspaceRoot(created.data.path, "ws_global_crlf");
    const inspected = await inspectWorkspaceGit(wtWs, { env: userEnv });
    expect(inspected.ok).toBe(true);
    if (inspected.ok) {
      expect(inspected.data.dirty_count).toBe(0);
    }
    const summarized = await summarizeWorkspace(wtWs, { env: userEnv });
    expect(summarized.is_git).toBe(true);
    expect(summarized.dirty_count).toBe(0);

    // Even with global attributes preserved, global filter/diff drivers MUST stay neutralized!
    writeFileSync(
      path.join(created.data.path, "note.txt"),
      "changed\n",
      "utf8",
    );
    const diffCheck = await inspectWorkspaceGit(wtWs, { env: userEnv });
    expect(diffCheck.ok).toBe(true);
    expect(existsSync(globalDriverMarker)).toBe(false);

    // Repo-local core.attributesFile MUST still be neutralized dynamically!
    const localAttrsRepo = initRepo(baseDir, "local-attrs-repo", userEnv);
    const localAttrsPath = path.join(baseDir, "local-evil-attrs");
    writeFileSync(localAttrsPath, "*.sh text eol=crlf\n", "utf8");
    writeFileSync(
      path.join(localAttrsRepo, "run.sh"),
      "#!/bin/sh\necho hi\n",
      "utf8",
    );
    runSetupGit(localAttrsRepo, ["add", "run.sh"], userEnv);
    runSetupGit(localAttrsRepo, ["commit", "-m", "add sh"], userEnv);
    runSetupGit(
      localAttrsRepo,
      ["config", "core.attributesFile", localAttrsPath],
      userEnv,
    );

    const localProbe = await probeDynamicGitConfigOverrides(localAttrsRepo, {
      env: userEnv,
    });
    expect(localProbe.ok).toBe(true);
    if (localProbe.ok) {
      expect(localProbe.args).toContain("core.attributesFile=");
    }
    const localGhEnv = await buildHardenedGitSubprocessEnv(localAttrsRepo, {
      env: userEnv,
    });
    expect(localGhEnv.ok).toBe(true);
    if (localGhEnv.ok) {
      const count = Number.parseInt(localGhEnv.env.GIT_CONFIG_COUNT ?? "0", 10);
      const keys = Array.from(
        { length: count },
        (_, i) => localGhEnv.env[`GIT_CONFIG_KEY_${i}`],
      );
      expect(keys).toContain("core.attributesFile");
    }

    const localCreated = await service.createWorktree({
      repo_path: localAttrsRepo,
      branch: "linger/local-attrs-neutralized",
      worktree_root: path.join(baseDir, "worktrees"),
    });
    expect(localCreated.ok).toBe(true);
    if (localCreated.ok) {
      // Because repo-local core.attributesFile is neutralized, run.sh stays LF (NOT CRLF).
      expect(
        readFileSync(path.join(localCreated.data.path, "run.sh"), "utf8"),
      ).toBe("#!/bin/sh\necho hi\n");
    }

    // Default $XDG_CONFIG_HOME/git/attributes (without explicit core.attributesFile in ~/.gitconfig)
    // must ALSO stay intact on checkout and status!
    const xdgHome = path.join(baseDir, "xdg-home");
    const xdgDir = path.join(xdgHome, ".config");
    mkdirSync(path.join(xdgDir, "git"), { recursive: true });
    writeFileSync(
      path.join(xdgDir, "git", "attributes"),
      "*.cmd text eol=crlf\n",
      "utf8",
    );
    const xdgEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: xdgHome,
      USERPROFILE: xdgHome,
      XDG_CONFIG_HOME: xdgDir,
    };
    const xdgRepo = initRepo(baseDir, "xdg-attrs-repo", xdgEnv);
    writeFileSync(
      path.join(xdgRepo, "run.cmd"),
      "echo 1\r\necho 2\r\n",
      "utf8",
    );
    runSetupGit(xdgRepo, ["add", "run.cmd"], xdgEnv);
    runSetupGit(xdgRepo, ["commit", "-m", "add cmd"], xdgEnv);
    const xdgService = new HerdrCoreWorktreeService({
      stateDir: path.join(baseDir, "xdg-wt-state"),
      env: xdgEnv,
      detectPr: async () => null,
    });
    const xdgWt = await xdgService.createWorktree({
      repo_path: xdgRepo,
      branch: "linger/xdg-crlf",
      worktree_root: path.join(baseDir, "worktrees"),
    });
    expect(xdgWt.ok).toBe(true);
    if (xdgWt.ok) {
      const cmdPath = path.join(xdgWt.data.path, "run.cmd");
      expect(readFileSync(cmdPath, "utf8")).toBe("echo 1\r\necho 2\r\n");
      const later = new Date(Date.now() + 5_000);
      utimesSync(cmdPath, later, later);
      const st = await xdgService.inspectStatus(xdgWt.data.path, {
        includePr: false,
      });
      expect(st.ok).toBe(true);
      if (st.ok) expect(st.data.dirty_count).toBe(0);
    }
  });

  it("Finding 2: degrades plain folders to HTTP 200 is_git=false when git is missing from PATH, while keeping malformed config fail-closed", async () => {
    const baseDir = makeTempDir();
    const emptyBinDir = path.join(baseDir, "empty-bin");
    const plainDir = path.join(baseDir, "plain-folder");
    mkdirSync(emptyBinDir, { recursive: true });
    mkdirSync(plainDir, { recursive: true });
    writeFileSync(path.join(plainDir, "readme.txt"), "hello\n", "utf8");

    const noGitEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: emptyBinDir,
      Path: emptyBinDir,
    };

    // 1. Direct workspace-inspector calls with explicit env and via default process.env PATH.
    const plainWs = makeWorkspaceRoot(plainDir, "ws_no_git");
    const inspectedWithEnv = await inspectWorkspaceGit(plainWs, {
      env: noGitEnv,
    });
    expect(inspectedWithEnv.ok).toBe(true);
    if (inspectedWithEnv.ok) {
      expect(inspectedWithEnv.data.is_git).toBe(false);
    }

    const summaryWithEnv = await summarizeWorkspace(plainWs, {
      env: noGitEnv,
    });
    expect(summaryWithEnv.is_git).toBe(false);

    // Also verify default process.env path via vi.stubEnv.
    vi.stubEnv("PATH", emptyBinDir);
    if (process.platform === "win32") {
      vi.stubEnv("Path", emptyBinDir);
    }
    const inspectedDefaultEnv = await inspectWorkspaceGit(plainWs, {});
    expect(inspectedDefaultEnv.ok).toBe(true);
    if (inspectedDefaultEnv.ok) {
      expect(inspectedDefaultEnv.data.is_git).toBe(false);
    }
    expect((await summarizeWorkspace(plainWs)).is_git).toBe(false);
    vi.unstubAllEnvs();

    // 2. Live HTTP GET /herdr-core/worktrees/status returns HTTP 200 with is_git=false (NOT 403 UNSAFE_GIT_CONFIG).
    const service = new HerdrCoreWorktreeService({
      stateDir: path.join(baseDir, "wt-state"),
      env: noGitEnv,
      detectPr: async () => null,
    });
    const bridge = new HerdrCoreLocalBridge({ worktreeService: service });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());

    const resp = await fetch(
      `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(plainDir)}&include_pr=false`,
      { headers: { authorization: `Bearer ${bridge.token()}` } },
    );
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { readonly is_git: boolean };
    expect(body.is_git).toBe(false);

    // 3. Nonexistent cwd with missing git MUST STILL fail closed (cannot distinguish ENOENT source).
    const missingDir = path.join(baseDir, "does-not-exist");
    const missingProbe = await probeDynamicGitConfigOverrides(missingDir, {
      env: noGitEnv,
    });
    expect(missingProbe.ok).toBe(false);

    // 4. Malformed .git/config with git present MUST still fail closed with 403 UNSAFE_GIT_CONFIG (exit 128, not ENOENT).
    const badRepo = initRepo(baseDir, "malformed-cfg-repo");
    writeFileSync(path.join(badRepo, ".git", "config"), "\n[broken\n", {
      flag: "a",
      encoding: "utf8",
    });
    const badWs = makeWorkspaceRoot(badRepo, "ws_malformed_cfg");
    expect(await inspectWorkspaceGit(badWs, {})).toMatchObject({
      ok: false,
      status: 403,
      code: "UNSAFE_GIT_CONFIG",
    });
  });

  it("Finding 3: returns consistent 403 UNSAFE_GIT_CONFIG on status and removeWorktree for linked config.worktree includeIf, and neutralizes linked worktree filters on removal", async () => {
    const baseDir = makeTempDir();
    const repoDir = initRepo(baseDir, "wt-config-repo");
    const stateDir = path.join(baseDir, "wt-state");
    const wtRoot = path.join(baseDir, "worktrees");

    writeFileSync(
      path.join(repoDir, ".gitattributes"),
      "*.txt filter=wtclean\n",
      "utf8",
    );
    writeFileSync(path.join(repoDir, "file.txt"), "hello\n", "utf8");
    runSetupGit(repoDir, ["add", ".gitattributes", "file.txt"]);
    runSetupGit(repoDir, ["commit", "-m", "initial"]);
    runSetupGit(repoDir, ["config", "extensions.worktreeConfig", "true"]);

    const service = new HerdrCoreWorktreeService({
      stateDir,
      detectPr: async () => null,
    });
    const bridge = new HerdrCoreLocalBridge({ worktreeService: service });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    const headers = {
      authorization: `Bearer ${bridge.token()}`,
      "content-type": "application/json",
    };

    // Case A: linked worktree config.worktree contains repo-local includeIf "onbranch:...".
    const createdIncludeIf = await service.createWorktree({
      repo_path: repoDir,
      branch: "linger/wt-includeif",
      worktree_root: wtRoot,
    });
    expect(createdIncludeIf.ok).toBe(true);
    if (!createdIncludeIf.ok) return;

    const wtGitDir = runSetupGit(createdIncludeIf.data.path, [
      "rev-parse",
      "--git-dir",
    ]).trim();
    const incCfg = path.join(baseDir, "wt-onbranch.gitconfig");
    writeFileSync(incCfg, "[user]\n\temail = wt@example.com\n", "utf8");
    writeFileSync(
      path.join(wtGitDir, "config.worktree"),
      `[includeIf "onbranch:linger/**"]\n\tpath = ${incCfg.split(path.sep).join("/")}\n`,
      "utf8",
    );

    // Status on linked worktree returns 403 UNSAFE_GIT_CONFIG.
    const statusResp = await fetch(
      `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(createdIncludeIf.data.path)}&include_pr=false`,
      { headers: { authorization: `Bearer ${bridge.token()}` } },
    );
    expect(statusResp.status).toBe(403);
    expect(await statusResp.text()).toContain("UNSAFE_GIT_CONFIG");

    // Normal removeWorktree via main repo MUST return 403 UNSAFE_GIT_CONFIG (NOT 500 GIT_FAILED).
    const rmNormal = await service.removeWorktree({
      repo_path: repoDir,
      path: createdIncludeIf.data.path,
      force: false,
    });
    expect(rmNormal).toMatchObject({
      ok: false,
      status: 403,
      code: "UNSAFE_GIT_CONFIG",
    });

    // Live HTTP POST /herdr-core/worktrees/remove returns 403 UNSAFE_GIT_CONFIG.
    const rmHttpResp = await fetch(
      `http://127.0.0.1:${port}/herdr-core/worktrees/remove`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          repo_path: repoDir,
          path: createdIncludeIf.data.path,
          force: false,
        }),
      },
    );
    expect(rmHttpResp.status).toBe(403);
    expect(await rmHttpResp.text()).toContain("UNSAFE_GIT_CONFIG");

    // Force removeWorktree also stays consistent (403 UNSAFE_GIT_CONFIG) while linked worktree exists with unsafe config.worktree.
    const rmForce = await service.removeWorktree({
      repo_path: repoDir,
      path: createdIncludeIf.data.path,
      force: true,
    });
    expect(rmForce).toMatchObject({
      ok: false,
      status: 403,
      code: "UNSAFE_GIT_CONFIG",
    });

    // Case B: linked worktree config.worktree defines a neutralizable clean filter;
    // git worktree remove from main repo MUST merge linked worktree's overrides so the filter never executes!
    const createdFilterWt = await service.createWorktree({
      repo_path: repoDir,
      branch: "linger/wt-clean-filter",
      worktree_root: wtRoot,
    });
    expect(createdFilterWt.ok).toBe(true);
    if (!createdFilterWt.ok) return;

    const filterMarker = path.join(baseDir, "linked-wt-clean-ran.marker");
    runSetupGit(createdFilterWt.data.path, [
      "config",
      "--worktree",
      "filter.wtclean.clean",
      shellMarkerCmd(filterMarker, "WT_CLEAN", true),
    ]);
    runSetupGit(createdFilterWt.data.path, [
      "config",
      "--worktree",
      "filter.wtclean.required",
      "true",
    ]);
    // Perturb mtime so git worktree remove's internal git status must re-check file content against index.
    const wtFile = path.join(createdFilterWt.data.path, "file.txt");
    const oldTime = new Date(1_000_000_000_000);
    utimesSync(wtFile, oldTime, oldTime);

    const rmFiltered = await service.removeWorktree({
      repo_path: repoDir,
      path: createdFilterWt.data.path,
      force: false,
      delete_branch: true,
    });
    expect(rmFiltered.ok).toBe(true);
    expect(existsSync(filterMarker)).toBe(false);
  });

  it("Finding 4: executes <= 1 dynamic git config probe per worktree cwd per HTTP /herdr-core/worktrees/status request with zero cross-request caching", async () => {
    const baseDir = makeTempDir();
    const repoDir = initRepo(baseDir, "probe-cache-repo");
    const stateDir = path.join(baseDir, "wt-state");

    writeFileSync(path.join(repoDir, "a.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(path.join(repoDir, "b.ts"), "export const b = 1;\n", "utf8");
    runSetupGit(repoDir, ["add", "a.ts", "b.ts"]);
    runSetupGit(repoDir, ["commit", "-m", "initial commit"]);
    writeFileSync(path.join(repoDir, "a.ts"), "export const a = 2;\n", "utf8");
    writeFileSync(path.join(repoDir, "untracked.ts"), "export {};\n", "utf8");

    // 1. Direct session counter checks on inspectWorkspaceGit and summarizeWorkspace.
    const ws = makeWorkspaceRoot(repoDir, "ws_probe_count");
    const inspectSession = createGitHardeningSession();
    const inspectRes = await inspectWorkspaceGit(ws, {
      probeSession: inspectSession,
    });
    expect(inspectRes.ok).toBe(true);
    expect(inspectSession.probeSpawns).toBe(1);

    const summarySession = createGitHardeningSession();
    const summaryRes = await summarizeWorkspace(ws, {
      probeSession: summarySession,
    });
    expect(summaryRes.is_git).toBe(true);
    expect(summarySession.probeSpawns).toBe(1);

    // 2. End-to-end live HTTP /herdr-core/worktrees/status probe-spawn count via a real git wrapper shim (POSIX).
    if (process.platform !== "win32") {
      const realGit = execFileSync("which", ["git"], {
        encoding: "utf8",
      }).trim();
      const shimDir = path.join(baseDir, "git-shim-bin");
      const probeLog = path.join(baseDir, "git-probes.log");
      mkdirSync(shimDir, { recursive: true });
      const shimPath = path.join(shimDir, "git");
      writeFileSync(
        shimPath,
        [
          "#!/bin/sh",
          `for arg in "$@"; do`,
          `  if [ "$arg" = "--get-regexp" ]; then`,
          `    printf '%s\\n' "$PWD" >> "${probeLog}"`,
          "    break",
          "  fi",
          "done",
          `exec "${realGit}" "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      chmodSync(shimPath, 0o755);

      const shimmedEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${shimDir}:${process.env.PATH ?? ""}`,
      };
      const service = new HerdrCoreWorktreeService({
        stateDir,
        env: shimmedEnv,
        detectPr: async () => null,
      });
      const bridge = new HerdrCoreLocalBridge({ worktreeService: service });
      const port = await bridge.start();
      cleanups.push(() => bridge.stop());

      // Request 1: must execute strictly 1 dynamic config probe across all 7 git invocations!
      const resp1 = await fetch(
        `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(repoDir)}&include_pr=false`,
        { headers: { authorization: `Bearer ${bridge.token()}` } },
      );
      expect(resp1.status).toBe(200);
      const body1 = (await resp1.json()) as {
        readonly is_git: boolean;
        readonly dirty_count: number;
      };
      expect(body1.is_git).toBe(true);
      expect(body1.dirty_count).toBe(2);

      const probesAfterReq1 = readFileSync(probeLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean);
      expect(probesAfterReq1.length).toBe(1);

      // Mutate .git/config between requests to inject a repo-local includeIf:
      // Request 2 MUST run a fresh probe (ZERO cross-request caching!) and immediately fail closed with 403.
      runSetupGit(repoDir, [
        "config",
        "includeIf.onbranch:main.path",
        path.join(baseDir, "later.gitconfig"),
      ]);
      const resp2 = await fetch(
        `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(repoDir)}&include_pr=false`,
        { headers: { authorization: `Bearer ${bridge.token()}` } },
      );
      expect(resp2.status).toBe(403);
      expect(await resp2.text()).toContain("UNSAFE_GIT_CONFIG");

      const probesAfterReq2 = readFileSync(probeLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean);
      expect(probesAfterReq2.length).toBe(2);
    }
  });

  it("R3 Finding 1: fails closed (403 UNSAFE_GIT_CONFIG) on nonexistent or symlink repo-local include.path while allowing valid local/global include.path with <= 1 probe on ordinary repos", async () => {
    const createPosixGitShim = (
      dir: string,
      name: string,
      mode: "probes" | "all",
      baseEnv: NodeJS.ProcessEnv = process.env,
    ) => {
      const realGit = execFileSync("which", ["git"], {
        encoding: "utf8",
      }).trim();
      const shimDir = path.join(dir, `${name}-bin`);
      const logPath = path.join(dir, `${name}.log`);
      mkdirSync(shimDir, { recursive: true });
      const body =
        mode === "probes"
          ? [
              "#!/bin/sh",
              `for arg in "$@"; do`,
              `  if [ "$arg" = "--get-regexp" ]; then printf '%s\\n' "$PWD" >> "${logPath}"; break; fi`,
              "done",
              `exec "${realGit}" "$@"`,
              "",
            ]
          : [
              "#!/bin/sh",
              `printf '%s\\t%s\\n' "$(pwd -P)" "$*" >> "${logPath}"`,
              `exec "${realGit}" "$@"`,
              "",
            ];
      const shimPath = path.join(shimDir, "git");
      writeFileSync(shimPath, body.join("\n"), "utf8");
      chmodSync(shimPath, 0o755);
      return {
        env: { ...baseEnv, PATH: `${shimDir}:${baseEnv.PATH ?? ""}` },
        readLog: () =>
          existsSync(logPath)
            ? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean)
            : [],
      };
    };

    const baseDir = makeTempDir("linger-git-rce-3379-r3-inc-");
    const fakeHome = path.join(baseDir, "home");
    const xdgConfig = path.join(fakeHome, ".config");
    mkdirSync(path.join(xdgConfig, "git"), { recursive: true });

    // Benign global ~/.gitconfig with both a present and a nonexistent include.path.
    writeFileSync(
      path.join(fakeHome, "present-global.gitconfig"),
      "[user]\n\tname = Global User\n",
      "utf8",
    );
    writeFileSync(
      path.join(fakeHome, ".gitconfig"),
      "[include]\n\tpath = ./present-global.gitconfig\n\tpath = ./missing-global-3379.gitconfig\n",
      "utf8",
    );
    const userEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      XDG_CONFIG_HOME: xdgConfig,
    };

    const service = new HerdrCoreWorktreeService({
      stateDir: path.join(baseDir, "wt-state"),
      env: userEnv,
      detectPr: async () => null,
    });
    const bridge = new HerdrCoreLocalBridge({ worktreeService: service });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    const authHeaders = { authorization: `Bearer ${bridge.token()}` };

    const assertBlocked403 = async (repoDir: string, label: string) => {
      expect(
        await inspectWorkspaceGit(makeWorkspaceRoot(repoDir, `ws_${label}`), {
          env: userEnv,
        }),
        `inspectWorkspaceGit(${label})`,
      ).toMatchObject({ ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" });
      const resp = await fetch(
        `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(repoDir)}&include_pr=false`,
        { headers: authHeaders },
      );
      expect(resp.status, `HTTP status(${label})`).toBe(403);
      expect(await resp.text(), `HTTP body(${label})`).toContain(
        "UNSAFE_GIT_CONFIG",
      );
    };

    // 1-3. Relative nonexistent, absolute nonexistent, and empty repo-local include.path -> 403 UNSAFE_GIT_CONFIG.
    const absMissing = path
      .join(baseDir, "abs-does-not-exist-3379.gitconfig")
      .split(path.sep)
      .join("/");
    for (const [name, snippet] of [
      ["rel-missing", "\n[include]\n\tpath = ./does-not-exist.gitconfig\n"],
      ["abs-missing", `\n[include]\n\tpath = ${absMissing}\n`],
      [
        "tilde-missing",
        "\n[include]\n\tpath = ~/does-not-exist-3379.gitconfig\n",
      ],
      ["empty-inc", "\n[include]\n\tpath =\n"],
    ] as const) {
      const r = initRepo(baseDir, name, userEnv);
      writeFileSync(path.join(r, ".git", "config"), snippet, {
        flag: "a",
        encoding: "utf8",
      });
      await assertBlocked403(r, name);
    }

    // 4. Symlink repo-local include.path -> 403 UNSAFE_GIT_CONFIG (POSIX).
    if (process.platform !== "win32") {
      const symRepo = initRepo(baseDir, "sym-inc", userEnv);
      const realTarget = path.join(baseDir, "real-local.gitconfig");
      const symTarget = path.join(baseDir, "sym-local.gitconfig");
      writeFileSync(realTarget, "[user]\n\tname = Real\n", "utf8");
      symlinkSync(realTarget, symTarget);
      writeFileSync(
        path.join(symRepo, ".git", "config"),
        `\n[include]\n\tpath = ${symTarget}\n`,
        { flag: "a", encoding: "utf8" },
      );
      await assertBlocked403(symRepo, "symlink_inc");
    }

    // 5. Existing regular relative repo-local include.path passes; nested missing fails closed.
    const validLocalRepo = initRepo(baseDir, "valid-local-inc", userEnv);
    const nestedLocalInc = path.join(
      validLocalRepo,
      ".git",
      "valid-local.gitconfig",
    );
    writeFileSync(nestedLocalInc, "[user]\n\tname = Local Valid\n", "utf8");
    writeFileSync(
      path.join(validLocalRepo, ".git", "config"),
      "\n[include]\n\tpath = ./valid-local.gitconfig\n",
      { flag: "a", encoding: "utf8" },
    );
    const validResp = await fetch(
      `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(validLocalRepo)}&include_pr=false`,
      { headers: authHeaders },
    );
    expect(validResp.status).toBe(200);
    writeFileSync(
      nestedLocalInc,
      "\n[include]\n\tpath = ./nested-missing.gitconfig\n",
      { flag: "a", encoding: "utf8" },
    );
    await assertBlocked403(validLocalRepo, "nested_missing");

    // 6. Ordinary repo with global ~/.gitconfig include.path stays HTTP 200 with <= 1 config probe.
    const ordinaryRepo = initRepo(baseDir, "ordinary-global-inc", userEnv);
    writeFileSync(path.join(ordinaryRepo, "ok.txt"), "hello\n", "utf8");
    runSetupGit(ordinaryRepo, ["add", "ok.txt"], userEnv);
    runSetupGit(ordinaryRepo, ["commit", "-m", "initial"], userEnv);

    if (process.platform !== "win32") {
      const shim = createPosixGitShim(baseDir, "inc-probes", "probes", userEnv);
      const shimmedService = new HerdrCoreWorktreeService({
        stateDir: path.join(baseDir, "wt-state-shim"),
        env: shim.env,
        detectPr: async () => null,
      });
      const shimmedBridge = new HerdrCoreLocalBridge({
        worktreeService: shimmedService,
      });
      const shimmedPort = await shimmedBridge.start();
      cleanups.push(() => shimmedBridge.stop());

      const okResp = await fetch(
        `http://127.0.0.1:${shimmedPort}/herdr-core/worktrees/status?path=${encodeURIComponent(ordinaryRepo)}&include_pr=false`,
        { headers: { authorization: `Bearer ${shimmedBridge.token()}` } },
      );
      expect(okResp.status).toBe(200);
      expect(
        ((await okResp.json()) as { readonly is_git: boolean }).is_git,
      ).toBe(true);
      expect(shim.readLog().length).toBe(1);
    }
  });

  it("R3 Finding 2: classifies dangling .git pointer with zero git subprocess spawns and returns 500 GIT_FAILED on removeWorktree", async () => {
    const baseDir = makeTempDir("linger-git-rce-3379-r3-dangling-");
    const repoDir = initRepo(baseDir, "dangling-wt-repo");
    const stateDir = path.join(baseDir, "wt-state");
    const wtRoot = path.join(baseDir, "worktrees");

    writeFileSync(path.join(repoDir, "README.md"), "# repo\n", "utf8");
    runSetupGit(repoDir, ["add", "README.md"]);
    runSetupGit(repoDir, ["commit", "-m", "initial"]);

    const setupService = new HerdrCoreWorktreeService({
      stateDir,
      detectPr: async () => null,
    });
    const created = await setupService.createWorktree({
      repo_path: repoDir,
      branch: "linger/dangling-check",
      worktree_root: wtRoot,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const wtDir = realpathSync.native(created.data.path);

    // Valid linked worktree is NOT broken and still runs its single probe.
    expect(await hasBrokenGitDirFile(wtDir)).toBe(false);
    const validSession = createGitHardeningSession();
    expect(
      (
        await probeDynamicGitConfigOverrides(wtDir, {
          probeSession: validSession,
        })
      ).ok,
    ).toBe(true);
    expect(validSession.probeSpawns).toBe(1);

    // Corrupt linked worktree .git pointer to a nonexistent gitdir target.
    writeFileSync(
      path.join(wtDir, ".git"),
      "gitdir: /nonexistent/target\n",
      "utf8",
    );
    expect(await hasBrokenGitDirFile(wtDir)).toBe(true);

    let shimmedEnv: NodeJS.ProcessEnv = process.env;
    let allSpawnsLog: string | undefined;
    if (process.platform !== "win32") {
      const realGit = execFileSync("which", ["git"], {
        encoding: "utf8",
      }).trim();
      const shimDir = path.join(baseDir, "dangling-git-shim");
      allSpawnsLog = path.join(baseDir, "all-git-spawns.log");
      mkdirSync(shimDir, { recursive: true });
      const shimPath = path.join(shimDir, "git");
      writeFileSync(
        shimPath,
        `#!/bin/sh\nprintf '%s\\t%s\\n' "$(pwd -P)" "$*" >> "${allSpawnsLog}"\nexec "${realGit}" "$@"\n`,
        "utf8",
      );
      chmodSync(shimPath, 0o755);
      shimmedEnv = {
        ...process.env,
        PATH: `${shimDir}:${process.env.PATH ?? ""}`,
      };
    }
    const readSpawns = () =>
      allSpawnsLog && existsSync(allSpawnsLog)
        ? readFileSync(allSpawnsLog, "utf8").trim().split("\n").filter(Boolean)
        : [];

    // 1. Direct probe, hardened runner, workspace inspector, and inspectStatus execute 0 git spawns.
    const directSession = createGitHardeningSession();
    expect(
      await probeDynamicGitConfigOverrides(wtDir, {
        env: shimmedEnv,
        probeSession: directSession,
      }),
    ).toMatchObject({ ok: false, invalidGitDir: true });
    expect(directSession.probeSpawns).toBe(0);

    const directRun = await runHardenedGitWithStderr(wtDir, ["status"], {
      timeoutMs: 3_000,
      maxBuffer: 64 * 1024,
      env: shimmedEnv,
      probeSession: directSession,
    });
    expect(directRun.ok).toBe(false);
    if (!directRun.ok) expect(directRun.blocked).toBeUndefined();
    expect(directSession.probeSpawns).toBe(0);

    const wsSession = createGitHardeningSession();
    const inspected = await inspectWorkspaceGit(
      makeWorkspaceRoot(wtDir, "ws_dangling"),
      { env: shimmedEnv, probeSession: wsSession },
    );
    expect(inspected.ok && inspected.data.is_git).toBe(false);
    expect(wsSession.probeSpawns).toBe(0);

    const service = new HerdrCoreWorktreeService({
      stateDir,
      env: shimmedEnv,
      detectPr: async () => null,
    });
    const statusRes = await service.inspectStatus(wtDir, { includePr: false });
    expect(statusRes.ok && statusRes.data.is_git).toBe(false);
    expect(readSpawns()).toEqual([]);

    // 2. removeWorktree returns 500 GIT_FAILED with 0 git spawns inside the dangling worktree.
    const rmRes = await service.removeWorktree({
      repo_path: repoDir,
      path: wtDir,
      force: false,
    });
    expect(rmRes).toMatchObject({ ok: false, status: 500, code: "GIT_FAILED" });
    expect(existsSync(wtDir)).toBe(true);
    expect(
      readSpawns().filter((line) => line.startsWith(`${wtDir}\t`)),
    ).toEqual([]);
    expect(
      readSpawns().filter(
        (line) =>
          line.includes(" status ") || line.includes(" worktree remove "),
      ),
    ).toEqual([]);
  });
});
