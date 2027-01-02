import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { Instance } from "./instance.js";
import { nativeDatabaseProcessConfiguration } from "./native-database.js";
import {
  nativeLiveKitProcessConfiguration,
  type LiveKitSettings,
} from "./native-livekit.js";
import {
  inspectNativeProcess,
  nativeConfigurationChanged,
  startNativeProcess,
  stopNativeProcess,
  type NativeService,
} from "./native-process.js";
import {
  createNativeDrainState,
  drainBeforeDatabasePreparation,
  drainBeforeMigrateAndLiveKit,
  type NativeServiceConfiguration,
  type RunningNativeServices,
} from "./native-source-drain.js";

const posix = process.platform === "win32" ? test.skip : test;

const rootsToClean: string[] = [];

afterEach(async () => {
  while (rootsToClean.length) {
    const root = rootsToClean.pop()!;
    for (const service of [
      "web",
      "node-services",
      "teamhub",
      "livekit",
      "postgres",
    ] as const) {
      await stopNativeProcess(root, service).catch(() => undefined);
    }
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempInstance(): Promise<{
  root: string;
  instance: Instance;
  postgresBin: string;
  livekitExecutable: string;
}> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "linger-drain-real-"));
  rootsToClean.push(dir);
  const root = path.join(dir, "instance");
  const postgresBin = path.join(dir, "pg-bin");
  const voiceBin = path.join(dir, "voice-bin");
  await mkdir(path.join(root, "native"), { recursive: true });
  await mkdir(postgresBin, { recursive: true });
  await mkdir(voiceBin, { recursive: true });

  const stubScript = [
    "#!/bin/sh",
    `exec "${process.execPath}" -e "process.on('SIGINT',()=>process.exit(0));process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)"`,
    "",
  ].join("\n");

  const postgresExe = path.join(postgresBin, "postgres");
  await writeFile(postgresExe, stubScript, { mode: 0o755 });
  await chmod(postgresExe, 0o755);

  const livekitExecutable = path.join(voiceBin, "livekit-server");
  await writeFile(livekitExecutable, stubScript, { mode: 0o755 });
  await chmod(livekitExecutable, 0o755);

  const instance: Instance = {
    schemaVersion: 1,
    name: "desktop",
    mode: "source-native",
    root,
    project: "linger-desktop",
    origin: "http://127.0.0.1:4100",
    port: 4100,
    releaseDir: dir,
    computerConfig: path.join(root, "computer.yaml"),
    computerExecutable: path.join(root, "linger-computer-daemon"),
    source: {
      repo: dir,
      ports: {
        postgres: 5432,
        teamhub: 4101,
        nodeServices: 4102,
        document: 4103,
        web: 4100,
      },
    },
  };

  return { root, instance, postgresBin, livekitExecutable };
}

function sleeperConfig(
  root: string,
  name: "teamhub" | "node-services" | "web",
  settings: string,
): NativeServiceConfiguration {
  return {
    root,
    name,
    executable: process.execPath,
    args: [
      "-e",
      "process.on('SIGINT',()=>process.exit(0));process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)",
    ],
    cwd: root,
    settings,
  };
}

async function driftSupervisorDigest(
  root: string,
  service: NativeService,
): Promise<void> {
  const recordPath = path.join(root, "native", "processes", `${service}.json`);
  const record = JSON.parse(await readFile(recordPath, "utf8")) as {
    supervisor?: { script: string; executable: string; digest: string };
  };
  expect(record.supervisor).toBeDefined();
  record.supervisor!.digest = "0".repeat(64);
  await writeFile(recordPath, JSON.stringify(record), { mode: 0o600 });
}

async function writeLiveKitEnv(
  root: string,
  settings: LiveKitSettings,
): Promise<void> {
  await writeFile(
    path.join(root, "livekit.env"),
    [
      `LIVEKIT_HTTP_PORT=${settings.httpPort}`,
      `LIVEKIT_RTC_PORT=${settings.rtcPort}`,
      `LIVEKIT_API_KEY=${settings.apiKey}`,
      `LIVEKIT_API_SECRET=${settings.apiSecret}`,
    ].join("\n") + "\n",
    { mode: 0o600 },
  );
}

describe("native-source-drain real native-process integration (#3556)", () => {
  posix(
    "supervisor-only Postgres drift drains node-services and teamhub before Postgres restarts and triggers onBeforeRestart",
    async () => {
      const { root, instance, postgresBin } = await makeTempInstance();
      const pgConfig = nativeDatabaseProcessConfiguration({
        instance,
        postgresBin,
      });
      const teamhubConfig = sleeperConfig(root, "teamhub", '{"v":1}');
      const nodeConfig = sleeperConfig(root, "node-services", '{"v":1}');
      const webConfig = sleeperConfig(root, "web", '{"v":1}');

      const pgFirst = await startNativeProcess({
        ...pgConfig,
        env: { ...process.env, PGPASSWORD: "secret-password" },
        restartOnConfigurationChange: true,
      });
      await startNativeProcess({
        ...teamhubConfig,
        env: { ...process.env, TEAMHUB_LOCAL_IDENTITY_KEY: "identity-secret" },
        restartOnConfigurationChange: true,
      });
      await startNativeProcess({
        ...nodeConfig,
        env: { ...process.env, MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE: "/tmp/omlx" },
        restartOnConfigurationChange: true,
      });

      const running: RunningNativeServices = {
        postgres: true,
        livekit: false,
        teamhub: true,
        nodeServices: true,
        web: false,
      };

      // Unchanged Postgres (even with populated PGPASSWORD env at launch) does not drain.
      const unchangedState = createNativeDrainState();
      expect(
        await drainBeforeDatabasePreparation({
          instance,
          postgresBin,
          signal: new AbortController().signal,
          state: unchangedState,
          running,
          webConfiguration: () => webConfig,
        }),
      ).toBe(false);
      expect((await inspectNativeProcess(root, "teamhub")).running).toBe(true);
      expect((await inspectNativeProcess(root, "node-services")).running).toBe(
        true,
      );

      // Pure supervisor-only drift on Postgres (identical executable/args/cwd/settings).
      await driftSupervisorDigest(root, "postgres");

      const drainState = createNativeDrainState();
      expect(
        await drainBeforeDatabasePreparation({
          instance,
          postgresBin,
          signal: new AbortController().signal,
          state: drainState,
          running,
          webConfiguration: () => webConfig,
        }),
      ).toBe(true);
      expect(drainState).toEqual({
        teamhubPreStopped: true,
        nodeServicesPreStopped: true,
        webPreStopped: false,
      });
      expect((await inspectNativeProcess(root, "node-services")).running).toBe(
        false,
      );
      expect((await inspectNativeProcess(root, "teamhub")).running).toBe(false);
      // Postgres itself is still running until prepareNativeDatabase restarts it.
      expect((await inspectNativeProcess(root, "postgres")).running).toBe(true);

      // Direct startNativeProcess safety net: onBeforeRestart runs strictly before Postgres stops.
      let sawPostgresAliveDuringHook = false;
      const pgSecond = await startNativeProcess({
        ...pgConfig,
        env: { ...process.env, PGPASSWORD: "secret-password" },
        restartOnConfigurationChange: true,
        onBeforeRestart: async () => {
          sawPostgresAliveDuringHook = (
            await inspectNativeProcess(root, "postgres")
          ).running;
        },
      });
      expect(sawPostgresAliveDuringHook).toBe(true);
      expect(pgSecond.pid).not.toBe(pgFirst.pid);
    },
  );

  posix(
    "supervisor-only LiveKit and TeamHub drift drains running services before migrate and bindLiveKit",
    async () => {
      const { root, livekitExecutable } = await makeTempInstance();
      const liveKitSettings: LiveKitSettings = {
        httpPort: 17880,
        rtcPort: 17881,
        apiKey: "API1234567890ab",
        apiSecret: "0123456789abcdef0123456789abcdef",
      };
      await writeLiveKitEnv(root, liveKitSettings);

      const livekitConfig = nativeLiveKitProcessConfiguration({
        root,
        executable: livekitExecutable,
        settings: liveKitSettings,
      });
      const teamhubConfig = sleeperConfig(root, "teamhub", '{"v":1}');
      const nodeConfig = sleeperConfig(root, "node-services", '{"v":1}');
      const webConfig = sleeperConfig(root, "web", '{"v":1}');

      await startNativeProcess({
        ...livekitConfig,
        env: {
          ...process.env,
          LIVEKIT_KEYS: `${liveKitSettings.apiKey}: ${liveKitSettings.apiSecret}`,
        },
        restartOnConfigurationChange: true,
      });
      await startNativeProcess({
        ...teamhubConfig,
        env: { ...process.env, GIN_MODE: "release" },
        restartOnConfigurationChange: true,
      });
      await startNativeProcess({
        ...nodeConfig,
        env: { ...process.env },
        restartOnConfigurationChange: true,
      });

      const running: RunningNativeServices = {
        postgres: true,
        livekit: true,
        teamhub: true,
        nodeServices: true,
        web: false,
      };

      // Supervisor-only LiveKit drift drains node-services and teamhub before LiveKit restarts.
      await driftSupervisorDigest(root, "livekit");
      const livekitDrainState = createNativeDrainState();
      expect(
        await drainBeforeMigrateAndLiveKit({
          root,
          signal: new AbortController().signal,
          state: livekitDrainState,
          running,
          switchingCheckout: false,
          voiceDeferred: false,
          livekitExecutable,
          teamhubConfiguration: () => teamhubConfig,
          nodeServicesConfiguration: () => nodeConfig,
          webConfiguration: () => webConfig,
        }),
      ).toBe(true);
      expect((await inspectNativeProcess(root, "node-services")).running).toBe(
        false,
      );
      expect((await inspectNativeProcess(root, "teamhub")).running).toBe(false);
      expect((await inspectNativeProcess(root, "livekit")).running).toBe(true);

      // Restart LiveKit and backends with current supervisor, then test supervisor-only TeamHub drift.
      await startNativeProcess({
        ...livekitConfig,
        env: { ...process.env },
        restartOnConfigurationChange: true,
      });
      await startNativeProcess({
        ...teamhubConfig,
        env: { ...process.env, GIN_MODE: "release" },
        restartOnConfigurationChange: true,
      });
      await startNativeProcess({
        ...nodeConfig,
        env: { ...process.env },
        restartOnConfigurationChange: true,
      });

      await driftSupervisorDigest(root, "teamhub");
      const teamhubDrainState = createNativeDrainState();
      expect(
        await drainBeforeMigrateAndLiveKit({
          root,
          signal: new AbortController().signal,
          state: teamhubDrainState,
          running,
          switchingCheckout: false,
          voiceDeferred: false,
          livekitExecutable,
          teamhubConfiguration: () => teamhubConfig,
          nodeServicesConfiguration: () => nodeConfig,
          webConfiguration: () => webConfig,
        }),
      ).toBe(true);
      expect((await inspectNativeProcess(root, "node-services")).running).toBe(
        false,
      );
      expect((await inspectNativeProcess(root, "teamhub")).running).toBe(false);
    },
  );

  posix(
    "unchanged teamhub started with populated launch env hashes identically and is never drained on no-op resume",
    async () => {
      const { root, livekitExecutable } = await makeTempInstance();
      const liveKitSettings: LiveKitSettings = {
        httpPort: 17882,
        rtcPort: 17883,
        apiKey: "APIabcdef123456",
        apiSecret: "abcdef0123456789abcdef0123456789",
      };
      await writeLiveKitEnv(root, liveKitSettings);

      const livekitConfig = nativeLiveKitProcessConfiguration({
        root,
        executable: livekitExecutable,
        settings: liveKitSettings,
      });
      const teamhubConfig = sleeperConfig(
        root,
        "teamhub",
        JSON.stringify({ identity: "digest-1", voice: "/voice" }),
      );
      const nodeConfig = sleeperConfig(
        root,
        "node-services",
        JSON.stringify({ voice: "/voice" }),
      );
      const webConfig = sleeperConfig(
        root,
        "web",
        JSON.stringify({ base: "web-1" }),
      );

      await startNativeProcess({
        ...livekitConfig,
        env: {
          ...process.env,
          LIVEKIT_KEYS: `${liveKitSettings.apiKey}: ${liveKitSettings.apiSecret}`,
        },
        restartOnConfigurationChange: true,
      });
      const teamhubStarted = await startNativeProcess({
        ...teamhubConfig,
        env: {
          ...process.env,
          GIN_MODE: "release",
          TEAMHUB_LOCAL_IDENTITY_KEY: "super-secret-identity-key",
          TEAMHUB_WRITE_FENCE_FILE: path.join(root, "upgrade.fence"),
          TEAMHUB_VOICE_TOOLS_BIN: "/voice",
        },
        restartOnConfigurationChange: true,
      });
      const nodeStarted = await startNativeProcess({
        ...nodeConfig,
        env: {
          ...process.env,
          MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE: path.join(root, "omlx.json"),
        },
        restartOnConfigurationChange: true,
      });
      const webStarted = await startNativeProcess({
        ...webConfig,
        env: {
          ...process.env,
          LINGER_WEB_CONTROL_TOKEN: "web-control-token",
        },
        restartOnConfigurationChange: true,
      });

      // Checking configuration without passing `env` matches the persisted lease hash identically.
      expect(await nativeConfigurationChanged(teamhubConfig)).toBe(false);
      expect(await nativeConfigurationChanged(nodeConfig)).toBe(false);
      expect(await nativeConfigurationChanged(webConfig)).toBe(false);

      const noopState = createNativeDrainState();
      expect(
        await drainBeforeMigrateAndLiveKit({
          root,
          signal: new AbortController().signal,
          state: noopState,
          running: {
            postgres: true,
            livekit: true,
            teamhub: true,
            nodeServices: true,
            web: true,
          },
          switchingCheckout: false,
          voiceDeferred: false,
          livekitExecutable,
          teamhubConfiguration: () => teamhubConfig,
          nodeServicesConfiguration: () => nodeConfig,
          webConfiguration: () => webConfig,
        }),
      ).toBe(false);

      expect(await inspectNativeProcess(root, "teamhub")).toMatchObject({
        running: true,
        pid: teamhubStarted.pid,
      });
      expect(await inspectNativeProcess(root, "node-services")).toMatchObject({
        running: true,
        pid: nodeStarted.pid,
      });
      expect(await inspectNativeProcess(root, "web")).toMatchObject({
        running: true,
        pid: webStarted.pid,
      });
    },
  );
});
