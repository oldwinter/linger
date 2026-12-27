import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const script = join(import.meta.dirname, "check-changed-files.sh");

const cleanGitHubEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) =>
      ![
        "GITHUB_REF",
        "GITHUB_SHA",
        "GITHUB_EVENT_NAME",
        "GITHUB_EVENT_PATH",
        "PR_HEAD_SHA",
      ].includes(name),
  ),
);

const gitIdentityEnv = {
  ...cleanGitHubEnv,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

function fixture(stub: string) {
  const cwd = mkdtempSync(join(tmpdir(), "changed-files-"));
  execFileSync("git", ["init", "-q"], { cwd });
  const base = execFileSync("git", ["write-tree"], {
    cwd,
    encoding: "utf8",
  }).trim();
  const bin = join(cwd, ".git");
  writeFileSync(join(bin, "pnpm"), "#!/usr/bin/env bash\n" + stub, {
    mode: 0o700,
  });
  const env = {
    ...cleanGitHubEnv,
    PATH: bin + ":" + process.env.PATH,
    CHECK_FILES_BATCH_SIZE: "2",
    CHECK_FILES_MAX_PARALLEL: "2",
    CHECK_FILES_PRETTIER_BATCH_SIZE: "3",
  };
  return {
    cwd,
    env,
    base,
    dispose: () => rmSync(cwd, { recursive: true, force: true }),
  };
}

function commitFixture() {
  const cwd = mkdtempSync(join(tmpdir(), "changed-files-commits-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env: gitIdentityEnv,
      encoding: "utf8",
    }).trim();
  git("init", "-q", "-b", "main");
  const bin = join(cwd, ".git");
  writeFileSync(
    join(bin, "pnpm"),
    `#!/usr/bin/env bash
tool=$2
shift 2
if [[ $tool == prettier ]]; then shift; fi
printf '%s\\n' "$@" >> ".git/checked-$tool.log"
`,
    { mode: 0o700 },
  );
  const env = {
    ...cleanGitHubEnv,
    PATH: bin + ":" + process.env.PATH,
    CHECK_FILES_MAX_PARALLEL: "1",
    CHECK_FILES_PRETTIER_BATCH_SIZE: "128",
  };
  const readChecked = (tool: "prettier" | "eslint") => {
    const file = join(cwd, ".git", `checked-${tool}.log`);
    try {
      return readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .sort();
    } catch {
      return [];
    }
  };
  const resetLogs = () => {
    for (const tool of ["prettier", "eslint"]) {
      rmSync(join(cwd, ".git", `checked-${tool}.log`), { force: true });
    }
  };
  const writeAndCommit = (
    relPath: string,
    content: string,
    message: string,
  ) => {
    mkdirSync(join(cwd, relPath, ".."), { recursive: true });
    writeFileSync(join(cwd, relPath), content);
    git("add", relPath);
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  };
  return {
    cwd,
    env,
    git,
    readChecked,
    resetLogs,
    writeAndCommit,
    dispose: () => rmSync(cwd, { recursive: true, force: true }),
  };
}

it("checks every file once per tool, honors overrides and propagates a failed batch", () => {
  const f = fixture(`tool=$2
shift 2
if [[ $tool == prettier ]]; then shift; fi
printf '%s\\n' "$@" > ".git/$tool-$1"
[[ $tool != eslint || $1 != "2 file.ts" ]]
`);
  try {
    const files = Array.from({ length: 7 }, (_, i) => i + " file.ts");
    for (const file of files) writeFileSync(join(f.cwd, file), "export {};\n");
    const result = spawnSync("bash", [script, f.base, "--worktree"], {
      cwd: f.cwd,
      env: f.env,
    });
    expect(result.status).toBe(1);
    for (const [tool, size] of [
      ["prettier", 3],
      ["eslint", 2],
    ] as const) {
      for (let i = 0; i < files.length; i += size) {
        const batch = readFileSync(
          join(f.cwd, ".git", tool + "-" + files[i]),
          "utf8",
        );
        expect(batch.trimEnd().split("\n")).toEqual(files.slice(i, i + size));
      }
    }
  } finally {
    f.dispose();
  }
});

it("isolates every ESLint workspace and batches non-workspace files without skipping any file", () => {
  const f = fixture(`[[ $2 == eslint ]] || exit 0
shift 2
printf '%s\\n' "$@" > ".git/lint-$$"
`);
  try {
    const files: string[] = [];
    for (const [dir, count] of [
      [".agents/skills/verify", 1],
      ["apps/a", 49],
      ["apps/b", 161],
      ["apps/c", 34],
      ["apps/e", 3],
      ["packages/d", 64],
      ["packages/f", 11],
      ["scripts", 97],
    ] as const) {
      mkdirSync(join(f.cwd, dir), { recursive: true });
      for (let i = 0; i < count; i++) {
        const file = dir + "/" + i + " file.ts";
        writeFileSync(join(f.cwd, file), "export {};\n");
        files.push(file);
      }
    }
    const result = spawnSync("bash", [script, f.base, "--worktree"], {
      cwd: f.cwd,
      env: {
        ...f.env,
        CHECK_FILES_BATCH_SIZE: undefined,
        CHECK_FILES_PRETTIER_BATCH_SIZE: "128",
      },
    });
    expect(result.status).toBe(0);
    const batches = readdirSync(join(f.cwd, ".git"))
      .filter((name) => name.startsWith("lint-"))
      .map((name) =>
        readFileSync(join(f.cwd, ".git", name), "utf8")
          .trimEnd()
          .split("\n"),
      );
    expect(batches.flat().sort()).toEqual(files.sort());
    expect(batches.map((batch) => batch.length).sort((a, b) => a - b)).toEqual([
      2, 3, 11, 34, 49, 64, 80, 81, 96,
    ]);
    for (const dir of [
      "apps/a/",
      "apps/b/",
      "apps/c/",
      "apps/e/",
      "packages/d/",
      "packages/f/",
    ]) {
      for (const batch of batches) {
        if (batch.some((file) => file.startsWith(dir)))
          expect(batch.every((file) => file.startsWith(dir))).toBe(true);
      }
    }
  } finally {
    f.dispose();
  }
});

it("stops both active linter groups on direct cancellation without starting queued work", async () => {
  const f = fixture(`[[ $2 == eslint ]] || exit 0
trap '' TERM
sleep 60 &
echo "$$ $!" >> .git/workers
wait
`);
  for (let i = 0; i < 5; i++)
    writeFileSync(join(f.cwd, i + ".ts"), "export {};\n");
  const child = spawn("bash", [script, f.base, "--worktree"], {
    cwd: f.cwd,
    env: f.env,
    stdio: "ignore",
  });
  const exited = once(child, "exit");
  const workers = () =>
    readFileSync(join(f.cwd, ".git/workers"), "utf8")
      .trim()
      .split(/\s+/)
      .map(Number);
  try {
    await vi.waitFor(() => expect(workers()).toHaveLength(4), {
      timeout: 3000,
    });
    child.kill("SIGTERM");
    expect(await exited).toEqual([143, null]);
    expect(workers()).toHaveLength(4);
    await vi.waitFor(() => {
      for (const pid of workers()) {
        expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
      }
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
    f.dispose();
  }
});

it(
  "diffs only PR files and logs EFFECTIVE_BASE on synthetic refs/pull/<n>/merge reruns after main advances 50+ commits",
  { timeout: 30_000 },
  () => {
    const f = commitFixture();
    try {
      const staleBase = f.writeAndCommit(
        "scripts/initial.ts",
        "export const init = 1;\n",
        "chore: initial",
      );

      // PR branch branched off staleBase with 1 changed file.
      f.git("checkout", "-q", "-b", "feat/pr-2499");
      const prHead = f.writeAndCommit(
        "scripts/pr-change.ts",
        "export const pr = 1;\n",
        "fix: pr change",
      );

      // Advance main by 55 unrelated commits.
      f.git("checkout", "-q", "main");
      let mainTip = staleBase;
      for (let i = 0; i < 55; i += 1) {
        mainTip = f.writeAndCommit(
          `scripts/unrelated-main-${String(i).padStart(2, "0")}.ts`,
          `export const mainCommit = ${i};\n`,
          `chore: unrelated main commit ${i}`,
        );
      }

      // Build GitHub's synthetic refs/pull/2499/merge (parent1 = live main, parent2 = PR head).
      f.git("checkout", "-q", "--detach", mainTip);
      f.git(
        "merge",
        "-q",
        "--no-ff",
        prHead,
        "-m",
        `Merge ${prHead} into ${mainTip}`,
      );
      const mergeHead = f.git("rev-parse", "HEAD");
      f.git("update-ref", "refs/remotes/pull/2499/merge", mergeHead);

      const envCases: Array<{
        label: string;
        extraEnv: Record<string, string>;
      }> = [
        {
          label: "GITHUB_REF + GITHUB_SHA (no PR_HEAD_SHA)",
          extraEnv: {
            GITHUB_REF: "refs/pull/2499/merge",
            GITHUB_EVENT_NAME: "pull_request",
            GITHUB_SHA: mergeHead,
          },
        },
        {
          label: "explicit PR_HEAD_SHA",
          extraEnv: {
            PR_HEAD_SHA: prHead,
          },
        },
        {
          label: "both GITHUB_REF and PR_HEAD_SHA",
          extraEnv: {
            GITHUB_REF: "refs/pull/2499/merge",
            GITHUB_EVENT_NAME: "pull_request",
            GITHUB_SHA: mergeHead,
            PR_HEAD_SHA: prHead,
          },
        },
      ];

      for (const mode of ["HEAD", "--worktree"] as const) {
        for (const testCase of envCases) {
          f.resetLogs();
          const result = spawnSync("bash", [script, staleBase, mode], {
            cwd: f.cwd,
            env: { ...f.env, ...testCase.extraEnv },
            encoding: "utf8",
          });
          expect(
            result.status,
            `${mode} / ${testCase.label}: ${result.stderr}`,
          ).toBe(0);
          expect(
            f.readChecked("prettier"),
            `${mode} / ${testCase.label}`,
          ).toEqual(["scripts/pr-change.ts"]);
          expect(
            f.readChecked("eslint"),
            `${mode} / ${testCase.label}`,
          ).toEqual(["scripts/pr-change.ts"]);
          expect(result.stdout, `${mode} / ${testCase.label}`).toContain(
            `BASE=${staleBase} EFFECTIVE_BASE=${mainTip} HEAD=${mergeHead}`,
          );
          expect(result.stdout, `${mode} / ${testCase.label}`).toContain(
            "changed_file_count=1",
          );
        }
      }

      // Also verify a PR that merged an intermediate main commit still checks
      // ALL PR commits when merged into live main on rerun.
      f.git("checkout", "-q", "feat/pr-2499");
      f.git(
        "merge",
        "-q",
        "--no-ff",
        `${mainTip}~20`,
        "-m",
        "chore: merge mid main",
      );
      const prHeadAfterMerge = f.writeAndCommit(
        "scripts/pr-second.ts",
        "export const prSecond = 2;\n",
        "fix: second pr file",
      );
      f.git("checkout", "-q", "--detach", mainTip);
      f.git(
        "merge",
        "-q",
        "--no-ff",
        prHeadAfterMerge,
        "-m",
        `Merge ${prHeadAfterMerge} into ${mainTip}`,
      );
      const mergeHead2 = f.git("rev-parse", "HEAD");
      f.resetLogs();
      const rerunMergedPr = spawnSync("bash", [script, staleBase, "HEAD"], {
        cwd: f.cwd,
        env: { ...f.env, PR_HEAD_SHA: prHeadAfterMerge },
        encoding: "utf8",
      });
      expect(rerunMergedPr.status, rerunMergedPr.stderr).toBe(0);
      expect(f.readChecked("eslint")).toEqual([
        "scripts/pr-change.ts",
        "scripts/pr-second.ts",
      ]);
      expect(rerunMergedPr.stdout).toContain(
        `BASE=${staleBase} EFFECTIVE_BASE=${mainTip} HEAD=${mergeHead2} changed_file_count=2`,
      );
    } finally {
      f.dispose();
    }
  },
);

it("fails closed on contributor `git merge main` commits, outer CI env leakage, and main push merges", () => {
  const f = commitFixture();
  try {
    const base = f.writeAndCommit(
      "scripts/base.ts",
      "export const base = 1;\n",
      "chore: base",
    );

    // Feature branch modifies scripts/early-pr-commit.ts.
    f.git("checkout", "-q", "-b", "feat/local-merge");
    f.writeAndCommit(
      "scripts/early-pr-commit.ts",
      "export const early = 1;\n",
      "feat: early commit on pr",
    );

    // Main advances with an unrelated commit.
    f.git("checkout", "-q", "main");
    const mainNext = f.writeAndCommit(
      "scripts/main-next.ts",
      "export const mainNext = 1;\n",
      "chore: main next",
    );

    // Contributor runs `git merge main` on their feature branch:
    // HEAD^1 = feat/local-merge (PR branch!), HEAD^2 = main.
    f.git("checkout", "-q", "feat/local-merge");
    f.git("merge", "-q", "--no-ff", mainNext, "-m", "chore: merge main");
    const contributorMergeHead = f.git("rev-parse", "HEAD");

    const failClosedCases: Array<{
      label: string;
      extraEnv: Record<string, string>;
    }> = [
      { label: "local run without CI env", extraEnv: {} },
      {
        label: "direct PR head checkout with PR_HEAD_SHA=HEAD and GITHUB_REF",
        extraEnv: {
          GITHUB_REF: "refs/pull/2499/merge",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_SHA: contributorMergeHead,
          PR_HEAD_SHA: contributorMergeHead,
        },
      },
      {
        label: "inherited outer CI env with mismatched GITHUB_SHA",
        extraEnv: {
          GITHUB_REF: "refs/pull/999/merge",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_SHA: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
        },
      },
      {
        label: "coalesced push to main (refs/heads/main)",
        extraEnv: {
          GITHUB_REF: "refs/heads/main",
          GITHUB_EVENT_NAME: "push",
          GITHUB_SHA: contributorMergeHead,
        },
      },
      {
        label: "merge_group queue commit (even if PR_HEAD_SHA matched parent2)",
        extraEnv: {
          GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-2499",
          GITHUB_EVENT_NAME: "merge_group",
          GITHUB_SHA: contributorMergeHead,
          PR_HEAD_SHA: mainNext,
        },
      },
    ];

    for (const mode of ["HEAD", "--worktree"] as const) {
      for (const testCase of failClosedCases) {
        f.resetLogs();
        const result = spawnSync("bash", [script, base, mode], {
          cwd: f.cwd,
          env: { ...f.env, ...testCase.extraEnv },
          encoding: "utf8",
        });
        expect(
          result.status,
          `${mode} / ${testCase.label}: ${result.stderr}`,
        ).toBe(0);
        // Must NOT drop scripts/early-pr-commit.ts by advancing base to HEAD^1!
        expect(
          f.readChecked("eslint"),
          `${mode} / ${testCase.label}`,
        ).toContain("scripts/early-pr-commit.ts");
        expect(result.stdout, `${mode} / ${testCase.label}`).not.toContain(
          "EFFECTIVE_BASE=",
        );
      }
    }
  } finally {
    f.dispose();
  }
});

it("diffs single-parent commits and octopus merges normally without adjusting BASE", () => {
  const f = commitFixture();
  try {
    const base = f.writeAndCommit(
      "scripts/base.ts",
      "export const base = 1;\n",
      "chore: base",
    );
    const soloHead = f.writeAndCommit(
      "scripts/solo.ts",
      "export const solo = 1;\n",
      "feat: solo commit",
    );

    const single = spawnSync("bash", [script, base, "HEAD"], {
      cwd: f.cwd,
      env: {
        ...f.env,
        GITHUB_REF: "refs/pull/2499/merge",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_SHA: soloHead,
        PR_HEAD_SHA: soloHead,
      },
      encoding: "utf8",
    });
    expect(single.status, single.stderr).toBe(0);
    expect(f.readChecked("eslint")).toEqual(["scripts/solo.ts"]);
    expect(single.stdout).toContain(
      `BASE=${base} HEAD=${soloHead} changed_file_count=1`,
    );
    expect(single.stdout).not.toContain("EFFECTIVE_BASE=");

    // Create a 3-parent octopus merge; must never advance base to parent1.
    f.git("checkout", "-q", "-b", "branch-a", base);
    const branchA = f.writeAndCommit(
      "scripts/a.ts",
      "export const a = 1;\n",
      "feat: a",
    );
    f.git("checkout", "-q", "-b", "branch-b", base);
    const branchB = f.writeAndCommit(
      "scripts/b.ts",
      "export const b = 1;\n",
      "feat: b",
    );
    f.git("checkout", "-q", "main");
    f.git(
      "merge",
      "-q",
      "-s",
      "octopus",
      branchA,
      branchB,
      "-m",
      "merge: octopus",
    );
    const octopusHead = f.git("rev-parse", "HEAD");
    f.resetLogs();

    const octopus = spawnSync("bash", [script, base, "HEAD"], {
      cwd: f.cwd,
      env: {
        ...f.env,
        GITHUB_REF: "refs/pull/2499/merge",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_SHA: octopusHead,
        PR_HEAD_SHA: branchA,
      },
      encoding: "utf8",
    });
    expect(octopus.status, octopus.stderr).toBe(0);
    expect(f.readChecked("eslint")).toEqual([
      "scripts/a.ts",
      "scripts/b.ts",
      "scripts/solo.ts",
    ]);
    expect(octopus.stdout).not.toContain("EFFECTIVE_BASE=");
  } finally {
    f.dispose();
  }
});
