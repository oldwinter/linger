import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import postgres, { type Sql } from "postgres";

import { serviceCredential } from "@linger/service-kit/node";
import {
  bootstrapAgentManager,
  type AgentManagerApplication,
} from "../../../src/agent/bootstrap/bootstrap-agent-manager.js";
import { createAgentManagerOperationalReadiness } from "../../../src/agent/bootstrap/agent-manager-operational-readiness.js";
import type { ExecutionContextRef } from "../../../src/agent/executor/context-ref.js";
import type {
  RuntimeHistoryOptions,
  RuntimeHistoryPage,
} from "../../../src/agent/executor/history.js";
import { createTeamHubRuntimeStateClient } from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import { createTeamHubAgentCliCredentialIssuer } from "../../../src/agent/runner-gateway/agent-cli-credential-issuer.js";
import { createComputerDaemonIdentityVerifier } from "../../../src/agent/runner-gateway/daemon-identity-verifier.js";
import { createTeamHubLocalComputerRegistry } from "../../../src/agent/runner-gateway/local-computer-registry.js";
import { TeamHubRunnerCredentialAuthority } from "../../../src/agent/runner-gateway/runner-credential-authority.js";
import { RunnerGateway } from "../../../src/agent/runner-gateway/runner-gateway.js";
import { startHttpHost, type HttpHost } from "../../../src/http-host.js";
import type { PrebuiltP0FullStackBinaries } from "./p0-daemon-build.js";

const ENROLLMENT_REDIRECT_URI = "http://127.0.0.1:9/callback";
const DEFAULT_OWNER_EMAIL = "owner@linger.local";

export type EmergencyCleanupRegistrar = (cleanupSync: () => void) => () => void;

const sleepSync = (ms: number): void => {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
};

const isPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const signalPidOrGroupSync = (pid: number, sig: NodeJS.Signals): void => {
  if (!Number.isInteger(pid) || pid <= 1) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      // Fall back to direct PID signaling when process is not a group leader.
    }
  }
  try {
    process.kill(pid, sig);
  } catch {
    // Already exited.
  }
};

const terminatePidAndWaitSync = (pid: number, graceMs = 2_000): void => {
  if (!isPidAlive(pid)) return;
  signalPidOrGroupSync(pid, "SIGTERM");
  const softDeadline = Date.now() + graceMs;
  while (Date.now() < softDeadline && isPidAlive(pid)) {
    sleepSync(40);
  }
  if (!isPidAlive(pid)) return;
  signalPidOrGroupSync(pid, "SIGKILL");
  const hardDeadline = Date.now() + 2_000;
  while (Date.now() < hardDeadline && isPidAlive(pid)) {
    sleepSync(25);
  }
};

const readPostmasterPid = (dataDir: string): number | null => {
  if (!dataDir) return null;
  const pidFile = path.join(dataDir, "postmaster.pid");
  if (!existsSync(pidFile)) return null;
  try {
    const firstLine = readFileSync(pidFile, "utf8").split(/\r?\n/u)[0]?.trim();
    const parsed = Number.parseInt(firstLine ?? "", 10);
    return Number.isInteger(parsed) && parsed > 1 ? parsed : null;
  } catch {
    return null;
  }
};

const buildMinimalUtilityPath = (extraDir?: string): string => {
  const entries = [
    extraDir,
    path.dirname(process.execPath),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ].filter((item): item is string => Boolean(item));
  return [...new Set(entries)].join(path.delimiter);
};

const buildMinimalPostgresEnv = (
  pgBin: string,
  rootDir: string,
  pgPassword: string,
): NodeJS.ProcessEnv => ({
  PATH: buildMinimalUtilityPath(pgBin),
  HOME: rootDir,
  TMPDIR: rootDir,
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  PGPASSWORD: pgPassword,
  PGCONNECT_TIMEOUT: "5",
});

const buildMinimalTeamHubProcessEnv = (
  rootDir: string,
  overrides: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv => ({
  PATH: buildMinimalUtilityPath(),
  HOME: rootDir,
  TMPDIR: rootDir,
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  ...overrides,
});

const runDetachedCommand = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
    readonly activePids: Set<number>;
    readonly stdinData?: string;
  },
): Promise<{ readonly stdout: string; readonly stderr: string }> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      detached: process.platform !== "win32",
      stdio: [
        options.stdinData !== undefined ? "pipe" : "ignore",
        "pipe",
        "pipe",
      ],
    });
    if (child.pid) {
      options.activePids.add(child.pid);
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.pid) options.activePids.delete(child.pid);
      cb();
    };
    const timer = setTimeout(() => {
      if (child.pid) terminatePidAndWaitSync(child.pid, 500);
      finish(() =>
        reject(
          new Error(
            `${path.basename(command)} timed out after ${options.timeoutMs}ms: ${stderr.slice(-1_000)}`,
          ),
        ),
      );
    }, options.timeoutMs);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (err) => finish(() => reject(err)));
    child.once("close", (code, signal) => {
      finish(() => {
        if (code === 0) {
          resolve({ stdout, stderr });
        } else {
          reject(
            new Error(
              `${path.basename(command)} exited with code=${String(code)} signal=${String(signal)}: ${stderr || stdout}`,
            ),
          );
        }
      });
    });
    if (options.stdinData !== undefined && child.stdin) {
      child.stdin.write(options.stdinData);
      child.stdin.end();
    }
  });

export interface RealPostgresDatabaseHandle {
  readonly databaseName: string;
  readonly databaseUrl: string;
  drop(): Promise<void>;
}

const reserveEphemeralPort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to bind ephemeral port")));
        return;
      }
      const { port } = address;
      server.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
  });

const findPostgresBinDir = (): string => {
  const candidates = [
    process.env.LINGER_P0_PG_BIN?.trim(),
    process.env.E2E_REAL_PG_BIN?.trim(),
    "/opt/homebrew/opt/postgresql@17/bin",
    "/opt/homebrew/bin",
    "/usr/local/opt/postgresql@17/bin",
    "/usr/local/bin",
    "/usr/lib/postgresql/17/bin",
    "/usr/lib/postgresql/16/bin",
  ].filter((item): item is string => Boolean(item));

  for (const dir of candidates) {
    if (
      existsSync(path.join(dir, "initdb")) &&
      existsSync(path.join(dir, "pg_ctl")) &&
      existsSync(path.join(dir, "postgres"))
    ) {
      return dir;
    }
  }

  const which = spawnSync("which", ["initdb"], { encoding: "utf8" });
  if (which.status === 0) {
    const bin = path.dirname(which.stdout.trim().split("\n")[0] ?? "");
    if (bin && existsSync(path.join(bin, "pg_ctl"))) {
      return bin;
    }
  }
  throw new Error(
    "PostgreSQL binaries (initdb, pg_ctl, postgres) were not found. Install postgresql@17 or set LINGER_P0_PG_BIN / LINGER_P0_POSTGRES_ADMIN_URL.",
  );
};

const replaceDatabaseInUrl = (
  adminUrl: string,
  databaseName: string,
): string => {
  const parsed = new URL(adminUrl);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
};

const quotePgIdent = (ident: string): string => {
  if (!/^[a-z0-9_]+$/u.test(ident)) {
    throw new Error(`Invalid PostgreSQL identifier: ${ident}`);
  }
  return `"${ident}"`;
};

const waitForHttpOk = async (
  url: string,
  timeoutMs: number,
  label: string,
  isExited?: () => string | undefined,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no response";
  while (Date.now() < deadline) {
    const exitReason = isExited?.();
    if (exitReason) {
      throw new Error(`${label} exited before becoming ready: ${exitReason}`);
    }
    try {
      const res = await fetch(url, {
        headers: { connection: "close" },
        signal: AbortSignal.timeout(2_000),
      });
      if (res.ok) return;
      lastError = `HTTP ${res.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label} at ${url} (${lastError})`);
};

const stopProcessGracefully = async (
  child: ChildProcess,
  label: string,
  graceMs = 8_000,
): Promise<{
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
    const timer = setTimeout(() => resolve("timeout"), graceMs);
    timer.unref();
  });
  const outcome = await Promise.race([exited, timeout]);
  if (outcome !== "timeout") {
    return outcome;
  }
  child.kill("SIGKILL");
  const killed = await exited;
  throw new Error(
    `${label} did not exit within ${graceMs}ms after SIGTERM (killed: code=${String(killed.exitCode)} signal=${String(killed.signal)})`,
  );
};

interface OwnedPostgresClusterState {
  pgBin: string;
  rootDir: string;
  dataDir: string;
  env: NodeJS.ProcessEnv;
  readonly inFlightPids: Set<number>;
  stopped: boolean;
}

const stopOwnedPostgresClusterSync = (
  state: OwnedPostgresClusterState,
): void => {
  if (state.stopped) return;
  state.stopped = true;
  // 1. Terminate any in-flight initdb / pg_ctl / migrate subprocesses first.
  for (const pid of [...state.inFlightPids]) {
    terminatePidAndWaitSync(pid, 500);
  }
  state.inFlightPids.clear();

  // 2. Capture postmaster PID before issuing pg_ctl immediate stop.
  let postmasterPid = readPostmasterPid(state.dataDir);
  if (state.dataDir && existsSync(state.dataDir) && state.pgBin) {
    try {
      spawnSync(
        path.join(state.pgBin, "pg_ctl"),
        ["-D", state.dataDir, "-m", "immediate", "-w", "stop"],
        { env: state.env, timeout: 10_000 },
      );
    } catch {
      // Fall through to explicit postmaster PID verification & wait.
    }
  }
  // Re-read postmaster.pid in case pg_ctl wrote it right as the signal arrived.
  postmasterPid ??= readPostmasterPid(state.dataDir);
  if (postmasterPid !== null) {
    terminatePidAndWaitSync(postmasterPid, 3_000);
  }
  // 3. Remove the entire cluster root (including pg.password and data dir).
  if (state.rootDir && existsSync(state.rootDir)) {
    try {
      rmSync(state.rootDir, { recursive: true, force: true });
    } catch {
      // Ignore best-effort cleanup on signal shutdown.
    }
  }
};

export interface RealPostgresClusterStartOptions {
  readonly tempParentDir?: string;
  readonly registerEmergencyCleanup?: EmergencyCleanupRegistrar;
}

/**
 * Manages a real isolated PostgreSQL instance (either a caller-provided CI
 * PostgreSQL server via `LINGER_P0_POSTGRES_ADMIN_URL` or a self-hosted
 * ephemeral `initdb`/`pg_ctl` cluster under `os.tmpdir()` or `tempParentDir`).
 *
 * Emergency signal cleanup is registered BEFORE creating directories, writing
 * `pg.password`, or invoking `initdb`/`pg_ctl`, so interrupting startup with
 * `SIGINT`/`SIGTERM` leaves zero orphan `postgres` processes and zero
 * `pg.password` credential residue.
 *
 * TeamHub SQL migrations run ONCE onto a template database so each E2E test
 * clones a 100% isolated, real PostgreSQL database in ~30ms.
 */
export class RealPostgresCluster {
  readonly #adminUrl: string;
  readonly #adminSql: Sql;
  readonly #templateDbName: string;
  readonly #ownedCluster?: OwnedPostgresClusterState;
  readonly #unregisterEmergencyCleanup?: () => void;
  readonly #createdDatabases = new Set<string>();
  #closed = false;

  private constructor(
    adminUrl: string,
    adminSql: Sql,
    templateDbName: string,
    ownedCluster?: OwnedPostgresClusterState,
    unregisterEmergencyCleanup?: () => void,
  ) {
    this.#adminUrl = adminUrl;
    this.#adminSql = adminSql;
    this.#templateDbName = templateDbName;
    this.#ownedCluster = ownedCluster;
    this.#unregisterEmergencyCleanup = unregisterEmergencyCleanup;
  }

  static async start(
    binaries: Pick<PrebuiltP0FullStackBinaries, "migrate">,
    options?: RealPostgresClusterStartOptions,
  ): Promise<RealPostgresCluster> {
    const suffix = randomBytes(4).toString("hex");
    const templateDbName = `linger_e2e_tpl_${suffix}`;
    const externalAdminUrl = (
      process.env.LINGER_P0_POSTGRES_ADMIN_URL ?? ""
    ).trim();

    let adminUrl: string;
    let ownedCluster: OwnedPostgresClusterState | undefined;
    let unregisterEmergencyCleanup: (() => void) | undefined;

    if (externalAdminUrl) {
      adminUrl = externalAdminUrl;
    } else {
      const pgBin = findPostgresBinDir();
      const parentDir = options?.tempParentDir
        ? path.resolve(options.tempParentDir)
        : os.tmpdir();
      await mkdir(parentDir, { recursive: true, mode: 0o700 });

      ownedCluster = {
        pgBin,
        rootDir: "",
        dataDir: "",
        env: {},
        inFlightPids: new Set<number>(),
        stopped: false,
      };
      // Register cleanup handle BEFORE mkdtemp, pg.password, initdb, or pg_ctl!
      unregisterEmergencyCleanup = options?.registerEmergencyCleanup?.(() =>
        stopOwnedPostgresClusterSync(ownedCluster!),
      );

      try {
        const rootDir = await mkdtemp(
          path.join(parentDir, "linger-p0-pg-cluster-"),
        );
        const dataDir = path.join(rootDir, "data");
        const pwFile = path.join(rootDir, "pg.password");
        const logFile = path.join(rootDir, "postgres.log");
        const pgPassword = randomBytes(16).toString("hex");
        const env = buildMinimalPostgresEnv(pgBin, rootDir, pgPassword);
        ownedCluster.rootDir = rootDir;
        ownedCluster.dataDir = dataDir;
        ownedCluster.env = env;

        const pgPort = await reserveEphemeralPort();
        await writeFile(pwFile, `${pgPassword}\n`, { mode: 0o600 });

        await runDetachedCommand(
          path.join(pgBin, "initdb"),
          [
            "--pgdata",
            dataDir,
            "--username",
            "teamhub",
            "--pwfile",
            pwFile,
            "--auth-host",
            "scram-sha-256",
            "--auth-local",
            "scram-sha-256",
            "--encoding",
            "UTF8",
            "--no-locale",
          ],
          {
            env,
            timeoutMs: 60_000,
            activePids: ownedCluster.inFlightPids,
          },
        );
        await runDetachedCommand(
          path.join(pgBin, "pg_ctl"),
          [
            "-D",
            dataDir,
            "-l",
            logFile,
            "-w",
            "-o",
            `-h 127.0.0.1 -p ${pgPort} -k '' -F -c max_connections=128 -c shared_buffers=64MB -c jit=off`,
            "start",
          ],
          {
            env,
            timeoutMs: 60_000,
            activePids: ownedCluster.inFlightPids,
          },
        );
        adminUrl = `postgres://teamhub:${pgPassword}@127.0.0.1:${pgPort}/postgres?sslmode=disable`;
      } catch (error) {
        stopOwnedPostgresClusterSync(ownedCluster);
        unregisterEmergencyCleanup?.();
        throw error;
      }
    }

    const adminSql = postgres(adminUrl, { max: 2, onnotice: () => undefined });
    try {
      await adminSql.unsafe(`CREATE DATABASE ${quotePgIdent(templateDbName)}`);
      const templateUrl = replaceDatabaseInUrl(adminUrl, templateDbName);
      const migrateRoot = ownedCluster?.rootDir || os.tmpdir();
      await runDetachedCommand(binaries.migrate, [], {
        cwd: path.resolve(process.cwd(), "../teamhub"),
        env: buildMinimalTeamHubProcessEnv(migrateRoot, {
          TEAMHUB_DATABASE_URL: templateUrl,
        }),
        timeoutMs: 120_000,
        activePids: ownedCluster?.inFlightPids ?? new Set<number>(),
      });
    } catch (error) {
      await adminSql.end({ timeout: 2 }).catch(() => undefined);
      if (ownedCluster) {
        stopOwnedPostgresClusterSync(ownedCluster);
      }
      unregisterEmergencyCleanup?.();
      throw error;
    }

    return new RealPostgresCluster(
      adminUrl,
      adminSql,
      templateDbName,
      ownedCluster,
      unregisterEmergencyCleanup,
    );
  }

  async createIsolatedDatabase(
    label: string,
  ): Promise<RealPostgresDatabaseHandle> {
    if (this.#closed) {
      throw new Error("RealPostgresCluster is already closed");
    }
    const cleanLabel = label
      .toLowerCase()
      .replace(/[^a-z0-9]/gu, "")
      .slice(0, 16);
    const databaseName = `linger_e2e_${cleanLabel}_${randomBytes(4).toString("hex")}`;
    await this.#adminSql.unsafe(
      `CREATE DATABASE ${quotePgIdent(databaseName)} TEMPLATE ${quotePgIdent(this.#templateDbName)}`,
    );
    this.#createdDatabases.add(databaseName);
    const databaseUrl = replaceDatabaseInUrl(this.#adminUrl, databaseName);

    return {
      databaseName,
      databaseUrl,
      drop: async () => {
        if (!this.#createdDatabases.delete(databaseName)) return;
        await this.#dropDatabase(databaseName);
      },
    };
  }

  async #dropDatabase(databaseName: string): Promise<void> {
    try {
      await this.#adminSql`
        SELECT pg_terminate_backend(pid)
        FROM pg_stat_activity
        WHERE datname = ${databaseName} AND pid <> pg_backend_pid()
      `;
      await this.#adminSql.unsafe(
        `DROP DATABASE IF EXISTS ${quotePgIdent(databaseName)}`,
      );
    } catch {
      // Best-effort cleanup when cluster is tearing down.
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const dbName of [...this.#createdDatabases]) {
      this.#createdDatabases.delete(dbName);
      await this.#dropDatabase(dbName);
    }
    await this.#dropDatabase(this.#templateDbName);
    await this.#adminSql.end({ timeout: 3 }).catch(() => undefined);
    if (this.#ownedCluster) {
      stopOwnedPostgresClusterSync(this.#ownedCluster);
    }
    this.#unregisterEmergencyCleanup?.();
  }

  stopSync(): void {
    if (!this.#ownedCluster) return;
    stopOwnedPostgresClusterSync(this.#ownedCluster);
    this.#unregisterEmergencyCleanup?.();
  }
}

export interface RealRunOutcome {
  readonly runId: string;
  readonly contextKey: string;
  readonly sourceMessageId: string;
  readonly status: "queued" | "running" | "succeeded" | "failed" | "canceled";
  readonly terminal: Record<string, unknown> | null;
  readonly replyMessageIds: readonly string[];
}

export interface RealRoomMessage {
  readonly id: string;
  readonly room_id: string;
  readonly author_actor_id: string;
  readonly body: string;
  readonly created_at: string;
  readonly room_seq?: number;
  readonly segments?: readonly Record<string, unknown>[];
}

export interface EnrolledLocalComputer {
  readonly computerId: string;
  readonly tenantId: string;
  readonly gatewayUrl: string;
  readonly gatewayToken: string;
}

export interface CreatedLocalAgent {
  readonly agentId: string;
  readonly actorId: string;
  readonly directRoomId: string;
  readonly configurationRevision: number;
  readonly profileRevision: number;
}

/**
 * Full-stack real-process TeamHub + PostgreSQL + Node Services (Agent Manager
 * + RunnerGateway) test harness. Zero in-memory TeamHub mocks: every Room,
 * Agent, Message, Session, Memory, Presence hint, and Local Computer runs
 * through real compiled TeamHub persisted in an isolated PostgreSQL database.
 */
export class RealUpgradeResumeStack {
  readonly #binaries: PrebuiltP0FullStackBinaries;
  readonly #db: RealPostgresDatabaseHandle;
  readonly #sql: Sql;
  readonly #rootDir: string;
  readonly #artifactRoot: string;
  readonly #contextHostRoot: string;
  readonly #secretSeed: string;
  readonly #encryptionKey: string;
  readonly #ownerEmail: string;
  readonly #ownerPassword: string;
  readonly #teamHubInternalToken: string;
  readonly #nodeServicesInboundToken: string;
  readonly #runnerSigningKey: string;
  readonly #contentSigningKey: string;
  readonly #activeChildPids: Set<number>;
  readonly #unregisterEmergencyCleanup?: () => void;

  #teamHubPort: number;
  #teamHubBaseUrl: string;
  #teamHubProc: ChildProcess | undefined;
  #teamHubLogs = "";

  #httpHost: HttpHost | undefined;
  #gateway: RunnerGateway | undefined;
  #agentApp: AgentManagerApplication | undefined;
  #abortController: AbortController | undefined;

  #ownerCookie = "";
  #tenantId = "";
  #ownerActorId = "";
  #closed = false;

  private constructor(input: {
    readonly binaries: PrebuiltP0FullStackBinaries;
    readonly db: RealPostgresDatabaseHandle;
    readonly sql: Sql;
    readonly rootDir: string;
    readonly artifactRoot: string;
    readonly contextHostRoot: string;
    readonly secretSeed: string;
    readonly encryptionKey: string;
    readonly ownerEmail: string;
    readonly ownerPassword: string;
    readonly teamHubPort: number;
    readonly activeChildPids: Set<number>;
    readonly unregisterEmergencyCleanup?: () => void;
  }) {
    this.#binaries = input.binaries;
    this.#db = input.db;
    this.#sql = input.sql;
    this.#rootDir = input.rootDir;
    this.#artifactRoot = input.artifactRoot;
    this.#contextHostRoot = input.contextHostRoot;
    this.#secretSeed = input.secretSeed;
    this.#encryptionKey = input.encryptionKey;
    this.#ownerEmail = input.ownerEmail;
    this.#ownerPassword = input.ownerPassword;
    this.#teamHubPort = input.teamHubPort;
    this.#teamHubBaseUrl = `http://127.0.0.1:${input.teamHubPort}`;
    this.#activeChildPids = input.activeChildPids;
    this.#unregisterEmergencyCleanup = input.unregisterEmergencyCleanup;

    const env = { LINGER_SECRET_SEED: input.secretSeed };
    this.#teamHubInternalToken = serviceCredential("teamhub-internal", env)!;
    this.#nodeServicesInboundToken = serviceCredential(
      "node-services-internal",
      env,
    )!;
    this.#runnerSigningKey = serviceCredential("runner-signing", env)!;
    this.#contentSigningKey = serviceCredential(
      "local-context-file-signing",
      env,
    )!;
  }

  static async start(input: {
    readonly cluster: RealPostgresCluster;
    readonly binaries: PrebuiltP0FullStackBinaries;
    readonly label: string;
    readonly rootDir: string;
    readonly registerEmergencyCleanup?: EmergencyCleanupRegistrar;
  }): Promise<RealUpgradeResumeStack> {
    const activeChildPids = new Set<number>();
    const unregisterEmergencyCleanup = input.registerEmergencyCleanup?.(() => {
      for (const pid of [...activeChildPids]) {
        terminatePidAndWaitSync(pid, 1_000);
      }
      activeChildPids.clear();
    });

    const db = await input.cluster.createIsolatedDatabase(input.label);
    const sql = postgres(db.databaseUrl, { max: 4, onnotice: () => undefined });
    const artifactRoot = path.join(input.rootDir, "teamhub-artifacts");
    const contextHostRoot = path.join(input.rootDir, "context-host");
    await mkdir(artifactRoot, { recursive: true, mode: 0o700 });
    await mkdir(contextHostRoot, { recursive: true, mode: 0o700 });

    const secretSeed = randomBytes(32).toString("hex");
    const encryptionKey = randomBytes(32).toString("base64");
    const ownerEmail = DEFAULT_OWNER_EMAIL;
    const ownerPassword = `pw-${randomBytes(12).toString("hex")}`;
    const teamHubPort = await reserveEphemeralPort();

    try {
      // Create the real owner account in PostgreSQL via the compiled account CLI
      // with a minimal whitelisted environment (no unrelated host secrets).
      await runDetachedCommand(
        input.binaries.account,
        ["create-owner", "--email", ownerEmail, "--password-stdin"],
        {
          cwd: path.resolve(process.cwd(), "../teamhub"),
          env: buildMinimalTeamHubProcessEnv(input.rootDir, {
            TEAMHUB_DATABASE_URL: db.databaseUrl,
            LINGER_SECRET_SEED: secretSeed,
            TEAMHUB_SECRET_ENCRYPTION_KEY: encryptionKey,
            TEAMHUB_ARTIFACT_STORAGE_ROOT: artifactRoot,
          }),
          timeoutMs: 30_000,
          activePids: activeChildPids,
          stdinData: `${ownerPassword}\n`,
        },
      );
    } catch (error) {
      unregisterEmergencyCleanup?.();
      await sql.end({ timeout: 2 }).catch(() => undefined);
      await db.drop().catch(() => undefined);
      throw error;
    }

    const stack = new RealUpgradeResumeStack({
      binaries: input.binaries,
      db,
      sql,
      rootDir: input.rootDir,
      artifactRoot,
      contextHostRoot,
      secretSeed,
      encryptionKey,
      ownerEmail,
      ownerPassword,
      teamHubPort,
      activeChildPids,
      unregisterEmergencyCleanup,
    });

    try {
      await stack.#startProcesses();
      await stack.loginOwner();
      return stack;
    } catch (error) {
      await stack.close();
      throw error;
    }
  }

  get teamHubBaseUrl(): string {
    return this.#teamHubBaseUrl;
  }

  get gatewayWsUrl(): string {
    if (!this.#httpHost) throw new Error("Node Services HTTP host not running");
    return `ws://127.0.0.1:${this.#httpHost.port}/v1/runner-gateway`;
  }

  get nodeServicesUrl(): string {
    if (!this.#httpHost) throw new Error("Node Services HTTP host not running");
    return this.#httpHost.url;
  }

  get gateway(): RunnerGateway {
    if (!this.#gateway) throw new Error("RunnerGateway is not running");
    return this.#gateway;
  }

  get sql(): Sql {
    return this.#sql;
  }

  get tenantId(): string {
    return this.#tenantId;
  }

  get ownerActorId(): string {
    return this.#ownerActorId;
  }

  get ownerCookie(): string {
    return this.#ownerCookie;
  }

  get teamHubLogs(): string {
    return this.#teamHubLogs;
  }

  get databaseUrl(): string {
    return this.#db.databaseUrl;
  }

  get contextHostRoot(): string {
    return this.#contextHostRoot;
  }

  async writePlaygroundContextSummary(input: {
    readonly agentId: string;
    readonly roomId: string;
    readonly filename: string;
    readonly content: string;
  }): Promise<void> {
    const dir = path.join(
      this.#contextHostRoot,
      input.agentId,
      "playground",
      "shared",
      input.roomId,
    );
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(dir, input.filename), input.content, {
      mode: 0o600,
    });
  }

  async #startProcesses(fixedNodeServicesPort = 0): Promise<void> {
    const httpHost = await startHttpHost({
      host: "127.0.0.1",
      port: fixedNodeServicesPort,
      closeTimeoutMs: 5_000,
    });
    this.#httpHost = httpHost;
    const nodeServicesUrl = httpHost.url;
    const gatewayWsUrl = `ws://127.0.0.1:${httpHost.port}/v1/runner-gateway`;
    const publicOrigin = `http://127.0.0.1:${httpHost.port}/`;

    const teamHubEnv = buildMinimalTeamHubProcessEnv(this.#rootDir, {
      GIN_MODE: "release",
      TEAMHUB_DATABASE_URL: this.#db.databaseUrl,
      TEAMHUB_HTTP_ADDRESS: `127.0.0.1:${this.#teamHubPort}`,
      TEAMHUB_BASE_URL: this.#teamHubBaseUrl,
      TEAMHUB_NODE_SERVICES_URL: nodeServicesUrl,
      AGENT_RUNNER_PUBLIC_GATEWAY_URL: gatewayWsUrl,
      WEB_PUBLIC_ORIGIN: this.#teamHubBaseUrl,
      LINGER_SECRET_SEED: this.#secretSeed,
      TEAMHUB_SECRET_ENCRYPTION_KEY: this.#encryptionKey,
      TEAMHUB_TRUSTED_PROXIES: "127.0.0.1/32,::1/128",
      TEAMHUB_ARTIFACT_STORAGE_ROOT: this.#artifactRoot,
      TEAMHUB_SKIP_STARTUP_SKILL_RECONCILIATION: "1",
      TEAMHUB_VOICE_MEDIA: "off",
      TEAMHUB_PERMISSION_REVIEW: "false",
      TEAMHUB_MOBILE_RELAY_URL: "off",
      TEAMHUB_MOBILE_LAN_ADDRESS: "",
    });

    const teamHubProc = spawn(this.#binaries.teamhub, [], {
      cwd: path.resolve(process.cwd(), "../teamhub"),
      env: teamHubEnv,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.#teamHubProc = teamHubProc;
    if (teamHubProc.pid) {
      this.#activeChildPids.add(teamHubProc.pid);
    }
    let exitedReason: string | undefined;
    teamHubProc.stdout.on("data", (chunk: Buffer) => {
      this.#teamHubLogs += chunk.toString("utf8");
    });
    teamHubProc.stderr.on("data", (chunk: Buffer) => {
      this.#teamHubLogs += chunk.toString("utf8");
    });
    teamHubProc.once("exit", (code, signal) => {
      if (teamHubProc.pid) {
        this.#activeChildPids.delete(teamHubProc.pid);
      }
      exitedReason = `code=${String(code)} signal=${String(signal)}\n${this.#teamHubLogs.slice(-2000)}`;
    });

    await waitForHttpOk(
      `${this.#teamHubBaseUrl}/healthz`,
      30_000,
      "real TeamHub",
      () => exitedReason,
    );

    const runtimeStateClient = createTeamHubRuntimeStateClient({
      baseUrl: this.#teamHubBaseUrl,
      serviceToken: this.#teamHubInternalToken,
      requestTimeoutMs: 10_000,
    });
    const localComputerRegistry =
      createTeamHubLocalComputerRegistry(runtimeStateClient);
    const runnerCredentialAuthority = new TeamHubRunnerCredentialAuthority({
      signingKey: this.#runnerSigningKey,
      registry: localComputerRegistry,
    });
    const gateway = new RunnerGateway({
      openConnectionsLater: true,
      contextContent: {
        publicOrigin,
        signingKey: this.#contentSigningKey,
      },
      computerRegistry: localComputerRegistry,
      localSpeech: false,
      recordRunOperation: async (record) => {
        await runtimeStateClient.recordRunOperation({
          context_key: record.contextKey,
          epoch: record.epoch,
          run_id: record.runId,
          operation_id: record.operationId,
          runtime_type: record.runtimeType,
          ...(record.turnId ? { turn_id: record.turnId } : {}),
          ...(record.usage ? { usage: [...record.usage] } : {}),
          ...(record.estimatedContextBreakdown
            ? {
                estimated_context_breakdown: record.estimatedContextBreakdown,
              }
            : {}),
        });
      },
      computerDaemonIdentityVerifier: createComputerDaemonIdentityVerifier(),
      agentCliCredentialIssuer: createTeamHubAgentCliCredentialIssuer({
        baseUrl: this.#teamHubBaseUrl,
        cliBaseUrl: this.#teamHubBaseUrl,
        serviceToken: this.#teamHubInternalToken,
      }),
    });
    this.#gateway = gateway;

    const abortController = new AbortController();
    this.#abortController = abortController;
    const agentApp = await bootstrapAgentManager({
      signal: abortController.signal,
      runGracePeriodMs: 3_000,
      runnerCredentialAuthority,
      runnerGateway: gateway,
      localContextRuntime: {
        publicOrigin,
      },
      contextHostRoot: this.#contextHostRoot,
      roomBaseUrl: this.#teamHubBaseUrl,
      operationalReadiness: createAgentManagerOperationalReadiness({
        teamHubBaseUrl: this.#teamHubBaseUrl,
        requestTimeoutMs: 3_000,
      }),
      disableMemoryMaintenance: true,
      serviceToken: this.#teamHubInternalToken,
      inboundServiceToken: this.#nodeServicesInboundToken,
      runtimeStateClient,
      roomRequestTimeoutMs: 10_000,
      httpHost,
    });
    this.#agentApp = agentApp;
    httpHost.finishStartup();

    await waitForHttpOk(`${nodeServicesUrl}/readyz`, 15_000, "Node Services");
  }

  async #stopProcesses(): Promise<void> {
    const abortController = this.#abortController;
    this.#abortController = undefined;
    abortController?.abort();

    const agentApp = this.#agentApp;
    this.#agentApp = undefined;
    if (agentApp) {
      await agentApp.close().catch(() => undefined);
    }

    const gateway = this.#gateway;
    this.#gateway = undefined;
    gateway?.close();

    const httpHost = this.#httpHost;
    this.#httpHost = undefined;
    if (httpHost) {
      await httpHost.close({ timeoutMs: 5_000 }).catch(() => undefined);
    }

    const teamHubProc = this.#teamHubProc;
    this.#teamHubProc = undefined;
    if (teamHubProc) {
      await stopProcessGracefully(teamHubProc, "real TeamHub").catch(
        () => undefined,
      );
    }
  }

  /**
   * Fully stops BOTH Node Services and the real TeamHub Go process, then boots
   * brand-new TeamHub and Node Services processes against the SAME PostgreSQL
   * database (preserving TeamHub port and Node Services port so daemon configs
   * reconnect seamlessly).
   */
  async restartTeamHubAndNodeServices(): Promise<void> {
    const previousNodeServicesPort = this.#httpHost?.port ?? 0;
    await this.#stopProcesses();
    await this.#startProcesses(previousNodeServicesPort);
    await this.loginOwner();
  }

  async loginOwner(): Promise<{
    readonly cookie: string;
    readonly tenantId: string;
    readonly ownerActorId: string;
  }> {
    const res = await fetch(`${this.#teamHubBaseUrl}/v0/auth/login`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        connection: "close",
      },
      body: JSON.stringify({
        identifier: this.#ownerEmail,
        password: this.#ownerPassword,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(
        `TeamHub owner login failed (${res.status}): ${await res.text()}`,
      );
    }
    const cookie = res.headers
      .getSetCookie()
      .map((item) => item.split(";")[0])
      .join("; ");
    const body = (await res.json()) as {
      identity?: {
        actors?: Array<{ id: string; tenant_id: string; kind: string }>;
      };
    };
    const human = (body.identity?.actors ?? []).find(
      (actor) => actor.kind === "human",
    );
    if (!human) {
      throw new Error("Owner login response did not include a human actor");
    }
    this.#ownerCookie = cookie;
    this.#tenantId = human.tenant_id;
    this.#ownerActorId = human.id;
    return { cookie, tenantId: human.tenant_id, ownerActorId: human.id };
  }

  async #ownerJson<T>(
    method: string,
    route: string,
    body?: unknown,
    expectedStatuses: readonly number[] = [200, 201],
    extraHeaders?: Readonly<Record<string, string>>,
  ): Promise<T> {
    const res = await fetch(`${this.#teamHubBaseUrl}${route}`, {
      method,
      headers: {
        accept: "application/json",
        cookie: this.#ownerCookie,
        connection: "close",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(extraHeaders ?? {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    if (!expectedStatuses.includes(res.status)) {
      throw new Error(
        `TeamHub ${method} ${route} failed (${res.status}): ${text}`,
      );
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async #internalJson<T>(
    method: string,
    route: string,
    body?: unknown,
    expectedStatuses: readonly number[] = [200, 201],
  ): Promise<T> {
    const res = await fetch(`${this.#teamHubBaseUrl}${route}`, {
      method,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${this.#teamHubInternalToken}`,
        connection: "close",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    if (!expectedStatuses.includes(res.status)) {
      throw new Error(
        `TeamHub internal ${method} ${route} failed (${res.status}): ${text}`,
      );
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async enrollLocalComputer(
    displayName = "Upgrade Resume E2E Computer",
  ): Promise<EnrolledLocalComputer> {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authorization = await this.#ownerJson<{
      enrollment_id: string;
      authorization_code: string;
    }>(
      "POST",
      `/v0/tenants/${encodeURIComponent(this.#tenantId)}/local-computer-enrollments`,
      {
        display_name: displayName,
        redirect_uri: ENROLLMENT_REDIRECT_URI,
        code_challenge: challenge,
      },
    );

    const exchangeRes = await fetch(
      `${this.#teamHubBaseUrl}/v0/local-computer-enrollments/${encodeURIComponent(authorization.enrollment_id)}/exchange`,
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          connection: "close",
        },
        body: JSON.stringify({
          authorization_code: authorization.authorization_code,
          code_verifier: verifier,
          redirect_uri: ENROLLMENT_REDIRECT_URI,
        }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    const exchangeText = await exchangeRes.text();
    if (!exchangeRes.ok) {
      throw new Error(
        `Local computer enrollment exchange failed (${exchangeRes.status}): ${exchangeText}`,
      );
    }
    const bundle = JSON.parse(exchangeText) as {
      computer_id: string;
      tenant_id: string;
      gateway_url: string;
      gateway_token: string;
    };
    return {
      computerId: bundle.computer_id,
      tenantId: bundle.tenant_id,
      gatewayUrl: bundle.gateway_url,
      gatewayToken: bundle.gateway_token,
    };
  }

  async createLocalAgent(input: {
    readonly name: string;
    readonly instructions: string;
    readonly runtimeType: "antigravity" | "codex";
    readonly model: string;
    readonly computerId: string;
    readonly workspaceGrantId: string;
    readonly openDirectRoom?: boolean;
  }): Promise<CreatedLocalAgent> {
    const created = await this.#ownerJson<{
      agent?: {
        agent_management_id?: string;
        id?: string;
        actor?: { id?: string };
        actor_id?: string;
        direct_room_id?: string;
        configuration_revision?: number;
        profile_revision?: number;
      };
      agent_management_id?: string;
      id?: string;
      actor?: { id?: string };
      actor_id?: string;
      direct_room_id?: string;
      configuration_revision?: number;
      profile_revision?: number;
    }>("POST", `/v0/tenants/${encodeURIComponent(this.#tenantId)}/agents`, {
      name: input.name,
      instructions: input.instructions,
      open_direct_room: input.openDirectRoom ?? true,
      runtime: {
        model: input.model,
        placement: {
          type: "local",
          computer_id: input.computerId,
          runtime_type: input.runtimeType,
          workspace_grant_id: input.workspaceGrantId,
        },
      },
    });
    const record = created.agent ?? created;
    const agentId = record.agent_management_id ?? record.id;
    const actorId = record.actor?.id ?? record.actor_id;
    if (!agentId || !actorId) {
      throw new Error(
        `Unexpected createLocalAgent response: ${JSON.stringify(created)}`,
      );
    }
    return {
      agentId,
      actorId,
      directRoomId: record.direct_room_id ?? "",
      configurationRevision: record.configuration_revision ?? 1,
      profileRevision: record.profile_revision ?? 1,
    };
  }

  async updateAgentConfiguration(input: {
    readonly actorId: string;
    readonly expectedConfigurationRevision: number;
    readonly description?: string;
    readonly instructions?: string;
  }): Promise<{ readonly configurationRevision: number }> {
    const updated = await this.#ownerJson<{
      agent?: { configuration_revision?: number };
      configuration_revision?: number;
    }>(
      "PATCH",
      `/v0/tenants/${encodeURIComponent(this.#tenantId)}/agents/${encodeURIComponent(input.actorId)}`,
      {
        expected_configuration_revision: input.expectedConfigurationRevision,
        ...(input.description !== undefined
          ? { description: input.description }
          : {}),
        ...(input.instructions !== undefined
          ? { instructions: input.instructions }
          : {}),
      },
    );
    const record = updated.agent ?? updated;
    return {
      configurationRevision:
        record.configuration_revision ??
        input.expectedConfigurationRevision + 1,
    };
  }

  async createRoom(name: string): Promise<{ readonly roomId: string }> {
    const res = await this.#ownerJson<{
      room?: { id: string };
      id?: string;
    }>("POST", `/v0/tenants/${encodeURIComponent(this.#tenantId)}/rooms`, {
      name,
    });
    const roomId = res.room?.id ?? res.id;
    if (!roomId) {
      throw new Error(`Unexpected createRoom response: ${JSON.stringify(res)}`);
    }
    return { roomId };
  }

  async addRoomMember(roomId: string, actorId: string): Promise<void> {
    await this.#ownerJson(
      "PUT",
      `/v0/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(actorId)}`,
      { role: "member" },
      [200, 201, 204],
    );
  }

  async commitAgentMemory(input: {
    readonly agentId: string;
    readonly revision?: number;
    readonly memory: string;
    readonly summary: string;
  }): Promise<void> {
    let expectedRevision = input.revision;
    if (expectedRevision === undefined) {
      const current = await this.#internalJson<{ revision?: number }>(
        "GET",
        `/v0/agent-runtime/agents/${encodeURIComponent(input.agentId)}/memory`,
      );
      expectedRevision = current.revision ?? 0;
    }
    await this.#internalJson(
      "POST",
      `/v0/agent-runtime/agents/${encodeURIComponent(input.agentId)}/memory`,
      {
        revision: expectedRevision,
        summary: input.summary,
        memory: input.memory,
        sessions: {},
        cursors: {},
        journals: {},
      },
    );
  }

  /**
   * Triggers a real TeamHub `POST /v0/rooms/:roomId/presence` wake and asserts
   * 204 No Content.
   */
  async notifyRoomPresence(
    roomId: string,
    intent?: "browse" | "compose",
  ): Promise<void> {
    await this.#ownerJson(
      "POST",
      `/v0/rooms/${encodeURIComponent(roomId)}/presence`,
      intent ? { intent } : {},
      [204],
    );
  }

  /**
   * Seeds authentic pre-upgrade historical messages and a durable retained
   * native session checkpoint in real PostgreSQL for an existing Room + Agent.
   */
  async seedPreUpgradeRoomHistoryAndSession(input: {
    readonly roomId: string;
    readonly roomKind?: "direct" | "collaboration";
    readonly agentId: string;
    readonly agentActorId: string;
    readonly executionContextKey: string;
    readonly sessionId: string;
    readonly configurationRevision?: number;
    readonly profileRevision?: number;
    readonly priorQuestion: string;
    readonly priorReply: string;
  }): Promise<{
    readonly questionMessageId: string;
    readonly replyMessageId: string;
  }> {
    const memberRows = await this.#sql<{ membership_epoch_id: string }[]>`
      SELECT membership_epoch_id
      FROM room_members
      WHERE room_id = ${input.roomId} AND actor_id = ${input.agentActorId}
    `;
    const membershipEpochId = memberRows[0]?.membership_epoch_id;
    if (!membershipEpochId) {
      throw new Error(
        `Agent ${input.agentActorId} is not a member of Room ${input.roomId}`,
      );
    }

    const roomRows = await this.#sql<
      { direct_agent_actor_id: string | null }[]
    >`
      SELECT direct_agent_actor_id FROM rooms WHERE id = ${input.roomId}
    `;
    const roomKind =
      input.roomKind ??
      (roomRows[0]?.direct_agent_actor_id ? "direct" : "collaboration");

    const questionMessageId = `msg_legacy_q_${randomBytes(6).toString("hex")}`;
    const replyMessageId = `msg_legacy_a_${randomBytes(6).toString("hex")}`;
    const qSegments = [{ type: "text", content: input.priorQuestion }];
    const aSegments = [{ type: "text", content: input.priorReply }];

    await this.#sql`
      INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
      VALUES
        (${questionMessageId}, ${this.#tenantId}, ${input.roomId}, ${this.#ownerActorId}, ${input.priorQuestion}, ${this.#sql.json(qSegments)}, 'conversation', clock_timestamp() - interval '120 seconds'),
        (${replyMessageId}, ${this.#tenantId}, ${input.roomId}, ${input.agentActorId}, ${input.priorReply}, ${this.#sql.json(aSegments)}, 'conversation', clock_timestamp() - interval '90 seconds')
    `;

    const effectiveSha256 = createHash("sha256")
      .update(JSON.stringify({ version: 1, skills: [] }))
      .digest("hex");
    const sessionPayload = {
      nativeSession: { threadId: input.sessionId },
      executionResources: {
        version: 1,
        effectiveSha256,
        skills: [],
      },
    };
    const configRev = input.configurationRevision ?? 1;
    const profileRev = input.profileRevision ?? 1;

    await this.#sql`
      INSERT INTO agent_execution_contexts(
        context_key,
        tenant_id,
        agent_actor_id,
        agent_management_id,
        context_kind,
        target_residency,
        room_id,
        membership_epoch_id,
        room_kind,
        session,
        session_provider_kind,
        session_schema_version,
        session_thread_id,
        session_configuration_revision,
        session_profile_revision,
        session_revision,
        session_updated_at
      )
      VALUES (
        ${input.executionContextKey},
        ${this.#tenantId},
        ${input.agentActorId},
        ${input.agentId},
        'meta',
        'suspended',
        ${input.roomId},
        ${membershipEpochId},
        ${roomKind},
        ${this.#sql.json(sessionPayload)},
        'local',
        2,
        ${input.sessionId},
        ${configRev},
        ${profileRev},
        1,
        clock_timestamp() - interval '90 seconds'
      )
      ON CONFLICT (context_key) DO UPDATE SET
        session = EXCLUDED.session,
        session_provider_kind = EXCLUDED.session_provider_kind,
        session_schema_version = EXCLUDED.session_schema_version,
        session_thread_id = EXCLUDED.session_thread_id,
        session_configuration_revision = EXCLUDED.session_configuration_revision,
        session_profile_revision = EXCLUDED.session_profile_revision,
        session_revision = GREATEST(agent_execution_contexts.session_revision + 1, 1),
        session_updated_at = EXCLUDED.session_updated_at
    `;

    return { questionMessageId, replyMessageId };
  }

  async postHumanRoomMessage(input: {
    readonly roomId: string;
    readonly text: string;
    readonly mentionActorId?: string;
    readonly mentionDisplayName?: string;
  }): Promise<{ readonly messageId: string }> {
    const segments: Array<Record<string, unknown>> = [];
    let rawMessage = input.text;
    if (input.mentionActorId) {
      const label = input.mentionDisplayName ?? "agent";
      segments.push({
        type: "reference",
        target_type: "agent",
        target: input.mentionActorId,
        content: `@${label}`,
      });
      segments.push({ type: "text", content: ` ${input.text}` });
      rawMessage = `@${label} ${input.text}`;
    } else {
      segments.push({ type: "text", content: input.text });
    }
    const created = await this.#ownerJson<{
      message?: { id: string };
      id?: string;
    }>(
      "POST",
      `/v0/rooms/${encodeURIComponent(input.roomId)}/messages`,
      {
        raw_message: rawMessage,
        segments,
        delivery_mode: "queue",
      },
      [200, 201],
      { "Idempotency-Key": `e2e-msg-${randomBytes(12).toString("hex")}` },
    );
    const messageId = created.message?.id ?? created.id;
    if (!messageId) {
      throw new Error(
        `Unexpected postHumanRoomMessage response: ${JSON.stringify(created)}`,
      );
    }
    return { messageId };
  }

  /**
   * Resolves the EXACT `agent_local_runs` record triggered by `sourceMessageId`
   * in `contextKey`, waits until it reaches a terminal state in real
   * PostgreSQL, and reads back the EXACT `message_id` values emitted by that
   * `run_id` (`agent_runtime_status_events` with `presentation.output_created`).
   */
  async waitForRunForSourceMessage(input: {
    readonly contextKey: string;
    readonly sourceMessageId: string;
    readonly timeoutMs?: number;
    readonly daemonStderr?: () => string;
  }): Promise<RealRunOutcome> {
    const deadline = Date.now() + (input.timeoutMs ?? 60_000);
    let lastSnapshot = "no matching agent_runtime_inputs row yet";
    while (Date.now() < deadline) {
      const rows = await this.#sql<
        Array<{
          run_id: string | null;
          status: string | null;
          terminal: Record<string, unknown> | null;
        }>
      >`
        SELECT
          r.run_id,
          r.status,
          r.terminal
        FROM agent_runtime_inputs i
        LEFT JOIN agent_local_run_inputs ri
          ON ri.context_key = i.context_key AND ri.input_id = i.input_id
        LEFT JOIN agent_local_runs r
          ON r.context_key = i.context_key
         AND r.run_id = COALESCE(ri.run_id, i.local_run_id)
        WHERE i.context_key = ${input.contextKey}
          AND i.source_message_id = ${input.sourceMessageId}
        ORDER BY i.input_sequence DESC
        LIMIT 1
      `;
      const row = rows[0];
      if (row) {
        lastSnapshot = `run_id=${String(row.run_id)} status=${String(row.status)}`;
        if (
          row.run_id &&
          (row.status === "succeeded" ||
            row.status === "failed" ||
            row.status === "canceled")
        ) {
          const replyRows = await this.#sql<Array<{ id: string }>>`
            SELECT id
            FROM messages
            WHERE local_run_id = ${row.run_id}
            ORDER BY created_at ASC, id ASC
          `;
          return {
            runId: row.run_id,
            contextKey: input.contextKey,
            sourceMessageId: input.sourceMessageId,
            status: row.status,
            terminal: row.terminal,
            replyMessageIds: replyRows.map((msg) => msg.id),
          };
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(
      `Timed out waiting for run terminal (context=${input.contextKey} sourceMessageId=${input.sourceMessageId} last=${lastSnapshot})\nteamHubLogs=${this.#teamHubLogs.slice(-1500)}\ndaemonStderr=${(input.daemonStderr?.() ?? "").slice(-1500)}`,
    );
  }

  /**
   * Queries exact `agent_runtime_inputs` and `agent_local_runs` state for a
   * set of human source messages (used by Scenario 4 to deterministically
   * observe queued messages before releasing a gated Runtime).
   */
  async inspectInputsForSourceMessages(input: {
    readonly contextKey: string;
    readonly sourceMessageIds: readonly string[];
  }): Promise<
    Array<{
      readonly sourceMessageId: string;
      readonly inputId: string;
      readonly runId: string | null;
      readonly runStatus: string | null;
    }>
  > {
    if (input.sourceMessageIds.length === 0) return [];
    const rows = await this.#sql<
      Array<{
        source_message_id: string;
        input_id: string;
        run_id: string | null;
        status: string | null;
      }>
    >`
      SELECT
        i.source_message_id,
        i.input_id,
        r.run_id,
        r.status
      FROM agent_runtime_inputs i
      LEFT JOIN agent_local_run_inputs ri
        ON ri.context_key = i.context_key AND ri.input_id = i.input_id
      LEFT JOIN agent_local_runs r
        ON r.context_key = i.context_key
       AND r.run_id = COALESCE(ri.run_id, i.local_run_id)
      WHERE i.context_key = ${input.contextKey}
        AND i.source_message_id = ANY(${[...input.sourceMessageIds]})
      ORDER BY i.input_sequence ASC
    `;
    return rows.map((row) => ({
      sourceMessageId: row.source_message_id,
      inputId: row.input_id,
      runId: row.run_id,
      runStatus: row.status,
    }));
  }

  #normalizeApiMessage(raw: Record<string, unknown>): RealRoomMessage {
    const authorObj = raw.author as { id?: string } | undefined;
    const segments = Array.isArray(raw.segments)
      ? (raw.segments as readonly Record<string, unknown>[])
      : undefined;
    const body =
      typeof raw.raw_message === "string"
        ? raw.raw_message
        : typeof raw.body === "string"
          ? raw.body
          : (segments ?? [])
              .map((seg) =>
                typeof seg.content === "string" ? seg.content : "",
              )
              .join("");
    const asString = (value: unknown): string =>
      typeof value === "string" ? value : "";
    return {
      id: asString(raw.id),
      room_id: asString(raw.room_id),
      author_actor_id: asString(authorObj?.id ?? raw.author_actor_id),
      body,
      created_at: asString(raw.created_at),
      ...(typeof raw.room_seq === "number" ? { room_seq: raw.room_seq } : {}),
      ...(segments ? { segments } : {}),
    };
  }

  async getMessageViaApi(
    roomId: string,
    messageId: string,
  ): Promise<RealRoomMessage> {
    const res = await this.#ownerJson<{
      message?: Record<string, unknown>;
      id?: string;
    }>(
      "GET",
      `/v0/rooms/${encodeURIComponent(roomId)}/messages/${encodeURIComponent(messageId)}`,
    );
    const raw = (res.message ?? res) as Record<string, unknown>;
    if (!raw?.id) {
      throw new Error(`Unexpected getMessage response: ${JSON.stringify(res)}`);
    }
    return this.#normalizeApiMessage(raw);
  }

  async listRoomMessagesViaApi(roomId: string): Promise<RealRoomMessage[]> {
    const res = await this.#ownerJson<{
      items?: Record<string, unknown>[];
      messages?: Record<string, unknown>[];
    }>("GET", `/v0/rooms/${encodeURIComponent(roomId)}/messages?limit=100`);
    const list = res.items ?? res.messages ?? [];
    return list.map((item) => this.#normalizeApiMessage(item));
  }

  async getPersistedSession(contextKey: string): Promise<{
    readonly available: boolean;
    readonly threadId: string | null;
    readonly sessionRevision: number;
    readonly configurationRevision: number | null;
  }> {
    const api = await this.#internalJson<{
      available: boolean;
      session?: { thread_id?: string; configuration_revision?: string };
    }>(
      "GET",
      `/v0/agent-runtime/session?context_key=${encodeURIComponent(contextKey)}`,
    );
    const dbRows = await this.#sql<
      Array<{
        session_thread_id: string | null;
        session_revision: string | number;
        session_configuration_revision: string | number | null;
      }>
    >`
      SELECT session_thread_id, session_revision, session_configuration_revision
      FROM agent_execution_contexts
      WHERE context_key = ${contextKey}
    `;
    const dbRow = dbRows[0];
    return {
      available: api.available,
      threadId: api.session?.thread_id ?? dbRow?.session_thread_id ?? null,
      sessionRevision: Number(dbRow?.session_revision ?? 0),
      configurationRevision:
        dbRow?.session_configuration_revision != null
          ? Number(dbRow.session_configuration_revision)
          : null,
    };
  }

  /**
   * Suspends an idle active Execution Context through the real AgentManager
   * residency transition (without restarting TeamHub, Node Services, or Daemon),
   * so the next wake/presence preparation re-runs `prepareRuntime` and projects
   * fresh Agent Memory (`agent-memory/MEMORY.md`) while keeping the native session.
   */
  async suspendContext(ref: ExecutionContextRef): Promise<void> {
    if (!this.#agentApp) {
      throw new Error("AgentManagerApplication is not running");
    }
    await this.#agentApp.agentManager.suspendContext(ref);
  }

  /**
   * Invokes the real `debug.inspect` RPC path through Node Services -> WebSocket
   * -> real compiled `linger-computer-daemon` -> Go `runtimehistory.Inspect` /
   * `runtimehistory.InspectAntigravity`, proving native `runtime-homes` files
   * are genuinely recognized by the daemon's real history readers.
   */
  async inspectDebugContextHistory(
    ref: ExecutionContextRef,
    options: RuntimeHistoryOptions = { limit: 50 },
  ): Promise<RuntimeHistoryPage> {
    if (!this.#agentApp) {
      throw new Error("AgentManagerApplication is not running");
    }
    return this.#agentApp.agentManager.inspectDebugContextHistory(ref, options);
  }

  async waitForPresencePreparation(input: {
    readonly contextKey: string;
    readonly timeoutMs?: number;
  }): Promise<boolean> {
    const deadline = Date.now() + (input.timeoutMs ?? 10_000);
    while (Date.now() < deadline) {
      const rows = await this.#sql<Array<{ target_residency: string }>>`
        SELECT target_residency
        FROM agent_execution_contexts
        WHERE context_key = ${input.contextKey}
      `;
      if (rows[0]?.target_residency === "active") {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#stopProcesses();
    this.#unregisterEmergencyCleanup?.();
    await this.#sql.end({ timeout: 3 }).catch(() => undefined);
    await this.#db.drop().catch(() => undefined);
    await rm(this.#artifactRoot, { recursive: true, force: true }).catch(
      () => undefined,
    );
    await rm(this.#contextHostRoot, { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
}
