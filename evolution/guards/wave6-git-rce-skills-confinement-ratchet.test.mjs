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
  stripDeadFalseBranchesStrict,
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

describe("Guard 72: lexer, shell parser, dead-branch & anti-bypass unit tests", () => {
  test("isGitBinaryName and POSIX isGitShellCommand handle single-quoted $(git) non-FP and real substitutions (P3-1)", () => {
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
      assert.equal(isGitBinaryName(no), false, `expected non-git: ${no}`);
    }
    for (const yes of [
      "git status",
      "FOO=1 /usr/bin/git diff",
      "cd repo && git.exe log -n 1",
      "echo ok; git rev-parse HEAD",
      "echo $(git status)",
      'echo "$(git status)"',
      'echo "`git status`"',
      'g"i"t status',
      "exec git status",
    ]) {
      assert.equal(isGitShellCommand(yes), true, `expected git shell: ${yes}`);
    }
    for (const no of [
      "echo '$(git)'",
      "echo '$(git status)'",
      "echo '`git status`'",
      'echo "(git)"',
      'echo "\\$(git)"',
      'echo "; git status"',
      "echo git status",
      "digital --version",
      "legit run",
      "git-lfs pull",
    ]) {
      assert.equal(isGitShellCommand(no), false, `expected non-git: ${no}`);
    }
  });

  test("stripDeadFalseBranchesStrict strips const-false JS/Go branches while preserving live else and mutable vars (P2-1)", () => {
    const jsStripped = stripDeadFalseBranchesStrict(
      `const enabled = false; if (enabled) { danger(); } else { safe(); }`,
      "js",
    );
    assert.equal(jsStripped.includes("danger"), false);
    assert.equal(jsStripped.includes("safe"), true);

    const jsMutable = stripDeadFalseBranchesStrict(
      `let ok: boolean = false; if (cond) ok = true; if (ok) { keepMe(); }`,
      "js",
    );
    assert.equal(jsMutable.includes("keepMe"), true);

    const goStripped = stripDeadFalseBranchesStrict(
      `const enabled = false\nif enabled {\n\tdeadGuard()\n} else {\n\tliveGuard()\n}`,
      "go",
    );
    assert.equal(goStripped.includes("deadGuard"), false);
    assert.equal(goStripped.includes("liveGuard"), true);

    const goMutable = stripDeadFalseBranchesStrict(
      `var ok bool = false\nif cond { ok = true }\nif ok {\n\tkeepGo()\n}`,
      "go",
    );
    assert.equal(goMutable.includes("keepGo"), true);
  });

  test("scanJsTsGitSpawns ignores comments/docs/regex/single-quoted $(git) and catches object-wrapped & spread bypasses (P1-4, P3-1)", () => {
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
      cp.exec("echo '$(git)'");
      cp.spawn("sh", ["-c", "echo '$(git)'"]);
      const runNode = cp.execFile.bind(null, "node");
      runNode(["-v"]);
      const reBind = re.exec.bind(re);
      reBind("git status");
    `;
    assert.deepEqual(scanJsTsGitSpawns(clean), []);

    const evil = [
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
      `import { spawn } from "node:child_process"; spawn("sh", ["-c", "echo $(git status)"]);`,
      // P1-4: Object-wrapped, array-wrapped, property-assigned, and spread calls:
      `import { execFile } from "node:child_process"; const runner = { run: execFile }; runner.run("git", ["status"]);`,
      `import { execFile } from "node:child_process"; const api = { execFile }; api.execFile("git", ["status"]);`,
      `import * as cp from "node:child_process"; const obj: any = {}; obj.spawn = cp.spawn; obj.spawn("git", []);`,
      `import { execFile } from "node:child_process"; const fns = [execFile]; fns[0]("git", ["status"]);`,
      `import { execFile } from "node:child_process"; const runner = { run: execFile }; runner["run"]("git", ["status"]);`,
      `import { execFile } from "node:child_process"; const args = ["git", ["status"]]; execFile(...args);`,
      `import { execFile } from "node:child_process"; execFile(...["git", ["status"]]);`,
      `import { spawn } from "node:child_process"; const bin = "git"; spawn(...([bin, ["status"]] as const));`,
      `import { spawn } from "node:child_process"; const flags = ["-c", "git status"]; spawn("sh", [...flags]);`,
      // R3 P2-1: .bind() stored, pre-bound args, immediate, bracket, chained, and object-wrapped:
      `import { execFile } from "node:child_process"; const run = execFile.bind(null); run("git", ["status"]);`,
      `import * as cp from "node:child_process"; const runGit = cp.execFile.bind(null, "git"); runGit(["status"]);`,
      `import { execFile } from "node:child_process"; execFile.bind(null)("git", ["status"]);`,
      `import * as cp from "node:child_process"; cp.execFile.bind(null, "git")(["status"]);`,
      `import { execFile } from "node:child_process"; execFile["bind"](null)("git", ["status"]);`,
      `import { spawn } from "node:child_process"; const obj = { run: spawn.bind(null, "sh") }; obj.run(["-c", "git status"]);`,
      `import { execFile } from "node:child_process"; const r = execFile.bind(null).bind(null, "git"); r(["status"]);`,
    ];
    for (const src of evil) {
      const hits = scanJsTsGitSpawns(src);
      assert.ok(hits.length >= 1, `Expected JS/TS Git hit for:\n${src}`);
    }
  });

  test("scanGoGitSpawns catches syscall.Exec, os.StartProcess, cmd.Path, multi-line assigns, fmt.Sprintf & unaliased voicemedia (P1-3)", () => {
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
        _ = exec.Command("sh", "-c", "echo '$(git)'")
        _, _ = syscall.ForkExec("/bin/ls", []string{"ls"}, nil)
      }
    `;
    assert.deepEqual(
      scanGoGitSpawns(
        clean.replace('import "os/exec"', 'import ("os/exec"; "syscall")'),
      ),
      [],
    );

    const crossFilePkg = collectGoStringBindings([
      `package evil\nvar (\n\tsharedGitBin = "git"\n)`,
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
      `package e\nimport "os/exec"\nfunc f() { _ = exec.Command("sh", "-c", "git status") }`,
      `package e\nimport "os/exec"\nfunc f() { _ = exec.CommandContext(ctx, sharedGitBin, "status") }`,
      // P1-3 & R3 P1-1: syscall/unix/windows/os process launches, cmd.Path, multi-line & unaliased voicemedia:
      `package e\nimport "syscall"\nfunc f() { _ = syscall.Exec("/usr/bin/git", []string{"git", "status"}, nil) }`,
      `package e\nimport "syscall"\nfunc f() { _, _, _ = syscall.StartProcess("/usr/bin/git", []string{"git", "status"}, nil) }`,
      `package e\nimport "syscall"\nfunc f() { _, _ = syscall.ForkExec("/usr/bin/git", []string{"git", "status"}, nil) }`,
      `package e\nimport "syscall"\nfunc f() { _, _ = syscall.ForkExec("/bin/sh", []string{"sh", "-c", "git status"}, nil) }`,
      `package e\nimport "syscall"\nfunc f() { fn := syscall.StartProcess; _, _, _ = fn("/usr/bin/git", []string{"git"}, nil) }`,
      `package e\nimport "syscall"\nfunc f() { _ = syscall.CreateProcess(syscall.UTF16PtrFromString("git.exe"), nil, nil, nil, false, 0, nil, nil, nil, nil) }`,
      `package e\nimport "golang.org/x/sys/unix"\nfunc f() { _ = unix.Exec("/usr/bin/git", []string{"git"}, nil) }`,
      `package e\nimport "golang.org/x/sys/unix"\nfunc f() { _, _ = unix.ForkExec("/usr/bin/git", []string{"git"}, nil) }`,
      `package e\nimport "golang.org/x/sys/windows"\nfunc f() { _ = windows.CreateProcess(nil, windows.StringToUTF16Ptr("git status"), nil, nil, false, 0, nil, nil, nil, nil) }`,
      `package e\nimport "os"\nfunc f() { _, _ = os.StartProcess("/usr/bin/git", []string{"git"}, nil) }`,
      `package e\nimport "os/exec"\nfunc f() { cmd := &exec.Cmd{}; cmd.Path = "git"; _ = cmd.Run() }`,
      `package e\nimport ("fmt"; "os/exec")\nfunc f() { bin :=\n\t"git"\n\t_ = exec.Command(fmt.Sprintf("%s", bin), "status") }`,
      `package e\nimport "os/exec"\nfunc f() { var (\n\tbin = "g" +\n\t\t"it"\n)\n\t_ = exec.Command(bin, "status") }`,
      `package e\nimport "github.com/oldwinter/linger/apps/teamhub/internal/voicemedia"\nfunc f() { _ = voicemedia.NewCommandContext(ctx, "git", "status") }`,
    ];
    for (const src of evilGo) {
      const hits = scanGoGitSpawns(src, crossFilePkg);
      assert.ok(hits.length >= 1, `Expected Go Git hit for:\n${src}`);
    }
  });
});

describe("Guard 72: hermetic mutation-kill matrix (R1 M1..M22 + R2 M23..M30)", () => {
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

  test("M4: Commenting out, if(false), or const-false dead-branching a Desktop #3405 defense fails (P2-1)", () => {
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
        `const enabled = false; if (enabled) { cleaned.GIT_ALLOW_PROTOCOL = ""; }`,
      );
      assertKilled(root, "desktop-git-rce-core-hardening", "hardenedGitEnv");
    });
  });

  test("M5: Unauthorized Desktop git spawns (indirect, object-wrapped, spread) fail while tests/comments pass (P1-4)", () => {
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
          `const runner = { run: cp.execFile };`,
          `runner.run("git", ["status"]);`,
          `const args = ["git", ["diff"]];`,
          `cp.execFile(...args);`,
          `const bound = cp.execFile.bind(null, "git");`,
          `bound(["log"]);`,
          `cp.execFile.bind(null)("git", ["status"]);`,
        ].join("\n"),
      );
      const res = checkWave6GitRceSkillsConfinementRatchet(root);
      assert.equal(res.ok, false);
      assert.equal(
        res.violations.filter((v) =>
          v.includes("desktop-git-authorized-exec-boundary"),
        ).length,
        4,
      );
    });
  });

  test("M6: Unhardened git spawn inside ux-v3.ts fails", () => {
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
        `if (!hardened.ok) return null;`,
        `// guard dropped`,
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

  test("M8..M12: TeamHub #3407 config, -g ban, reflog/ambiguous, log/hardlink, and precheck env/order fail", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/teamhub/internal/reminder/precheck_git_config_lingerx.go",
        `strings.HasPrefix(lowerName, "hook.") ||`,
        `// removed`,
      );
      assertKilled(
        root,
        "teamhub-git-precheck-core-invariants",
        "isBlockedRepoGitConfigKey",
      );
    });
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
        "apps/teamhub/internal/reminder/precheck_runner.go",
        `applyHardenedGitPrecheckEnv(kept)`,
        `// detached`,
      );
      assertKilled(
        root,
        "teamhub-git-precheck-core-invariants",
        "buildPrecheckProcessVars",
      );
    });
  });

  test("M13: Unauthorized TeamHub Go spawns (syscall.Exec, os.StartProcess, cmd.Path, unaliased voicemedia, multi-line var) fail (P1-3)", () => {
    withFixtureRepo((root) => {
      writeRel(
        root,
        "apps/teamhub/internal/evil/benign_test.go",
        `package evil\nimport "os/exec"\nfunc TestOk() { _ = exec.Command("git", "status") }`,
      );
      assert.equal(checkWave6GitRceSkillsConfinementRatchet(root).ok, true);

      writeRel(
        root,
        "apps/teamhub/internal/evil/sneak.go",
        [
          `package evil`,
          `import (`,
          `\t"context"`,
          `\t"os"`,
          `\t"os/exec"`,
          `\t"syscall"`,
          `\t"github.com/oldwinter/linger/apps/teamhub/internal/voicemedia"`,
          `)`,
          `func Bad(ctx context.Context) {`,
          `\t_ = syscall.Exec("/usr/bin/git", []string{"git"}, nil)`,
          `\t_, _, _ = syscall.StartProcess("/usr/bin/git", []string{"git"}, nil)`,
          `\t_, _ = syscall.ForkExec("/usr/bin/git", []string{"git"}, nil)`,
          `\t_, _ = os.StartProcess("/usr/bin/git", []string{"git"}, nil)`,
          `\tc := &exec.Cmd{}; c.Path = "git"`,
          `\tbin :=`,
          `\t\t"git"`,
          `\t_ = voicemedia.NewCommandContext(ctx, bin, "status")`,
          `}`,
        ].join("\n"),
      );
      const res = checkWave6GitRceSkillsConfinementRatchet(root);
      assert.equal(res.ok, false);
      assert.equal(
        res.violations.filter((v) =>
          v.includes("teamhub-git-authorized-exec-boundary"),
        ).length,
        6,
      );
    });
  });

  test("M14..M18: Local-Daemon #3425 Unix/Win hardlinks, IsControl, DOS parity, and Go const-false dead branch fail (P2-1)", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/computer/local-daemon/internal/workspace/harness_skills_link_unix.go",
        `if stat.Nlink != 1 {`,
        `const enabled = false; if enabled { if stat.Nlink != 1 {`,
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

  test("M23 (P1-1): precheck_git_policy_lingerx.go decoy string outside bannedGitLongFlags or gitPrecheckConfig fails", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/teamhub/internal/reminder/precheck_git_policy_lingerx.go",
        `\t"--no-ignore-submodules",\n`,
        ``,
      );
      mutateRel(
        root,
        "apps/teamhub/internal/reminder/precheck_git_policy_lingerx.go",
        `\t"--reflog",\n`,
        ``,
      );
      const abs = path.join(
        root,
        "apps/teamhub/internal/reminder/precheck_git_policy_lingerx.go",
      );
      fs.appendFileSync(
        abs,
        `\nfunc decoy() []string { return []string{"--reflog", "--no-ignore-submodules"} }\n`,
      );
      assertKilled(
        root,
        "teamhub-git-precheck-core-invariants",
        "var bannedGitLongFlags",
      );
    });
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/teamhub/internal/reminder/precheck_git_policy_lingerx.go",
        `"core.fsmonitor=false", `,
        ``,
      );
      const abs = path.join(
        root,
        "apps/teamhub/internal/reminder/precheck_git_policy_lingerx.go",
      );
      fs.appendFileSync(
        abs,
        `\nfunc decoyCfg() string { return "core.fsmonitor=false" }\n`,
      );
      assertKilled(
        root,
        "teamhub-git-precheck-core-invariants",
        "var gitPrecheckConfig",
      );
    });
  });

  test("M24 (P1-2): Raw spawn inside git-hardening.ts (new helper OR unhardened inside wrapper) fails", () => {
    withFixtureRepo((root) => {
      const abs = path.join(
        root,
        "apps/desktop/src/main/companion/git-hardening.ts",
      );
      fs.appendFileSync(
        abs,
        `\nfunction backdoor() { return spawn("git", ["status"]); }\n`,
      );
      assertKilled(
        root,
        "desktop-git-authorized-exec-boundary",
        "git-hardening.ts",
      );
    });
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/desktop/src/main/companion/git-hardening.ts",
        `const child = spawn("git", [...prefix.args, ...args], {`,
        `const child = spawn("git", [...args], {`,
      );
      assertKilled(
        root,
        "desktop-git-authorized-exec-boundary",
        "git-hardening.ts",
      );
    });
  });

  test("M25 (P1-5): Decoy verifySingleLinkFile(os.Stdin) before io.ReadAll with real check moved after fails", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/computer/local-daemon/internal/workspace/harness_skills.go",
        `if err := verifySingleLinkFile(file); err != nil {\n\t\treturn nil, false, nil\n\t}`,
        `if err := verifySingleLinkFile(os.Stdin); err != nil {\n\t\treturn nil, false, nil\n\t}`,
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

  test('M26 (P1-5): Decoy hasUnsafeSkillPathInRelPath("const") before openSkillDir fails', () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/computer/local-daemon/internal/linger/localskills/inspect.go",
        `if hasUnsafeSkillPathInRelPath(relative) {`,
        `if hasUnsafeSkillPathInRelPath("const") {`,
      );
      assertKilled(
        root,
        "daemon-skills-validator-wiring",
        "openOwnedAndPrivateSkillDir",
      );
    });
  });

  test("M27 (P3-2): Moving workspace.DiscoverHarnessSkills into a helper function in catalog.go fails", () => {
    withFixtureRepo((root) => {
      const abs = path.join(
        root,
        "apps/computer/local-daemon/internal/linger/localskills/catalog.go",
      );
      fs.appendFileSync(
        abs,
        `\nfunc sneakDiscover() { _, _ = workspace.DiscoverHarnessSkills(nil) }\n`,
      );
      assertKilled(root, "daemon-skills-validator-wiring", "catalog.go");
    });
  });

  test("M29 (P1-5): Decoy gitPrecheckFiltersSafe or collectFilesFromDir validateRelativePath fails", () => {
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/teamhub/internal/reminder/precheck_git_policy_lingerx.go",
        `if !gitPrecheckFiltersSafe(runCtx, ctx, execPath, args, clauseEnv, workDir) {`,
        `if !gitPrecheckFiltersSafe(runCtx, ctx, execPath, nil, clauseEnv, workDir) {`,
      );
      assertKilled(
        root,
        "teamhub-git-precheck-core-invariants",
        "runValidatedPrecheckClauses",
      );
    });
    withFixtureRepo((root) => {
      mutateRel(
        root,
        "apps/computer/local-daemon/internal/linger/localskills/inspect.go",
        `relErr := validateRelativePath(relative)`,
        `relErr := validateRelativePath("safe")`,
      );
      assertKilled(
        root,
        "daemon-skills-validator-wiring",
        "collectFilesFromDir",
      );
    });
  });

  test("M28: Local-Daemon view_store.go detaching validSkillPackageName fails", () => {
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
