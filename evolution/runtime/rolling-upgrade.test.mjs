import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  computeFindingId,
  validateFinding,
} from "../intake/finding-schema.mjs";
import {
  buildRuntimeRollbackFinding,
  classifyChangedFiles,
  drainDaemonForUpgrade,
  EXIT_CODES,
  guardReadOnlyRuntimeWorktree,
  reloadStaticWeb,
  runManualRollback,
  runUpgradeCycle,
} from "./rolling-upgrade.mjs";

const execFileAsync = promisify(execFileCallback);

async function git(cwd, args) {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Linger Test",
      GIT_AUTHOR_EMAIL: "test@linger.local",
      GIT_COMMITTER_NAME: "Linger Test",
      GIT_COMMITTER_EMAIL: "test@linger.local",
    },
  });
  return stdout.trim();
}

async function setupBareAndRuntimeWorktree(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "linger-rolling-test-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const bareDir = path.join(root, "origin.git");
  const devDir = path.join(root, "dev");
  const runtimeWorktree = path.join(root, "runtime-main");
  const runtimeDir = path.join(root, "runtime-state");

  await mkdir(bareDir, { recursive: true });
  await git(bareDir, ["init", "--bare", "--initial-branch=main"]);
  await git(root, ["clone", bareDir, devDir]);

  await writeFile(path.join(devDir, "README.md"), "# init\n", "utf8");
  await git(devDir, ["add", "."]);
  await git(devDir, ["commit", "-m", "initial commit"]);
  await git(devDir, ["push", "-u", "origin", "main"]);
  const baseSha = await git(devDir, ["rev-parse", "HEAD"]);

  await git(root, ["clone", "--branch", "main", bareDir, runtimeWorktree]);
  return { root, bareDir, devDir, runtimeWorktree, runtimeDir, baseSha };
}

async function commitAndPush(devDir, files, message) {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(devDir, relPath);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
  await git(devDir, ["add", "."]);
  await git(devDir, ["commit", "-m", message]);
  await git(devDir, ["push", "origin", "main"]);
  return git(devDir, ["rev-parse", "HEAD"]);
}

async function startHealthServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  );
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}`;
}

test("classifyChangedFiles maps every rolling upgrade tier and safe step order", () => {
  const none = classifyChangedFiles([
    "docs/self-evolution.md",
    "evolution/runtime/rolling-upgrade.mjs",
  ]);
  assert.equal(none.tier, "none");
  assert.deepEqual(none.ordered_steps, []);

  const webOnly = classifyChangedFiles([
    "apps/web/src/App.tsx",
    "packages/ui/src/Button.tsx",
  ]);
  assert.equal(webOnly.tier, "web_only");
  assert.deepEqual(webOnly.services, {
    web: true,
    node_services: false,
    teamhub: false,
    daemon: false,
  });
  assert.deepEqual(webOnly.ordered_steps, [
    "prebuild_web",
    "swap_and_hot_reload_web",
    "verify_live_health",
  ]);

  const nodeOnly = classifyChangedFiles([
    "apps/node-services/src/agent/executor/run-loop.ts",
  ]);
  assert.equal(nodeOnly.tier, "node_services");
  assert.deepEqual(nodeOnly.ordered_steps, [
    "prebuild_node_services",
    "swap_and_restart_node_services",
    "verify_live_health",
  ]);

  const teamhubWithMigrations = classifyChangedFiles([
    "apps/teamhub/internal/app/app.go",
    "apps/teamhub/migrations/00900_example.sql",
    "apps/node-services/src/agent/main.ts",
  ]);
  assert.equal(teamhubWithMigrations.tier, "teamhub");
  assert.equal(teamhubWithMigrations.migrations_changed, true);
  assert.deepEqual(teamhubWithMigrations.ordered_steps, [
    "prebuild_teamhub",
    "prebuild_node_services",
    "backup_database",
    "stop_node_services_for_requeue",
    "run_database_migrations",
    "swap_and_restart_teamhub",
    "wait_teamhub_healthz",
    "swap_node_services",
    "start_node_services",
    "verify_live_health",
  ]);

  const daemonOnly = classifyChangedFiles([
    "apps/computer/local-daemon/internal/daemon/daemon.go",
  ]);
  assert.equal(daemonOnly.tier, "daemon");
  assert.deepEqual(daemonOnly.ordered_steps, [
    "prebuild_daemon",
    "engage_daemon_drain_fence",
    "wait_daemon_idle",
    "swap_and_restart_daemon",
    "verify_live_health",
  ]);

  const full = classifyChangedFiles([
    "contracts/generated/go/runnergateway/wire.gen.go",
    "contracts/generated/typescript/src/generated/runner-gateway/types.ts",
    "pnpm-lock.yaml",
  ]);
  assert.equal(full.tier, "full");
  assert.equal(full.needs_pnpm_install, true);
  assert.equal(full.needs_contracts_check, true);
});

test("guardReadOnlyRuntimeWorktree blocks wrong branches, detached HEAD, and dirty trees", () => {
  assert.equal(
    guardReadOnlyRuntimeWorktree({
      branch: "main",
      statusPorcelain: "",
    }).ok,
    true,
  );
  assert.equal(
    guardReadOnlyRuntimeWorktree({
      branch: "HEAD",
      statusPorcelain: "",
    }).reason,
    "detached_head",
  );
  assert.equal(
    guardReadOnlyRuntimeWorktree({
      branch: "feat/foo",
      statusPorcelain: "",
    }).reason,
    "wrong_branch",
  );
  assert.equal(
    guardReadOnlyRuntimeWorktree({
      branch: "main",
      statusPorcelain: " M apps/web/src/App.tsx\n",
    }).reason,
    "dirty_worktree",
  );
});

test("buildRuntimeRollbackFinding conforms to finding-schema.mjs with deterministic SHA-256 ID", () => {
  const findingA = buildRuntimeRollbackFinding({
    fromSha: "abcdef1234567890",
    toSha: "1111112222223333",
    tier: "teamhub",
    failedProbes: ["readyz", "healthz"],
    reason: "health_probe_failed",
    measuredAt: "2026-12-12T06:00:00.000Z",
    worktreePath: "/tmp/linger-runtime",
    evidencePaths: ["/tmp/state.json", "/tmp/state.json"],
  });
  const findingB = buildRuntimeRollbackFinding({
    fromSha: "abcdef1234567890",
    toSha: "1111112222223333",
    tier: "teamhub",
    failedProbes: ["healthz", "readyz"],
    reason: "health_probe_failed",
    measuredAt: "2026-12-12T06:00:00.000Z",
    worktreePath: "/tmp/linger-runtime",
    evidencePaths: ["/tmp/state.json"],
  });

  const validated = validateFinding(findingA);
  assert.equal(validated.valid, true, JSON.stringify(validated.errors));
  assert.equal(findingA.id, computeFindingId(findingA));
  assert.equal(findingA.id, findingB.id);
  assert.equal(findingA.severity, "p0");
  assert.equal(findingA.source, "canary-rollback");
  assert.deepEqual(findingA.evidence_paths, ["/tmp/state.json"]);
});

test("reloadStaticWeb sends authenticated POST /__internal/reload-static to loopback host", async (t) => {
  const received = [];
  const origin = await startHealthServer(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    received.push({
      method: req.method,
      url: req.url,
      token: req.headers["x-linger-control-token"],
      body,
    });
    if (req.headers["x-linger-control-token"] !== "secret-token-123") {
      res.statusCode = 401;
      res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
      return;
    }
    res.statusCode = 200;
    res.end(JSON.stringify({ ok: true, root: body.root }));
  });

  const ok = await reloadStaticWeb({
    webOrigin: origin,
    nextRoot: "/tmp/releases/abc123/web-dist",
    artifactId: "abc123",
    controlToken: "secret-token-123",
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 200);
  assert.equal(received.length, 1);
  assert.equal(received[0].url, "/__internal/reload-static");
  assert.equal(received[0].body.root, "/tmp/releases/abc123/web-dist");
});

test("drainDaemonForUpgrade enters drain fence, waits for idle, and releases cleanly", async () => {
  const calls = [];
  let statusPolls = 0;
  const execCmd = async (file, args) => {
    calls.push([file, ...args]);
    if (args[1] === "status") {
      statusPolls += 1;
      return {
        stdout: JSON.stringify({
          daemon: {
            gateway_state: "connected",
            active_operations: statusPolls < 2 ? 1 : 0,
            active_model_invokes: 0,
          },
        }),
        stderr: "",
      };
    }
    return { stdout: JSON.stringify({ draining: true }), stderr: "" };
  };

  const drain = await drainDaemonForUpgrade({
    daemonCli: "linger-computer",
    timeoutMs: 5_000,
    pollIntervalMs: 1,
    execCmd,
    sleep: async () => undefined,
  });

  assert.equal(drain.engaged, true);
  assert.equal(drain.drained, true);
  assert.equal(drain.remaining_operations, 0);
  assert.equal(statusPolls, 2);
  assert.deepEqual(calls[0], [
    "linger-computer",
    "daemon",
    "drain",
    "--enter",
    "--reason",
    "update_install",
    "--json",
  ]);

  await drain.release();
  assert.deepEqual(calls[calls.length - 1], [
    "linger-computer",
    "daemon",
    "drain",
    "--exit",
    "--json",
  ]);
});

test("runUpgradeCycle executes web_only hot-reload, teamhub+migrations safe ordering, prebuild failure, and auto-rollback with crash-loop guard", async (t) => {
  const { devDir, runtimeWorktree, runtimeDir, baseSha } =
    await setupBareAndRuntimeWorktree(t);

  // Start loopback health endpoints.
  let healthy = true;
  const healthOrigin = await startHealthServer(t, (req, res) => {
    res.statusCode = healthy ? 200 : 503;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ status: healthy ? "ok" : "unhealthy" }));
  });
  const daemonStatusFile = path.join(runtimeDir, "daemon-status.json");
  await mkdir(runtimeDir, { recursive: true });
  await writeFile(
    daemonStatusFile,
    JSON.stringify({ daemon: { gateway_state: "connected" } }),
    "utf8",
  );

  // 0. Seed baseline LKG release artifacts so rollback has LKG symlinks.
  const baseReleaseDir = path.join(runtimeDir, "releases", baseSha);
  await mkdir(path.join(baseReleaseDir, "bin"), { recursive: true });
  await mkdir(path.join(baseReleaseDir, "web-dist"), { recursive: true });
  await mkdir(path.join(baseReleaseDir, "node-services-dist"), {
    recursive: true,
  });
  await writeFile(path.join(baseReleaseDir, "bin", "teamhub"), "base-th");
  await writeFile(path.join(baseReleaseDir, "web-dist", "index.html"), "base");

  // 1. Up-to-date check is a no-op.
  const noop = await runUpgradeCycle({
    worktreePath: runtimeWorktree,
    runtimeDir,
    healthzUrl: `${healthOrigin}/healthz`,
    readyzUrl: `${healthOrigin}/readyz`,
    webHealthzUrl: `${healthOrigin}/healthz`,
    daemonStatusFile,
  });
  assert.equal(noop.exitCode, EXIT_CODES.OK);
  assert.equal(noop.status, "no_op");

  // 2. Web-only commit performs zero backend restarts.
  const webSha = await commitAndPush(
    devDir,
    { "apps/web/src/page.tsx": "export const v = 2;\n" },
    "web update",
  );
  const events = [];
  const fakeOps = {
    stopNodeServices: async () => events.push("stop_node_services"),
    startNodeServices: async () => events.push("start_node_services"),
    restartNodeServices: async () => events.push("restart_node_services"),
    restartTeamhub: async () => events.push("restart_teamhub"),
    reloadWeb: async ({ sha }) => events.push(`reload_web:${sha}`),
    restartDaemon: async () => events.push("restart_daemon"),
    backupDatabase: async () => events.push("backup_database"),
    runMigrations: async () => events.push("run_migrations"),
  };
  const fakePrebuild = async ({ releaseDir, plan }) => {
    await mkdir(path.join(releaseDir, "bin"), { recursive: true });
    if (plan.services.teamhub) {
      await writeFile(path.join(releaseDir, "bin", "teamhub"), "new-th");
      await writeFile(
        path.join(releaseDir, "bin", "teamhub-migrate"),
        "new-mig",
      );
    }
    if (plan.services.node_services) {
      await mkdir(path.join(releaseDir, "node-services-dist"), {
        recursive: true,
      });
      await writeFile(
        path.join(releaseDir, "node-services-dist", "main.js"),
        "// ok",
      );
    }
    if (plan.services.web) {
      await mkdir(path.join(releaseDir, "web-dist"), { recursive: true });
      await writeFile(path.join(releaseDir, "web-dist", "index.html"), "new");
    }
    return {
      webDist: path.join(releaseDir, "web-dist"),
      migrateBin: path.join(releaseDir, "bin", "teamhub-migrate"),
    };
  };

  const webRes = await runUpgradeCycle({
    worktreePath: runtimeWorktree,
    runtimeDir,
    healthzUrl: `${healthOrigin}/healthz`,
    readyzUrl: `${healthOrigin}/readyz`,
    webHealthzUrl: `${healthOrigin}/healthz`,
    daemonStatusFile,
    serviceOps: fakeOps,
    prebuildArtifacts: fakePrebuild,
  });
  assert.equal(webRes.exitCode, EXIT_CODES.OK);
  assert.equal(webRes.status, "promoted");
  assert.equal(webRes.plan.tier, "web_only");
  assert.deepEqual(events, [`reload_web:${webSha}`]);

  // 3. TeamHub + node-services + migration commit enforces strict safe order.
  events.length = 0;
  const thSha = await commitAndPush(
    devDir,
    {
      "apps/teamhub/internal/app/app.go": "package app\n",
      "apps/teamhub/migrations/00999_test.sql": "-- test\n",
      "apps/node-services/src/agent/main.ts": "export {};\n",
    },
    "teamhub + migration + node-services",
  );
  const thRes = await runUpgradeCycle({
    worktreePath: runtimeWorktree,
    runtimeDir,
    healthzUrl: `${healthOrigin}/healthz`,
    readyzUrl: `${healthOrigin}/readyz`,
    webHealthzUrl: `${healthOrigin}/healthz`,
    daemonStatusFile,
    serviceOps: fakeOps,
    prebuildArtifacts: fakePrebuild,
  });
  assert.equal(thRes.exitCode, EXIT_CODES.OK);
  assert.equal(thRes.status, "promoted");
  assert.deepEqual(events, [
    "backup_database",
    "stop_node_services",
    "run_migrations",
    "restart_teamhub",
    "start_node_services",
  ]);
  assert.equal(
    await readlink(path.join(runtimeDir, "current", "bin", "teamhub")),
    path.join(runtimeDir, "releases", thSha, "bin", "teamhub"),
  );

  // 4. Failing health probe auto-rolls back to thSha, writes P0 finding, and blocks retry.
  events.length = 0;
  const badSha = await commitAndPush(
    devDir,
    { "apps/node-services/src/agent/broken.ts": "throw new Error('bad');\n" },
    "bad node-services commit",
  );
  healthy = false;
  const findingOut = path.join(runtimeDir, "rollback-finding.json");
  const badRes = await runUpgradeCycle({
    worktreePath: runtimeWorktree,
    runtimeDir,
    healthzUrl: `${healthOrigin}/healthz`,
    readyzUrl: `${healthOrigin}/readyz`,
    webHealthzUrl: `${healthOrigin}/healthz`,
    daemonStatusFile,
    verifyTimeoutMs: 50,
    verifyPollMs: 10,
    findingOut,
    serviceOps: fakeOps,
    prebuildArtifacts: fakePrebuild,
    sleep: async () => undefined,
  });
  assert.equal(badRes.exitCode, EXIT_CODES.ROLLED_BACK);
  assert.equal(badRes.status, "rolled_back");
  assert.equal(await git(runtimeWorktree, ["rev-parse", "HEAD"]), thSha);
  assert.equal(existsSync(findingOut), true);
  const writtenFinding = JSON.parse(await readFile(findingOut, "utf8"));
  assert.equal(validateFinding(writtenFinding).valid, true);
  assert.equal(writtenFinding.severity, "p0");

  // Crash-loop guard refuses re-attempting badSha without --allow-retry-failed.
  healthy = true;
  const blocked = await runUpgradeCycle({
    worktreePath: runtimeWorktree,
    runtimeDir,
    healthzUrl: `${healthOrigin}/healthz`,
    readyzUrl: `${healthOrigin}/readyz`,
    webHealthzUrl: `${healthOrigin}/healthz`,
    daemonStatusFile,
    serviceOps: fakeOps,
    prebuildArtifacts: fakePrebuild,
  });
  assert.equal(blocked.exitCode, EXIT_CODES.REJECTED);
  assert.equal(blocked.reason, "sha_previously_rolled_back");
  assert.equal(blocked.to_sha, badSha);

  // 5. Prebuild failure resets worktree without touching any running service.
  events.length = 0;
  const brokenBuildSha = await commitAndPush(
    devDir,
    { "apps/teamhub/internal/app/compile_err.go": "invalid go\n" },
    "compile error",
  );
  const prebuildFail = await runUpgradeCycle({
    worktreePath: runtimeWorktree,
    runtimeDir,
    healthzUrl: `${healthOrigin}/healthz`,
    readyzUrl: `${healthOrigin}/readyz`,
    webHealthzUrl: `${healthOrigin}/healthz`,
    daemonStatusFile,
    serviceOps: fakeOps,
    prebuildArtifacts: async () => {
      throw new Error("go build exited 1");
    },
  });
  assert.equal(prebuildFail.exitCode, EXIT_CODES.ROLLED_BACK);
  assert.equal(prebuildFail.reason, "prebuild_failed");
  assert.equal(await git(runtimeWorktree, ["rev-parse", "HEAD"]), thSha);
  assert.deepEqual(events, []);
  assert.notEqual(brokenBuildSha, thSha);

  // 6. Manual rollback restores baseSha cleanly.
  const manual = await runManualRollback({
    worktreePath: runtimeWorktree,
    runtimeDir,
    targetSha: baseSha,
    reason: "operator_abort",
    serviceOps: fakeOps,
  });
  assert.equal(manual.exitCode, EXIT_CODES.OK);
  assert.equal(await git(runtimeWorktree, ["rev-parse", "HEAD"]), baseSha);
});
