import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import {
  cleanupP0DaemonBuild,
  ensureP0FullStackBinaries,
  type PrebuiltP0FullStackBinaries,
} from "./p0-daemon-build.js";
import {
  RealPostgresCluster,
  RealUpgradeResumeStack,
  type EmergencyCleanupRegistrar,
} from "./real-teamhub-e2e-harness.js";
import {
  buildLiveDaemonEnv,
  validatePhase1LiveReplies,
  validatePhase2LiveReplies,
  type LiveRuntimeType,
} from "./upgrade-resume-live-validators.js";

export { buildLiveDaemonEnv };

interface LiveRunnerSpec {
  readonly runRoot: string;
  readonly isolatedHome: string;
  readonly resultFile: string;
  readonly timeoutMs: number;
  readonly runtimes: ReadonlyArray<{
    readonly type: LiveRuntimeType;
    readonly executablePath: string;
    readonly version: string;
    readonly isolatedHome?: string;
  }>;
}

interface LiveRuntimeExecutionReport {
  readonly status: "passed" | "failed";
  readonly model_used?: string;
  readonly duration_ms: number;
  readonly real_teamhub_and_postgres: boolean;
  readonly room_presence_verified: boolean;
  readonly phase1_status: string;
  readonly phase2_status: string;
  readonly adopted_instance_id?: string;
  readonly session_id_preserved: boolean;
  readonly legacy_file_preserved: boolean;
  readonly context_conflict_count: number;
  readonly reply_undelivered_count: number;
  readonly phase1_reply_received: boolean;
  readonly phase2_reply_received: boolean;
  readonly phase1_token_verified: boolean;
  readonly phase2_ack_token_verified: boolean;
  readonly phase2_memory_token_verified: boolean;
  readonly phase2_legacy_file_token_verified: boolean;
  readonly error?: string;
}

const activeChildPids = new Set<number>();
const activeCleanupDirs = new Set<string>();
const emergencyCleanups = new Set<() => void>();
let emergencyShutdownTriggered = false;

const registerEmergencyCleanup: EmergencyCleanupRegistrar = (cleanupSync) => {
  emergencyCleanups.add(cleanupSync);
  return () => {
    emergencyCleanups.delete(cleanupSync);
  };
};

const sleepSync = (ms: number): void => {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
};

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const killPidGroupSync = (pid: number): void => {
  const send = (sig: NodeJS.Signals) => {
    if (process.platform !== "win32") {
      try {
        process.kill(-pid, sig);
        return;
      } catch {
        // Fall back to direct PID signaling.
      }
    }
    try {
      process.kill(pid, sig);
    } catch {
      // Already exited.
    }
  };
  send("SIGTERM");
  const softDeadline = Date.now() + 800;
  while (Date.now() < softDeadline && isPidAlive(pid)) {
    sleepSync(30);
  }
  if (!isPidAlive(pid)) return;
  send("SIGKILL");
  const hardDeadline = Date.now() + 500;
  while (Date.now() < hardDeadline && isPidAlive(pid)) {
    sleepSync(25);
  }
};

const installSignalHandlers = (): void => {
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (emergencyShutdownTriggered) return;
    emergencyShutdownTriggered = true;
    for (const pid of [...activeChildPids]) {
      killPidGroupSync(pid);
    }
    activeChildPids.clear();
    // Run pre-registered PG / TeamHub cleanup handlers (stops postgres & waits
    // for postmaster exit BEFORE removing pg.password and temp directories).
    for (const cleanup of [...emergencyCleanups].reverse()) {
      try {
        cleanup();
      } catch {
        // Ignore emergency shutdown errors.
      }
    }
    emergencyCleanups.clear();
    for (const dir of [...activeCleanupDirs]) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore emergency cleanup errors.
      }
    }
    activeCleanupDirs.clear();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };

  process.once("SIGINT", () => handleSignal("SIGINT"));
  process.once("SIGTERM", () => handleSignal("SIGTERM"));
};

const makeWritableTree = async (root: string): Promise<void> => {
  const walk = async (current: string): Promise<void> => {
    await chmod(current, 0o700).catch(() => undefined);
    const entries = await readdir(current, { withFileTypes: true }).catch(
      () => [],
    );
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(child);
      } else if (entry.isFile()) {
        await chmod(child, 0o600).catch(() => undefined);
      }
    }
  };
  await walk(root);
};

const waitUntil = async (
  predicate: () => boolean | Promise<boolean>,
  options: {
    readonly timeoutMs: number;
    readonly label: () => string;
  },
): Promise<void> => {
  const deadline = Date.now() + options.timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out after ${options.timeoutMs}ms: ${options.label()}`);
};

const spawnLiveDaemon = async (params: {
  readonly binaries: PrebuiltP0FullStackBinaries;
  readonly runDir: string;
  readonly subdir: string;
  readonly stateDir: string;
  readonly isolatedHome: string;
  readonly workspaceDir: string;
  readonly computerId: string;
  readonly tenantId: string;
  readonly gatewayUrl: string;
  readonly gatewayToken: string;
  readonly grantId: string;
  readonly runtimeType: LiveRuntimeType;
  readonly executablePath: string;
  readonly instanceId?: string;
  readonly visibleRoot?: string;
}): Promise<{
  readonly child: ChildProcess;
  readonly getStderr: () => string;
  readonly stop: () => Promise<{
    readonly exitCode: number | null;
    readonly signal: NodeJS.Signals | null;
  }>;
}> => {
  const installDir = path.join(params.runDir, params.subdir);
  const binaryPath = path.join(installDir, "bin", "linger-computer-daemon");
  const cliDir = path.join(installDir, "cli");
  const runtimeBinDir = path.join(installDir, "runtime", "bin");
  await Promise.all([
    mkdir(path.dirname(binaryPath), { recursive: true }),
    mkdir(runtimeBinDir, { recursive: true }),
    mkdir(params.stateDir, { recursive: true, mode: 0o700 }),
    mkdir(params.workspaceDir, { recursive: true, mode: 0o700 }),
  ]);
  await Promise.all([
    copyFile(params.binaries.daemon, binaryPath),
    cp(params.binaries.cli, cliDir, { recursive: true }),
    symlink(process.execPath, path.join(runtimeBinDir, "node")).catch(
      () => undefined,
    ),
  ]);
  await chmod(binaryPath, 0o755);
  await writeFile(
    path.join(cliDir, "teamhub"),
    '#!/bin/sh\ncli_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$cli_dir/../runtime/bin/node" --use-env-proxy "$cli_dir/teamhub.js" "$@"\n',
    { mode: 0o700 },
  );

  const credentialFile = path.join(installDir, "runner-token");
  const configFile = path.join(installDir, "computer.json");
  const config: Record<string, unknown> = {
    runner_id: params.computerId,
    display_name: "Live Upgrade Smoke Computer",
    gateway: {
      url: params.gatewayUrl,
      token_file: credentialFile,
    },
    state_directory: params.stateDir,
    enabled_runtimes: [params.runtimeType],
    runtime_paths: { [params.runtimeType]: params.executablePath },
    workspace_grants: [
      {
        grant_id: params.grantId,
        tenant_id: params.tenantId,
        root_path: params.workspaceDir,
        mode: "workspace-write",
        scope: "owner",
      },
    ],
    ...(params.instanceId
      ? { assistant_workspaces_instance_id: params.instanceId }
      : {}),
    ...(params.visibleRoot
      ? { default_assistant_workspace_root: params.visibleRoot }
      : {}),
  };
  await Promise.all([
    writeFile(credentialFile, params.gatewayToken, { mode: 0o600 }),
    writeFile(configFile, JSON.stringify(config, null, 2), { mode: 0o600 }),
  ]);

  let stderr = "";
  const child = spawn(binaryPath, ["--config", configFile], {
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: buildLiveDaemonEnv({
      runtimeType: params.runtimeType,
      executablePath: params.executablePath,
      isolatedHome: params.isolatedHome,
      runDir: params.runDir,
    }),
  });
  if (child.pid) {
    activeChildPids.add(child.pid);
    child.once("exit", () => {
      if (child.pid) activeChildPids.delete(child.pid);
    });
  }
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  const stop = async (): Promise<{
    readonly exitCode: number | null;
    readonly signal: NodeJS.Signals | null;
  }> => {
    if (child.exitCode !== null || child.signalCode !== null) {
      return { exitCode: child.exitCode, signal: child.signalCode };
    }
    const exited = new Promise<{
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolve) => {
      child.once("exit", (exitCode, signal) => resolve({ exitCode, signal }));
    });
    child.kill("SIGTERM");
    const timeout = new Promise<"timeout">((resolve) => {
      const timer = setTimeout(() => resolve("timeout"), 8_000);
      timer.unref();
    });
    const outcome = await Promise.race([exited, timeout]);
    if (outcome !== "timeout") {
      return outcome;
    }
    child.kill("SIGKILL");
    return exited;
  };
  return { child, getStderr: () => stderr, stop };
};

const readContextRow = (
  stateDir: string,
  contextKey: string,
): {
  readonly instanceId: string;
  readonly workspacePath: string;
  readonly visibleWorkspacePath: string;
  readonly effectiveWorkspacePath: string;
} | null => {
  const db = new DatabaseSync(path.join(stateDir, "context-views.sqlite"), {
    readOnly: true,
  });
  try {
    const row = db
      .prepare(
        `SELECT
           cv.instance_id,
           cv.workspace_path,
           COALESCE(av.visible_workspace_path, '') AS visible_workspace_path
         FROM context_views_v3 cv
         LEFT JOIN assistant_visible_workspaces av
           ON av.execution_context_key = cv.execution_context_key
         WHERE cv.execution_context_key = ?`,
      )
      .get(contextKey) as
      | {
          instance_id: string;
          workspace_path: string;
          visible_workspace_path: string;
        }
      | undefined;
    if (!row) return null;
    const visibleWorkspacePath = row.visible_workspace_path.trim();
    return {
      instanceId: row.instance_id,
      workspacePath: row.workspace_path,
      visibleWorkspacePath,
      effectiveWorkspacePath: visibleWorkspacePath || row.workspace_path,
    };
  } finally {
    db.close();
  }
};

const bootAndWaitForLiveDaemon = async (params: {
  readonly stack: RealUpgradeResumeStack;
  readonly computerId: string;
  readonly runtimeType: LiveRuntimeType;
  readonly phaseLabel: string;
  readonly spawnFn: (attempt: number) => ReturnType<typeof spawnLiveDaemon>;
}): ReturnType<typeof spawnLiveDaemon> => {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const daemon = await params.spawnFn(attempt);
    let probeFailed = false;
    try {
      await waitUntil(
        () => {
          if (daemon.child.exitCode !== null) {
            throw new Error(
              `${params.phaseLabel} daemon exited (${String(daemon.child.exitCode)}): ${daemon.getStderr()}`,
            );
          }
          if (
            params.stack.gateway.isLocalComputerExecutionReady(
              params.computerId,
            ) &&
            (params.stack.gateway.runtimeModels(
              params.computerId,
              params.runtimeType,
            )?.length ?? 0) > 0
          ) {
            return true;
          }
          const log = daemon.getStderr();
          if (
            attempt < maxAttempts &&
            (log.includes("runner.runtime_auth.probe_failed") ||
              log.includes("authentication check timed out"))
          ) {
            probeFailed = true;
            return true;
          }
          return false;
        },
        {
          timeoutMs: 90_000,
          label: () =>
            `${params.phaseLabel} daemon ready for ${params.runtimeType}; stderr=${daemon.getStderr()}`,
        },
      );
      if (probeFailed) {
        await daemon.stop().catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        continue;
      }
      return daemon;
    } catch (error) {
      await daemon.stop().catch(() => undefined);
      throw error;
    }
  }
  throw new Error(
    `${params.phaseLabel} daemon did not become ready for ${params.runtimeType}`,
  );
};

const runLiveUpgradeForRuntime = async (
  cluster: RealPostgresCluster,
  binaries: PrebuiltP0FullStackBinaries,
  spec: LiveRunnerSpec,
  target: LiveRunnerSpec["runtimes"][number],
): Promise<LiveRuntimeExecutionReport> => {
  const startedAt = Date.now();
  const runDir = path.join(spec.runRoot, `live-${target.type}`);
  const stateDir = path.join(runDir, "state");
  const workspaceDir = path.join(runDir, "workspace-grant");
  const visibleRoot = path.join(runDir, "visible-assistants");
  activeCleanupDirs.add(runDir);
  await Promise.all([
    mkdir(stateDir, { recursive: true, mode: 0o700 }),
    mkdir(workspaceDir, { recursive: true, mode: 0o700 }),
    mkdir(visibleRoot, { recursive: true, mode: 0o700 }),
  ]);

  const grantId = `grant-live-${target.type}`;
  const upgradedInstanceId = `default-live${target.type}01`;
  const phase1Token = `LIVE_P1_${randomBytes(5).toString("hex").toUpperCase()}`;
  const legacyFileToken = `LEGACY_FILE_${randomBytes(5).toString("hex").toUpperCase()}`;
  const phase2AckToken = `LIVE_P2_${randomBytes(5).toString("hex").toUpperCase()}`;

  let stack: RealUpgradeResumeStack | undefined;
  let activeDaemon: Awaited<ReturnType<typeof spawnLiveDaemon>> | undefined;

  let roomPresenceVerified = false;
  let phase1Status = "not_started";
  let phase2Status = "not_started";
  let modelUsed = "";
  let adoptedInstanceId: string | undefined;
  let sessionIdPreserved = false;
  let legacyFilePreserved = false;
  let contextConflictCount = 0;
  let replyUndeliveredCount = 0;
  let phase1ReplyReceived = false;
  let phase2ReplyReceived = false;
  let phase1TokenVerified = false;
  let phase2AckTokenVerified = false;
  let phase2MemoryTokenVerified = false;
  let phase2LegacyFileTokenVerified = false;

  try {
    stack = await RealUpgradeResumeStack.start({
      cluster,
      binaries,
      label: `live${target.type}`,
      rootDir: runDir,
      registerEmergencyCleanup,
    });
    const computer = await stack.enrollLocalComputer(
      `Live Smoke ${target.type}`,
    );

    const targetIsolatedHome = target.isolatedHome || spec.isolatedHome;

    // Phase 1: Boot pre-v0.12.0 daemon (no assistant_workspaces_instance_id).
    activeDaemon = await bootAndWaitForLiveDaemon({
      stack,
      computerId: computer.computerId,
      runtimeType: target.type,
      phaseLabel: "Phase 1",
      spawnFn: (attempt) =>
        spawnLiveDaemon({
          binaries,
          runDir,
          subdir: `daemon-phase1-legacy-a${attempt}`,
          stateDir,
          isolatedHome: targetIsolatedHome,
          workspaceDir,
          computerId: computer.computerId,
          tenantId: computer.tenantId,
          gatewayUrl: computer.gatewayUrl,
          gatewayToken: computer.gatewayToken,
          grantId,
          runtimeType: target.type,
          executablePath: target.executablePath,
        }),
    });

    const offeredModels = stack.gateway.runtimeModels(
      computer.computerId,
      target.type,
    );
    modelUsed = offeredModels?.[0]?.id ?? "";
    if (!modelUsed) {
      throw new Error(`No models offered by real ${target.type} binary`);
    }

    const agent = await stack.createLocalAgent({
      name: `Live Smoke ${target.type}`,
      instructions:
        'Always deliver every reply to the Room using `teamhub message send --content "..."`. Follow token instructions verbatim and keep replies concise.',
      runtimeType: target.type,
      model: modelUsed,
      computerId: computer.computerId,
      workspaceGrantId: grantId,
      openDirectRoom: true,
    });
    const roomId = agent.directRoomId;
    if (!roomId) {
      throw new Error("Real TeamHub did not create a direct room for agent");
    }

    // Project a unique pre-upgrade workspace file through Context Host into
    // `./playground/<roomId>/legacy-note.txt` before Phase 1 starts.
    await stack.writePlaygroundContextSummary({
      agentId: agent.agentId,
      roomId,
      filename: "legacy-note.txt",
      content: `${legacyFileToken}\n`,
    });

    await stack.notifyRoomPresence(roomId, "compose");

    const msg1 = await stack.postHumanRoomMessage({
      roomId,
      text: `Remember this exact secret token for our next turn: ${phase1Token}. Reply right now with this exact single line and no extra words by running: teamhub message send --content "PHASE1_OK ${phase1Token}"`,
    });
    const contextKey = JSON.stringify(["meta", agent.agentId, "room", roomId]);
    const res1 = await stack.waitForRunForSourceMessage({
      contextKey,
      sourceMessageId: msg1.messageId,
      timeoutMs: spec.timeoutMs,
      daemonStderr: activeDaemon.getStderr,
    });
    phase1Status = res1.status;
    const term1Str = JSON.stringify(res1.terminal ?? {});
    if (/CONTEXT_VIEW_FAILED|context_conflict/i.test(term1Str)) {
      contextConflictCount += 1;
    }
    if (/reply_undelivered|reply_not_sent/i.test(term1Str)) {
      replyUndeliveredCount += 1;
    }
    if (res1.status !== "succeeded") {
      throw new Error(`Phase 1 turn failed: ${term1Str}`);
    }
    const roomMessagesAfterPhase1 = await stack.listRoomMessagesViaApi(roomId);
    const phase1AgentReplies = roomMessagesAfterPhase1.filter(
      (m) => m.author_actor_id === agent.agentId,
    );
    const phase1RunReplyBodies = await Promise.all(
      res1.replyMessageIds.map((id) =>
        stack!.getMessageViaApi(roomId, id).then((m) => m.body),
      ),
    );
    phase1ReplyReceived =
      phase1RunReplyBodies.some((body) => body.trim().length > 0) ||
      phase1AgentReplies.some((m) => m.body.trim().length > 0);
    const phase1Check = validatePhase1LiveReplies({
      runReplyIds: res1.replyMessageIds,
      runReplyBodies: phase1RunReplyBodies,
      roomAgentReplies: phase1AgentReplies.map((m) => ({
        id: m.id,
        body: m.body,
      })),
      phase1Token,
    });
    phase1TokenVerified = phase1Check.tokenVerified;
    if (!phase1Check.ok) {
      throw new Error(
        `Phase 1 reply failed strict single-reply token template (${phase1Check.reason ?? "invalid"}): runReplies=${JSON.stringify(phase1RunReplyBodies)} roomReplies=${JSON.stringify(phase1AgentReplies.map((m) => m.body))}`,
      );
    }
    const phase1AgentReplyIds = new Set(phase1AgentReplies.map((m) => m.id));

    const sessionAfterPhase1 = await stack.getPersistedSession(res1.contextKey);
    const phase1ThreadId = sessionAfterPhase1?.threadId ?? "";
    if (!phase1ThreadId) {
      throw new Error("Phase 1 did not persist a native session thread_id");
    }

    const rowAfterPhase1 = readContextRow(stateDir, res1.contextKey);
    if (!rowAfterPhase1 || rowAfterPhase1.instanceId !== "") {
      throw new Error(
        `Expected empty legacy instance_id after Phase 1, got ${JSON.stringify(rowAfterPhase1)}`,
      );
    }
    const legacyNotePath = path.join(
      rowAfterPhase1.effectiveWorkspacePath,
      "playground",
      roomId,
      "legacy-note.txt",
    );
    await mkdir(path.dirname(legacyNotePath), { recursive: true });
    await writeFile(legacyNotePath, `${legacyFileToken}\n`, { mode: 0o600 });

    // Shut down Phase 1 daemon cleanly and restart REAL TeamHub + Node Services
    // against the SAME PostgreSQL database.
    await activeDaemon.stop();
    activeDaemon = undefined;
    await stack.restartTeamHubAndNodeServices();

    // Phase 2: Boot upgraded v0.12.x daemon WITH assistant_workspaces_instance_id.
    activeDaemon = await bootAndWaitForLiveDaemon({
      stack,
      computerId: computer.computerId,
      runtimeType: target.type,
      phaseLabel: "Phase 2",
      spawnFn: (attempt) =>
        spawnLiveDaemon({
          binaries,
          runDir,
          subdir: `daemon-phase2-upgraded-a${attempt}`,
          stateDir,
          isolatedHome: targetIsolatedHome,
          workspaceDir,
          computerId: computer.computerId,
          tenantId: computer.tenantId,
          gatewayUrl: computer.gatewayUrl,
          gatewayToken: computer.gatewayToken,
          grantId,
          runtimeType: target.type,
          executablePath: target.executablePath,
          instanceId: upgradedInstanceId,
          visibleRoot,
        }),
    });

    const rowAfterUpgrade = readContextRow(stateDir, res1.contextKey);
    adoptedInstanceId = rowAfterUpgrade?.instanceId;

    await stack.notifyRoomPresence(roomId, "compose");
    roomPresenceVerified = true;

    const msg2 = await stack.postHumanRoomMessage({
      roomId,
      text: `Continue our previous conversation in this same session. Run \`cat ./playground/${roomId}/legacy-note.txt\` to read the legacy file token from disk. Then reply with ONE single line in this exact order and with NO extra words by running: teamhub message send --content "PHASE2_OK ${phase2AckToken} <remembered-secret-token-from-turn-1> <exact-contents-of-legacy-note-txt>"`,
    });
    const res2 = await stack.waitForRunForSourceMessage({
      contextKey,
      sourceMessageId: msg2.messageId,
      timeoutMs: spec.timeoutMs,
      daemonStderr: activeDaemon.getStderr,
    });
    phase2Status = res2.status;
    const term2Str = JSON.stringify(res2.terminal ?? {});
    const daemon2Stderr = activeDaemon.getStderr();
    if (
      /CONTEXT_VIEW_FAILED|context_conflict/i.test(term2Str) ||
      /CONTEXT_VIEW_FAILED|context_conflict/i.test(daemon2Stderr)
    ) {
      contextConflictCount += 1;
    }
    if (/reply_undelivered|reply_not_sent/i.test(term2Str)) {
      replyUndeliveredCount += 1;
    }

    const persistedMessages = await stack.listRoomMessagesViaApi(roomId);
    const phase2AgentReplies = persistedMessages.filter(
      (m) =>
        m.author_actor_id === agent.agentId && !phase1AgentReplyIds.has(m.id),
    );
    const phase2RunReplyBodies = await Promise.all(
      res2.replyMessageIds.map((id) =>
        stack!.getMessageViaApi(roomId, id).then((m) => m.body),
      ),
    );
    phase2ReplyReceived =
      phase2RunReplyBodies.some((body) => body.trim().length > 0) ||
      phase2AgentReplies.some((m) => m.body.trim().length > 0);
    const phase2Check = validatePhase2LiveReplies({
      runReplyIds: res2.replyMessageIds,
      runReplyBodies: phase2RunReplyBodies,
      roomAgentReplies: phase2AgentReplies.map((m) => ({
        id: m.id,
        body: m.body,
      })),
      phase2AckToken,
      phase1Token,
      legacyFileToken,
    });
    phase2AckTokenVerified = phase2Check.ackVerified;
    phase2MemoryTokenVerified = phase2Check.memoryVerified;
    phase2LegacyFileTokenVerified = phase2Check.legacyFileVerified;
    const phase2ValidationReason = phase2Check.reason ?? "";

    const sessionAfterPhase2 = await stack.getPersistedSession(res2.contextKey);
    const phase2ThreadId = sessionAfterPhase2?.threadId ?? "";
    sessionIdPreserved = phase2ThreadId === phase1ThreadId;
    legacyFilePreserved =
      (await readFile(legacyNotePath, "utf8").catch(() => "")).trim() ===
      legacyFileToken;

    const totalAgentReplies = persistedMessages.filter(
      (m) => m.author_actor_id === agent.agentId,
    );
    const bothRepliesPersisted =
      res1.replyMessageIds.length === 1 &&
      res2.replyMessageIds.length === 1 &&
      phase1AgentReplies.length === 1 &&
      phase2AgentReplies.length === 1 &&
      totalAgentReplies.length === 2 &&
      persistedMessages.some((m) => m.id === res1.replyMessageIds[0]) &&
      persistedMessages.some((m) => m.id === res2.replyMessageIds[0]);

    const passed =
      res2.status === "succeeded" &&
      adoptedInstanceId === upgradedInstanceId &&
      contextConflictCount === 0 &&
      replyUndeliveredCount === 0 &&
      roomPresenceVerified &&
      phase1ReplyReceived &&
      phase2ReplyReceived &&
      bothRepliesPersisted &&
      phase1Check.ok &&
      phase2Check.ok &&
      phase1TokenVerified &&
      phase2AckTokenVerified &&
      phase2MemoryTokenVerified &&
      phase2LegacyFileTokenVerified &&
      sessionIdPreserved &&
      legacyFilePreserved;

    return {
      status: passed ? "passed" : "failed",
      model_used: modelUsed,
      duration_ms: Date.now() - startedAt,
      real_teamhub_and_postgres: true,
      room_presence_verified: roomPresenceVerified,
      phase1_status: phase1Status,
      phase2_status: phase2Status,
      ...(adoptedInstanceId ? { adopted_instance_id: adoptedInstanceId } : {}),
      session_id_preserved: sessionIdPreserved,
      legacy_file_preserved: legacyFilePreserved,
      context_conflict_count: contextConflictCount,
      reply_undelivered_count: replyUndeliveredCount,
      phase1_reply_received: phase1ReplyReceived,
      phase2_reply_received: phase2ReplyReceived,
      phase1_token_verified: phase1TokenVerified,
      phase2_ack_token_verified: phase2AckTokenVerified,
      phase2_memory_token_verified: phase2MemoryTokenVerified,
      phase2_legacy_file_token_verified: phase2LegacyFileTokenVerified,
      ...(passed
        ? {}
        : {
            error: `Phase 2 verification failed (status=${phase2Status}, reason=${phase2ValidationReason || "mismatch"}, p2Ack=${String(phase2AckTokenVerified)}, p2Memory=${String(phase2MemoryTokenVerified)}, p2LegacyFile=${String(phase2LegacyFileTokenVerified)}, sessionPreserved=${String(sessionIdPreserved)}): ${term2Str}`,
          }),
    };
  } catch (error) {
    return {
      status: "failed",
      ...(modelUsed ? { model_used: modelUsed } : {}),
      duration_ms: Date.now() - startedAt,
      real_teamhub_and_postgres: true,
      room_presence_verified: roomPresenceVerified,
      phase1_status: phase1Status,
      phase2_status: phase2Status,
      ...(adoptedInstanceId ? { adopted_instance_id: adoptedInstanceId } : {}),
      session_id_preserved: sessionIdPreserved,
      legacy_file_preserved: legacyFilePreserved,
      context_conflict_count: contextConflictCount,
      reply_undelivered_count: replyUndeliveredCount,
      phase1_reply_received: phase1ReplyReceived,
      phase2_reply_received: phase2ReplyReceived,
      phase1_token_verified: phase1TokenVerified,
      phase2_ack_token_verified: phase2AckTokenVerified,
      phase2_memory_token_verified: phase2MemoryTokenVerified,
      phase2_legacy_file_token_verified: phase2LegacyFileTokenVerified,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await activeDaemon?.stop().catch(() => undefined);
    await stack?.close().catch(() => undefined);
    await makeWritableTree(runDir).catch(() => undefined);
    await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
    activeCleanupDirs.delete(runDir);
  }
};

const run = async (): Promise<void> => {
  installSignalHandlers();
  const specPath = process.argv[2];
  if (!specPath) {
    throw new Error("Usage: upgrade-resume-live-runner.ts <spec.json>");
  }
  const spec = JSON.parse(await readFile(specPath, "utf8")) as LiveRunnerSpec;
  const pgTempParentDir = path.join(spec.runRoot, "pg");
  activeCleanupDirs.add(pgTempParentDir);
  const results: Record<string, LiveRuntimeExecutionReport> = {};
  let cluster: RealPostgresCluster | undefined;
  try {
    const binaries = await ensureP0FullStackBinaries();
    cluster = await RealPostgresCluster.start(binaries, {
      tempParentDir: pgTempParentDir,
      registerEmergencyCleanup,
    });
    for (const target of spec.runtimes) {
      results[target.type] = await runLiveUpgradeForRuntime(
        cluster,
        binaries,
        spec,
        target,
      );
    }
    await writeFile(spec.resultFile, JSON.stringify(results, null, 2), "utf8");
    const allPassed = spec.runtimes.every(
      (target) => results[target.type]?.status === "passed",
    );
    process.exitCode = allPassed ? 0 : 1;
  } finally {
    await cluster?.close().catch(() => undefined);
    await rm(pgTempParentDir, { recursive: true, force: true }).catch(
      () => undefined,
    );
    activeCleanupDirs.delete(pgTempParentDir);
    await cleanupP0DaemonBuild();
  }
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  void run().catch((error: unknown) => {
    process.stderr.write(
      `upgrade-resume-live-runner failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
