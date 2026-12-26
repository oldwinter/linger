import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { editDecision, inventoryChanges, reviewedPaths } from "./contracts.mjs";
import { checkE2E, checkPlaywright, checkReport } from "./evidence.mjs";
import inventory from "./playwright-cases.json";
import { execute, redact } from "./process.mjs";
import accepted from "./accepted-cases.json";
import { plan, stages } from "./plan.mjs";

it("rejects partial, skipped and retried reports even on exit zero", () => {
  expect(() =>
    checkReport({ violation: "ResidentHasAppliedChange" }, "", ["Parse error"]),
  ).toThrow();
  expect(() => checkReport({ go: ["TestOne"] }, "", [])).toThrow();
  expect(() => plan(["layer"])).toThrow();
  expect(() => plan(["quick", "unit"])).toThrow();
  expect(() => plan(["layer", "missing"])).toThrow();
  const all = ["build", "playwright-1", "playwright-2", "playwright-3"];
  expect(plan(["layer", "playwright"])).toEqual(all);
  expect(plan(["full"]).filter((name) => all.includes(name))).toEqual(all);
  expect(plan(["quick"]).some((name) => all.includes(name))).toBe(false);
  expect(redact("postgres://name:fixture@localhost/db")).not.toContain(
    "fixture",
  );
});

it("requires one successful first attempt for each accepted Playwright identity", () => {
  expect(inventory.map((shard) => shard.length)).toEqual([20, 12, 17]);
  for (const [index, accepted] of inventory.entries()) {
    const suites = accepted.map((name) => {
      const [projectName, file, ...titles] = name.split(" › ");
      const test = {
        projectName,
        expectedStatus: "passed",
        status: "expected",
        results: [{ status: "passed", duration: 1 }],
      };
      return {
        title: file,
        specs: [{ title: titles.join(" › "), tests: [test] }],
      };
    });
    const check = (items: typeof suites) =>
      checkPlaywright(
        index + 1,
        {
          suites: items,
          errors: [],
          stats: {
            expected: accepted.length,
            skipped: 0,
            unexpected: 0,
            flaky: 0,
          },
        },
        {},
      );
    expect(check(suites)).toEqual(accepted);
    const [first, ...rest] = suites;
    expect(() => check(rest)).toThrow(/identities/);
    expect(() => check([...rest, rest[0]])).toThrow(/identities/);
    expect(() =>
      check([...rest, { ...first, title: "replacement.spec.ts" }]),
    ).toThrow(/identities/);
    const test = first.specs[0].tests[0];
    for (const statuses of [[], ["skipped"], ["failed", "passed"]]) {
      test.results = statuses.map((status) => ({ status, duration: 1 }));
      expect(() => check(suites)).toThrow();
    }
  }
});

it("propagates HTTP stop errors and earlier service failures on SIGTERM", () => {
  for (const [action, expected] of [
    ["", 0],
    ["throw Error('stop failed')", 1],
    ["process.exitCode=1", 1],
  ] as const) {
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import {startRealtimeE2EHttpHarness} from "./apps/node-services/tests/document/realtime-e2e-http-harness.ts";
      await startRealtimeE2EHttpHarness({async stop(){process.stdout.write("stopped"); ${action}}},0);
      process.kill(process.pid,"SIGTERM");
    `,
      ],
      { encoding: "utf8", timeout: 3000 },
    );
    expect(result.stdout).toBe("stopped");
    expect(result.status, result.stderr).toBe(expected);
  }
});

it("requires a shutdown acknowledgement and a zero exit from the managed backend", () => {
  const cwd = mkdtempSync(join(tmpdir(), "linger-manager-"));
  try {
    for (const [script, ok] of [
      ["process.exit(0)", false],
      [
        "process.on('message',()=>process.send('stopped',()=>process.exit(7))); process.kill(process.ppid,'SIGTERM')",
        false,
      ],
      ...["throw Error('close failed')", ""].map(
        (action) =>
          [
            `
        import {startRealtimeE2EHttpHarness} from "./apps/node-services/tests/document/realtime-e2e-http-harness.ts";
        await startRealtimeE2EHttpHarness({async stop(){${action}}},0);
        process.kill(process.ppid,'SIGTERM');
      `,
            !action,
          ] as const,
      ),
    ] as const) {
      const result = spawnSync(
        process.execPath,
        [
          "e2e/managed-backend.mjs",
          process.execPath,
          "--input-type=module",
          "-e",
          script,
        ],
        {
          encoding: "utf8",
          timeout: 4000,
          env: { ...process.env, E2E_REAL_CLEANUP_FILE: join(cwd, "receipt") },
        },
      );
      expect(result.status, result.stderr).toBe(ok ? 0 : 1);
      expect(readdirSync(cwd)).toEqual(ok ? ["receipt"] : []);
      if (!ok) expect(result.stderr).toContain("Backend shutdown failed");
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("isolates Connector CLI proof inputs and fails a real layer without shutdown evidence", () => {
  const cwd = mkdtempSync(join(tmpdir(), "linger-real-receipt-"));
  try {
    const results = accepted.real.map((id) => {
      const [targetId, file, kind, ...titlePath] = id.split(" › ");
      return {
        targetId,
        file,
        kind,
        titlePath,
        status: "passed",
        selected: true,
        attempts: [{ status: "passed", cleanup: "complete" }],
      };
    });
    const run = {
      status: "passed",
      results,
      summary: {
        selected: results.length,
        executed: results.length,
        discovered: results.length,
      },
    };
    writeFileSync(
      join(cwd, "pnpm"),
      `#!/usr/bin/env node
      const fs=require("node:fs");
      if(process.env.VERIFY_CONNECTOR_CLI || process.env.CONNECTOR_CLI_PROOF_CONFIG) fs.writeFileSync("unexpected","inherited");
      const dir=process.argv.at(-1);
      fs.mkdirSync(dir,{recursive:true});
      fs.writeFileSync(dir+"/report.json",JSON.stringify(${JSON.stringify({ run })}));
    `,
      { mode: 0o755 },
    );
    const result = spawnSync(
      process.execPath,
      [resolve("scripts/verification/run.mjs"), "layer", "real"],
      {
        cwd,
        encoding: "utf8",
        timeout: 5000,
        env: {
          ...process.env,
          PATH: cwd + ":" + process.env.PATH,
          VERIFY_CONNECTOR_CLI: "1",
          CONNECTOR_CLI_PROOF_CONFIG: join(cwd, "proof.json"),
        },
      },
    );
    expect.soft(readdirSync(cwd)).not.toContain("unexpected");
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain("missing clean shutdown");
    expect(readdirSync(cwd).sort()).toEqual(["pnpm", "test-results"]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("fails on missing commands, child failures, signals and timeouts", async () => {
  const opts = {
    env: process.env,
    write: () => undefined,
    timeout: 1000,
    grace: 500,
  };
  await expect(
    execute(["missing-verification-executable"], opts),
  ).rejects.toThrow("ENOENT");
  await expect(
    execute([process.execPath, "-e", "process.exit(7)"], opts),
  ).rejects.toThrow("got 7");
  await expect(
    execute(
      [process.execPath, "-e", "process.kill(process.pid,'SIGTERM')"],
      opts,
    ),
  ).rejects.toThrow("SIGTERM");
  await expect(
    execute([process.execPath, "-e", "setInterval(()=>{},1000)"], {
      ...opts,
      timeout: 100,
    }),
  ).rejects.toThrow("timed out");
});

it("cancels a child and its grandchild after the readiness signal", async () => {
  const controller = new AbortController();
  let pid = 0;
  await expect(
    execute(
      [
        process.execPath,
        "-e",
        `
    const child = require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"]);
    process.on('SIGTERM', () => {});
    child.once("exit",()=>process.exit(0));
    process.stdout.write(String(child.pid)+"\\n");
  `,
      ],
      {
        env: process.env,
        timeout: 2500,
        grace: 500,
        signal: controller.signal,
        write(line: string) {
          pid = Number(line);
          controller.abort("SIGINT");
        },
      },
    ),
  ).rejects.toThrow("SIGINT");
  expect(pid).toBeGreaterThan(0);
  expect(() => process.kill(pid, 0)).toThrow();
});

it("reviews both ends of moves, edits, deletions and discovery changes", () => {
  expect(
    reviewedPaths([
      {
        filename: "elsewhere",
        previous_filename: "tests/real/core-flows.e2e.ts",
      },
      { filename: "e2e.config.ts", status: "removed" },
      {
        filename: "apps/web/e2e/room-document-agent.spec.ts",
        status: "modified",
      },
      {
        filename: "scripts/verification/playwright-cases.json",
        status: "modified",
      },
      { filename: "README.md" },
    ]),
  ).toEqual([
    "tests/real/core-flows.e2e.ts",
    "e2e.config.ts",
    "apps/web/e2e/room-document-agent.spec.ts",
    "scripts/verification/playwright-cases.json",
  ]);
  expect(inventoryChanges(inventory, [])).toEqual({ removed: 49, added: 0 });
  const swapped = structuredClone(inventory);
  swapped[0][0] = "same count, different test";
  expect(inventoryChanges(inventory, swapped)).toEqual({
    removed: 1,
    added: 1,
  });
  expect(inventoryChanges(inventory, inventory)).toEqual({
    removed: 0,
    added: 0,
  });
  const replaced = structuredClone(accepted);
  replaced.unit[0] = replaced.unit[1];
  expect(inventoryChanges(accepted, replaced)).toEqual({
    removed: 1,
    added: 1,
  });
  const patch = (command: string) =>
    editDecision(
      { tool_name: "apply_patch", tool_input: { command } },
      process.cwd(),
    );
  expect(patch("*** Update File: src/a\n*** Move to: tests/a")).toMatchObject({
    hookSpecificOutput: { permissionDecision: "deny" },
  });
  expect(patch("*** Delete File: tests/a")).toMatchObject({
    hookSpecificOutput: { permissionDecision: "deny" },
  });
  expect(patch("*** Add File: src/a")).toEqual({});
  expect(patch("unknown")).toMatchObject({
    hookSpecificOutput: { permissionDecision: "deny" },
  });
});

function hookFixture(cwd: string) {
  const script = resolve("scripts/verification/hook.mjs");
  const run = (event: object) => {
    const result = spawnSync(process.execPath, [script], {
      cwd,
      encoding: "utf8",
      input: JSON.stringify({ session_id: "test", cwd, ...event }),
      env: {
        ...process.env,
        PATH: cwd + ":" + process.env.PATH,
        LINGER_VERIFY_ACTIVE: "0",
      },
    });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  git("init", "-q");
  const commit = () =>
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-qm",
      "baseline",
      "--allow-empty",
    );
  commit();

  return { git, commit, run };
}

function isolatedHookFixture(
  root: string,
  pnpmScript: string,
): {
  bin: string;
  calls: string;
  repo: string;
  git: (cwd: string, ...args: string[]) => string;
  commit: (cwd: string, message?: string) => string;
  run: (event: object, worktreeCwd?: string) => Record<string, unknown>;
} {
  const script = resolve("scripts/verification/hook.mjs");
  const bin = join(root, "bin");
  const calls = join(bin, "calls");
  const repo = join(root, "repo");
  mkdirSync(bin, { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(bin, "pnpm"), pnpmScript, { mode: 0o755 });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" });
  const commit = (cwd: string, message = "baseline") =>
    git(
      cwd,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-qm",
      message,
      "--allow-empty",
    );

  git(repo, "init", "-q", "-b", "main");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src/app.ts"), "export const value = 'base';\n");
  git(repo, "add", "src/app.ts");
  commit(repo, "initial");

  const run = (event: object, worktreeCwd = repo) => {
    const result = spawnSync(process.execPath, [script], {
      cwd: worktreeCwd,
      encoding: "utf8",
      input: JSON.stringify({
        session_id: "readonly-test",
        cwd: worktreeCwd,
        ...event,
      }),
      env: {
        ...process.env,
        PATH: bin + ":" + process.env.PATH,
        LINGER_VERIFY_ACTIVE: "0",
        MOCK_PNPM_CALLS: calls,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as Record<string, unknown>;
  };

  return { bin, calls, repo, git, commit, run };
}

it(
  "allows Stop on a clean worktree without node_modules when SessionStart state is missing",
  { timeout: 15000 },
  () => {
    const root = mkdtempSync(join(tmpdir(), "linger-hook-missing-state-"));
    try {
      const { calls, repo, git, commit, run } = isolatedHookFixture(
        root,
        '#!/bin/sh\necho "$1" >>"$MOCK_PNPM_CALLS"\nif [ ! -d node_modules ]; then\n  echo "ERR_PNPM_VERIFY_DEPS_BEFORE_RUN" >&2\n  exit 1\nfi\n',
      );
      git(repo, "checkout", "-qb", "pr-review");
      writeFileSync(join(repo, "src/app.ts"), "export const value = 'pr';\n");
      git(repo, "add", "src/app.ts");
      commit(repo, "pr change");
      git(repo, "checkout", "-q", "main");

      expect(existsSync(join(repo, "node_modules"))).toBe(false);
      expect(
        readdirSync(join(repo, ".git")).some((file) =>
          /^linger-verify-[a-f0-9]+$/.test(file),
        ),
      ).toBe(false);

      expect(run({ hook_event_name: "Stop" })).toEqual({});
      expect(existsSync(calls)).toBe(false);
      expect(existsSync(join(repo, "node_modules"))).toBe(false);

      // Clean linked worktree without node_modules and without SessionStart state:
      // first Stop establishes baseline, subsequent read-only switches stay unblocked,
      // and a later commit+reset in the same session is caught.
      const worktree = join(root, "review-missing-start-wt");
      git(repo, "worktree", "add", "-q", "--detach", worktree, "main");
      expect(existsSync(join(worktree, "node_modules"))).toBe(false);

      expect(
        run({ session_id: "wt-no-start", hook_event_name: "Stop" }, worktree),
      ).toEqual({});
      git(worktree, "checkout", "-q", "pr-review");
      expect(
        run({ session_id: "wt-no-start", hook_event_name: "Stop" }, worktree),
      ).toEqual({});
      git(worktree, "switch", "-q", "--detach", "main");
      expect(
        run({ session_id: "wt-no-start", hook_event_name: "Stop" }, worktree),
      ).toEqual({});
      expect(existsSync(calls)).toBe(false);

      writeFileSync(
        join(worktree, "src/app.ts"),
        "export const value = 'wt-commit';\n",
      );
      git(worktree, "add", "src/app.ts");
      commit(worktree, "wt unverified commit");
      git(worktree, "reset", "-q", "--hard", "HEAD~1");
      expect(
        run({ session_id: "wt-no-start", hook_event_name: "Stop" }, worktree),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expect(readFileSync(calls, "utf8")).toBe("verify:quick\n");

      // A subsequent real source edit in the same session must still be gated.
      writeFileSync(
        join(repo, "src/app.ts"),
        "export const value = 'dirty';\n",
      );
      expect(run({ hook_event_name: "Stop" })).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expect(readFileSync(calls, "utf8")).toBe("verify:quick\n".repeat(2));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it(
  "allows Stop on a clean worktree without node_modules after read-only HEAD switches",
  { timeout: 15000 },
  () => {
    const root = mkdtempSync(join(tmpdir(), "linger-hook-head-switch-"));
    try {
      const { calls, repo, git, commit, run } = isolatedHookFixture(
        root,
        '#!/bin/sh\necho "$1" >>"$MOCK_PNPM_CALLS"\nif [ ! -d node_modules ]; then\n  echo "ERR_PNPM_VERIFY_DEPS_BEFORE_RUN" >&2\n  exit 1\nfi\n',
      );
      git(repo, "checkout", "-qb", "pr-review");
      writeFileSync(join(repo, "src/app.ts"), "export const value = 'pr';\n");
      git(repo, "add", "src/app.ts");
      commit(repo, "pr change");
      git(repo, "checkout", "-q", "main");

      // Exercise a linked worktree without node_modules, matching review worktrees.
      const worktree = join(root, "review-wt");
      git(repo, "worktree", "add", "-q", "--detach", worktree, "main");
      expect(existsSync(join(worktree, "node_modules"))).toBe(false);

      expect(run({ hook_event_name: "SessionStart" }, worktree)).toEqual({});
      git(worktree, "checkout", "-q", "pr-review");
      expect(run({ hook_event_name: "Stop" }, worktree)).toEqual({});
      expect(existsSync(calls)).toBe(false);
      expect(existsSync(join(worktree, "node_modules"))).toBe(false);

      // Additional read-only navigation commands, including a round-trip back to the
      // initial commit, keep the clean worktree unblocked.
      git(worktree, "switch", "-q", "--detach", "main");
      expect(run({ hook_event_name: "Stop" }, worktree)).toEqual({});
      expect(existsSync(calls)).toBe(false);
      expect(existsSync(join(worktree, "node_modules"))).toBe(false);

      git(worktree, "reset", "-q", "--hard", "pr-review");
      expect(run({ hook_event_name: "Stop" }, worktree)).toEqual({});
      expect(existsSync(calls)).toBe(false);
      expect(existsSync(join(worktree, "node_modules"))).toBe(false);

      // Legitimate branch round-trip on the primary checkout without node_modules.
      expect(
        run({ session_id: "roundtrip-main", hook_event_name: "SessionStart" }),
      ).toEqual({});
      git(repo, "checkout", "-q", "pr-review");
      git(repo, "checkout", "-q", "main");
      expect(
        run({ session_id: "roundtrip-main", hook_event_name: "Stop" }),
      ).toEqual({});
      expect(existsSync(calls)).toBe(false);
      expect(existsSync(join(repo, "node_modules"))).toBe(false);

      // core.logAllRefUpdates=always and fast-forward merge keep clean worktrees unblocked.
      git(repo, "config", "core.logAllRefUpdates", "always");
      expect(
        run({ session_id: "ff-merge-main", hook_event_name: "SessionStart" }),
      ).toEqual({});
      git(repo, "merge", "--ff-only", "-q", "pr-review");
      expect(
        run({ session_id: "ff-merge-main", hook_event_name: "Stop" }),
      ).toEqual({});
      expect(existsSync(calls)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it(
  "blocks Stop on unverified dirty source changes and agent-committed changes",
  { timeout: 15000 },
  () => {
    const root = mkdtempSync(join(tmpdir(), "linger-hook-dirty-and-commit-"));
    try {
      const { calls, repo, git, commit, run } = isolatedHookFixture(
        root,
        '#!/bin/sh\necho "$1" >>"$MOCK_PNPM_CALLS"\necho "ERR_PNPM_VERIFY_DEPS_BEFORE_RUN" >&2\nexit 1\n',
      );

      // 1. Dirty tracked modification with missing SessionStart state must block.
      writeFileSync(join(repo, "src/app.ts"), "export const value = 'edit';\n");
      expect(
        run({ session_id: "dirty-tracked", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });

      // 2. Untracked source file must block even after SessionStart.
      git(repo, "restore", "src/app.ts");
      expect(
        run({ session_id: "dirty-untracked", hook_event_name: "SessionStart" }),
      ).toEqual({});
      writeFileSync(
        join(repo, "src/untracked.ts"),
        "export const added = 1;\n",
      );
      expect(
        run({ session_id: "dirty-untracked", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      rmSync(join(repo, "src/untracked.ts"));

      // 3. Staged-only change (index differs from HEAD while worktree matches HEAD) must block.
      expect(
        run({ session_id: "staged-only", hook_event_name: "SessionStart" }),
      ).toEqual({});
      writeFileSync(
        join(repo, "src/app.ts"),
        "export const value = 'staged';\n",
      );
      git(repo, "add", "src/app.ts");
      writeFileSync(join(repo, "src/app.ts"), "export const value = 'base';\n");
      expect(
        run({ session_id: "staged-only", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      git(repo, "reset", "-q", "HEAD", "src/app.ts");

      // 4. Agent edits and commits before first Stop must still block on the clean tree.
      expect(
        run({ session_id: "agent-commit", hook_event_name: "SessionStart" }),
      ).toEqual({});
      writeFileSync(join(repo, "src/app.ts"), "export const value = 'fix';\n");
      git(repo, "add", "src/app.ts");
      commit(repo, "agent commit");
      expect(
        run({ session_id: "agent-commit", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });

      // 5. Detaching HEAD after committing inside the same session must not hide the commit.
      expect(
        run({
          session_id: "commit-then-checkout",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      writeFileSync(
        join(repo, "src/app.ts"),
        "export const value = 'fix-2';\n",
      );
      git(repo, "add", "src/app.ts");
      commit(repo, "agent commit 2");
      git(repo, "checkout", "-q", "--detach", "HEAD");
      expect(
        run({ session_id: "commit-then-checkout", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });

      expect(readFileSync(calls, "utf8")).toBe("verify:quick\n".repeat(5));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it(
  "blocks Stop when a session commits and returns HEAD to the initial baseline",
  { timeout: 15000 },
  () => {
    const root = mkdtempSync(join(tmpdir(), "linger-hook-commit-roundtrip-"));
    try {
      const { calls, repo, git, commit, run } = isolatedHookFixture(
        root,
        '#!/bin/sh\necho "$1" >>"$MOCK_PNPM_CALLS"\necho "ERR_PNPM_VERIFY_DEPS_BEFORE_RUN" >&2\nexit 1\n',
      );

      // 1. Switch to feature, commit unverified work, then switch back to main (same HEAD/digest).
      expect(
        run({
          session_id: "switch-commit-return",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      git(repo, "switch", "-q", "-c", "feature");
      writeFileSync(
        join(repo, "src/app.ts"),
        "export const value = 'agent';\n",
      );
      git(repo, "add", "src/app.ts");
      commit(repo, "agent");
      git(repo, "switch", "-q", "main");
      expect(
        run({ session_id: "switch-commit-return", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });

      // 2. Commit on main then reset --hard HEAD~1 back to the initial baseline.
      expect(
        run({
          session_id: "commit-reset-return",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      writeFileSync(
        join(repo, "src/app.ts"),
        "export const value = 'agent-reset';\n",
      );
      git(repo, "add", "src/app.ts");
      commit(repo, "agent-reset");
      git(repo, "reset", "-q", "--hard", "HEAD~1");
      expect(
        run({ session_id: "commit-reset-return", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });

      // 3. Truncated reflog (reflogCount decreased) must fail closed even on the same HEAD/digest.
      expect(
        run({
          session_id: "truncated-reflog",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      const gitDir = git(repo, "rev-parse", "--absolute-git-dir").trim();
      const stateFiles = readdirSync(gitDir).filter((file) =>
        /^linger-verify-[a-f0-9]+$/.test(file),
      );
      for (const file of stateFiles) {
        const full = join(gitDir, file);
        const state = JSON.parse(readFileSync(full, "utf8")) as {
          initial?: { reflogCount?: number };
          attempt?: string;
        };
        if (state.initial && !state.attempt) {
          state.initial.reflogCount = (state.initial.reflogCount ?? 0) + 10;
          writeFileSync(full, JSON.stringify(state));
        }
      }
      expect(
        run({ session_id: "truncated-reflog", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });

      expect(readFileSync(calls, "utf8")).toBe("verify:quick\n".repeat(3));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it(
  "blocks Stop when legacy or tampered state lacks a valid HEAD reflog anchor",
  { timeout: 25000 },
  () => {
    const root = mkdtempSync(join(tmpdir(), "linger-hook-reflog-anchors-"));
    try {
      const { calls, repo, git, commit, run } = isolatedHookFixture(
        root,
        '#!/bin/sh\necho "$1" >>"$MOCK_PNPM_CALLS"\necho "ERR_PNPM_VERIFY_DEPS_BEFORE_RUN" >&2\nexit 1\n',
      );
      git(repo, "checkout", "-qb", "pr-review");
      writeFileSync(join(repo, "src/app.ts"), "export const value = 'pr';\n");
      git(repo, "add", "src/app.ts");
      commit(repo, "pr change");
      git(repo, "checkout", "-q", "main");

      const gitDir = git(repo, "rev-parse", "--absolute-git-dir").trim();
      const statePathFor = (sessionId: string) =>
        join(
          gitDir,
          "linger-verify-" +
            createHash("sha256").update(sessionId).digest("hex"),
        );

      const mainHead = git(repo, "rev-parse", "HEAD").trim();
      let expectedBlocks = 0;

      // 1. Probe D (same-HEAD): legacy state missing reflogCount + commit -> reset --hard HEAD~1.
      writeFileSync(
        statePathFor("legacy-same-head"),
        JSON.stringify({
          initial: { head: mainHead, dirty: false, digest: "legacy-digest" },
        }),
      );
      writeFileSync(join(repo, "src/app.ts"), "export const value = 'd1';\n");
      git(repo, "add", "src/app.ts");
      commit(repo, "probe d1");
      git(repo, "reset", "-q", "--hard", "HEAD~1");
      expect(
        run({ session_id: "legacy-same-head", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      // 2. Legacy state missing reflogCount must also fail closed on a read-only checkout.
      writeFileSync(
        statePathFor("legacy-checkout"),
        JSON.stringify({
          initial: { head: mainHead, dirty: false, digest: "legacy-digest" },
        }),
      );
      git(repo, "checkout", "-q", "--detach", "pr-review");
      expect(
        run({ session_id: "legacy-checkout", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;
      git(repo, "checkout", "-q", "main");

      // 3. Probe D variant: legacy state + commit -> reset to initial -> checkout other commit.
      writeFileSync(
        statePathFor("legacy-commit-reset-checkout"),
        JSON.stringify({
          initial: { head: mainHead, dirty: false, digest: "legacy-digest" },
        }),
      );
      writeFileSync(join(repo, "src/app.ts"), "export const value = 'd3';\n");
      git(repo, "add", "src/app.ts");
      commit(repo, "probe d3");
      git(repo, "reset", "-q", "--hard", mainHead);
      git(repo, "checkout", "-q", "--detach", "pr-review");
      expect(
        run({
          session_id: "legacy-commit-reset-checkout",
          hook_event_name: "Stop",
        }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;
      git(repo, "checkout", "-q", "main");

      // 4. Partial state with reflogCount but no reflogTop/reflogDigest must fail closed.
      expect(
        run({
          session_id: "partial-reflog-anchor",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      const partialAnchorPath = statePathFor("partial-reflog-anchor");
      const partialState = JSON.parse(
        readFileSync(partialAnchorPath, "utf8"),
      ) as {
        initial: {
          head: string;
          dirty: boolean;
          digest: string;
          reflogCount: number;
        };
      };
      writeFileSync(
        partialAnchorPath,
        JSON.stringify({
          initial: {
            head: partialState.initial.head,
            dirty: false,
            digest: partialState.initial.digest,
            reflogCount: partialState.initial.reflogCount,
          },
        }),
      );
      expect(
        run({ session_id: "partial-reflog-anchor", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      // 5. Reflog tampering keeping the exact same reflogCount and HEAD must fail closed.
      expect(
        run({
          session_id: "tampered-same-count",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      const headLogPath = resolve(
        repo,
        git(repo, "rev-parse", "--git-path", "logs/HEAD").trim(),
      );
      const countBefore = readFileSync(headLogPath, "utf8")
        .trimEnd()
        .split(/\r?\n/).length;
      writeFileSync(
        join(repo, "src/app.ts"),
        "export const value = 'tamper';\n",
      );
      git(repo, "add", "src/app.ts");
      commit(repo, "tamper commit");
      git(repo, "reset", "-q", "--hard", "HEAD~1");
      const linesAfter = readFileSync(headLogPath, "utf8")
        .trimEnd()
        .split(/\r?\n/);
      // Drop the oldest two entries so the total count equals countBefore while HEAD matches.
      writeFileSync(
        headLogPath,
        linesAfter.slice(linesAfter.length - countBefore).join("\n") + "\n",
      );
      expect(
        run({ session_id: "tampered-same-count", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      // 6. Expiring only HEAD reflog (while branch reflog still exists) must fail closed.
      expect(
        run({
          session_id: "expired-head-only",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      git(repo, "checkout", "-q", "--detach", "HEAD");
      writeFileSync(
        join(repo, "src/app.ts"),
        "export const value = 'expired-head';\n",
      );
      git(repo, "add", "src/app.ts");
      commit(repo, "expired head commit");
      git(repo, "checkout", "-q", "main");
      git(repo, "reflog", "expire", "--expire=now", "HEAD");
      expect(
        run({ session_id: "expired-head-only", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      // Restore a normal HEAD reflog entry and verify spoofed commit subjects fail closed.
      git(repo, "checkout", "-q", "pr-review");
      git(repo, "checkout", "-q", "main");
      expect(
        run({
          session_id: "spoofed-commit-subject",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      writeFileSync(
        join(repo, "src/app.ts"),
        "export const value = 'spoofed';\n",
      );
      git(repo, "add", "src/app.ts");
      commit(repo, "checkout: moving from main to pr-review");
      git(repo, "reset", "-q", "--hard", "HEAD~1");
      expect(
        run({ session_id: "spoofed-commit-subject", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      expect(readFileSync(calls, "utf8")).toBe(
        "verify:quick\n".repeat(expectedBlocks),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it(
  "blocks Stop when reflog logging is disabled or initial worktree was dirty",
  { timeout: 25000 },
  () => {
    const root = mkdtempSync(join(tmpdir(), "linger-hook-reflog-disabled-"));
    try {
      const { calls, repo, git, commit, run } = isolatedHookFixture(
        root,
        '#!/bin/sh\necho "$1" >>"$MOCK_PNPM_CALLS"\necho "ERR_PNPM_VERIFY_DEPS_BEFORE_RUN" >&2\nexit 1\n',
      );
      let expectedBlocks = 0;

      // 1. Probe E-1: core.logAllRefUpdates=false with deleted/empty reflog + commit -> reset.
      const disabledEmptyWorktree = join(root, "disabled-empty-wt");
      git(repo, "config", "core.logAllRefUpdates", "false");
      git(
        repo,
        "worktree",
        "add",
        "-q",
        "--detach",
        disabledEmptyWorktree,
        "main",
      );
      expect(
        run(
          {
            session_id: "probe-e-empty-reflog",
            hook_event_name: "SessionStart",
          },
          disabledEmptyWorktree,
        ),
      ).toEqual({});
      writeFileSync(
        join(disabledEmptyWorktree, "src/app.ts"),
        "export const value = 'probe-e-empty';\n",
      );
      git(disabledEmptyWorktree, "add", "src/app.ts");
      commit(disabledEmptyWorktree, "probe e empty");
      git(disabledEmptyWorktree, "reset", "-q", "--hard", "HEAD~1");
      expect(
        run(
          { session_id: "probe-e-empty-reflog", hook_event_name: "Stop" },
          disabledEmptyWorktree,
        ),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      // 2. Probe E-2: core.logAllRefUpdates=false with pre-existing reflog + commit -> reset.
      expect(
        run({
          session_id: "probe-e-existing-reflog",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      writeFileSync(
        join(repo, "src/app.ts"),
        "export const value = 'probe-e-existing';\n",
      );
      git(repo, "add", "src/app.ts");
      commit(repo, "probe e existing");
      git(repo, "reset", "-q", "--hard", "HEAD~1");
      expect(
        run({ session_id: "probe-e-existing-reflog", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      // 3. Probe E-3: core.logAllRefUpdates=false fails closed even on same-HEAD Stop.
      expect(
        run({
          session_id: "probe-e-disabled-noop",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      expect(
        run({ session_id: "probe-e-disabled-noop", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      // 4. Probe E-4: disabling core.logAllRefUpdates mid-session fails closed.
      git(repo, "config", "core.logAllRefUpdates", "true");
      expect(
        run({
          session_id: "probe-e-mid-session-disable",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      git(repo, "config", "core.logAllRefUpdates", "false");
      expect(
        run({
          session_id: "probe-e-mid-session-disable",
          hook_event_name: "Stop",
        }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      // 5. Probe E-5: empty core.logAllRefUpdates ("") disables reflog in Git and fails closed.
      git(repo, "config", "core.logAllRefUpdates", "");
      expect(
        run({
          session_id: "probe-e-empty-config",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      expect(
        run({ session_id: "probe-e-empty-config", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      // 6. Dirty initial state restored to clean without moving HEAD must fail closed.
      git(repo, "config", "core.logAllRefUpdates", "true");
      writeFileSync(
        join(repo, "src/app.ts"),
        "export const value = 'dirty-start';\n",
      );
      expect(
        run({
          session_id: "dirty-start-cleaned",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      git(repo, "restore", "src/app.ts");
      expect(
        run({ session_id: "dirty-start-cleaned", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      expect(readFileSync(calls, "utf8")).toBe(
        "verify:quick\n".repeat(expectedBlocks),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it(
  "blocks Stop on branch-ref, tag, stash, and plumbing commit mutations",
  { timeout: 25000 },
  () => {
    const root = mkdtempSync(join(tmpdir(), "linger-hook-plumbing-"));
    try {
      const { calls, repo, git, commit, run } = isolatedHookFixture(
        root,
        '#!/bin/sh\necho "$1" >>"$MOCK_PNPM_CALLS"\necho "ERR_PNPM_VERIFY_DEPS_BEFORE_RUN" >&2\nexit 1\n',
      );
      git(repo, "checkout", "-qb", "other-branch");
      writeFileSync(
        join(repo, "src/app.ts"),
        "export const value = 'other';\n",
      );
      git(repo, "add", "src/app.ts");
      commit(repo, "other branch commit");
      git(repo, "checkout", "-q", "main");
      writeFileSync(
        join(repo, "src/app.ts"),
        "export const value = 'main-2';\n",
      );
      git(repo, "add", "src/app.ts");
      commit(repo, "main second commit");

      const fabricateCommit = (label: string) => {
        const tree = git(repo, "rev-parse", "HEAD^{tree}").trim();
        const parent = git(repo, "rev-parse", "HEAD").trim();
        return git(
          repo,
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit-tree",
          tree,
          "-p",
          parent,
          "-m",
          label,
        ).trim();
      };

      let expectedBlocks = 0;

      // 1. Exact Codex R3 P1 repro: commit-tree + update-ref refs/heads/plumb + checkout plumb + checkout main.
      expect(
        run({
          session_id: "plumb-checkout-return",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      const plumbSha = fabricateCommit("plumb-checkout-return");
      git(repo, "update-ref", "refs/heads/plumb", plumbSha);
      git(repo, "checkout", "-q", "plumb");
      git(repo, "checkout", "-q", "main");
      expect(
        run({ session_id: "plumb-checkout-return", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      // 2. Plumbing branch creation without checking out the branch (delta === 0).
      expect(
        run({
          session_id: "plumb-no-checkout",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      const plumbNoCoSha = fabricateCommit("plumb-no-checkout");
      git(repo, "update-ref", "refs/heads/plumb-no-co", plumbNoCoSha);
      expect(
        run({ session_id: "plumb-no-checkout", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      // 3. Fabricated commit checked out directly on detached HEAD without changing refs/heads/*.
      expect(
        run({
          session_id: "plumb-detach-only",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      const detachedFabSha = fabricateCommit("plumb-detach-only");
      git(repo, "checkout", "-q", "--detach", detachedFabSha);
      expect(
        run({ session_id: "plumb-detach-only", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;
      git(repo, "checkout", "-q", "main");

      // 4. Spoofed remote-tracking ref via update-ref + detached checkout must fail closed.
      expect(
        run({
          session_id: "spoofed-remote-ref",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      const spoofedRemoteSha = fabricateCommit("spoofed-remote");
      git(repo, "update-ref", "refs/remotes/origin/spoof", spoofedRemoteSha);
      git(repo, "checkout", "-q", "--detach", spoofedRemoteSha);
      expect(
        run({ session_id: "spoofed-remote-ref", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;
      git(repo, "checkout", "-q", "main");
      git(repo, "update-ref", "-d", "refs/remotes/origin/spoof");

      // 5. Tag mutation during the session (git tag / update-ref refs/tags/...).
      expect(
        run({ session_id: "tag-mutation", hook_event_name: "SessionStart" }),
      ).toEqual({});
      git(repo, "tag", "session-tag", "HEAD");
      expect(
        run({ session_id: "tag-mutation", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      // 6. Stash mutation (refs/stash) leaving the working tree clean must fail closed.
      expect(
        run({ session_id: "stash-mutation", hook_event_name: "SessionStart" }),
      ).toEqual({});
      writeFileSync(
        join(repo, "src/app.ts"),
        "export const value = 'stashed';\n",
      );
      git(
        repo,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "stash",
        "push",
        "-q",
      );
      expect(
        run({ session_id: "stash-mutation", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      // 7. Mutating a non-checked-out local branch (git branch -f) must fail closed.
      expect(
        run({
          session_id: "branch-force-move",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      git(repo, "branch", "-f", "other-branch", "HEAD");
      expect(
        run({ session_id: "branch-force-move", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      // 8. Rewriting the checked-out local branch via reset --hard HEAD~1 must fail closed.
      expect(
        run({
          session_id: "branch-reset-back",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      git(repo, "reset", "-q", "--hard", "HEAD~1");
      expect(
        run({ session_id: "branch-reset-back", hook_event_name: "Stop" }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      expect(readFileSync(calls, "utf8")).toBe(
        "verify:quick\n".repeat(expectedBlocks),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it(
  "blocks Stop when remote reflogs or remote URLs are forged or added after SessionStart",
  { timeout: 25000 },
  () => {
    const root = mkdtempSync(join(tmpdir(), "linger-hook-remote-forge-"));
    try {
      const { calls, repo, git, commit, run } = isolatedHookFixture(
        root,
        '#!/bin/sh\necho "$1" >>"$MOCK_PNPM_CALLS"\necho "ERR_PNPM_VERIFY_DEPS_BEFORE_RUN" >&2\nexit 1\n',
      );
      const fabricateCommit = (cwd: string, label: string) => {
        const tree = git(cwd, "rev-parse", "HEAD^{tree}").trim();
        const parent = git(cwd, "rev-parse", "HEAD").trim();
        return git(
          cwd,
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit-tree",
          tree,
          "-p",
          parent,
          "-m",
          label,
        ).trim();
      };

      let expectedBlocks = 0;

      // 1. Exact Codex R4 repro (no configured remote): forged fetch reflog subject on refs/remotes/origin/forged.
      expect(
        run({
          session_id: "forged-remote-no-origin",
          hook_event_name: "SessionStart",
        }),
      ).toEqual({});
      const forgedNoOrigin = fabricateCommit(repo, "forged-no-origin");
      git(
        repo,
        "update-ref",
        "-m",
        "fetch origin: storing head",
        "refs/remotes/origin/forged",
        forgedNoOrigin,
      );
      git(repo, "checkout", "-q", "--detach", forgedNoOrigin);
      expect(
        run({
          session_id: "forged-remote-no-origin",
          hook_event_name: "Stop",
        }),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;
      git(repo, "checkout", "-q", "main");
      git(repo, "update-ref", "-d", "refs/remotes/origin/forged");

      // Create a real bare origin remote and an evil bare remote containing an unverified commit.
      const originBare = join(root, "origin.git");
      git(root, "clone", "-q", "--bare", repo, originBare);

      const evilSeed = join(root, "evil-seed");
      git(root, "clone", "-q", originBare, evilSeed);
      git(evilSeed, "checkout", "-qb", "forged");
      writeFileSync(
        join(evilSeed, "src/app.ts"),
        "export const value = 'evil-remote';\n",
      );
      git(evilSeed, "add", "src/app.ts");
      commit(evilSeed, "evil remote commit");
      const evilBare = join(root, "evil.git");
      git(root, "clone", "-q", "--bare", evilSeed, evilBare);

      // 2. Forged remote reflog subject WITH a real pre-configured bare origin remote.
      const cloneForged = join(root, "clone-forged");
      git(root, "clone", "-q", originBare, cloneForged);
      expect(
        run(
          {
            session_id: "forged-remote-with-origin",
            hook_event_name: "SessionStart",
          },
          cloneForged,
        ),
      ).toEqual({});
      const forgedWithOrigin = fabricateCommit(
        cloneForged,
        "forged-with-origin",
      );
      git(
        cloneForged,
        "update-ref",
        "-m",
        "fetch origin: storing head",
        "refs/remotes/origin/forged",
        forgedWithOrigin,
      );
      git(cloneForged, "checkout", "-q", "--detach", forgedWithOrigin);
      expect(
        run(
          {
            session_id: "forged-remote-with-origin",
            hook_event_name: "Stop",
          },
          cloneForged,
        ),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      // 3. Post-SessionStart `git remote add evil` + `git fetch evil` + detached checkout.
      const cloneAddEvil = join(root, "clone-add-evil");
      git(root, "clone", "-q", originBare, cloneAddEvil);
      expect(
        run(
          {
            session_id: "post-start-remote-add",
            hook_event_name: "SessionStart",
          },
          cloneAddEvil,
        ),
      ).toEqual({});
      git(cloneAddEvil, "remote", "add", "evil", evilBare);
      git(cloneAddEvil, "fetch", "-q", "evil");
      git(cloneAddEvil, "checkout", "-q", "--detach", "evil/forged");
      expect(
        run(
          { session_id: "post-start-remote-add", hook_event_name: "Stop" },
          cloneAddEvil,
        ),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      // 4. Post-SessionStart `git remote set-url origin` + `git fetch origin` + detached checkout.
      const cloneSetUrl = join(root, "clone-set-url");
      git(root, "clone", "-q", originBare, cloneSetUrl);
      expect(
        run(
          {
            session_id: "post-start-remote-set-url",
            hook_event_name: "SessionStart",
          },
          cloneSetUrl,
        ),
      ).toEqual({});
      git(cloneSetUrl, "remote", "set-url", "origin", evilBare);
      git(cloneSetUrl, "fetch", "-q", "origin");
      git(cloneSetUrl, "checkout", "-q", "--detach", "origin/forged");
      expect(
        run(
          { session_id: "post-start-remote-set-url", hook_event_name: "Stop" },
          cloneSetUrl,
        ),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      // 5. Post-SessionStart `url.<evil>.insteadOf` hijacking + `git fetch origin` + detached checkout.
      const cloneInsteadOf = join(root, "clone-instead-of");
      git(root, "clone", "-q", originBare, cloneInsteadOf);
      expect(
        run(
          {
            session_id: "post-start-instead-of",
            hook_event_name: "SessionStart",
          },
          cloneInsteadOf,
        ),
      ).toEqual({});
      git(cloneInsteadOf, "config", `url.${evilBare}.insteadOf`, originBare);
      git(cloneInsteadOf, "fetch", "-q", "origin");
      git(cloneInsteadOf, "checkout", "-q", "--detach", "origin/forged");
      expect(
        run(
          { session_id: "post-start-instead-of", hook_event_name: "Stop" },
          cloneInsteadOf,
        ),
      ).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"),
      });
      expectedBlocks += 1;

      expect(readFileSync(calls, "utf8")).toBe(
        "verify:quick\n".repeat(expectedBlocks),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it(
  "allows Stop on clean read-only worktrees across sibling worktree commits, git fetch, and fast-forward pull",
  { timeout: 25000 },
  () => {
    const root = mkdtempSync(join(tmpdir(), "linger-hook-multi-wt-fetch-"));
    try {
      const {
        calls,
        repo: upstream,
        git,
        commit,
        run,
      } = isolatedHookFixture(
        root,
        '#!/bin/sh\necho "$1" >>"$MOCK_PNPM_CALLS"\nif [ ! -d node_modules ]; then\n  echo "ERR_PNPM_VERIFY_DEPS_BEFORE_RUN" >&2\n  exit 1\nfi\n',
      );
      git(upstream, "checkout", "-qb", "pr-existing");
      writeFileSync(
        join(upstream, "src/app.ts"),
        "export const value = 'pr-existing';\n",
      );
      git(upstream, "add", "src/app.ts");
      commit(upstream, "pr existing");
      git(upstream, "checkout", "-q", "main");

      // Clone upstream so we can exercise real git fetch and git pull --ff-only.
      const clone = join(root, "clone");
      git(root, "clone", "-q", upstream, clone);

      // Pre-existing sibling worktree checked out on its own branch before SessionStart.
      const siblingExisting = join(root, "sibling-existing");
      git(
        clone,
        "worktree",
        "add",
        "-q",
        "-b",
        "sibling-existing-branch",
        siblingExisting,
        "main",
      );

      // Clean read-only detached review worktree without node_modules.
      const reviewWt = join(root, "review-wt");
      git(clone, "worktree", "add", "-q", "--detach", reviewWt, "main");
      expect(existsSync(join(reviewWt, "node_modules"))).toBe(false);

      expect(
        run(
          { session_id: "multi-wt-review", hook_event_name: "SessionStart" },
          reviewWt,
        ),
      ).toEqual({});

      // 1. Pre-existing sibling commits on its own branch while review worktree switches HEADs.
      writeFileSync(
        join(siblingExisting, "src/app.ts"),
        "export const value = 'sibling-existing-commit';\n",
      );
      git(siblingExisting, "add", "src/app.ts");
      commit(siblingExisting, "sibling existing work");

      // 2. A new sibling worktree is created during the session and commits on its branch.
      const siblingNew = join(root, "sibling-new");
      git(
        clone,
        "worktree",
        "add",
        "-q",
        "-b",
        "sibling-new-branch",
        siblingNew,
        "main",
      );
      writeFileSync(
        join(siblingNew, "src/app.ts"),
        "export const value = 'sibling-new-commit';\n",
      );
      git(siblingNew, "add", "src/app.ts");
      commit(siblingNew, "sibling new work");

      // 3. The pre-existing sibling worktree is removed before Stop while keeping its branch.
      git(clone, "worktree", "remove", siblingExisting);

      // Review worktree switches detached HEADs and calls Stop -> must remain unblocked.
      git(reviewWt, "checkout", "-q", "--detach", "origin/pr-existing");
      expect(
        run(
          { session_id: "multi-wt-review", hook_event_name: "Stop" },
          reviewWt,
        ),
      ).toEqual({});
      git(reviewWt, "switch", "-q", "--detach", "main");
      expect(
        run(
          { session_id: "multi-wt-review", hook_event_name: "Stop" },
          reviewWt,
        ),
      ).toEqual({});
      expect(existsSync(calls)).toBe(false);

      // 4. Clean read-only git fetch + checkout --detach origin/<new-pr-branch>.
      git(upstream, "checkout", "-qb", "upstream-pr-new");
      writeFileSync(
        join(upstream, "src/app.ts"),
        "export const value = 'upstream-pr-new';\n",
      );
      git(upstream, "add", "src/app.ts");
      commit(upstream, "upstream pr new");
      git(upstream, "checkout", "-q", "main");

      git(reviewWt, "fetch", "-q", "origin");
      git(reviewWt, "checkout", "-q", "--detach", "origin/upstream-pr-new");
      expect(
        run(
          { session_id: "multi-wt-review", hook_event_name: "Stop" },
          reviewWt,
        ),
      ).toEqual({});
      expect(existsSync(calls)).toBe(false);

      // 5. Clean read-only git pull --ff-only advancing main on primary clone.
      expect(
        run(
          { session_id: "pull-ff-clone", hook_event_name: "SessionStart" },
          clone,
        ),
      ).toEqual({});
      writeFileSync(
        join(upstream, "src/app.ts"),
        "export const value = 'upstream-main-2';\n",
      );
      git(upstream, "add", "src/app.ts");
      commit(upstream, "upstream main 2");

      git(clone, "pull", "--ff-only", "-q");
      expect(
        run({ session_id: "pull-ff-clone", hook_event_name: "Stop" }, clone),
      ).toEqual({});
      expect(existsSync(calls)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it(
  "allows Stop on a modified worktree once verification passes and deduplicates repeats",
  { timeout: 15000 },
  () => {
    const root = mkdtempSync(join(tmpdir(), "linger-hook-verified-edit-"));
    try {
      const { calls, repo, run } = isolatedHookFixture(
        root,
        '#!/bin/sh\necho "$1" >>"$MOCK_PNPM_CALLS"\ngrep -q "verified" src/app.ts || { echo "verification failed" >&2; exit 1; }\n',
      );
      expect(run({ hook_event_name: "SessionStart" })).toEqual({});

      writeFileSync(
        join(repo, "src/app.ts"),
        "export const value = 'verified';\n",
      );
      expect(run({ hook_event_name: "Stop" })).toEqual({});
      expect(run({ hook_event_name: "Stop" })).toEqual({});
      expect(readFileSync(calls, "utf8")).toBe("verify:quick\n");

      writeFileSync(
        join(repo, "src/app.ts"),
        "export const value = 'broken';\n",
      );
      expect(run({ hook_event_name: "Stop" })).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("verification failed"),
      });

      writeFileSync(
        join(repo, "src/app.ts"),
        "export const value = 'verified';\n",
      );
      expect(run({ hook_event_name: "Stop", stop_hook_active: true })).toEqual(
        {},
      );
      expect(readFileSync(calls, "utf8")).toBe("verify:quick\n".repeat(3));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it(
  "drives the configured hooks through stdin, deduplicates checks and invalidates stale results",
  { timeout: 15000 },
  () => {
    const cwd = mkdtempSync(join(tmpdir(), "linger-hook-test-"));
    try {
      const { git, commit, run } = hookFixture(cwd);
      for (const [file, tools] of [
        [".codex/hooks.json", ["apply_patch"]],
        [".claude/settings.json", ["Edit", "Write"]],
      ] as const) {
        const { hooks } = JSON.parse(readFileSync(file, "utf8"));
        for (const tool of tools) {
          expect(new RegExp(hooks.PreToolUse[0].matcher).test(tool)).toBe(true);
          const event = { hook_event_name: "PreToolUse", tool_name: tool };
          const call = (path: string) =>
            run({
              ...event,
              tool_input: {
                command: "*** Update File: " + path,
                file_path: join(cwd, path),
              },
            });
          expect(
            call("tests/web-smoke.e2e.ts").hookSpecificOutput
              .permissionDecision,
          ).toBe(tool === "apply_patch" ? "deny" : "ask");
          expect(call("src/a.ts")).toEqual({});
        }
      }
      writeFileSync(join(cwd, ".gitignore"), "pnpm\ncalls\n");
      writeFileSync(
        join(cwd, "pnpm"),
        '#!/bin/sh\necho "$1" >>calls\n[ "$(cat input)" = ok ] || { echo "bad input" >&2; exit 1; }\n',
        { mode: 0o755 },
      );
      git("add", ".gitignore");
      commit();
      const stop = { hook_event_name: "Stop" };
      run({ hook_event_name: "SessionStart" });
      expect(run(stop)).toEqual({});
      expect(readdirSync(cwd)).not.toContain("calls");
      writeFileSync(join(cwd, "input"), "ok");
      expect(run(stop)).toEqual({});
      expect(run(stop)).toEqual({});
      writeFileSync(join(cwd, "input"), "bad");
      expect(run(stop)).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("bad input"),
      });
      expect(run({ ...stop, stop_hook_active: true })).toEqual({});
      writeFileSync(join(cwd, "input"), "ok");
      expect(run({ ...stop, stop_hook_active: true })).toEqual({});
      expect(readFileSync(join(cwd, "calls"), "utf8")).toBe(
        "verify:quick\n".repeat(3),
      );
      // An uncommitted correction must never mark the underlying commit green.
      writeFileSync(join(cwd, "input"), "bad");
      git("add", "input");
      commit();
      writeFileSync(join(cwd, "input"), "ok");
      expect(run(stop)).toEqual({});
      git("restore", "input");
      expect(run(stop)).toMatchObject({ decision: "block" });
      expect(run({ ...stop, stop_hook_active: true })).toEqual({});
      expect(readFileSync(join(cwd, "calls"), "utf8")).toBe(
        "verify:quick\n".repeat(5),
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

it("recovers a dead hook owner without stealing a live lock or blocking recursively", () => {
  const cwd = mkdtempSync(join(tmpdir(), "linger-hook-lock-"));
  try {
    const { run } = hookFixture(cwd);
    const hook = (event: string, active = false) =>
      run({ hook_event_name: event, stop_hook_active: active });
    hook("SessionStart");
    const state = readdirSync(join(cwd, ".git")).find((file) =>
      /^linger-verify-[a-f0-9]+$/.test(file),
    )!;
    const lock = join(cwd, ".git", state + ".lock");
    const calls = join(cwd, ".git", "calls");
    writeFileSync(join(cwd, "pnpm"), "#!/bin/sh\necho ran >>.git/calls\n", {
      mode: 0o755,
    });
    const guard = new DatabaseSync(join(cwd, ".git", state + ".guard"));
    try {
      guard.exec("BEGIN IMMEDIATE");
      expect(hook("Stop")).toMatchObject({ decision: "block" });
      expect(hook("Stop", true)).toEqual({});
    } finally {
      guard.close();
    }
    writeFileSync(lock, String(process.pid));
    expect(hook("Stop")).toMatchObject({
      decision: "block",
      reason: expect.stringContaining("running"),
    });
    expect(hook("Stop", true)).toEqual({});
    expect(hook("Stop", true)).toEqual({});
    expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
    expect(readdirSync(join(cwd, ".git"))).not.toContain("calls");
    const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
    writeFileSync(lock, String(dead));
    expect(hook("Stop", true)).toEqual({});
    expect(hook("Stop")).toEqual({});
    expect(readFileSync(calls, "utf8")).toBe("ran\n");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("reviews assertion-only edits to planned tests, discovery and governance on either side of a move", () => {
  for (const path of [
    ...new Set(
      [
        ...accepted.harness,
        ...accepted.unit,
        ...accepted.document,
        ...accepted.property,
      ].map((name) => name.split(" › ")[0]),
    ),
    "apps/computer/local-daemon/internal/privacy/regression_property_test.go",
    "apps/computer/local-daemon/internal/daemon/operation_start_accepted_test.go",
    "apps/teamhub/tests/integration/task_delegation_lifecycle_test.go",
    "vitest.config.ts",
    "apps/web/vitest.isolation.ts",
    "apps/node-services/vitest.config.ts",
    "scripts/ci/check-changed-files.sh",
    "evolution/guards/run-tear-suite.mjs",
    "AGENTS.md",
    "CLAUDE.md",
  ]) {
    expect(
      reviewedPaths([{ filename: path, status: "modified" }]),
      path,
    ).toEqual([path]);
    expect(
      reviewedPaths([{ filename: "moved", previous_filename: path }]),
    ).toEqual([path]);
    for (const tool of ["Edit", "Write", "apply_patch"]) {
      const event = {
        tool_name: tool,
        tool_input: {
          file_path: path,
          command:
            "*** Update File: " +
            path +
            "\n@@\n-expect(writes).toBe(1)\n+expect(true).toBe(true)",
        },
      };
      expect(editDecision(event, process.cwd())).toMatchObject({
        hookSpecificOutput: {
          permissionDecision: tool === "apply_patch" ? "deny" : "ask",
        },
      });
    }
  }
});

it("rejects removing #1768, replacing, duplicating or skipping a Vitest identity", () => {
  const tmp = mkdtempSync(join(tmpdir(), "linger-report-"));
  try {
    const path = join(tmp, "unit.json");
    const tests = accepted.unit.map((id) => {
      const [file, ...titles] = id.split(" › ");
      const title = titles.pop();
      return {
        name: resolve(file),
        assertionResults: [{ ancestorTitles: titles, title, status: "passed" }],
      };
    });
    const check = (testResults: typeof tests) => {
      writeFileSync(path, JSON.stringify({ testResults }));
      return checkReport(stages.unit, path, [], 0, { name: "unit" });
    };
    expect(check(tests)).toHaveLength(38);
    const rest = tests.filter(
      (t) => !t.assertionResults[0].title?.includes("#1768"),
    );
    expect(rest).toHaveLength(37);
    expect(() => check(rest)).toThrow();
    expect(() => check([...rest, rest[0]])).toThrow();
    const changed = structuredClone(tests);
    changed[0].assertionResults[0].title = "replacement";
    expect(() => check(changed)).toThrow();
    tests[0].assertionResults[0].status = "skipped";
    expect(() => check(tests)).toThrow();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

it("requires every Web, smoke and real identity including the separate login setup", () => {
  for (const name of ["smoke", "web", "real"] as const) {
    const cases =
      name === "smoke"
        ? accepted.web.filter((test) =>
            test.includes(" › tests/web-smoke.e2e.ts › "),
          )
        : accepted[name];
    const tests = cases.map((id) => {
      const [targetId, file, kind, ...titlePath] = id.split(" › ");
      return {
        targetId,
        file,
        kind,
        titlePath,
        status: "passed",
        selected: true,
        attempts: [{ status: "passed", cleanup: "complete" }],
      };
    });
    const check = (results: typeof tests, discovered = results.length) =>
      checkE2E(
        {
          status: "passed",
          results,
          summary: {
            selected: results.length,
            executed: results.length,
            discovered,
          },
        },
        name,
      );
    if (name !== "smoke")
      expect(() => check(tests, tests.length + 1)).toThrow();
    for (const attempts of [
      [],
      [...tests[0].attempts, ...tests[0].attempts],
      [{ status: "passed", cleanup: "failed" }],
      [{ status: "failed", cleanup: "complete" }],
    ]) {
      expect(() =>
        check([{ ...tests[0], attempts }, ...tests.slice(1)]),
      ).toThrow();
    }
    expect(check(tests)).toHaveLength(cases.length);
    const [first, ...rest] = tests;
    expect(() => check(rest)).toThrow();
    expect(() => check([...rest, rest[0]])).toThrow();
    for (const change of [
      { targetId: "other" },
      { file: "other" },
      { kind: "other" },
      { titlePath: ["other"] },
      { status: "skipped" },
    ]) {
      expect(() => check([{ ...first, ...change }, ...rest])).toThrow();
    }
  }
});
