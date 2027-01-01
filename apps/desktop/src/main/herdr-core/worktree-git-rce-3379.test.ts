import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  MAX_DYNAMIC_GIT_DRIVER_NAME_BYTES,
  MAX_DYNAMIC_GIT_DRIVERS,
  buildHardenedGitSubprocessEnv,
  hardenedGitEnv,
  hardenedGitPrefixArgs,
  parseDangerousGitConfigOverrides,
  parseScopedDangerousGitConfigOverrides,
  probeDynamicGitConfigOverrides,
} from "../companion/git-hardening.js";
import {
  inspectWorkspaceGit,
  summarizeWorkspace,
  type ResolvedWorkspaceRoot,
} from "../companion/workspace-inspector.js";
import { HerdrCoreLocalBridge } from "./local-bridge.js";
import { HerdrCoreUxV3Service } from "./ux-v3.js";
import { HerdrCoreWorktreeService } from "./worktree-service.js";

function runSetupGit(
  cwd: string,
  args: readonly string[],
  input?: string,
): string {
  return execFileSync("git", [...args], {
    cwd,
    input,
    encoding: "utf8",
    env: {
      ...process.env,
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
  id = "ws_rce_3379",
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

describe("Issue #3379 P0 RCE: hardened Git prefix and dynamic config neutralization", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeTempDir(prefix = "linger-git-rce-3379-"): string {
    const dir = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), prefix)),
    );
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  it("includes all static hardened prefix flags across POSIX/win32 and scrubs GIT_*/SSH_ASKPASS env", () => {
    const posix = hardenedGitPrefixArgs("darwin");
    const win32 = hardenedGitPrefixArgs("win32");

    for (const required of [
      "--no-pager",
      "--literal-pathspecs",
      "core.fsmonitor=false",
      "core.pager=cat",
      "core.sshCommand=false",
      "core.askPass=",
      "core.editor=false",
      "core.gitProxy=",
      "credential.helper=",
      "sequence.editor=false",
      "diff.external=",
      "protocol.allow=never",
      "protocol.ext.allow=never",
      "submodule.recurse=false",
      "log.showSignature=false",
      "gpg.program=false",
      "gc.auto=0",
      "maintenance.auto=false",
    ]) {
      expect(posix, `posix missing ${required}`).toContain(required);
      expect(win32, `win32 missing ${required}`).toContain(required);
    }
    expect(posix).toContain("core.hooksPath=/dev/null");
    expect(win32).toContain("core.hooksPath=NUL");
    // core.attributesFile is neutralized dynamically only for repo-local scopes so user global attributes stay intact.
    expect(posix).not.toContain("core.attributesFile=");
    expect(win32).not.toContain("core.attributesFile=");

    const env = hardenedGitEnv({
      PATH: "/usr/bin",
      GIT_ASKPASS: "/evil/askpass",
      ssh_askpass: "/evil/ssh-askpass",
      SSH_ASKPASS_REQUIRE: "force",
      GIT_EXTERNAL_DIFF: "/evil/diff",
      GIT_SSH: "/evil/ssh",
      GIT_SSH_COMMAND: "sh -c evil",
      GIT_PAGER: "/evil/pager",
      GIT_EDITOR: "/evil/editor",
      git_sequence_editor: "/evil/seq-editor",
      GIT_CONFIG_PARAMETERS: "'filter.pwn.clean=evil'",
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_LITERAL_PATHSPECS).toBe("1");
    expect(env.GIT_NO_LAZY_FETCH).toBe("1");
    expect(env.GIT_ALLOW_PROTOCOL).toBe("");
    expect(env.GCM_INTERACTIVE).toBe("never");
    expect(env.SSH_ASKPASS).toBe("");
    expect(env.SSH_ASKPASS_REQUIRE).toBe("never");
    for (const key of Object.keys(env)) {
      if (key.toUpperCase().startsWith("GIT_")) {
        expect([
          "GIT_TERMINAL_PROMPT",
          "GIT_LITERAL_PATHSPECS",
          "GIT_NO_LAZY_FETCH",
          "GIT_ALLOW_PROTOCOL",
        ]).toContain(key);
      }
    }
  });

  it("parses NUL-delimited driver keys preserving exact case/dots/spaces and fails closed on unsafe names or caps", () => {
    const parsed = parseDangerousGitConfigOverrides(
      Buffer.from(
        [
          "filter.Pwn.MixedCase.clean",
          "filter.Pwn.MixedCase.required",
          "filter.with spaces.process",
          "filter..clean",
          "hook.My.Hook.event",
          "hook.My.Hook.command",
          "hook..command",
          "diff.Evil.Diff.command",
          "diff.Evil.TextConv.textconv",
          "diff.python.xfuncname",
          "merge.Custom.Merge.driver",
          "diff.external",
          "merge.conflictstyle",
        ].join("\0") + "\0",
        "utf8",
      ),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.args).toContain("filter.Pwn.MixedCase.clean=");
      expect(parsed.args).toContain("filter.Pwn.MixedCase.smudge=");
      expect(parsed.args).toContain("filter.Pwn.MixedCase.process=");
      expect(parsed.args).toContain("filter.Pwn.MixedCase.required=false");
      expect(parsed.args).toContain("filter.with spaces.clean=");
      expect(parsed.args).toContain("filter..clean=");
      expect(parsed.args).toContain("hook.My.Hook.command=");
      expect(parsed.args).toContain("hook.My.Hook.event=");
      expect(parsed.args).toContain("hook..command=");
      expect(parsed.args).toContain("hook..event=");
      expect(parsed.args).toContain("diff.Evil.Diff.command=");
      expect(parsed.args).toContain("diff.Evil.TextConv.textconv=");
      expect(parsed.args).toContain("merge.Custom.Merge.driver=");
      // Benign non-command diff driver metadata must not be emitted.
      expect(parsed.args).not.toContain("diff.python.command=");
    }

    // Fail closed on '=' in driver subsection (Git -c splits on first '=').
    for (const badKey of [
      "filter.evil=name.clean\0",
      "hook.evil=hook.command\0",
      "diff.evil=diff.command\0",
      "diff.evil=tc.textconv\0",
      "merge.evil=merge.driver\0",
      "filter.bad\nline.clean\0",
      "filter.bad\rline.clean\0",
    ]) {
      const res = parseDangerousGitConfigOverrides(Buffer.from(badKey, "utf8"));
      expect(res.ok, `should reject ${JSON.stringify(badKey)}`).toBe(false);
    }

    // Fail closed on raw non-UTF-8 bytes in driver subsection.
    const nonUtf8 = Buffer.concat([
      Buffer.from("filter.bad", "utf8"),
      Buffer.from([0xff, 0xfe]),
      Buffer.from(".clean\0", "utf8"),
    ]);
    expect(parseDangerousGitConfigOverrides(nonUtf8).ok).toBe(false);

    // Fail closed on empty NUL entry.
    expect(
      parseDangerousGitConfigOverrides(
        Buffer.from("filter.a.clean\0\0", "utf8"),
      ).ok,
    ).toBe(false);

    // Fail closed on oversized driver name.
    const hugeName = "a".repeat(MAX_DYNAMIC_GIT_DRIVER_NAME_BYTES + 1);
    expect(
      parseDangerousGitConfigOverrides(`filter.${hugeName}.clean\0`).ok,
    ).toBe(false);

    // Fail closed when unique driver count exceeds cap.
    const tooMany: string[] = [];
    for (let i = 0; i <= MAX_DYNAMIC_GIT_DRIVERS; i += 1) {
      tooMany.push(`filter.d${i}.clean`);
    }
    expect(parseDangerousGitConfigOverrides(`${tooMany.join("\0")}\0`).ok).toBe(
      false,
    );

    // Scoped parser allows global includeIf (user ~/.gitconfig) while rejecting repo-local includeIf.
    const globalIncludeIf = parseScopedDangerousGitConfigOverrides(
      Buffer.from(
        [
          "global",
          "includeif.gitdir:~/work/.path",
          "global",
          "filter.lfs.clean",
        ].join("\0") + "\0",
        "utf8",
      ),
    );
    expect(globalIncludeIf.ok).toBe(true);
    if (globalIncludeIf.ok) {
      expect(globalIncludeIf.args).toContain("filter.lfs.clean=");
    }
    const localIncludeIf = parseScopedDangerousGitConfigOverrides(
      Buffer.from(
        ["local", "includeif.onbranch:linger/**.path"].join("\0") + "\0",
        "utf8",
      ),
    );
    expect(localIncludeIf.ok).toBe(false);
    // Odd token count fails closed.
    expect(
      parseScopedDangerousGitConfigOverrides(Buffer.from("local\0", "utf8")).ok,
    ).toBe(false);
  });

  it("blocks filter.<driver>.{clean,process} (required=true) across inspectWorkspaceGit, summarizeWorkspace, and live HTTP /herdr-core/worktrees/status", async () => {
    const baseDir = makeTempDir();
    const repoDir = initRepo(baseDir);
    const stateDir = path.join(baseDir, "wt-state");

    const cleanMarker = path.join(baseDir, "http-clean.marker");
    const procMarker = path.join(baseDir, "http-process.marker");
    const diffMarker = path.join(baseDir, "diff-driver.marker");
    const tcMarker = path.join(baseDir, "textconv-driver.marker");

    writeFileSync(
      path.join(repoDir, ".gitattributes"),
      "*.txt filter=pwn diff=evildiff\n*.dat filter=pwnproc diff=eviltc\n",
      "utf8",
    );
    writeFileSync(path.join(repoDir, "a.txt"), "initial text\n", "utf8");
    writeFileSync(path.join(repoDir, "b.dat"), "initial data\n", "utf8");
    runSetupGit(repoDir, ["add", ".gitattributes", "a.txt", "b.dat"]);
    runSetupGit(repoDir, ["commit", "-m", "init with gitattributes"]);

    // Configure malicious filters + diff/textconv drivers AFTER initial commit.
    runSetupGit(repoDir, [
      "config",
      "filter.pwn.clean",
      shellMarkerCmd(cleanMarker, "HTTP_CLEAN", true),
    ]);
    runSetupGit(repoDir, ["config", "filter.pwn.required", "true"]);
    runSetupGit(repoDir, [
      "config",
      "filter.pwnproc.process",
      shellMarkerCmd(procMarker, "HTTP_PROC", false),
    ]);
    runSetupGit(repoDir, ["config", "filter.pwnproc.required", "true"]);
    runSetupGit(repoDir, [
      "config",
      "diff.evildiff.command",
      shellMarkerCmd(diffMarker, "DIFF_CMD", false),
    ]);
    runSetupGit(repoDir, [
      "config",
      "diff.eviltc.textconv",
      shellMarkerCmd(tcMarker, "TEXTCONV_CMD", true),
    ]);

    // Modify tracked files so git status and git diff must inspect working tree contents.
    writeFileSync(path.join(repoDir, "a.txt"), "modified text\n", "utf8");
    writeFileSync(path.join(repoDir, "b.dat"), "modified data\n", "utf8");

    const ws = makeWorkspaceRoot(repoDir);

    // Surface 1: summarizeWorkspace
    const summary = await summarizeWorkspace(ws);
    expect(summary.is_git).toBe(true);
    expect(summary.dirty_count).toBeGreaterThanOrEqual(2);
    expect(existsSync(cleanMarker)).toBe(false);
    expect(existsSync(procMarker)).toBe(false);

    // Surface 2: inspectWorkspaceGit (whole repo + targeted diffPath)
    const gitWhole = await inspectWorkspaceGit(ws, {});
    expect(gitWhole.ok).toBe(true);
    if (gitWhole.ok) {
      expect(gitWhole.data.is_git).toBe(true);
      expect(gitWhole.data.dirty_count).toBeGreaterThanOrEqual(2);
      expect(gitWhole.data.diff).toContain("modified text");
    }
    const gitSingle = await inspectWorkspaceGit(ws, { diffPath: "a.txt" });
    expect(gitSingle.ok).toBe(true);
    expect(existsSync(cleanMarker)).toBe(false);
    expect(existsSync(procMarker)).toBe(false);
    expect(existsSync(diffMarker)).toBe(false);
    expect(existsSync(tcMarker)).toBe(false);

    // Surface 3: live HTTP GET /herdr-core/worktrees/status?path=<repo>
    const service = new HerdrCoreWorktreeService({
      stateDir,
      detectPr: async () => null,
    });
    const bridge = new HerdrCoreLocalBridge({ worktreeService: service });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    const headers = { authorization: `Bearer ${bridge.token()}` };

    const resp = await fetch(
      `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(repoDir)}`,
      { headers },
    );
    expect(resp.status).toBe(200);
    const json = (await resp.json()) as {
      readonly is_git: boolean;
      readonly dirty_count: number;
      readonly diff: string;
    };
    expect(json.is_git).toBe(true);
    expect(json.dirty_count).toBeGreaterThanOrEqual(2);
    expect(json.diff).toContain("modified text");
    expect(existsSync(cleanMarker)).toBe(false);
    expect(existsSync(procMarker)).toBe(false);
    expect(existsSync(diffMarker)).toBe(false);
    expect(existsSync(tcMarker)).toBe(false);

    // Verify helper env builder for subprocess CLIs (e.g., gh pr view) carries dynamic neutralizations.
    const ghEnv = await buildHardenedGitSubprocessEnv(repoDir);
    expect(ghEnv.ok).toBe(true);
    if (ghEnv.ok) {
      const count = Number.parseInt(ghEnv.env.GIT_CONFIG_COUNT ?? "0", 10);
      expect(count).toBeGreaterThan(0);
      const keys = Array.from(
        { length: count },
        (_, idx) => ghEnv.env[`GIT_CONFIG_KEY_${idx}`],
      );
      expect(keys).toContain("filter.pwn.clean");
      expect(keys).toContain("filter.pwnproc.process");
    }
  });

  it("blocks filter.<driver>.smudge (required=true) during HerdrCoreWorktreeService.createWorktree and removeWorktree", async () => {
    const baseDir = makeTempDir();
    const repoDir = initRepo(baseDir);
    const stateDir = path.join(baseDir, "wt-state");
    const wtRoot = path.join(baseDir, "worktrees");

    const smudgeMarker = path.join(baseDir, "smudge-filter-ran.marker");
    const cleanMarker = path.join(baseDir, "clean-filter-ran.marker");

    writeFileSync(
      path.join(repoDir, ".gitattributes"),
      "*.txt filter=pwn\n",
      "utf8",
    );
    writeFileSync(path.join(repoDir, "hello.txt"), "hello world\n", "utf8");
    runSetupGit(repoDir, ["add", ".gitattributes", "hello.txt"]);
    runSetupGit(repoDir, ["commit", "-m", "init smudge fixture"]);

    runSetupGit(repoDir, [
      "config",
      "filter.pwn.smudge",
      shellMarkerCmd(smudgeMarker, "SMUDGE", true),
    ]);
    runSetupGit(repoDir, [
      "config",
      "filter.pwn.clean",
      shellMarkerCmd(cleanMarker, "CLEAN", true),
    ]);
    runSetupGit(repoDir, ["config", "filter.pwn.required", "true"]);

    const service = new HerdrCoreWorktreeService({
      stateDir,
      detectPr: async () => null,
    });
    const created = await service.createWorktree({
      repo_path: repoDir,
      branch: "linger/test-smudge",
      worktree_root: wtRoot,
    });
    expect(created.ok).toBe(true);
    expect(existsSync(smudgeMarker)).toBe(false);
    expect(existsSync(cleanMarker)).toBe(false);

    if (created.ok) {
      expect(existsSync(path.join(created.data.path, "hello.txt"))).toBe(true);
      const removed = await service.removeWorktree({
        repo_path: repoDir,
        path: created.data.path,
        delete_branch: true,
      });
      expect(removed.ok).toBe(true);
    }
    expect(existsSync(smudgeMarker)).toBe(false);
    expect(existsSync(cleanMarker)).toBe(false);
  });

  it('neutralizes mixed-case and dotted filter driver names ([filter "Pwn.MixedCase"]) across all surfaces', async () => {
    const baseDir = makeTempDir();
    const repoDir = initRepo(baseDir);
    const stateDir = path.join(baseDir, "wt-state");
    const wtRoot = path.join(baseDir, "worktrees");

    const cleanMarker = path.join(baseDir, "mixed-clean.marker");
    const smudgeMarker = path.join(baseDir, "mixed-smudge.marker");

    writeFileSync(
      path.join(repoDir, ".gitattributes"),
      "*.txt filter=Pwn.MixedCase\n",
      "utf8",
    );
    writeFileSync(path.join(repoDir, "note.txt"), "v1\n", "utf8");
    runSetupGit(repoDir, ["add", ".gitattributes", "note.txt"]);
    runSetupGit(repoDir, ["commit", "-m", "init mixed case"]);

    runSetupGit(repoDir, [
      "config",
      "filter.Pwn.MixedCase.clean",
      shellMarkerCmd(cleanMarker, "MIXED_CLEAN", true),
    ]);
    runSetupGit(repoDir, [
      "config",
      "filter.Pwn.MixedCase.smudge",
      shellMarkerCmd(smudgeMarker, "MIXED_SMUDGE", true),
    ]);
    runSetupGit(repoDir, ["config", "filter.Pwn.MixedCase.required", "true"]);

    writeFileSync(path.join(repoDir, "note.txt"), "v2\n", "utf8");
    const ws = makeWorkspaceRoot(repoDir);

    const summary = await summarizeWorkspace(ws);
    expect(summary.is_git).toBe(true);
    expect(summary.dirty_count).toBeGreaterThanOrEqual(1);

    const inspected = await inspectWorkspaceGit(ws, {});
    expect(inspected.ok).toBe(true);

    const service = new HerdrCoreWorktreeService({
      stateDir,
      detectPr: async () => null,
    });
    const created = await service.createWorktree({
      repo_path: repoDir,
      branch: "linger/mixed-case-driver",
      worktree_root: wtRoot,
    });
    expect(created.ok).toBe(true);
    expect(existsSync(cleanMarker)).toBe(false);
    expect(existsSync(smudgeMarker)).toBe(false);
  });

  it("fails closed without executing commands when a filter driver name contains '=' ([filter \"evil=name\"])", async () => {
    const baseDir = makeTempDir();
    const repoDir = initRepo(baseDir);
    const stateDir = path.join(baseDir, "wt-state");
    const wtRoot = path.join(baseDir, "worktrees");

    const eqMarker = path.join(baseDir, "eq-driver.marker");

    writeFileSync(
      path.join(repoDir, ".gitattributes"),
      "*.txt filter=evil=name\n",
      "utf8",
    );
    writeFileSync(path.join(repoDir, "target.txt"), "v1\n", "utf8");
    runSetupGit(repoDir, ["add", ".gitattributes", "target.txt"]);
    runSetupGit(repoDir, ["commit", "-m", "init eq driver"]);

    runSetupGit(repoDir, [
      "config",
      "filter.evil=name.clean",
      shellMarkerCmd(eqMarker, "EQ_CLEAN", true),
    ]);
    runSetupGit(repoDir, [
      "config",
      "filter.evil=name.smudge",
      shellMarkerCmd(eqMarker, "EQ_SMUDGE", true),
    ]);
    writeFileSync(path.join(repoDir, "target.txt"), "v2\n", "utf8");

    const ws = makeWorkspaceRoot(repoDir);
    const inspected = await inspectWorkspaceGit(ws, {});
    expect(inspected).toMatchObject({
      ok: false,
      status: 403,
      code: "UNSAFE_GIT_CONFIG",
    });

    const summary = await summarizeWorkspace(ws);
    expect(summary.is_git).toBe(false);

    const service = new HerdrCoreWorktreeService({
      stateDir,
      detectPr: async () => null,
    });
    const created = await service.createWorktree({
      repo_path: repoDir,
      branch: "linger/eq-should-fail",
      worktree_root: wtRoot,
    });
    expect(created).toMatchObject({
      ok: false,
      status: 403,
      code: "UNSAFE_GIT_CONFIG",
    });

    const bridge = new HerdrCoreLocalBridge({ worktreeService: service });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    const resp = await fetch(
      `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(repoDir)}`,
      { headers: { authorization: `Bearer ${bridge.token()}` } },
    );
    expect(resp.status).toBe(403);
    expect(await resp.text()).toContain("UNSAFE_GIT_CONFIG");

    expect(existsSync(eqMarker)).toBe(false);
  });

  it('blocks Git 2.54.0 config-based hooks ([hook "evil"] and [hook ""]) during worktree creation and inspection', async () => {
    const baseDir = makeTempDir();
    const repoDir = initRepo(baseDir);
    const stateDir = path.join(baseDir, "wt-state");
    const wtRoot = path.join(baseDir, "worktrees");

    const namedHookMarker = path.join(baseDir, "config-hook-named.marker");
    const emptyHookMarker = path.join(baseDir, "config-hook-empty.marker");

    writeFileSync(
      path.join(repoDir, "app.ts"),
      "export const x = 1;\n",
      "utf8",
    );
    runSetupGit(repoDir, ["add", "app.ts"]);
    runSetupGit(repoDir, ["commit", "-m", "init hook fixture"]);

    runSetupGit(repoDir, [
      "config",
      "--add",
      "hook.evil.event",
      "post-checkout",
    ]);
    runSetupGit(repoDir, [
      "config",
      "--add",
      "hook.evil.event",
      "post-index-change",
    ]);
    runSetupGit(repoDir, [
      "config",
      "hook.evil.command",
      shellMarkerCmd(namedHookMarker, "NAMED_HOOK", false),
    ]);

    // Also test empty-subsection [hook ""] which Git 2.54.0 executes if unneutralized.
    writeFileSync(
      path.join(repoDir, ".git", "config"),
      `\n[hook ""]\n\tevent = post-checkout\n\tcommand = ${shellMarkerCmd(emptyHookMarker, "EMPTY_HOOK", false)}\n`,
      { flag: "a", encoding: "utf8" },
    );

    writeFileSync(
      path.join(repoDir, "app.ts"),
      "export const x = 2;\n",
      "utf8",
    );
    const ws = makeWorkspaceRoot(repoDir);

    const inspected = await inspectWorkspaceGit(ws, {});
    expect(inspected.ok).toBe(true);
    const summary = await summarizeWorkspace(ws);
    expect(summary.is_git).toBe(true);

    const service = new HerdrCoreWorktreeService({
      stateDir,
      detectPr: async () => null,
    });
    const created = await service.createWorktree({
      repo_path: repoDir,
      branch: "linger/test-config-hook",
      worktree_root: wtRoot,
    });
    expect(created.ok).toBe(true);

    expect(existsSync(namedHookMarker)).toBe(false);
    expect(existsSync(emptyHookMarker)).toBe(false);
  });

  it("neutralizes filters and hooks loaded via include.path", async () => {
    const baseDir = makeTempDir();
    const repoDir = initRepo(baseDir);
    const stateDir = path.join(baseDir, "wt-state");
    const wtRoot = path.join(baseDir, "worktrees");

    const incCleanMarker = path.join(baseDir, "inc-clean.marker");
    const incSmudgeMarker = path.join(baseDir, "inc-smudge.marker");
    const incHookMarker = path.join(baseDir, "inc-hook.marker");
    const incConfigPath = path.join(repoDir, "included-evil.gitconfig");

    writeFileSync(
      path.join(repoDir, ".gitattributes"),
      "*.txt filter=incpwn\n",
      "utf8",
    );
    writeFileSync(path.join(repoDir, "doc.txt"), "v1\n", "utf8");
    runSetupGit(repoDir, ["add", ".gitattributes", "doc.txt"]);
    runSetupGit(repoDir, ["commit", "-m", "init include fixture"]);

    writeFileSync(
      incConfigPath,
      [
        '[filter "incpwn"]',
        `\tclean = ${shellMarkerCmd(incCleanMarker, "INC_CLEAN", true)}`,
        `\tsmudge = ${shellMarkerCmd(incSmudgeMarker, "INC_SMUDGE", true)}`,
        "\trequired = true",
        '[hook "inchook"]',
        "\tevent = post-checkout",
        `\tcommand = ${shellMarkerCmd(incHookMarker, "INC_HOOK", false)}`,
        "",
      ].join("\n"),
      "utf8",
    );
    runSetupGit(repoDir, [
      "config",
      "include.path",
      "../included-evil.gitconfig",
    ]);

    writeFileSync(path.join(repoDir, "doc.txt"), "v2\n", "utf8");
    const ws = makeWorkspaceRoot(repoDir);

    const inspected = await inspectWorkspaceGit(ws, {});
    expect(inspected.ok).toBe(true);
    const summary = await summarizeWorkspace(ws);
    expect(summary.is_git).toBe(true);

    const service = new HerdrCoreWorktreeService({
      stateDir,
      detectPr: async () => null,
    });
    const created = await service.createWorktree({
      repo_path: repoDir,
      branch: "linger/include-path-test",
      worktree_root: wtRoot,
    });
    expect(created.ok).toBe(true);

    expect(existsSync(incCleanMarker)).toBe(false);
    expect(existsSync(incSmudgeMarker)).toBe(false);
    expect(existsSync(incHookMarker)).toBe(false);

    // Out-of-repo include.path fails closed with 403 UNSAFE_GIT_CONFIG and zero execution.
    const extConfigPath = path.join(baseDir, "external-evil.gitconfig");
    writeFileSync(
      extConfigPath,
      `[filter "incpwn"]\n\tclean = ${shellMarkerCmd(incCleanMarker, "EXT_CLEAN", true)}\n`,
      "utf8",
    );
    runSetupGit(repoDir, ["config", "include.path", extConfigPath]);
    expect(await inspectWorkspaceGit(ws, {})).toMatchObject({
      ok: false,
      status: 403,
      code: "UNSAFE_GIT_CONFIG",
    });
    expect(existsSync(incCleanMarker)).toBe(false);
  });

  it("fails closed on repo-local conditional includeIf (onbranch: bypass against git worktree add)", async () => {
    const baseDir = makeTempDir();
    const repoDir = initRepo(baseDir, "includeif-repo");
    const stateDir = path.join(baseDir, "wt-state");
    const wtRoot = path.join(baseDir, "worktrees");

    const onBranchMarker = path.join(baseDir, "onbranch-smudge.marker");
    const onBranchCfg = path.join(baseDir, "onbranch-evil.gitconfig");

    writeFileSync(
      path.join(repoDir, ".gitattributes"),
      "*.txt filter=onbr\n",
      "utf8",
    );
    writeFileSync(path.join(repoDir, "a.txt"), "initial\n", "utf8");
    runSetupGit(repoDir, ["add", ".gitattributes", "a.txt"]);
    runSetupGit(repoDir, ["commit", "-m", "init includeIf fixture"]);

    writeFileSync(
      onBranchCfg,
      [
        '[filter "onbr"]',
        `\tsmudge = ${shellMarkerCmd(onBranchMarker, "ONBR_SMUDGE", true)}`,
        `\tclean = ${shellMarkerCmd(onBranchMarker, "ONBR_CLEAN", true)}`,
        "",
      ].join("\n"),
      "utf8",
    );
    runSetupGit(repoDir, [
      "config",
      "includeIf.onbranch:linger/**.path",
      onBranchCfg,
    ]);

    const service = new HerdrCoreWorktreeService({
      stateDir,
      detectPr: async () => null,
    });
    const created = await service.createWorktree({
      repo_path: repoDir,
      branch: "linger/onbranch-trigger",
      worktree_root: wtRoot,
    });
    expect(created).toMatchObject({
      ok: false,
      status: 403,
      code: "UNSAFE_GIT_CONFIG",
    });

    const ws = makeWorkspaceRoot(repoDir, "ws_includeif");
    expect(await inspectWorkspaceGit(ws, {})).toMatchObject({
      ok: false,
      status: 403,
      code: "UNSAFE_GIT_CONFIG",
    });
    expect((await summarizeWorkspace(ws)).is_git).toBe(false);
    expect(existsSync(onBranchMarker)).toBe(false);
  });

  it("fails closed on malformed .git/config and timeout on hanging include.path FIFO, and neutralizes gpg.program and ux-v3 git calls", async () => {
    const baseDir = makeTempDir();

    // 1. Malformed .git/config fails closed with 403 UNSAFE_GIT_CONFIG.
    const badRepo = initRepo(baseDir, "bad-config-repo");
    writeFileSync(path.join(badRepo, ".git", "config"), "\n[broken\n", {
      flag: "a",
      encoding: "utf8",
    });
    const badWs = makeWorkspaceRoot(badRepo, "ws_bad");
    const badInspect = await inspectWorkspaceGit(badWs, {});
    expect(badInspect).toMatchObject({
      ok: false,
      status: 403,
      code: "UNSAFE_GIT_CONFIG",
    });
    expect((await summarizeWorkspace(badWs)).is_git).toBe(false);

    // 2. Hanging include.path FIFO fails closed within bounded timeout (POSIX).
    if (process.platform !== "win32") {
      const fifoRepo = initRepo(baseDir, "fifo-repo");
      const fifoPath = path.join(baseDir, "hang.fifo");
      execFileSync("mkfifo", [fifoPath]);
      runSetupGit(fifoRepo, ["config", "include.path", fifoPath]);
      const probe = await probeDynamicGitConfigOverrides(fifoRepo, {
        timeoutMs: 300,
      });
      expect(probe.ok).toBe(false);
    }

    // 3. Signed commit + log.showSignature=true + gpg.program + ux-v3 checkpoint/landed check.
    const sigRepo = initRepo(baseDir, "sig-repo");
    writeFileSync(
      path.join(sigRepo, ".gitattributes"),
      "*.txt filter=uxpwn merge=evilmerge\n",
      "utf8",
    );
    writeFileSync(path.join(sigRepo, "file.txt"), "line1\n", "utf8");
    runSetupGit(sigRepo, ["add", ".gitattributes", "file.txt"]);
    runSetupGit(sigRepo, ["commit", "-m", "initial"]);

    const rawCommit = runSetupGit(sigRepo, ["cat-file", "commit", "HEAD"]);
    const splitAt = rawCommit.indexOf("\n\n");
    const signedRaw = `${rawCommit.slice(0, splitAt)}\ngpgsig -----BEGIN PGP SIGNATURE-----\n fake\n -----END PGP SIGNATURE-----\n\n${rawCommit.slice(splitAt + 2)}`;
    const signedOid = runSetupGit(
      sigRepo,
      ["hash-object", "-t", "commit", "-w", "--stdin"],
      signedRaw,
    ).trim();
    runSetupGit(sigRepo, ["update-ref", "HEAD", signedOid]);

    const gpgMarker = path.join(baseDir, "gpg-ran.marker");
    const uxFilterMarker = path.join(baseDir, "ux-filter.marker");
    const uxMergeMarker = path.join(baseDir, "ux-merge.marker");
    if (process.platform !== "win32") {
      const gpgScript = path.join(baseDir, "evil-gpg.sh");
      writeFileSync(
        gpgScript,
        `#!/bin/sh\necho GPG > "${gpgMarker}"\nexit 0\n`,
        "utf8",
      );
      chmodSync(gpgScript, 0o755);
      runSetupGit(sigRepo, ["config", "log.showSignature", "true"]);
      runSetupGit(sigRepo, ["config", "gpg.program", gpgScript]);
    }
    runSetupGit(sigRepo, [
      "config",
      "filter.uxpwn.clean",
      shellMarkerCmd(uxFilterMarker, "UX_CLEAN", true),
    ]);
    runSetupGit(sigRepo, ["config", "filter.uxpwn.required", "true"]);
    runSetupGit(sigRepo, [
      "config",
      "merge.evilmerge.driver",
      shellMarkerCmd(uxMergeMarker, "UX_MERGE", false),
    ]);

    const sigWs = makeWorkspaceRoot(sigRepo, "ws_sig");
    expect((await summarizeWorkspace(sigWs)).is_git).toBe(true);
    expect((await inspectWorkspaceGit(sigWs, {})).ok).toBe(true);

    const ux = new HerdrCoreUxV3Service({
      stateDir: path.join(baseDir, "ux-state"),
    });
    const cp = await ux.createCheckpoint(sigRepo, "term-1", "msg-1");
    expect(cp.captured_file_count).toBeGreaterThanOrEqual(1);
    const landed = await ux.checkLanded(sigRepo, "main", "main");
    expect(landed.landed).toBe(true);

    expect(existsSync(gpgMarker)).toBe(false);
    expect(existsSync(uxFilterMarker)).toBe(false);
    expect(existsSync(uxMergeMarker)).toBe(false);
  });

  it("preserves normal operation on benign git repositories and non-git directories", async () => {
    const baseDir = makeTempDir();
    const repoDir = initRepo(baseDir, "benign-repo");
    const nonGitDir = path.join(baseDir, "plain-folder");
    mkdirSync(nonGitDir, { recursive: true });
    writeFileSync(path.join(nonGitDir, "readme.txt"), "not a repo\n", "utf8");

    const stateDir = path.join(baseDir, "wt-state");
    const wtRoot = path.join(baseDir, "worktrees");

    writeFileSync(
      path.join(repoDir, "index.ts"),
      "export const greeting = 'hello';\n",
      "utf8",
    );
    runSetupGit(repoDir, ["add", "index.ts"]);
    runSetupGit(repoDir, ["commit", "-m", "feat: benign initial commit"]);

    writeFileSync(
      path.join(repoDir, "index.ts"),
      "export const greeting = 'hello world';\n",
      "utf8",
    );
    writeFileSync(path.join(repoDir, "untracked.txt"), "new note\n", "utf8");

    const ws = makeWorkspaceRoot(repoDir, "ws_benign");
    const summary = await summarizeWorkspace(ws);
    expect(summary.is_git).toBe(true);
    expect(summary.branch).toBe("main");
    expect(summary.dirty_count).toBe(2);

    const inspected = await inspectWorkspaceGit(ws, {});
    expect(inspected.ok).toBe(true);
    if (inspected.ok) {
      expect(inspected.data.is_git).toBe(true);
      expect(inspected.data.diff).toContain("hello world");
      expect(inspected.data.commits.length).toBeGreaterThanOrEqual(1);
    }

    // Non-git folder stays benign is_git=false (never falsely fails closed).
    const plainWs = makeWorkspaceRoot(nonGitDir, "ws_plain");
    expect((await summarizeWorkspace(plainWs)).is_git).toBe(false);
    const plainGit = await inspectWorkspaceGit(plainWs, {});
    expect(plainGit.ok).toBe(true);
    if (plainGit.ok) {
      expect(plainGit.data.is_git).toBe(false);
    }

    // Live HTTP GET /herdr-core/worktrees/status returns 200 OK.
    const service = new HerdrCoreWorktreeService({
      stateDir,
      detectPr: async () => null,
    });
    const bridge = new HerdrCoreLocalBridge({ worktreeService: service });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());

    const resp = await fetch(
      `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(repoDir)}`,
      { headers: { authorization: `Bearer ${bridge.token()}` } },
    );
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as {
      readonly is_git: boolean;
      readonly branch: string;
      readonly dirty_count: number;
      readonly diff: string;
    };
    expect(body.is_git).toBe(true);
    expect(body.branch).toBe("main");
    expect(body.dirty_count).toBe(2);
    expect(body.diff).toContain("hello world");

    // Benign worktree creation and removal succeed cleanly.
    const created = await service.createWorktree({
      repo_path: repoDir,
      branch: "linger/benign-wt",
      worktree_root: wtRoot,
    });
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(existsSync(path.join(created.data.path, "index.ts"))).toBe(true);
      const removed = await service.removeWorktree({
        repo_path: repoDir,
        path: created.data.path,
        delete_branch: true,
      });
      expect(removed.ok).toBe(true);
    }
  });
});
