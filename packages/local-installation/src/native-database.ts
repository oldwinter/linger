import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  atomicPrivate,
  privateDirectory,
  readPrivate,
  type Instance,
} from "./instance.js";
import { removeRetrying, renameRetrying } from "./fs-retry.js";
import {
  inspectNativeProcess,
  SERVICE_RESTART_POLICY,
  startNativeProcess,
  stopNativeProcess,
  type NativeConfiguration,
} from "./native-process.js";
import {
  parseWarmDatabaseProbe,
  preLingerSchema,
  setAsideLegacyData,
  WARM_DATABASE_PROBE_SQL,
  type WarmDatabaseProbeResult,
} from "./legacy-database.js";
import { runProcess } from "./process.js";
import { POSTGRES_LOG_PREFIX } from "./postgres-space.js";
import { excerptLine, redact } from "./redaction.js";
import { parseEnv } from "node:util";

/** The PostgreSQL program `name` in `bin`, with `.exe` on Windows. */
export function postgresProgram(
  bin: string,
  name: string,
  platform: NodeJS.Platform = process.platform,
) {
  return path.join(bin, platform === "win32" ? `${name}.exe` : name);
}

/**
 * Stable `NativeConfiguration` used both to start native PostgreSQL and to
 * detect whether an already-running PostgreSQL cluster will restart for a
 * configuration or supervisor change (`nativeConfigurationChanged` hashes only
 * `executable`/`configurationExecutable`, `args`, `cwd`, `settings` — never
 * `env` — and checks supervisor identity).
 */
export function nativeDatabaseProcessConfiguration(options: {
  instance: Instance;
  postgresBin: string;
  postgresConfigurationExecutable?: string;
}): NativeConfiguration & { root: string; name: "postgres" } {
  if (!options.instance.source || options.instance.mode !== "source-native")
    throw new Error("Native database needs a native source instance");
  const data = path.join(options.instance.root, "native/postgres-data");
  return {
    root: options.instance.root,
    name: "postgres" as const,
    executable: postgresProgram(options.postgresBin, "postgres"),
    ...(options.postgresConfigurationExecutable
      ? { configurationExecutable: options.postgresConfigurationExecutable }
      : {}),
    args: [
      "-D",
      data,
      "-h",
      "127.0.0.1",
      "-p",
      String(options.instance.source.ports.postgres),
      "-k",
      "",
      "-c",
      "max_connections=100",
      "-c",
      "shared_buffers=128MB",
      "-c",
      "jit=off",
      "-c",
      `log_line_prefix=${POSTGRES_LOG_PREFIX}`,
      // The supervisor bounds retries, including crash recovery after a PANIC.
      "-c",
      "restart_after_crash=off",
    ],
    cwd: options.instance.root,
  };
}

// postgres.exe refuses to run with an elevated token ("Run as administrator",
// the built-in Administrator, or an administrator account with UAC off), so
// such a token starts it with Administrators disabled, as pg_ctl does.
// Elevated tokens carry the High (or System) mandatory label, which `whoami`
// names by SID in every language.
export async function windowsElevated(
  run: typeof runProcess = runProcess,
): Promise<boolean> {
  const whoami = path.win32.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "whoami.exe",
  );
  const result = await run(whoami, ["/groups", "/fo", "csv", "/nh"], {
    timeoutMs: 10_000,
  }).catch(() => undefined);
  return (
    result?.code === 0 && /S-1-16-(12288|16384)\b/.test(result.stdout ?? "")
  );
}

// Slow HDDs and Windows antivirus scanning can hold PostgreSQL in initial
// data-directory fsync past 30 seconds while the server process stays alive.
const POSTGRES_READY_TIMEOUT_MS = 120_000;
const POSTGRES_READY_PROGRESS_MS = 15_000;
// Cold boot after an OS restart can trigger first-run code-signature checks
// and heavy disk I/O while PostgreSQL replays WAL, so keep individual probe
// timeouts wide enough to avoid premature 5s aborts while staying bounded by
// POSTGRES_READY_TIMEOUT_MS overall.
const POSTGRES_WARM_PROBE_TIMEOUT_MS = 10_000;
const POSTGRES_ISREADY_TIMEOUT_MS = 15_000;
const POSTGRES_COLD_POLL_MS = [100, 100, 200] as const;

// Combines cold-start readiness with idempotent database creation in one psql
// invocation, avoiding separate pg_isready, database-existence, and createdb
// subprocesses on a newly initialized cluster.
const COLD_CREATE_DATABASE_SQL =
  "SELECT 'CREATE DATABASE simplexai' WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'simplexai')\\gexec\n";

// Prepares the instance's private PostgreSQL. A database from before Linger
// is set aside with its data for a fresh one, and `legacyBackup` names the
// folder it went to.
export async function prepareNativeDatabase(options: {
  instance: Instance;
  postgresBin: string;
  postgresConfigurationExecutable?: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  onOutput: (chunk: string) => void;
  /** Invoked only if `startNativeProcess` launches a new PostgreSQL lease. */
  onPostgresStarted?: () => void;
  /** Invoked immediately before stopping a running PostgreSQL cluster. */
  onBeforePostgresStop?: () => Promise<void>;
}): Promise<{ legacyBackup?: string }> {
  const { instance, postgresBin, signal } = options;
  if (process.getuid?.() === 0)
    throw new Error(
      "Native PostgreSQL must run as a normal user; run Linger without sudo.",
    );
  const withoutAdministrators =
    process.platform === "win32" && (await windowsElevated());
  if (!instance.source || instance.mode !== "source-native")
    throw new Error("Native database needs a native source instance");
  const port = instance.source.ports.postgres;
  const data = path.join(instance.root, "native/postgres-data");
  const passwordFile = path.join(instance.root, "native/postgres-password");
  await privateDirectory(data);
  const password = parseEnv(
    (await readPrivate(path.join(instance.root, "services.env")))!,
  ).LINGER_POSTGRES_PASSWORD!;
  await atomicPrivate(passwordFile, `${password}\n`);
  const env = { ...options.env, PGPASSWORD: password, PGCONNECT_TIMEOUT: "5" };
  const formatFailure = (name: string, stderr: string) => {
    // The program's own last lines are what the person and the report need:
    // "inspect the log" alone sends them looking for a file in a directory
    // they were never told about. The password never appears here, and the
    // window is five lines because initdb ends with cleanup lines such as
    // "removing data directory" that would otherwise push out its FATAL one.
    const detail = redact(
      stderr
        .replaceAll(password, "[redacted]")
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(-5)
        .map((line) => excerptLine(line))
        .join(" "),
    ).replace(/[.;]+$/u, "");
    return `Native PostgreSQL ${name} failed${detail ? `: ${detail}` : ""}. Inspect the instance log.`;
  };
  const command = async (name: string, args: string[], timeoutMs = 60_000) => {
    const result = await runProcess(postgresProgram(postgresBin, name), args, {
      env,
      signal,
      timeoutMs,
      stepName: `postgres_${name}`,
      onOutput: options.onOutput,
    });
    if (result.code !== 0) {
      throw new Error(formatFailure(name, result.stderr));
    }
    return result;
  };
  const open = async (): Promise<WarmDatabaseProbeResult | undefined> => {
    let initialized = false;
    try {
      const version = path.join(data, "PG_VERSION");
      const info = await lstat(version);
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        (await readFile(version, "utf8")).trim() !== "17"
      )
        throw new Error(
          "This native instance contains an unsupported PostgreSQL data directory.",
        );
      // Only a started postmaster writes postmaster.opts; initdb does not. A
      // directory without it never served a connection and holds no data, as
      // when an earlier initdb was killed after writing PG_VERSION, so it is
      // made again rather than left to fail every start.
      initialized = await lstat(path.join(data, "postmaster.opts")).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return false;
        },
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (!initialized) {
      // A forced kill (Windows ends the tree on timeout or cancel) leaves
      // initdb no time to clean up, so it builds aside and its directory
      // becomes the data directory only once it succeeded.
      const pending = `${data}.partial`;
      await removeRetrying(pending);
      await privateDirectory(pending);
      await command(
        "initdb",
        [
          "--pgdata",
          pending,
          "--username",
          "simplexai",
          "--pwfile",
          passwordFile,
          "--auth-host",
          "scram-sha-256",
          "--auth-local",
          "scram-sha-256",
          "--encoding",
          "UTF8",
          "--no-locale",
          // Skip fsyncing freshly created base catalog files for faster cold
          // setup; normal kills before start self-heal via .partial and postmaster.opts.
          "--no-sync",
        ],
        // Antivirus scanning of the new files can make it take minutes.
        10 * 60_000,
      );
      await removeRetrying(data);
      await renameRetrying(pending, data, { signal });
    }
    await startNativeProcess({
      ...nativeDatabaseProcessConfiguration({
        instance,
        postgresBin,
        postgresConfigurationExecutable:
          options.postgresConfigurationExecutable,
      }),
      env,
      signal,
      redactions: [password],
      withoutAdministrators,
      restartOnExit: SERVICE_RESTART_POLICY,
      // A release that repins the PostgreSQL archive unpacks it into a new
      // component folder, so the server an earlier release left running
      // differs only in its executable path. The new server opens the same
      // data directory: on macOS and Linux the stop is a fast shutdown; on
      // Windows it terminates the server, which recovers from its WAL on
      // start, as after any Windows stop.
      restartOnConfigurationChange: true,
      ...(options.onPostgresStarted
        ? { onStarted: options.onPostgresStarted }
        : {}),
      ...(options.onBeforePostgresStop
        ? { onBeforeRestart: options.onBeforePostgresStop }
        : {}),
    });
    // Share one monotonic 120s readiness deadline (immune to wall-clock step
    // adjustments) across the warm combined probe and both readiness polling
    // loops so total wait never exceeds the configured budget and no probe or
    // identity recheck ever receives a <= 0 timeout.
    const readyStartedAt = performance.now();
    const deadline = readyStartedAt + POSTGRES_READY_TIMEOUT_MS;
    let nextProgressAt = readyStartedAt + POSTGRES_READY_PROGRESS_MS;
    const elapsedReadyMs = (): number =>
      Math.max(0, Math.round(performance.now() - readyStartedAt));
    const remainingBudgetMs = (): number =>
      Math.floor(deadline - performance.now());
    const readyTimeoutError = (
      substep: string,
      commandName: string,
      failureDetail: string,
      cause?: unknown,
    ): Error =>
      Object.assign(
        new Error(
          `Native PostgreSQL did not become ready within ${Math.round(POSTGRES_READY_TIMEOUT_MS / 1000)}s (${failureDetail}); inspect its instance log.`,
          cause ? { cause } : undefined,
        ),
        {
          code: "COMMAND_TIMEOUT" as const,
          substep,
          commandName,
          elapsedMs: elapsedReadyMs(),
          timeoutMs: POSTGRES_READY_TIMEOUT_MS,
          retryable: true,
        },
      );
    const checkPostgresRunning = async (
      remainingForCheck: number,
      cause?: unknown,
    ): Promise<{ indeterminateCause?: unknown }> => {
      try {
        const inspectTimeoutMs = Math.min(
          15_000,
          Math.max(1, Math.floor(remainingForCheck)),
        );
        const state = await inspectNativeProcess(instance.root, "postgres", {
          timeoutMs: inspectTimeoutMs,
          signal,
        });
        if (!state.running) {
          throw new Error(
            "Native PostgreSQL stopped; inspect its instance log.",
            cause ? { cause } : undefined,
          );
        }
        return {};
      } catch (error) {
        if (signal.aborted) throw error;
        if (
          error &&
          typeof error === "object" &&
          (error as { code?: unknown }).code === "COMMAND_TIMEOUT"
        ) {
          return { indeterminateCause: error };
        }
        throw error;
      }
    };
    if (!initialized) {
      // A freshly initialized cluster cannot hold a pre-Linger schema, so poll
      // readiness and create the database in one psql loop, retrying only on
      // psql's connection/startup exit code (2) or transient startup races
      // (stdin EPIPE when psql exits before reading stdin, or attempt timeout).
      let attempt = 0;
      for (;;) {
        signal.throwIfAborted();
        const remainingBefore = remainingBudgetMs();
        if (remainingBefore <= 0) {
          throw readyTimeoutError(
            "postgres_cold_init_psql",
            "psql",
            "readiness budget exhausted",
          );
        }
        let failureDetail = "";
        let timeoutCause: unknown;
        const aliveBefore = await checkPostgresRunning(remainingBefore);
        if (aliveBefore.indeterminateCause) {
          timeoutCause = aliveBefore.indeterminateCause;
          failureDetail = "postgres identity check timed out";
        } else {
          const remainingForProbe = remainingBudgetMs();
          if (remainingForProbe <= 0) {
            throw readyTimeoutError(
              "postgres_cold_init_psql",
              "psql",
              "readiness budget exhausted",
            );
          }
          const timeoutMs = Math.min(60_000, remainingForProbe);
          let result:
            | { stdout: string; stderr: string; code: number }
            | undefined;
          try {
            result = await runProcess(
              postgresProgram(postgresBin, "psql"),
              [
                "--host",
                "127.0.0.1",
                "--port",
                String(port),
                "--username",
                "simplexai",
                "--dbname",
                "postgres",
                "--tuples-only",
                "--no-align",
                "--set",
                "ON_ERROR_STOP=1",
                "--no-psqlrc",
              ],
              {
                env,
                signal,
                timeoutMs,
                stepName: "postgres_cold_init_psql",
                input: COLD_CREATE_DATABASE_SQL,
              },
            );
          } catch (error) {
            if (signal.aborted) throw error;
            const errorCode = (error as { code?: unknown } | null)?.code;
            if (
              errorCode !== "COMMAND_STDIN_UNAVAILABLE" &&
              errorCode !== "COMMAND_TIMEOUT"
            )
              throw error;
            timeoutCause = error;
            failureDetail =
              errorCode === "COMMAND_TIMEOUT"
                ? "psql timed out"
                : "psql stdin unavailable";
            const remainingAfterError = remainingBudgetMs();
            if (remainingAfterError <= 0) {
              throw readyTimeoutError(
                "postgres_cold_init_psql",
                "psql",
                failureDetail,
                timeoutCause,
              );
            }
            const aliveAfter = await checkPostgresRunning(
              remainingAfterError,
              error,
            );
            if (aliveAfter.indeterminateCause) {
              failureDetail = "postgres identity check timed out";
            }
          }
          if (result) {
            if (result.code === 0) {
              if (remainingBudgetMs() <= 0) {
                throw readyTimeoutError(
                  "postgres_cold_init_psql",
                  "psql",
                  "readiness budget exhausted",
                );
              }
              return "empty";
            }
            if (result.code !== 2)
              throw new Error(formatFailure("psql", result.stderr));
            failureDetail = `psql exit ${result.code}`;
          }
        }
        const now = performance.now();
        if (now >= deadline) {
          throw readyTimeoutError(
            "postgres_cold_init_psql",
            "psql",
            failureDetail || "readiness budget exhausted",
            timeoutCause,
          );
        }
        if (now >= nextProgressAt) {
          options.onOutput(
            `Waiting for native PostgreSQL to become ready (${Math.floor((now - readyStartedAt) / 1000)}s elapsed)...\n`,
          );
          nextProgressAt = now + POSTGRES_READY_PROGRESS_MS;
        }
        const waitMs = Math.min(
          POSTGRES_COLD_POLL_MS[
            Math.min(attempt, POSTGRES_COLD_POLL_MS.length - 1)
          ]!,
          Math.max(0, Math.floor(deadline - now)),
        );
        attempt += 1;
        if (waitMs > 0) await delay(waitMs, undefined, { signal });
      }
    }
    // On an already-initialized cluster (updates and resumes), try one
    // combined psql probe before falling back to the multi-command path,
    // sharing the same 120s monotonic readiness deadline.
    let probed: { stdout: string; stderr: string; code: number } | undefined;
    const warmRemaining = remainingBudgetMs();
    if (warmRemaining > 0) {
      try {
        probed = await runProcess(
          postgresProgram(postgresBin, "psql"),
          [
            "--host",
            "127.0.0.1",
            "--port",
            String(port),
            "--username",
            "simplexai",
            "--dbname",
            "simplexai",
            "--tuples-only",
            "--no-align",
            "--set",
            "ON_ERROR_STOP=1",
            "--no-psqlrc",
          ],
          {
            env,
            signal,
            timeoutMs: Math.min(POSTGRES_WARM_PROBE_TIMEOUT_MS, warmRemaining),
            stepName: "postgres_warm_probe",
            input: WARM_DATABASE_PROBE_SQL,
          },
        );
      } catch (error) {
        if (signal.aborted) throw error;
      }
    }
    if (probed?.code === 0) {
      if (remainingBudgetMs() <= 0) {
        throw readyTimeoutError(
          "postgres_isready",
          "pg_isready",
          "readiness budget exhausted",
        );
      }
      const state = parseWarmDatabaseProbe(probed.stdout);
      if (state) return state;
    }
    const connection = [
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--username",
      "simplexai",
      "--dbname",
      "postgres",
    ];
    for (;;) {
      signal.throwIfAborted();
      const remainingBefore = remainingBudgetMs();
      if (remainingBefore <= 0) {
        throw readyTimeoutError(
          "postgres_isready",
          "pg_isready",
          "readiness budget exhausted",
        );
      }
      const attemptTimeoutMs = Math.min(
        POSTGRES_ISREADY_TIMEOUT_MS,
        remainingBefore,
      );
      let ready: { stdout: string; stderr: string; code: number } | undefined;
      let failureDetail = "";
      let timeoutCause: unknown;
      try {
        ready = await runProcess(
          postgresProgram(postgresBin, "pg_isready"),
          connection,
          {
            env,
            signal,
            timeoutMs: attemptTimeoutMs,
            stepName: "postgres_isready",
          },
        );
      } catch (error) {
        if (signal.aborted) throw error;
        const errorCode = (error as { code?: unknown } | null)?.code;
        if (errorCode !== "COMMAND_TIMEOUT") throw error;
        timeoutCause = error;
        failureDetail = "pg_isready timed out";
      }
      if (ready?.code === 0) {
        if (remainingBudgetMs() <= 0) {
          throw readyTimeoutError(
            "postgres_isready",
            "pg_isready",
            "readiness budget exhausted",
          );
        }
        break;
      }
      if (ready) failureDetail = `pg_isready exit ${ready.code}`;
      const remainingAfterProbe = remainingBudgetMs();
      if (remainingAfterProbe <= 0) {
        throw readyTimeoutError(
          "postgres_isready",
          "pg_isready",
          failureDetail || "readiness budget exhausted",
          timeoutCause,
        );
      }
      const alive = await checkPostgresRunning(
        remainingAfterProbe,
        timeoutCause,
      );
      if (alive.indeterminateCause) {
        timeoutCause ??= alive.indeterminateCause;
        failureDetail = "postgres identity check timed out";
      }
      const now = performance.now();
      if (now >= deadline) {
        throw readyTimeoutError(
          "postgres_isready",
          "pg_isready",
          failureDetail || "readiness budget exhausted",
          timeoutCause,
        );
      }
      if (now >= nextProgressAt) {
        options.onOutput(
          `Waiting for native PostgreSQL to become ready (${Math.floor((now - readyStartedAt) / 1000)}s elapsed)...\n`,
        );
        nextProgressAt = now + POSTGRES_READY_PROGRESS_MS;
      }
      const waitMs = Math.min(200, Math.max(0, Math.floor(deadline - now)));
      if (waitMs > 0) await delay(waitMs, undefined, { signal });
    }
    const present = await command("psql", [
      ...connection,
      "--tuples-only",
      "--no-align",
      "--command",
      "SELECT 1 FROM pg_database WHERE datname='simplexai'",
    ]);
    if (present.stdout.trim() !== "1")
      await command("createdb", [
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--username",
        "simplexai",
        "simplexai",
      ]);
    return undefined;
  };
  const probeState = await open();
  if (probeState === "linger" || probeState === "empty") return {};
  const query = async (sql: string) =>
    (
      await command("psql", [
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--username",
        "simplexai",
        "--dbname",
        "simplexai",
        "--tuples-only",
        "--no-align",
        "--command",
        sql,
      ])
    ).stdout;
  if (probeState !== "legacy" && !(await preLingerSchema(query))) return {};
  await options.onBeforePostgresStop?.();
  await stopNativeProcess(instance.root, "postgres");
  const legacyBackup = await setAsideLegacyData(instance.root, signal);
  await privateDirectory(data);
  await open();
  return { legacyBackup };
}
