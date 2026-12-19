import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { editDecision, reviewedPaths } from "./contracts.mjs";
import { checkE2E, checkReport } from "./evidence.mjs";
import { execute, redact } from "./process.mjs";
import { plan } from "./plan.mjs";

it("rejects partial, skipped and retried reports even on exit zero", () => {
  const test = {
    status: "passed",
    selected: true,
    titlePath: ["Room"],
    attempts: [{ cleanup: "complete" }],
  };
  const run = {
    status: "passed",
    summary: { discovered: 1, selected: 1, executed: 1 },
    results: [test],
  };
  expect(checkE2E(run, 1)).toEqual(["Room"]);
  expect(() => checkE2E(run, 2)).toThrow();
  expect(() =>
    checkE2E({ ...run, summary: { ...run.summary, discovered: 2 } }, 1),
  ).toThrow();
  expect(() =>
    checkReport({ violation: "ResidentHasAppliedChange" }, "", ["Parse error"]),
  ).toThrow();
  for (const change of [
    { status: "skipped" },
    { attempts: [{}, {}] },
    { attempts: [{ cleanup: "failed" }] },
  ]) {
    expect(() =>
      checkE2E({ ...run, results: [{ ...test, ...change }] }, 1),
    ).toThrow();
  }
  expect(() => checkReport({ go: ["TestOne"] }, "", [])).toThrow();
  expect(() => plan(["layer"])).toThrow();
  expect(() => plan(["quick", "unit"])).toThrow();
  expect(() => plan(["layer", "missing"])).toThrow();
  expect(plan(["full"])).toContain("playwright");
  expect(redact("postgres://name:fixture@localhost/db")).not.toContain(
    "fixture",
  );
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
      { filename: "README.md" },
    ]),
  ).toEqual([
    "tests/real/core-flows.e2e.ts",
    "e2e.config.ts",
    "apps/web/e2e/room-document-agent.spec.ts",
  ]);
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

it("drives the configured hooks through stdin, deduplicates checks and invalidates stale results", () => {
  const cwd = mkdtempSync(join(tmpdir(), "linger-hook-test-"));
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
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd });
    git("init", "-q");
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
          call("tests/web-smoke.e2e.ts").hookSpecificOutput.permissionDecision,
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
    const stop = { hook_event_name: "Stop" };
    run({ hook_event_name: "SessionStart" });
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
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
