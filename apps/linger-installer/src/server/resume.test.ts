import { spawn } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterEach, expect, test, vi } from "vitest";
import type { Instance } from "@linger/local-installation/instance";
import type { installNativeSource } from "@linger/local-installation/native-source";
import { launchInstaller, retireDesktopManager } from "./launch.js";
import {
  resumeSourceInstance,
  type ResumeEngine,
  type ResumeTimings,
} from "./resume.js";

const clean: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of clean.splice(0).reverse()) await fn();
});

// Resume compares the resolved checkout, so the fixtures use resolved paths
// (a drive-letter path on Windows).
const home = path.resolve("/home");
const source = path.resolve("/source");
const oldSource = path.resolve("/old-source");

const instance = {
  name: "desktop",
  mode: "source-native",
  origin: "http://localhost:3000",
  root: path.join(home, "instances", "desktop"),
  source: { repo: source },
} as Instance;
const options = {
  home,
  sourceRepo: source,
  instanceName: "desktop",
  externalComputer: true,
  signal: new AbortController().signal,
  log: () => {},
};

const native = (run: ResumeEngine["run"], ready: boolean) => ({
  "source-native": { run, probe: async () => [{ ready }] },
});

test("explains a blocked resume without exposing the installation error or treating every failure as disk full", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "resume-space-"));
  clean.push(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, "native", "processes");
  await mkdir(dir, { recursive: true });
  const marker = path.join(dir, "postgres.disk-full");
  await writeFile(marker, "");
  const failure = {
    code: 1 as const,
    state: "failed" as const,
    message: "unable to open database file",
    details: { code: "NATIVE_SOURCE_INSTALLATION_FAILED" },
  };
  const resume = () =>
    resumeSourceInstance(options, {
      load: async () => ({ ...instance, root }),
      engines: native(async () => failure, false),
    });
  const result = await resume();
  expect(result.details).toEqual({
    code: "LOCAL_DISK_FULL",
    causeCode: "ENOSPC",
  });
  expect(result.message).toContain("Free up some disk space");
  expect(result.message).not.toContain(root);
  await rm(marker);
  expect(await resume()).toEqual(failure);
});

test("starts the saved instance again without new input", async () => {
  const run = vi.fn<typeof installNativeSource>(async () => ({
    code: 0,
    state: "ready",
    message: "ok",
  }));
  const outcome = await resumeSourceInstance(options, {
    load: async () => instance,
    engines: native(run, false),
  });
  expect(outcome).toMatchObject({
    code: 0,
    details: { origin: "http://localhost:3000" },
  });
  expect(run).toHaveBeenCalledWith(
    expect.objectContaining({
      name: "desktop",
      home,
      repo: source,
      externalComputer: true,
      resume: true,
      degradeLocalModels: true,
    }),
  );
  expect(run.mock.calls[0]![0]).not.toHaveProperty("password");
  expect(run.mock.calls[0]![0]).not.toHaveProperty(
    "reuseInstalledIfCompatible",
  );
});

test("an app update onto a new checkout starts in full but keeps local models optional", async () => {
  const run = vi.fn<typeof installNativeSource>(async () => ({
    code: 0,
    state: "ready",
    message: "ok",
  }));
  await resumeSourceInstance(
    { ...options, sourceRepo: "/source-next" },
    {
      load: async () => instance,
      engines: native(run, true),
    },
  );
  const started = run.mock.calls[0]![0];
  expect(started).toMatchObject({
    repo: "/source-next",
    reuseInstalledIfCompatible: true,
    degradeLocalModels: true,
  });
  expect(started).not.toHaveProperty("resume");
});

test("forwards runtime descriptors reported during resume", async () => {
  const onRuntimeDescriptors = vi.fn();
  const descriptor = {
    runtime: "pi" as const,
    executable: "/mock/pi",
    argvPrefix: [],
    installed: true,
    authenticated: true,
    authMode: "api_key",
    loginCommand: null,
  };
  const run = vi.fn<typeof installNativeSource>(async (opts) => {
    opts.onRuntimeDescriptors?.([descriptor]);
    return { code: 0, state: "ready", message: "ok" };
  });
  const outcome = await resumeSourceInstance(
    { ...options, onRuntimeDescriptors },
    {
      load: async () => instance,
      engines: native(run, false),
    },
  );
  expect(outcome.code).toBe(0);
  expect(onRuntimeDescriptors).toHaveBeenCalledWith([descriptor]);
});

test("leaves running services alone", async () => {
  const run = vi.fn();
  expect(
    await resumeSourceInstance(options, {
      load: async () => instance,
      engines: native(run, true),
      pending: async () => false,
      restoreByok: async () => undefined,
    }),
  ).toMatchObject({ code: 0, details: { origin: instance.origin } });
  expect(run).not.toHaveBeenCalled();
});

test("reconciles a saved BYOK source while leaving local model startup restore to the Go daemon", async () => {
  const run = vi.fn();
  const restoreByok = vi.fn(async () => undefined);
  const outcome = await resumeSourceInstance(options, {
    load: async () => instance,
    engines: native(run, true),
    pending: async () => false,
    restoreByok,
  });
  expect(outcome).toMatchObject({
    code: 0,
    state: "ready",
    message: "Services are already running.",
  });
  expect(outcome.details).not.toHaveProperty("localModelsRestored");
  expect(outcome.details).not.toHaveProperty("restoredLocalModels");
  expect(restoreByok).toHaveBeenCalledWith(
    home,
    expect.objectContaining({ signal: options.signal }),
  );
  expect(run).not.toHaveBeenCalled();
});

test("reports a BYOK gateway that did not come back on a ready resume", async () => {
  const byokGateway = {
    code: "BYOK_UNREACHABLE",
    message: "Endpoint did not answer.",
  };
  expect(
    await resumeSourceInstance(options, {
      load: async () => instance,
      engines: native(vi.fn(), true),
      pending: async () => false,
      restoreByok: async () => byokGateway,
    }),
  ).toMatchObject({ code: 0, state: "ready", details: { byokGateway } });
});

test("leaves BYOK recovery to a full start when services are not running", async () => {
  const restoreByok = vi.fn(async () => undefined);
  await resumeSourceInstance(options, {
    load: async () => instance,
    engines: native(
      vi.fn<ResumeEngine["run"]>(async () => ({
        code: 0,
        state: "ready",
        message: "ok",
      })),
      false,
    ),
    restoreByok,
  });
  expect(restoreByok).not.toHaveBeenCalled();
});

test("restarts running services for a changed user.env", async () => {
  const run = vi.fn<ResumeEngine["run"]>(async () => ({
    code: 0,
    state: "ready",
    message: "ok",
  }));
  await resumeSourceInstance(options, {
    load: async () => instance,
    engines: native(run, true),
    pending: async () => true,
  });
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ repo: source }));
});

test("moves running services to a new source tree", async () => {
  const run = vi.fn<ResumeEngine["run"]>(async () => ({
    code: 0,
    state: "ready",
    message: "ok",
  }));
  await resumeSourceInstance(options, {
    load: async () =>
      ({ ...instance, source: { repo: oldSource } }) as Instance,
    engines: native(run, true),
  });
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ repo: source }));
});

test("prepares the runtime in full when resuming onto another checkout", async () => {
  const onRuntimeDescriptors = vi.fn();
  const run = vi.fn<ResumeEngine["run"]>(async () => ({
    code: 0,
    state: "ready",
    message: "ok",
  }));
  await resumeSourceInstance(
    { ...options, onRuntimeDescriptors },
    {
      load: async () =>
        ({ ...instance, source: { repo: oldSource } }) as Instance,
      engines: native(run, false),
    },
  );
  expect(run.mock.calls[0]![0]).not.toHaveProperty("resume");
  expect(run.mock.calls[0]![0]).toMatchObject({
    repo: source,
    onRuntimeDescriptors,
  });
});

test("preserves structured local-model upgrade failure details when moving to a new source tree", async () => {
  const failed = {
    code: 4,
    state: "action_required" as const,
    message:
      "Local model installation or verification did not finish: The saved local model plan no longer fits this computer's current memory or model catalog. Existing resources were preserved.",
    details: {
      code: "LOCAL_MODELS_RECOVERY_REQUIRED",
      causeCode: "STACK_REPLAN_FAILED",
      reasons: ["deployment-unavailable"],
    },
  };
  const run = vi.fn<ResumeEngine["run"]>(async () => failed);
  expect(
    await resumeSourceInstance(options, {
      load: async () =>
        ({ ...instance, source: { repo: oldSource } }) as Instance,
      engines: native(run, true),
    }),
  ).toEqual(failed);
});

test("reports the source the services serve from", async () => {
  expect(
    await resumeSourceInstance(options, {
      load: async () => instance,
      engines: native(vi.fn(), true),
      pending: async () => false,
      restoreByok: async () => undefined,
    }),
  ).toMatchObject({ code: 0, details: { source } });
  // The instance names a new checkout only once its services became ready
  // on it, so a run that never restarted them reports the old one.
  const run = vi.fn<ResumeEngine["run"]>(async () => ({
    code: 0,
    state: "ready",
    message: "ok",
  }));
  const old = { ...instance, source: { repo: oldSource } } as Instance;
  expect(
    await resumeSourceInstance(options, {
      load: async () => old,
      engines: native(run, true),
    }),
  ).toMatchObject({ code: 0, details: { source: oldSource } });
});

test("reports the origin the services moved to", async () => {
  const moved = { ...instance, origin: "http://localhost:3001" } as Instance;
  const load = vi
    .fn<() => Promise<Instance>>()
    .mockResolvedValueOnce(instance)
    .mockResolvedValue(moved);
  const run = vi.fn<ResumeEngine["run"]>(async () => ({
    code: 0,
    state: "ready",
    message: "ok",
    details: { origin: moved.origin },
  }));
  expect(
    await resumeSourceInstance(options, {
      load,
      engines: native(run, false),
    }),
  ).toMatchObject({ code: 0, details: { origin: "http://localhost:3001" } });
});

test("needs an installed source instance", async () => {
  expect(
    await resumeSourceInstance(options, {
      load: async () => ({ ...instance, source: undefined }),
    }),
  ).toMatchObject({ code: 4 });
  expect(
    await resumeSourceInstance(options, { load: async () => undefined }),
  ).toMatchObject({ code: 4 });
});

test("reports warm and cold resume timings via onTimings and log summary", async () => {
  const warmLogs: string[] = [];
  let warmTimings: ResumeTimings | undefined;
  await resumeSourceInstance(
    {
      ...options,
      log: (message) => warmLogs.push(message),
      onTimings: (timings) => {
        warmTimings = timings;
      },
    },
    {
      load: async () => instance,
      engines: native(vi.fn(), true),
      pending: async () => false,
      restoreByok: async () => undefined,
    },
  );
  expect(warmTimings).toBeDefined();
  expect(warmTimings?.path).toBe("warm");
  expect(warmTimings?.probeMs).toBeGreaterThanOrEqual(0);
  expect(warmTimings?.restoreByokGatewayMs).toBeGreaterThanOrEqual(0);
  expect(warmTimings?.coldStartMs).toBeUndefined();
  expect(warmTimings?.totalMs).toBeGreaterThanOrEqual(0);
  expect(warmLogs.join("")).toMatch(
    /Resume timings \(warm, ms\): probe \d+, restoreByokGateway \d+, total \d+\./,
  );

  const coldLogs: string[] = [];
  let coldTimings: ResumeTimings | undefined;
  await resumeSourceInstance(
    {
      ...options,
      sourceRepo: "/source-next",
      log: (message) => coldLogs.push(message),
      onTimings: (timings) => {
        coldTimings = timings;
      },
    },
    {
      load: async () => instance,
      engines: native(
        vi.fn<ResumeEngine["run"]>(async () => ({
          code: 0,
          state: "ready",
          message: "ok",
        })),
        true,
      ),
    },
  );
  expect(coldTimings).toBeDefined();
  expect(coldTimings?.path).toBe("cold");
  expect(coldTimings?.probeMs).toBe(0);
  expect(coldTimings?.coldStartMs).toBeGreaterThanOrEqual(0);
  expect(coldTimings?.restoreByokGatewayMs).toBeUndefined();
  expect(coldTimings?.totalMs).toBeGreaterThanOrEqual(0);
  expect(coldLogs.join("")).toMatch(
    /Resume timings \(cold, ms\): probe 0, coldStart \d+, total \d+\./,
  );

  // Timings still flush on failure.
  const failedLogs: string[] = [];
  let failedTimings: ResumeTimings | undefined;
  await expect(
    resumeSourceInstance(
      {
        ...options,
        log: (message) => failedLogs.push(message),
        onTimings: (timings) => {
          failedTimings = timings;
        },
      },
      {
        load: async () => instance,
        engines: native(
          vi.fn<ResumeEngine["run"]>(async () => {
            throw new Error("cold start aborted");
          }),
          false,
        ),
      },
    ),
  ).rejects.toThrow("cold start aborted");
  expect(failedTimings?.path).toBe("cold");
  expect(failedTimings?.coldStartMs).toBeGreaterThanOrEqual(0);
  expect(failedLogs.join("")).toMatch(/Resume timings \(cold, ms\):/);
});

test("restarts services on the same checkout when a running supervisor is stale", async () => {
  const run = vi.fn<ResumeEngine["run"]>(async () => ({
    code: 0,
    state: "ready",
    message: "ok",
  }));
  let timings: ResumeTimings | undefined;
  const outcome = await resumeSourceInstance(
    {
      ...options,
      onTimings: (value) => {
        timings = value;
      },
    },
    {
      load: async () => instance,
      engines: native(run, true),
      pending: async () => false,
      supervisorsStale: async () => true,
      retireManager: async () => false,
    },
  );
  expect(outcome.code).toBe(0);
  expect(timings?.path).toBe("cold");
  expect(run).toHaveBeenCalledWith(
    expect.objectContaining({ repo: source, resume: true }),
  );
});

test("desktop resume retires an idle desktop installer manager and leaves busy or non-desktop managers alone", async () => {
  const desktopHome = await mkdtemp(
    path.join(tmpdir(), "installer-resume-retire-"),
  );
  clean.push(() => rm(desktopHome, { recursive: true, force: true }));
  const manager = await launchInstaller({
    home: desktopHome,
    sourceRepo: "/source/old",
    externalComputer: true,
    instanceName: "desktop",
    noOpen: true,
  });
  clean.push(manager.close);
  // Strip script metadata to also cover retiring a legacy release's session.json.
  const sessionFile = path.join(desktopHome, "installer", "session.json");
  const legacySession = JSON.parse(
    await readFile(sessionFile, "utf8"),
  ) as Record<string, unknown>;
  delete legacySession.script;
  delete legacySession.scriptDigest;
  await writeFile(sessionFile, JSON.stringify(legacySession), { mode: 0o600 });

  const localInstance = {
    ...instance,
    root: path.join(desktopHome, "instances", "desktop"),
  } as Instance;
  const outcome = await resumeSourceInstance(
    { ...options, home: desktopHome },
    {
      load: async () => localInstance,
      engines: native(vi.fn(), true),
      pending: async () => false,
      supervisorsStale: async () => false,
      restoreByok: async () => undefined,
    },
  );
  expect(outcome.code).toBe(0);
  await manager.closed;
  await expect(access(sessionFile)).rejects.toThrow();

  // A standalone CLI manager is never retired by desktop resume.
  const cliHome = await mkdtemp(path.join(tmpdir(), "installer-resume-cli-"));
  clean.push(() => rm(cliHome, { recursive: true, force: true }));
  const cliManager = await launchInstaller({
    home: cliHome,
    sourceRepo: "/source/cli",
    externalComputer: false,
    instanceName: "desktop",
    noOpen: true,
  });
  clean.push(cliManager.close);
  expect(
    await retireDesktopManager({ home: cliHome, instanceName: "desktop" }),
  ).toBe(false);
  await expect(
    access(path.join(cliHome, "installer", "session.json")),
  ).resolves.toBeUndefined();

  // A desktop manager running an active job is never interrupted.
  const busyHome = await mkdtemp(path.join(tmpdir(), "installer-resume-busy-"));
  clean.push(() => rm(busyHome, { recursive: true, force: true }));
  let releaseJob!: () => void;
  const busyManager = await launchInstaller({
    home: busyHome,
    sourceRepo: "/source/busy",
    externalComputer: true,
    instanceName: "desktop",
    noOpen: true,
    dependencies: {
      run: async (_input: unknown, signal: AbortSignal) => {
        await new Promise<void>((resolve) => {
          releaseJob = resolve;
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { state: "ready", code: 0, message: "ok" };
      },
    },
  });
  clean.push(async () => {
    releaseJob?.();
    await busyManager.close();
  });
  const sessionResponse = await fetch(`${busyManager.origin}/api/session`, {
    method: "POST",
    headers: {
      Origin: busyManager.origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ token: busyManager.bootstrapToken }),
  });
  const cookie = sessionResponse.headers.get("set-cookie")!.split(";")[0]!;
  await fetch(`${busyManager.origin}/api/jobs`, {
    method: "POST",
    headers: {
      Origin: busyManager.origin,
      "Content-Type": "application/json",
      Cookie: cookie,
    },
    body: JSON.stringify({ instance: "desktop" }),
  });
  expect(
    await retireDesktopManager({ home: busyHome, instanceName: "desktop" }),
  ).toBe(false);
  await expect(
    access(path.join(busyHome, "installer", "session.json")),
  ).resolves.toBeUndefined();
});

test("retires a detached bundled installer.js process even after its app folder is deleted", async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "installer-detached-retire-")),
  );
  const home = path.join(root, "home");
  const folderA = path.join(root, "app-A");
  const sourceDir = path.join(root, "source");
  await mkdir(folderA, { recursive: true });
  await mkdir(sourceDir, { recursive: true });
  const installerScript = path.join(folderA, "installer.js");
  await build({
    entryPoints: [fileURLToPath(new URL("../main.ts", import.meta.url))],
    outfile: installerScript,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node26",
    external: ["node:*"],
  });
  const child = spawn(
    process.execPath,
    [
      installerScript,
      "--home",
      home,
      "--source-repo",
      sourceDir,
      "--external-computer",
      "--instance",
      "desktop",
      "--no-open",
    ],
    {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  clean.push(async () => {
    try {
      if (child.pid) process.kill(child.pid, "SIGKILL");
    } catch {
      // Already exited.
    }
    await rm(root, { recursive: true, force: true });
  });
  const exited = new Promise<number | null>((resolve) =>
    child.once("exit", resolve),
  );
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  await new Promise<void>((resolve, reject) => {
    let stdout = "";
    const timer = setTimeout(
      () => reject(new Error(`Timed out starting installer.js: ${stderr}`)),
      15_000,
    );
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (/Installer is running at http:\/\/127\.0\.0\.1:\d+/.test(stdout)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`installer.js exited early (${code}): ${stderr}`));
    });
  });

  // Delete the extracted app folder while installer.js is still running.
  await rm(folderA, { recursive: true, force: true });

  expect(await retireDesktopManager({ home, instanceName: "desktop" })).toBe(
    true,
  );
  expect(await exited).toBe(0);
  await expect(
    access(path.join(home, "installer", "session.json")),
  ).rejects.toThrow();
}, 30_000);

test("warm resume forwards resolved daemonExecutable to restoreByok", async () => {
  const restoreByok = vi.fn(async () => undefined);
  const daemonExecutable = "/home/instances/local/computer/daemon";
  expect(
    await resumeSourceInstance(options, {
      load: async () => instance,
      engines: native(vi.fn(), true),
      pending: async () => false,
      restoreByok,
      resolveDaemonExecutable: () => daemonExecutable,
    }),
  ).toMatchObject({ code: 0, state: "ready" });
  expect(restoreByok).toHaveBeenCalledWith(
    home,
    expect.objectContaining({ signal: options.signal }),
    { daemonExecutable },
  );
});

test("logs repeated byte-progress stage ticks at most once per step on warm and cold resumes", async () => {
  const warmLogs: string[] = [];
  await resumeSourceInstance(
    { ...options, log: (message) => warmLogs.push(message) },
    {
      load: async () => instance,
      engines: native(vi.fn(), true),
      pending: async () => false,
      restoreByok: async (_home, opts) => {
        for (let i = 1; i <= 5; i += 1)
          opts.onEvent({
            kind: "stage",
            stage: "runtime",
            state: "running",
            message: `Downloading gateway (${i} MB)…`,
            progress: {
              completed: i * 1_000_000,
              unit: "bytes",
              subject: "gateway",
            },
          });
        opts.onEvent({
          kind: "stage",
          stage: "runtime",
          state: "running",
          message: "Starting gateway…",
        });
        return undefined;
      },
    },
  );
  expect(warmLogs.slice(0, -1)).toEqual([
    "Downloading gateway (1 MB)…",
    "Starting gateway…",
  ]);

  const coldLogs: string[] = [];
  await resumeSourceInstance(
    { ...options, log: (message) => coldLogs.push(message) },
    {
      load: async () => instance,
      engines: native(
        vi.fn<ResumeEngine["run"]>(async (opts) => {
          for (let i = 1; i <= 100; i += 1) {
            opts.onEvent({
              kind: "stage",
              stage: "release",
              state: "running",
              message: "Downloading private Node.js",
              progress: {
                completed: i * 100,
                total: 10_000,
                unit: "bytes",
                subject: "dependency",
              },
            });
            opts.onEvent({
              kind: "stage",
              stage: "runtime",
              state: "running",
              message: "Downloading the local model files…",
              progress: {
                completed: i * 1000,
                total: 100_000,
                unit: "bytes",
                subject: "model",
              },
            });
          }
          opts.onEvent({
            kind: "log",
            stage: "runtime",
            message: "model download failed: checksum mismatch\n",
          });
          return {
            code: 1,
            state: "failed",
            message: "Could not start local models.",
          };
        }),
        false,
      ),
    },
  );
  expect(coldLogs.slice(0, -1)).toEqual([
    "Downloading private Node.js",
    "Downloading the local model files…",
    "model download failed: checksum mismatch\n",
  ]);
});

test("cold resume forwards daemonStateDirectory to the native engine", async () => {
  const run = vi.fn(async () => ({
    code: 0,
    state: "ready" as const,
    message: "ok",
  }));
  const stateDir = "/tmp/linger-daemon/state";
  const outcome = await resumeSourceInstance(
    {
      home: "/tmp/linger-home",
      sourceRepo: "/tmp/linger-repo",
      instanceName: "desktop",
      daemonStateDirectory: stateDir,
      signal: AbortSignal.timeout(5_000),
      log: () => undefined,
    },
    {
      load: async () =>
        ({
          name: "desktop",
          mode: "source-native",
          root: "/tmp/linger-home/instances/desktop",
          origin: "http://127.0.0.1:4173",
          source: { repo: "/tmp/linger-repo" },
        }) as never,
      pending: async () => false,
      supervisorsStale: async () => false,
      retireManager: async () => false,
      engines: {
        "source-native": {
          run,
          probe: async () => [{ ready: false }],
        },
      },
    },
  );
  expect(outcome.code).toBe(0);
  expect(run).toHaveBeenCalledWith(
    expect.objectContaining({
      daemonStateDirectory: stateDir,
    }),
  );
});

test("cold resume preserves structured timeout substep metadata in failed outcome details (#1993)", async () => {
  const run = vi.fn(async () => ({
    code: 1,
    state: "failed",
    message:
      "Command timed out during postgres_isready after 15004ms (limit 15000ms)\nData is retained. Retry the installation.",
    details: {
      code: "NATIVE_SOURCE_INSTALLATION_FAILED",
      causeCode: "COMMAND_TIMEOUT",
      stage: "services",
      substep: "postgres_isready",
      elapsedMs: 15_004,
      timeoutMs: 15_000,
      retryable: true,
    },
  }));
  const outcome = await resumeSourceInstance(
    {
      home: "/tmp/linger-home",
      sourceRepo: "/tmp/linger-repo",
      instanceName: "desktop",
      signal: AbortSignal.timeout(5_000),
      log: () => undefined,
    },
    {
      load: async () =>
        ({
          name: "desktop",
          mode: "source-native",
          root: "/tmp/linger-home/instances/desktop",
          origin: "http://127.0.0.1:4173",
          source: { repo: "/tmp/linger-repo" },
        }) as never,
      pending: async () => false,
      supervisorsStale: async () => false,
      retireManager: async () => false,
      engines: {
        "source-native": {
          run,
          probe: async () => [{ ready: false }],
        },
      },
    },
  );
  expect(outcome.code).toBe(1);
  expect(outcome.state).toBe("failed");
  expect(outcome.details).toMatchObject({
    causeCode: "COMMAND_TIMEOUT",
    stage: "services",
    substep: "postgres_isready",
    elapsedMs: 15_004,
    timeoutMs: 15_000,
    retryable: true,
  });
});
