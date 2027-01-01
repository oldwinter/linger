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

function makeUserEnv(home: string, xdg: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: xdg,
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

function commitFiles(
  repoDir: string,
  files: Readonly<Record<string, string>>,
  env?: NodeJS.ProcessEnv,
  extraArgs: readonly string[] = [],
): void {
  const names = Object.keys(files);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(repoDir, name), content);
  }
  runSetupGit(repoDir, [...extraArgs, "add", ...names], env);
  runSetupGit(repoDir, [...extraArgs, "commit", "-m", "commit"], env);
}

function createPosixGitShim(
  dir: string,
  name: string,
  mode: "probes" | "all",
  baseEnv: NodeJS.ProcessEnv = process.env,
) {
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const shimDir = path.join(dir, `${name}-bin`);
  const logPath = path.join(dir, `${name}.log`);
  mkdirSync(shimDir, { recursive: true });
  const line =
    mode === "probes"
      ? `for arg in "$@"; do if [ "$arg" = "--get-regexp" ]; then printf '%s\\n' "$PWD" >> "${logPath}"; break; fi; done`
      : `printf '%s\\t%s\\n' "$(pwd -P)" "$*" >> "${logPath}"`;
  const shimPath = path.join(shimDir, "git");
  writeFileSync(shimPath, `#!/bin/sh\n${line}\nexec "${realGit}" "$@"\n`);
  chmodSync(shimPath, 0o755);
  return {
    env: { ...baseEnv, PATH: `${shimDir}:${baseEnv.PATH ?? ""}` },
    readLog: () =>
      existsSync(logPath)
        ? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean)
        : [],
  };
}

describe("Issue #3379 R2: compatibility, error consistency, and per-request probe caching", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  const maybeAllGitShim = (dir: string, name: string) =>
    process.platform !== "win32" ? createPosixGitShim(dir, name, "all") : null;

  function makeTempDir(prefix = "linger-git-rce-3379-r2-"): string {
    const dir = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), prefix)),
    );
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  const newService = (stateDir: string, env?: NodeJS.ProcessEnv) =>
    new HerdrCoreWorktreeService({
      stateDir,
      ...(env ? { env } : {}),
      detectPr: async () => null,
    });

  const getStatus = (port: number, token: string, targetPath: string) =>
    fetch(
      `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(targetPath)}&include_pr=false`,
      { headers: { authorization: `Bearer ${token}` } },
    );

  async function startBridge(service: HerdrCoreWorktreeService) {
    const bridge = new HerdrCoreLocalBridge({ worktreeService: service });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    return { bridge, port };
  }

  const postRemove = (port: number, token: string, payload: unknown) =>
    fetch(`http://127.0.0.1:${port}/herdr-core/worktrees/remove`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });

  async function assertDanglingRemoveFails500(
    service: HerdrCoreWorktreeService,
    payloads: readonly {
      readonly repo_path?: string;
      readonly path: string;
      readonly force: false;
    }[],
  ) {
    const { bridge, port } = await startBridge(service);
    for (const payload of payloads) {
      expect(await service.removeWorktree(payload)).toMatchObject({
        ok: false,
        status: 500,
        code: "GIT_FAILED",
      });
      const resp = await postRemove(port, bridge.token(), payload);
      expect(resp.status).toBe(500);
      expect(await resp.text()).toContain("GIT_FAILED");
    }
  }

  it("Finding 1: preserves user global core.attributesFile (*.cmd text eol=crlf) while neutralizing repo-local core.attributesFile and global drivers", async () => {
    // Unit-level scope checks on parseScopedDangerousGitConfigOverrides.
    for (const [scope, expected] of [
      ["global", false],
      ["system", false],
      ["local", true],
      ["worktree", true],
      ["submodule", true],
    ] as const) {
      const res = parseScopedDangerousGitConfigOverrides(
        Buffer.from(`${scope}\0core.attributesfile\0`, "utf8"),
      );
      expect(res.ok, `scope=${scope}`).toBe(true);
      if (res.ok)
        expect(res.args.includes("core.attributesFile=")).toBe(expected);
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

    const userEnv = makeUserEnv(fakeHome, xdgConfig);

    const repoDir = initRepo(baseDir, "global-attrs-repo", userEnv);
    // Commit using clean git config (no filter) so blob in repo has normalized LF.
    commitFiles(
      repoDir,
      { "build.cmd": "@echo off\r\necho hello\r\n", "note.txt": "initial\n" },
      userEnv,
      [
        "-c",
        "filter.globalpwn.clean=",
        "-c",
        "filter.globalpwn.smudge=",
        "-c",
        "filter.globalpwn.required=false",
      ],
    );
    expect(existsSync(globalDriverMarker)).toBe(false);

    const service = newService(path.join(baseDir, "wt-state"), userEnv);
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

    expect(
      await service.inspectStatus(created.data.path, { includePr: false }),
    ).toMatchObject({ ok: true, data: { is_git: true, dirty_count: 0 } });

    const wtWs = makeWorkspaceRoot(created.data.path, "ws_global_crlf");
    expect(await inspectWorkspaceGit(wtWs, { env: userEnv })).toMatchObject({
      ok: true,
      data: { dirty_count: 0 },
    });
    expect(await summarizeWorkspace(wtWs, { env: userEnv })).toMatchObject({
      is_git: true,
      dirty_count: 0,
    });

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
    writeFileSync(localAttrsPath, "*.sh text eol=crlf\n");
    commitFiles(localAttrsRepo, { "run.sh": "#!/bin/sh\necho hi\n" }, userEnv);
    runSetupGit(
      localAttrsRepo,
      ["config", "core.attributesFile", localAttrsPath],
      userEnv,
    );

    const localProbe = await probeDynamicGitConfigOverrides(localAttrsRepo, {
      env: userEnv,
    });
    expect(localProbe.ok).toBe(true);
    if (localProbe.ok)
      expect(localProbe.args).toContain("core.attributesFile=");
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
    );
    const xdgEnv = makeUserEnv(xdgHome, xdgDir);
    const xdgRepo = initRepo(baseDir, "xdg-attrs-repo", xdgEnv);
    commitFiles(xdgRepo, { "run.cmd": "echo 1\r\necho 2\r\n" }, xdgEnv);
    const xdgService = newService(path.join(baseDir, "xdg-wt-state"), xdgEnv);
    const xdgWt = await xdgService.createWorktree({
      repo_path: xdgRepo,
      branch: "linger/xdg-crlf",
      worktree_root: path.join(baseDir, "worktrees"),
    });
    expect(xdgWt.ok).toBe(true);
    if (xdgWt.ok) {
      const cmdPath = path.join(xdgWt.data.path, "run.cmd");
      expect(readFileSync(cmdPath, "utf8")).toBe("echo 1\r\necho 2\r\n");
      utimesSync(cmdPath, futureTime, futureTime);
      expect(
        await xdgService.inspectStatus(xdgWt.data.path, { includePr: false }),
      ).toMatchObject({ ok: true, data: { dirty_count: 0 } });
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
    expect(await inspectWorkspaceGit(plainWs, { env: noGitEnv })).toMatchObject(
      { ok: true, data: { is_git: false } },
    );
    expect((await summarizeWorkspace(plainWs, { env: noGitEnv })).is_git).toBe(
      false,
    );

    // Also verify default process.env path via vi.stubEnv.
    vi.stubEnv("PATH", emptyBinDir);
    if (process.platform === "win32") vi.stubEnv("Path", emptyBinDir);
    expect(await inspectWorkspaceGit(plainWs, {})).toMatchObject({
      ok: true,
      data: { is_git: false },
    });
    expect((await summarizeWorkspace(plainWs)).is_git).toBe(false);
    vi.unstubAllEnvs();

    // 2. Live HTTP GET /herdr-core/worktrees/status returns HTTP 200 with is_git=false (NOT 403 UNSAFE_GIT_CONFIG).
    const service = newService(path.join(baseDir, "wt-state"), noGitEnv);
    const { bridge, port } = await startBridge(service);
    const resp = await getStatus(port, bridge.token(), plainDir);
    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({ is_git: false });

    // 3. Nonexistent cwd with missing git MUST STILL fail closed (cannot distinguish ENOENT source).
    const missingDir = path.join(baseDir, "does-not-exist");
    expect(
      (await probeDynamicGitConfigOverrides(missingDir, { env: noGitEnv })).ok,
    ).toBe(false);

    // 4. Malformed .git/config with git present MUST still fail closed with 403 UNSAFE_GIT_CONFIG (exit 128, not ENOENT).
    const badRepo = initRepo(baseDir, "malformed-cfg-repo");
    writeFileSync(path.join(badRepo, ".git", "config"), "\n[broken\n", {
      flag: "a",
    });
    expect(
      await inspectWorkspaceGit(
        makeWorkspaceRoot(badRepo, "ws_malformed_cfg"),
        {},
      ),
    ).toMatchObject({ ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" });
  });

  it("Finding 3: returns consistent 403 UNSAFE_GIT_CONFIG on status and removeWorktree for linked config.worktree includeIf, and neutralizes linked worktree filters on removal", async () => {
    const baseDir = makeTempDir();
    const repoDir = initRepo(baseDir, "wt-config-repo");
    const stateDir = path.join(baseDir, "wt-state");
    const wtRoot = path.join(baseDir, "worktrees");

    commitFiles(repoDir, {
      ".gitattributes": "*.txt filter=wtclean\n",
      "file.txt": "hello\n",
    });
    runSetupGit(repoDir, ["config", "extensions.worktreeConfig", "true"]);

    const service = newService(stateDir);
    const { bridge, port } = await startBridge(service);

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
    writeFileSync(incCfg, "[user]\n\temail = wt@example.com\n");
    writeFileSync(
      path.join(wtGitDir, "config.worktree"),
      `[includeIf "onbranch:linger/**"]\n\tpath = ${incCfg.split(path.sep).join("/")}\n`,
    );

    // Status on linked worktree returns 403 UNSAFE_GIT_CONFIG.
    const statusResp = await getStatus(
      port,
      bridge.token(),
      createdIncludeIf.data.path,
    );
    expect(statusResp.status).toBe(403);
    expect(await statusResp.text()).toContain("UNSAFE_GIT_CONFIG");

    // Normal and force removeWorktree via main repo MUST return 403 UNSAFE_GIT_CONFIG (NOT 500 GIT_FAILED).
    for (const force of [false, true]) {
      expect(
        await service.removeWorktree({
          repo_path: repoDir,
          path: createdIncludeIf.data.path,
          force,
        }),
      ).toMatchObject({ ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" });
    }

    // Live HTTP POST /herdr-core/worktrees/remove returns 403 UNSAFE_GIT_CONFIG.
    const rmHttpResp = await postRemove(port, bridge.token(), {
      repo_path: repoDir,
      path: createdIncludeIf.data.path,
      force: false,
    });
    expect(rmHttpResp.status).toBe(403);
    expect(await rmHttpResp.text()).toContain("UNSAFE_GIT_CONFIG");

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
    const oldTime = new Date(1_000_000_000_000);
    utimesSync(
      path.join(createdFilterWt.data.path, "file.txt"),
      oldTime,
      oldTime,
    );

    expect(
      (
        await service.removeWorktree({
          repo_path: repoDir,
          path: createdFilterWt.data.path,
          force: false,
          delete_branch: true,
        })
      ).ok,
    ).toBe(true);
    expect(existsSync(filterMarker)).toBe(false);
  });

  it("Finding 4: executes <= 1 dynamic git config probe per worktree cwd per HTTP /herdr-core/worktrees/status request with zero cross-request caching", async () => {
    const baseDir = makeTempDir();
    const repoDir = initRepo(baseDir, "probe-cache-repo");
    const stateDir = path.join(baseDir, "wt-state");

    commitFiles(repoDir, {
      "a.ts": "export const a = 1;\n",
      "b.ts": "export const b = 1;\n",
    });
    writeFileSync(path.join(repoDir, "a.ts"), "export const a = 2;\n");
    writeFileSync(path.join(repoDir, "untracked.ts"), "export {};\n");

    // 1. Direct session counter checks on inspectWorkspaceGit and summarizeWorkspace.
    const ws = makeWorkspaceRoot(repoDir, "ws_probe_count");
    const inspectSession = createGitHardeningSession();
    expect(
      (await inspectWorkspaceGit(ws, { probeSession: inspectSession })).ok,
    ).toBe(true);
    expect(inspectSession.probeSpawns).toBe(1);

    const summarySession = createGitHardeningSession();
    expect(
      (await summarizeWorkspace(ws, { probeSession: summarySession })).is_git,
    ).toBe(true);
    expect(summarySession.probeSpawns).toBe(1);

    // 2. End-to-end live HTTP /herdr-core/worktrees/status probe-spawn count via a real git wrapper shim (POSIX).
    if (process.platform !== "win32") {
      const shim = createPosixGitShim(baseDir, "git-shim", "probes");
      const { bridge, port } = await startBridge(
        newService(stateDir, shim.env),
      );

      // Request 1: must execute strictly 1 dynamic config probe across all 7 git invocations!
      const resp1 = await getStatus(port, bridge.token(), repoDir);
      expect(resp1.status).toBe(200);
      expect(await resp1.json()).toMatchObject({
        is_git: true,
        dirty_count: 2,
      });
      expect(shim.readLog().length).toBe(1);

      // Request 2 (second benign request) MUST run a fresh probe (ZERO cross-request caching!).
      const resp1b = await getStatus(port, bridge.token(), repoDir);
      expect(resp1b.status).toBe(200);
      expect(shim.readLog().length).toBe(2);

      // Mutate .git/config between requests to inject a repo-local includeIf:
      // Request 3 MUST fail closed immediately with 403 and zero additional git config spawns.
      runSetupGit(repoDir, [
        "config",
        "includeIf.onbranch:main.path",
        path.join(baseDir, "later.gitconfig"),
      ]);
      const resp2 = await getStatus(port, bridge.token(), repoDir);
      expect(resp2.status).toBe(403);
      expect(await resp2.text()).toContain("UNSAFE_GIT_CONFIG");
      expect(shim.readLog().length).toBe(2);
    }
  });

  it("R3 Finding 1: fails closed (403 UNSAFE_GIT_CONFIG) on nonexistent or symlink repo-local include.path while allowing valid local/global include.path with <= 1 probe on ordinary repos", async () => {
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
    const userEnv = makeUserEnv(fakeHome, xdgConfig);

    const service = newService(path.join(baseDir, "wt-state"), userEnv);
    const { bridge, port } = await startBridge(service);

    const assertBlocked403 = async (repoDir: string, label: string) => {
      expect(
        await inspectWorkspaceGit(makeWorkspaceRoot(repoDir, `ws_${label}`), {
          env: userEnv,
        }),
        `inspectWorkspaceGit(${label})`,
      ).toMatchObject({ ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" });
      const resp = await getStatus(port, bridge.token(), repoDir);
      expect(resp.status, `HTTP status(${label})`).toBe(403);
      expect(await resp.text(), `HTTP body(${label})`).toContain(
        "UNSAFE_GIT_CONFIG",
      );
    };

    const append = (p: string, s: string) => writeFileSync(p, s, { flag: "a" });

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
      append(path.join(r, ".git", "config"), snippet);
      await assertBlocked403(r, name);
    }

    // 4. Symlink repo-local include.path -> 403 UNSAFE_GIT_CONFIG (POSIX).
    if (process.platform !== "win32") {
      const symRepo = initRepo(baseDir, "sym-inc", userEnv);
      const realTarget = path.join(baseDir, "real-local.gitconfig");
      const symTarget = path.join(baseDir, "sym-local.gitconfig");
      writeFileSync(realTarget, "[user]\n\tname = Real\n");
      symlinkSync(realTarget, symTarget);
      append(
        path.join(symRepo, ".git", "config"),
        `\n[include]\n\tpath = ${symTarget}\n`,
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
    writeFileSync(nestedLocalInc, "[user]\n\tname = Local Valid\n");
    append(
      path.join(validLocalRepo, ".git", "config"),
      "\n[include]\n\tpath = ./valid-local.gitconfig\n",
    );
    expect((await getStatus(port, bridge.token(), validLocalRepo)).status).toBe(
      200,
    );
    append(
      nestedLocalInc,
      "\n[include]\n\tpath = ./nested-missing.gitconfig\n",
    );
    await assertBlocked403(validLocalRepo, "nested_missing");

    // 6. Ordinary repo with global ~/.gitconfig include.path stays HTTP 200 with <= 1 config probe.
    const ordinaryRepo = initRepo(baseDir, "ordinary-global-inc", userEnv);
    commitFiles(ordinaryRepo, { "ok.txt": "hello\n" }, userEnv);

    if (process.platform !== "win32") {
      const shim = createPosixGitShim(baseDir, "inc-probes", "probes", userEnv);
      const { bridge: sb, port: sp } = await startBridge(
        newService(path.join(baseDir, "wt-state-shim"), shim.env),
      );
      const okResp = await getStatus(sp, sb.token(), ordinaryRepo);
      expect(okResp.status).toBe(200);
      expect(await okResp.json()).toMatchObject({ is_git: true });
      expect(shim.readLog().length).toBe(1);
    }
  });

  it("R3 Finding 2: classifies dangling .git pointer with zero git subprocess spawns and returns 500 GIT_FAILED on removeWorktree", async () => {
    const baseDir = makeTempDir("linger-git-rce-3379-r3-dangling-");
    const repoDir = initRepo(baseDir, "dangling-wt-repo");
    const stateDir = path.join(baseDir, "wt-state");
    const wtRoot = path.join(baseDir, "worktrees");
    commitFiles(repoDir, { "README.md": "# repo\n" });

    const setupService = newService(stateDir);
    const created = await setupService.createWorktree({
      repo_path: repoDir,
      branch: "linger/dangling-check",
      worktree_root: wtRoot,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const wtDir = realpathSync.native(created.data.path);
    const unmanagedWtRaw = path.join(wtRoot, "unmanaged-dangling");
    runSetupGit(repoDir, [
      "worktree",
      "add",
      "-b",
      "linger/unmanaged-dangling",
      unmanagedWtRaw,
    ]);
    const unmanagedWtDir = realpathSync.native(unmanagedWtRaw);

    const validSession = createGitHardeningSession();
    expect(await hasBrokenGitDirFile(wtDir)).toBe(false);
    expect(
      await probeDynamicGitConfigOverrides(wtDir, {
        probeSession: validSession,
      }),
    ).toMatchObject({ ok: true });
    expect(validSession.probeSpawns).toBe(1);

    // Corrupt linked worktree .git pointers to a nonexistent gitdir target.
    for (const dir of [wtDir, unmanagedWtDir]) {
      writeFileSync(path.join(dir, ".git"), "gitdir: /nonexistent/target\n");
    }
    expect(await hasBrokenGitDirFile(wtDir)).toBe(true);

    const shim = maybeAllGitShim(baseDir, "all-git-spawns");
    const shimmedEnv = shim?.env ?? process.env;
    const readSpawns = () => shim?.readLog() ?? [];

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
    expect(
      await inspectWorkspaceGit(makeWorkspaceRoot(wtDir, "ws_dangling"), {
        env: shimmedEnv,
        probeSession: wsSession,
      }),
    ).toMatchObject({ ok: true, data: { is_git: false } });
    expect(wsSession.probeSpawns).toBe(0);

    const service = newService(stateDir, shimmedEnv);
    expect(
      await service.inspectStatus(wtDir, { includePr: false }),
    ).toMatchObject({ ok: true, data: { is_git: false } });
    expect(readSpawns()).toEqual([]);

    // 2. Non-force removeWorktree (explicit repo_path + ledger lookup + HTTP) executes 0 total git spawns.
    await assertDanglingRemoveFails500(service, [
      { repo_path: repoDir, path: wtDir, force: false },
      { path: wtDir, force: false },
      { repo_path: repoDir, path: unmanagedWtDir, force: false },
    ]);
    expect(existsSync(wtDir)).toBe(true);
    expect(readSpawns()).toEqual([]);

    // 3. Path/repo validation still rejects disallowed/unrelated dangling dirs before 500 GIT_FAILED.
    expect(
      await service.removeWorktree({
        repo_path: "/",
        path: wtDir,
        force: false,
      }),
    ).toMatchObject({ ok: false, status: 403, code: "SENSITIVE_FILE_BLOCKED" });
    const unrelatedDir = path.join(baseDir, "unrelated-dangling");
    mkdirSync(unrelatedDir, { recursive: true });
    writeFileSync(
      path.join(unrelatedDir, ".git"),
      "gitdir: /nonexistent/other\n",
    );
    expect(
      await service.removeWorktree({ path: unrelatedDir, force: false }),
    ).toMatchObject({ ok: false, status: 400, code: "NOT_GIT_REPO" });
    expect(readSpawns()).toEqual([]);
    expect(
      await service.removeWorktree({
        repo_path: repoDir,
        path: unrelatedDir,
        force: false,
      }),
    ).toMatchObject({ ok: false, status: 404, code: "NOT_FOUND" });
  });

  function initModeRepo(
    modeDir: string,
    opts: { readonly separate?: boolean; readonly coreWorktree?: boolean },
  ) {
    const repoRaw = path.join(modeDir, "repo");
    const dataRaw = path.join(modeDir, "gitdata");
    mkdirSync(modeDir, { recursive: true });
    runSetupGit(
      modeDir,
      opts.separate
        ? ["init", "-b", "main", `--separate-git-dir=${dataRaw}`, repoRaw]
        : ["init", "-b", "main", repoRaw],
    );
    const repoDir = realpathSync.native(repoRaw);
    const commonDir = opts.separate
      ? realpathSync.native(dataRaw)
      : path.join(repoDir, ".git");
    runSetupGit(repoDir, ["config", "commit.gpgsign", "false"]);
    commitFiles(repoDir, { "README.md": "# test\n" });
    if (opts.coreWorktree)
      runSetupGit(repoDir, ["config", "core.worktree", repoDir]);
    return {
      repoDir,
      commonDir,
      stateDir: path.join(modeDir, "wt-state"),
      wtRoot: path.join(modeDir, "worktrees"),
    };
  }

  it("R5: handles --separate-git-dir dangling worktree removal via ledger, returned repo_path, repo, and gitdir with 500 GIT_FAILED and 0 git spawns", async () => {
    const baseDir = makeTempDir("linger-git-rce-3379-r5-sep-");
    for (const withCoreWorktree of [false, true]) {
      const modeDir = path.join(baseDir, withCoreWorktree ? "cw" : "default");
      const m = initModeRepo(modeDir, {
        separate: true,
        coreWorktree: withCoreWorktree,
      });
      const addWt = (branch: string) =>
        newService(m.stateDir).createWorktree({
          repo_path: m.repoDir,
          branch,
          worktree_root: m.wtRoot,
        });
      let wtDir: string;
      let siblingWtPath: string;
      let returnedRepoPath: string;
      if (withCoreWorktree) {
        const created = await addWt("linger/sep-dangling");
        const siblingWt = await addWt("linger/sep-sibling");
        expect(created.ok && siblingWt.ok).toBe(true);
        if (!created.ok || !siblingWt.ok) return;
        wtDir = realpathSync.native(created.data.path);
        siblingWtPath = siblingWt.data.path;
        returnedRepoPath = created.data.repo_path;
      } else {
        // Without bidirectional core.worktree ownership, service.createWorktree
        // must fail closed; seed linked worktrees via git to still test R5
        // dangling-worktree removal with 0 git spawns.
        expect(await addWt("linger/sep-unverified")).toMatchObject({
          ok: false,
          status: 403,
          code: "UNSAFE_GIT_CONFIG",
        });
        const wtRaw = path.join(m.wtRoot, "sep-dangling");
        const sibRaw = path.join(m.wtRoot, "sep-sibling");
        mkdirSync(m.wtRoot, { recursive: true });
        runSetupGit(m.repoDir, [
          "worktree",
          "add",
          "-b",
          "linger/sep-dangling",
          wtRaw,
        ]);
        runSetupGit(m.repoDir, [
          "worktree",
          "add",
          "-b",
          "linger/sep-sibling",
          sibRaw,
        ]);
        wtDir = realpathSync.native(wtRaw);
        siblingWtPath = realpathSync.native(sibRaw);
        const bound = await newService(m.stateDir).bindTerminal(
          wtDir,
          "term-sep-dangling",
        );
        expect(bound.ok).toBe(true);
        if (!bound.ok) return;
        returnedRepoPath = bound.data.repo_path;
      }
      writeFileSync(path.join(wtDir, ".git"), "gitdir: /nonexistent/target\n");

      const shim = maybeAllGitShim(modeDir, "sep-spawns");
      const service = newService(m.stateDir, shim?.env);
      const subDir = path.join(m.repoDir, "sub");
      mkdirSync(subDir, { recursive: true });
      await assertDanglingRemoveFails500(service, [
        { path: wtDir, force: false },
        { repo_path: returnedRepoPath, path: wtDir, force: false },
        { repo_path: m.repoDir, path: wtDir, force: false },
        { repo_path: subDir, path: wtDir, force: false },
        { repo_path: m.commonDir, path: wtDir, force: false },
        { repo_path: siblingWtPath, path: wtDir, force: false },
      ]);
      // Also verify relative gitdir pointer in <repo>/.git resolves <data>/worktrees.
      writeFileSync(path.join(m.repoDir, ".git"), "gitdir: ../gitdata\n");
      await assertDanglingRemoveFails500(service, [
        { repo_path: m.repoDir, path: wtDir, force: false },
      ]);
      expect(existsSync(wtDir)).toBe(true);
      expect(shim?.readLog() ?? []).toEqual([]);
      const unrelated = path.join(modeDir, "unrelated");
      mkdirSync(unrelated, { recursive: true });
      writeFileSync(path.join(unrelated, ".git"), "gitdir: /nonexistent/x\n");
      expect(
        await service.removeWorktree({
          repo_path: m.commonDir,
          path: unrelated,
          force: false,
        }),
      ).toMatchObject(
        withCoreWorktree
          ? { ok: false, status: 404, code: "NOT_FOUND" }
          : { ok: false, status: 400, code: "NOT_GIT_REPO" },
      );
    }
  });

  it("R6/R7: skips unreadable registry/HEAD and Git-invalid decoy subdirs (ref: main, reftable without refs, symlink HEAD) with 500 GIT_FAILED and 0 git spawns", async () => {
    const baseDir = makeTempDir("linger-git-rce-3379-r6-");
    const canChmod = process.platform !== "win32" && process.getuid?.() !== 0;
    for (const separate of [false, true]) {
      const modeDir = path.join(baseDir, separate ? "sep" : "ord");
      const m = initModeRepo(modeDir, { separate, coreWorktree: separate });
      const aaa = path.join(m.wtRoot, "aaa");
      runSetupGit(m.repoDir, ["worktree", "add", "-b", "linger/aaa-wt", aaa]);
      const created = await newService(m.stateDir).createWorktree({
        repo_path: m.repoDir,
        branch: "linger/zzz-target",
        worktree_root: m.wtRoot,
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const wtDir = realpathSync.native(created.data.path);
      writeFileSync(path.join(wtDir, ".git"), "gitdir: /nonexistent/target\n");

      const shim = maybeAllGitShim(modeDir, "r6-spawns");
      const service = newService(m.stateDir, shim?.env);

      const refMain = "ref: refs/heads/main\n";
      const mk = (name: string, dirs: string[], head?: string) => {
        const dir = path.join(m.repoDir, name);
        for (const s of dirs) mkdirSync(path.join(dir, s), { recursive: true });
        if (head !== undefined) writeFileSync(path.join(dir, "HEAD"), head);
        return dir;
      };
      // Decoy subdirs Git 2.54 ascends past: invalid HEAD, missing refs/, ref: main, reftable without refs/, symlink HEAD.
      const decoyDirs = [
        mk("sub-decoy", ["objects"], "readme\n"),
        mk("sub-no-refs", ["objects"], refMain),
        mk("sub-bad-head", ["objects", "refs"], "readme\n"),
        mk("sub-short-ref", ["objects", "refs"], "ref: main\n"),
        mk("sub-reftable", ["objects", "reftable"], refMain),
      ];
      if (process.platform !== "win32") {
        const symSub = mk("sub-sym-head", ["objects", "refs"]);
        const headTarget = path.join(modeDir, "valid-head-target");
        writeFileSync(headTarget, refMain);
        symlinkSync(headTarget, path.join(symSub, "HEAD"));
        decoyDirs.push(symSub);
      }
      await assertDanglingRemoveFails500(
        service,
        decoyDirs.map((d) => ({ repo_path: d, path: wtDir, force: false })),
      );

      if (canChmod) {
        const badGitdir = path.join(m.commonDir, "worktrees", "aaa", "gitdir");
        expect(existsSync(badGitdir)).toBe(true);
        const badSub = mk("sub-unreadable", [""], refMain);
        const badHead = path.join(badSub, "HEAD");
        try {
          chmodSync(badGitdir, 0o000);
          chmodSync(badHead, 0o000);
          await assertDanglingRemoveFails500(service, [
            { repo_path: m.repoDir, path: wtDir, force: false },
            { path: wtDir, force: false },
            { repo_path: badSub, path: wtDir, force: false },
          ]);
        } finally {
          chmodSync(badGitdir, 0o600);
          chmodSync(badHead, 0o600);
        }
      }
      expect(existsSync(wtDir)).toBe(true);
      expect(shim?.readLog() ?? []).toEqual([]);
    }
  });
});
