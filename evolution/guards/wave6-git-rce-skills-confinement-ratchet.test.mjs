import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  GUARD_ID,
  checkWave6GitRceSkillsConfinementRatchet,
  collectGoStringBindings,
  isGitBinaryName,
  isGitShellCommand,
  scanGoGitSpawns,
  scanJsTsGitSpawns,
} from "./wave6-git-rce-skills-confinement-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const RATCHET_CLI = path.join(
  GUARD_DIR,
  "wave6-git-rce-skills-confinement-ratchet.mjs",
);

const FIXTURE_FILES = [
  "apps/desktop/src/main/companion/git-hardening-policy.ts",
  "apps/desktop/src/main/companion/git-hardening.ts",
  "apps/desktop/src/main/companion/workspace-inspector.ts",
  "apps/desktop/src/main/herdr-core/worktree-service.ts",
  "apps/desktop/src/main/herdr-core/ux-v3.ts",
  "apps/teamhub/internal/reminder/precheck_runner.go",
  "apps/teamhub/internal/reminder/precheck_git_config_lingerx.go",
  "apps/teamhub/internal/reminder/precheck_git_policy_lingerx.go",
  "apps/teamhub/internal/reminder/precheck_git_controlfiles_lingerx.go",
  "apps/teamhub/internal/reminder/precheck_git_follow_lingerx.go",
  "apps/teamhub/internal/reminder/precheck_git_runtime_lingerx.go",
  "apps/computer/local-daemon/internal/workspace/harness_skills_link_unix.go",
  "apps/computer/local-daemon/internal/workspace/harness_skills_link_windows.go",
  "apps/computer/local-daemon/internal/workspace/codex_skills_winpath.go",
  "apps/computer/local-daemon/internal/workspace/harness_skills.go",
  "apps/computer/local-daemon/internal/linger/localskills/owner_unix.go",
  "apps/computer/local-daemon/internal/linger/localskills/owner_windows.go",
  "apps/computer/local-daemon/internal/linger/localskills/winpath.go",
  "apps/computer/local-daemon/internal/linger/localskills/inspect.go",
  "apps/computer/local-daemon/internal/linger/localskills/catalog.go",
  "apps/computer/local-daemon/internal/linger/localskills/harness_native.go",
  "apps/computer/local-daemon/internal/platform/privatefs/privatefs_windows.go",
  "apps/computer/local-daemon/internal/linger/context/filesystem_path.go",
  "apps/computer/local-daemon/internal/linger/context/skill_packages.go",
  "apps/computer/local-daemon/internal/linger/context/view_store.go",
];

function withFixtureRepo(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "linger-guard72-"));
  try {
    for (const rel of FIXTURE_FILES) {
      const dst = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, rel), dst);
    }
    return fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function writeRel(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

function mutateRel(root, rel, target, replacement) {
  const abs = path.join(root, rel);
  const before = fs.readFileSync(abs, "utf8");
  assert.ok(
    before.includes(target),
    `Expected mutation target not found in ${rel}: ${target}`,
  );
  const after = before.replace(target, replacement);
  assert.notEqual(after, before, `Mutation was a no-op in ${rel}`);
  fs.writeFileSync(abs, after, "utf8");
}

function assertKilled(root, expectedRule, expectedSubstr) {
  const res = checkWave6GitRceSkillsConfinementRatchet(root);
  assert.equal(
    res.ok,
    false,
    `Expected mutant to fail [${expectedRule}] (${expectedSubstr}), but passed`,
  );
  const tag = `[${GUARD_ID}][${expectedRule}]`;
  assert.ok(
    res.violations.some(
      (v) => v.includes(tag) && (!expectedSubstr || v.includes(expectedSubstr)),
    ),
    `Expected violation matching ${tag} / ${expectedSubstr}, got:\n${res.violations.join("\n")}`,
  );
}

describe("Guard 72: live repository baseline", () => {
  test("passes live repository cleanly with zero debt and valid metrics", () => {
    const res = checkWave6GitRceSkillsConfinementRatchet(REPO_ROOT);
    assert.equal(res.id, GUARD_ID);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.deepEqual(res.violations, []);
    assert.deepEqual(res.ratchetDownCandidates, []);
    assert.deepEqual(res.ratchetUpCandidates, []);
    assert.equal(res.measured.desktopGitCoreOk, true);
    assert.equal(res.measured.desktopCallerWiringOk, true);
    assert.equal(res.measured.teamhubGitPrecheckCoreOk, true);
    assert.equal(res.measured.skillsConfinementCoreOk, true);
    assert.equal(res.measured.skillsValidatorWiringOk, true);
    assert.ok(res.measured.desktopProdFilesScanned >= 300);
    assert.ok(res.measured.desktopAuthorizedGitSpawns >= 10);
    assert.ok(res.measured.teamhubProdGoFilesScanned >= 1500);
  });

  test("standalone CLI exits 0 and emits valid JSON", () => {
    const stdout = execFileSync(process.execPath, [RATCHET_CLI], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.id, GUARD_ID);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.violations, []);
  });
});

describe("Guard 72: lexer & anti-bypass unit tests", () => {
  test("isGitBinaryName and isGitShellCommand accurately separate git from lookalikes", () => {
    for (const yes of [
      "git",
      "GIT",
      "git.exe",
      "/usr/bin/git",
      "C:\\Program Files\\Git\\bin\\git.exe",
    ]) {
      assert.equal(isGitBinaryName(yes), true, `expected git binary: ${yes}`);
    }
    for (const no of [
      "node",
      "ls",
      "digital",
      "legit",
      "git-lfs",
      "git-credential-osxkeychain",
      "mygit",
    ]) {
      assert.equal(
        isGitBinaryName(no),
        false,
        `expected non-git binary: ${no}`,
      );
    }
    for (const yes of [
      "git status",
      "FOO=1 /usr/bin/git diff",
      "cd repo && git.exe log -n 1",
      "echo ok; git rev-parse HEAD",
    ]) {
      assert.equal(
        isGitShellCommand(yes),
        true,
        `expected git shell cmd: ${yes}`,
      );
    }
    for (const no of [
      "echo git status",
      "digital --version",
      "legit run",
      "git-lfs pull",
      "node script.js",
    ]) {
      assert.equal(
        isGitShellCommand(no),
        false,
        `expected non-git shell cmd: ${no}`,
      );
    }
  });

  test("scanJsTsGitSpawns ignores comments, string docs, regex .exec, and benign binaries", () => {
    const clean = `
      import * as cp from "node:child_process";
      // execFile("git", ["status"]);
      /* spawn("git.exe", ["diff"]); */
      const doc = \`execFile("git", ["status"])\`;
      const re = /git/;
      re.exec("git status");
      re.exec.call(re, "git status");
      cp.execFile("node", ["-v"]);
      cp.spawn("digital", ["--check"]);
      cp.execFile("legit", ["ok"]);
      cp.execFile("git-lfs", ["version"]);
      cp.exec("echo git status");
    `;
    assert.deepEqual(scanJsTsGitSpawns(clean), []);
  });

  test("scanJsTsGitSpawns catches direct, indirect, bracket, template, promisify, apply, and shell-wrapped spawns", () => {
    const samples = [
      `import { execFile } from "node:child_process"; execFile("git", ["status"]);`,
      `import { spawn as sp } from "node:child_process"; const bin = "git.exe"; sp(bin, ["diff"]);`,
      `import * as proc from "node:child_process"; let b = "node"; b = "/usr/bin/git"; proc["spawn"](b, ["log"]);`,
      `import * as cp from "node:child_process"; const m = "execFileSync"; cp[m]("g" + "it", ["status"]);`,
      `import { exec } from "node:child_process"; exec(\`git \${sub}\`);`,
      `import { exec } from "node:child_process"; const b = "git"; exec(\`\${b} status\`);`,
      `import { execFile } from "node:child_process"; execFile(isWin ? "git.exe" : "git", ["status"]);`,
      `import { execFile } from "node:child_process"; execFile(path.join("/usr/bin", "git"), ["status"]);`,
      `const run = util.promisify(cp.execFile); run("git", ["status"]);`,
      `require("node:child_process").execFile("git", ["status"]);`,
      `require("child_process")["spawn"]("git", ["status"]);`,
      `import * as cp from "node:child_process"; cp.exec.call(null, "git status");`,
      `import { execFile } from "node:child_process"; Reflect.apply(execFile, null, ["git", ["status"]]);`,
      `import { spawn } from "node:child_process"; spawn("sh", ["-c", "git status"]);`,
    ];
    for (const src of samples) {
      const hits = scanJsTsGitSpawns(src);
      assert.ok(hits.length >= 1, `Expected JS/TS Git hit for:\n${src}`);
    }
  });

  test("scanGoGitSpawns ignores comments, raw strings, and benign binaries, while catching all bypasses", () => {
    const clean = `
      package clean
      import "os/exec"
      // exec.Command("git", "status")
      /* exec.CommandContext(ctx, "git", "diff") */
      const doc = \`import "os/exec"; exec.Command("git", "status")\`
      func ok() {
        _ = exec.Command("ls", "-la")
        _ = exec.Command("digital", "--check")
        _ = exec.Command("legit", "run")
        _ = exec.Command("git-lfs", "version")
      }
    `;
    assert.deepEqual(scanGoGitSpawns(clean), []);

    const crossFilePkg = collectGoStringBindings([
      `package evil\nconst sharedGitBin string = "git"`,
    ]);
    const evilGo = [
      `package e\nimport "os/exec"\nfunc f() { _ = exec.Command("git", "status") }`,
      `package e\nimport osexec "os/exec"\nfunc f() { bin := "git.exe"; _ = osexec.CommandContext(ctx, bin, "status") }`,
      `package e\nimport ("fmt"; osexec "os/exec")\nfunc f() { if bin := "git"; bin != "" { _ = osexec.Command(bin) } }`,
      `package e\nimport . "os/exec"\nfunc f() { _ = Command("git", "log") }`,
      `package e\nimport "os/exec"\nfunc f() { bin := "g" + "it"; _ = exec.Command(bin) }`,
      `package e\nimport "os/exec"\nfunc f() { _ = exec.Command(filepath.Join("/usr/bin", "git"), "diff") }`,
      `package e\nimport osexec "os/exec"\nfunc f() { run := osexec.Command; _ = run("git", "status") }`,
      `package e\nimport osexec "os/exec"\nfunc f() { _ = &osexec.Cmd{Path: "/usr/bin/git"} }`,
      `package e\nimport vm "linger/internal/voicemedia"\nfunc f() { _ = vm.NewCommandContext(ctx, "git", "status") }`,
      `package e\nimport "os/exec"\nfunc f() { _ = exec.Command("sh", "-c", "git status") }`,
      `package e\nimport "os/exec"\nfunc f() { _ = exec.CommandContext(ctx, sharedGitBin, "status") }`,
    ];
    for (const src of evilGo) {
      const hits = scanGoGitSpawns(src, crossFilePkg);
      assert.ok(hits.length >= 1, `Expected Go Git hit for:\n${src}`);
    }
  });
});

describe("Guard 72: hermetic mutation-kill matrix (M1..M22)", () => {
  test("baseline copied real-file fixture passes cleanly", () => {
    withFixtureRepo((root) => {
      const res = checkWave6GitRceSkillsConfinementRatchet(root);
      assert.equal(res.ok, true, res.violations.join("\n"));
    });
  });

  test("M1: Desktop #3405 filter-RCE static value flip or dynamic filter removal fails", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/desktop/src/main/companion/git-hardening-policy.ts",
        `["core.fsmonitor", "false"]`,
        `["core.fsmonitor", "true"]`,
      );
      assertKilled(
        root,
        "desktop-git-rce-core-hardening",
        "staticHardenedGitConfigPairs",
      );
    });
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/desktop/src/main/companion/git-hardening.ts",
        `[\`filter.\${n}.clean\`, ""]`,
        `["noop.clean", ""]`,
      );
      assertKilled(
        root,
        "desktop-git-rce-core-hardening",
        "collectDangerousDriverOverrides",
      );
    });
  });

  test("M2: Desktop #3426 submodule scope, promisor override, or GIT_NO_LAZY_FETCH removal fails", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/desktop/src/main/companion/git-hardening-policy.ts",
        `"submodule",`,
        `"global",`,
      );
      assertKilled(
        root,
        "desktop-git-rce-core-hardening",
        "REPO_LOCAL_CONFIG_SCOPES",
      );
    });
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/desktop/src/main/companion/git-hardening.ts",
        `[\`remote.\${n}.promisor\`, "false"]`,
        `["noop.promisor", "false"]`,
      );
      assertKilled(
        root,
        "desktop-git-rce-core-hardening",
        "collectDangerousDriverOverrides",
      );
    });
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/desktop/src/main/companion/git-hardening-policy.ts",
        `cleaned.GIT_NO_LAZY_FETCH = "1";`,
        `// removed lazy fetch guard`,
      );
      assertKilled(root, "desktop-git-rce-core-hardening", "hardenedGitEnv");
    });
  });

  test("M3: Missing required Desktop security file fails closed", () => {
    withFixtureRepo((root) => {
      fs.rmSync(
        path.join(root, "apps/desktop/src/main/companion/git-hardening.ts"),
      );
      assertKilled(root, "desktop-git-rce-core-hardening", "git-hardening.ts");
    });
  });

  test("M4: Commenting out or dead-false-branching a Desktop #3405 defense fails", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/desktop/src/main/companion/git-hardening-policy.ts",
        `["core.hooksPath", gitDevNullPath(platform)],`,
        `// ["core.hooksPath", gitDevNullPath(platform)],`,
      );
      assertKilled(
        root,
        "desktop-git-rce-core-hardening",
        "staticHardenedGitConfigPairs",
      );
    });
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/desktop/src/main/companion/git-hardening-policy.ts",
        `cleaned.GIT_ALLOW_PROTOCOL = "";`,
        `if (false) { cleaned.GIT_ALLOW_PROTOCOL = ""; }`,
      );
      assertKilled(root, "desktop-git-rce-core-hardening", "hardenedGitEnv");
    });
  });

  test("M5: Unauthorized Desktop git spawns fail while tests/comments are ignored", () => {
    withFixtureRepo((root) => {
      writeRel(
        root,
        "apps/desktop/src/main/benign.test.ts",
        `import { execFile } from "node:child_process"; execFile("git", ["status"]);`,
      );
      writeRel(
        root,
        "apps/desktop/src/main/comments-only.ts",
        `// execFile("git", ["status"]);\n/* spawn("git", ["diff"]); */`,
      );
      assert.equal(checkWave6GitRceSkillsConfinementRatchet(root).ok, true);

      writeRel(
        root,
        "apps/desktop/src/main/evil.ts",
        [
          `import * as cp from "node:child_process";`,
          `const bin = "git";`,
          `cp["spawn"](bin, ["status"]);`,
          `cp.exec(\`git diff\`);`,
        ].join("\n"),
      );
      const res = checkWave6GitRceSkillsConfinementRatchet(root);
      assert.equal(res.ok, false);
      assert.equal(
        res.violations.filter((v) =>
          v.includes("desktop-git-authorized-exec-boundary"),
        ).length,
        2,
      );
    });
  });

  test("M6: Unhardened git spawn inside ux-v3.ts (missing ...prefix or using exec) fails", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/desktop/src/main/herdr-core/ux-v3.ts",
        `[...prefix, "init", "--bare", shadowDir]`,
        `["init", "--bare", shadowDir]`,
      );
      assertKilled(root, "desktop-git-authorized-exec-boundary", "ux-v3.ts");
    });
  });

  test("M7: Detached Desktop callers (workspace-inspector, worktree-service, ux-v3) fail", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/desktop/src/main/companion/workspace-inspector.ts",
        `return runHardenedGit(cwd, args, {`,
        `return fakeGitRunner(cwd, args, {`,
      );
      assertKilled(root, "desktop-git-caller-wiring", "workspace-inspector.ts");
    });
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/desktop/src/main/herdr-core/worktree-service.ts",
        `["status", "--porcelain=v2", "--ignore-submodules=all", "--", "."]`,
        `["status", "--porcelain=v2", "--", "."]`,
      );
      assertKilled(root, "desktop-git-caller-wiring", "worktree-service.ts");
    });
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/desktop/src/main/herdr-core/ux-v3.ts",
        `const prefix = await resolveSafeGitArgsForRepo(cwd, env, probeSession);`,
        `const prefix: string[] = [];`,
      );
      assertKilled(root, "desktop-git-caller-wiring", "ux-v3.ts");
    });
  });

  test("M8: TeamHub #3407 Git 2.54 hook/submodule config key removal fails", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/teamhub/internal/reminder/precheck_git_config_lingerx.go",
        `strings.HasPrefix(lowerName, "hook.") ||`,
        `// strings.HasPrefix(lowerName, "hook.") ||`,
      );
      assertKilled(
        root,
        "teamhub-git-precheck-core-invariants",
        "isBlockedRepoGitConfigKey",
      );
    });
  });

  test("M9: TeamHub #3407 --no-ignore-submodules or global -g short-flag ban removal fails", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/teamhub/internal/reminder/precheck_git_policy_lingerx.go",
        `if hasBundledShortFlag(arg, 'g', "") {`,
        `if false {`,
      );
      assertKilled(
        root,
        "teamhub-git-precheck-core-invariants",
        "isBannedReadOnlyGitFlag",
      );
    });
  });

  test("M10: TeamHub #3407 reflog/range symlink defense removal fails", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/teamhub/internal/reminder/precheck_git_controlfiles_lingerx.go",
        `"core.warnAmbiguousRefs=true"`,
        `"core.warnAmbiguousRefs=false"`,
      );
      assertKilled(
        root,
        "teamhub-git-precheck-core-invariants",
        "runGitRevsOnlyProbe",
      );
    });
  });

  test("M11: TeamHub #3407 plain log object-operand check or hardlink check removal fails", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/teamhub/internal/reminder/precheck_git_runtime_lingerx.go",
        `case "grep", "log":`,
        `case "grep":`,
      );
      assertKilled(
        root,
        "teamhub-git-precheck-core-invariants",
        "verifyConfinedGitObjectOperands",
      );
    });
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/teamhub/internal/reminder/precheck_git_runtime_lingerx.go",
        `return linkErr == nil && links == 1`,
        `return linkErr == nil && links >= 1`,
      );
      assertKilled(
        root,
        "teamhub-git-precheck-core-invariants",
        "isConfinedExistingGitWorktreePath",
      );
    });
  });

  test("M12: TeamHub #3407 detached env hardening or reordered precheck pipeline fails", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/teamhub/internal/reminder/precheck_runner.go",
        `applyHardenedGitPrecheckEnv(kept)`,
        `// applyHardenedGitPrecheckEnv(kept)`,
      );
      assertKilled(
        root,
        "teamhub-git-precheck-core-invariants",
        "buildPrecheckProcessVars",
      );
    });
  });

  test("M13: Unauthorized TeamHub Go git spawns (direct, aliased, cross-file) fail while tests/comments pass", () => {
    withFixtureRepo((root) => {
      writeRel(
        root,
        "apps/teamhub/internal/evil/benign_test.go",
        `package evil\nimport "os/exec"\nfunc TestOk() { _ = exec.Command("git", "status") }`,
      );
      assert.equal(checkWave6GitRceSkillsConfinementRatchet(root).ok, true);

      writeRel(
        root,
        "apps/teamhub/internal/evil/consts.go",
        `package evil\nconst sneakGit = "git"`,
      );
      writeRel(
        root,
        "apps/teamhub/internal/evil/run.go",
        [
          `package evil`,
          `import ("context"; osexec "os/exec")`,
          `func Bad(ctx context.Context) {`,
          `  _ = osexec.CommandContext(ctx, sneakGit, "status")`,
          `}`,
        ].join("\n"),
      );
      assertKilled(
        root,
        "teamhub-git-authorized-exec-boundary",
        "apps/teamhub/internal/evil/run.go",
      );
    });
  });

  test("M14: Local-Daemon #3425 Unix hardlink Nlink check removal fails", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/computer/local-daemon/internal/workspace/harness_skills_link_unix.go",
        `if stat.Nlink != 1 {`,
        `if stat.Nlink == 0 {`,
      );
      assertKilled(
        root,
        "daemon-skills-hardlink-control-dos-invariants",
        "verifySingleLinkFile",
      );
    });
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/computer/local-daemon/internal/linger/localskills/owner_unix.go",
        `if info.Mode().IsRegular() && stat.Nlink != 1 {`,
        `if false {`,
      );
      assertKilled(
        root,
        "daemon-skills-hardlink-control-dos-invariants",
        "assertSafeStat",
      );
    });
  });

  test("M15: Local-Daemon #3425 Windows hardlink NumberOfLinks check removal fails", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/computer/local-daemon/internal/workspace/harness_skills_link_windows.go",
        `if bhfi.NumberOfLinks != 1 {`,
        `if bhfi.NumberOfLinks == 0 {`,
      );
      assertKilled(
        root,
        "daemon-skills-hardlink-control-dos-invariants",
        "harness_skills_link_windows.go",
      );
    });
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/computer/local-daemon/internal/platform/privatefs/privatefs_windows.go",
        `if info.NumberOfLinks != 1 {`,
        `if info.NumberOfLinks == 0 {`,
      );
      assertKilled(
        root,
        "daemon-skills-hardlink-control-dos-invariants",
        "privatefs_windows.go",
      );
    });
  });

  test("M16: Local-Daemon #3425 unicode.IsControl check removal fails across all 3 packages", () => {
    for (const rel of [
      "apps/computer/local-daemon/internal/linger/localskills/winpath.go",
      "apps/computer/local-daemon/internal/workspace/codex_skills_winpath.go",
      "apps/computer/local-daemon/internal/linger/context/filesystem_path.go",
    ]) {
      withFixtureRepo((root) => {
        mutateRel(
          root,
          rel,
          `unicode.IsControl`,
          `func(r rune) bool { return r == 0 }`,
        );
        assertKilled(
          root,
          "daemon-skills-hardlink-control-dos-invariants",
          rel,
        );
      });
    }
  });

  test("M17: Local-Daemon #3425 Windows DOS parity drift (COM0, CONIN, or strings.ToUpper) fails", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/computer/local-daemon/internal/linger/context/filesystem_path.go",
        `upper := asciiToUpper(stem)`,
        `upper := strings.ToUpper(stem)`,
      );
      assertKilled(
        root,
        "daemon-skills-hardlink-control-dos-invariants",
        "asciiToUpper",
      );
    });
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/computer/local-daemon/internal/linger/localskills/winpath.go",
        `if strings.EqualFold(stem, "CONIN") {`,
        `if false {`,
      );
      assertKilled(
        root,
        "daemon-skills-hardlink-control-dos-invariants",
        "winpath.go",
      );
    });
  });

  test("M18: Local-Daemon #3425 Go dead-false-branch and comment-out bypasses fail", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/computer/local-daemon/internal/workspace/harness_skills_link_unix.go",
        `if stat.Nlink != 1 {`,
        `if false { if stat.Nlink != 1 {`,
      );
      mutateRel(
        root,
        "apps/computer/local-daemon/internal/workspace/harness_skills_link_unix.go",
        `return errors.New("skill manifest must not be hard-linked")\n\t}`,
        `return errors.New("skill manifest must not be hard-linked")\n\t}\n\t}`,
      );
      assertKilled(
        root,
        "daemon-skills-hardlink-control-dos-invariants",
        "verifySingleLinkFile",
      );
    });
  });

  test("M19: Local-Daemon #3425 verifySingleLinkFile reordered after io.ReadAll fails", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/computer/local-daemon/internal/workspace/harness_skills.go",
        `if err := verifySingleLinkFile(file); err != nil {\n\t\treturn nil, false, nil\n\t}`,
        `// moved below read`,
      );
      mutateRel(
        root,
        "apps/computer/local-daemon/internal/workspace/harness_skills.go",
        `return raw, true, nil`,
        `_ = verifySingleLinkFile(file)\n\treturn raw, true, nil`,
      );
      assertKilled(
        root,
        "daemon-skills-validator-wiring",
        "readConfinedSkillManifestChecked",
      );
    });
  });

  test("M20: Local-Daemon #3425 inspect.go fail-closed error check, deferredManifest, or pre-open path guard fails", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/computer/local-daemon/internal/linger/localskills/inspect.go",
        `!isUnsafeCandidateErrorCode(errorCode)`,
        `true`,
      );
      assertKilled(
        root,
        "daemon-skills-validator-wiring",
        "inspectCandidateWithHook",
      );
    });
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/computer/local-daemon/internal/linger/localskills/inspect.go",
        `if hasUnsafeSkillPathInRelPath(relative) {`,
        `if false { // hasUnsafeSkillPathInRelPath(relative)`,
      );
      assertKilled(
        root,
        "daemon-skills-validator-wiring",
        "openOwnedAndPrivateSkillDir",
      );
    });
  });

  test("M21: Local-Daemon #3425 catalog.go re-introducing workspace.DiscoverHarnessSkills fails", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/computer/local-daemon/internal/linger/localskills/catalog.go",
        `harnessTracker := newHarnessNativeTracker(harnessRuntime)`,
        `_, _ = workspace.DiscoverHarnessSkills(nil)\n\tharnessTracker := newHarnessNativeTracker(harnessRuntime)`,
      );
      assertKilled(root, "daemon-skills-validator-wiring", "catalog.go");
    });
  });

  test("M22: Local-Daemon #3425 view_store.go detaching validSkillPackageName fails", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/computer/local-daemon/internal/linger/context/view_store.go",
        `if !validSkillPackageName(skill.PackageName) ||`,
        `if skill.PackageName == "" ||`,
      );
      assertKilled(root, "daemon-skills-validator-wiring", "view_store.go");
    });
  });
});
