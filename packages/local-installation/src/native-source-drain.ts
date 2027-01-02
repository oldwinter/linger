import type { Instance } from "./instance.js";
import { nativeDatabaseProcessConfiguration } from "./native-database.js";
import {
  nativeLiveKitProcessConfiguration,
  readLiveKitSettings,
} from "./native-livekit.js";
import {
  nativeConfigurationChanged,
  stopNativeProcess,
  stopNativeProcesses,
  type NativeConfiguration,
  type NativeService,
} from "./native-process.js";

/**
 * Exact process configuration subset compared by `nativeConfigurationChanged`
 * and `startNativeProcess` (`executable`/`configurationExecutable`, `args`,
 * `cwd`, `settings` — never `env` — plus supervisor identity checks).
 */
export type NativeServiceConfiguration = NativeConfiguration & {
  readonly root: string;
  readonly name: NativeService;
};

export interface NativeDrainState {
  teamhubPreStopped: boolean;
  nodeServicesPreStopped: boolean;
  webPreStopped: boolean;
}

export interface RunningNativeServices {
  readonly teamhub: boolean;
  readonly nodeServices: boolean;
  readonly web: boolean;
  readonly postgres: boolean;
  readonly livekit: boolean;
}

export function createNativeDrainState(): NativeDrainState {
  return {
    teamhubPreStopped: false,
    nodeServicesPreStopped: false,
    webPreStopped: false,
  };
}

export function shouldTrackServiceRollback(
  state: Readonly<NativeDrainState>,
  name: "teamhub" | "node-services" | "web",
): boolean {
  return (
    !(state.teamhubPreStopped && name === "teamhub") &&
    !(state.nodeServicesPreStopped && name === "node-services") &&
    !(state.webPreStopped && name === "web")
  );
}

export interface DrainBackendServicesOptions {
  readonly root: string;
  readonly signal: AbortSignal;
  readonly state: NativeDrainState;
  readonly running: Pick<
    RunningNativeServices,
    "teamhub" | "nodeServices" | "web"
  >;
  readonly webConfiguration: () => NativeServiceConfiguration;
  /**
   * Stops a running `web` service even when its own configuration did not
   * change (used when `web` is the only running application service ahead of
   * a disruptive migration or infrastructure restart).
   */
  readonly forceStopWeb?: boolean;
}

/**
 * Gracefully drains running application services before a disruptive
 * infrastructure restart or schema migration:
 * 1. Stops `node-services` first (concurrently with `web` when `web`'s
 *    configuration/supervisor also changed) so in-flight runs requeue while
 *    old `teamhub` is still online. When only `web` is running and a stop is
 *    needed, stops `web` cleanly.
 * 2. Stops `teamhub` strictly after `node-services` (and any pre-stopped
 *    `web`) exit.
 *
 * Idempotent via `state`; already-drained services are never stopped twice and
 * remain recorded so `shouldTrackServiceRollback` keeps pre-existing services
 * out of rollback cleanup.
 */
export async function drainRunningBackendServices(
  options: DrainBackendServicesOptions,
): Promise<void> {
  const { root, signal, state, running } = options;
  const stopNodeServices =
    running.nodeServices && !state.nodeServicesPreStopped;
  const stopTeamhub = running.teamhub && !state.teamhubPreStopped;
  const webStillRunning = running.web && !state.webPreStopped;
  if (!stopNodeServices && !stopTeamhub && !webStillRunning) return;

  signal.throwIfAborted();
  const stopWeb =
    webStillRunning &&
    (Boolean(options.forceStopWeb) ||
      (await nativeConfigurationChanged(options.webConfiguration())));
  signal.throwIfAborted();

  if (!stopNodeServices && !stopTeamhub && !stopWeb) return;

  if (stopNodeServices && stopWeb) {
    if (process.platform === "win32") {
      await stopNativeProcesses(root, ["node-services", "web"]);
      state.nodeServicesPreStopped = true;
      state.webPreStopped = true;
    } else {
      const stopped = await Promise.allSettled([
        stopNativeProcess(root, "node-services"),
        stopNativeProcess(root, "web"),
      ]);
      if (stopped[0]?.status === "fulfilled") {
        state.nodeServicesPreStopped = true;
      }
      if (stopped[1]?.status === "fulfilled") {
        state.webPreStopped = true;
      }
      const stopFailed = stopped.find((result) => result.status === "rejected");
      if (stopFailed) throw stopFailed.reason;
    }
  } else if (stopNodeServices) {
    await stopNativeProcess(root, "node-services");
    state.nodeServicesPreStopped = true;
  } else if (stopWeb) {
    await stopNativeProcess(root, "web");
    state.webPreStopped = true;
  }

  if (stopTeamhub) {
    signal.throwIfAborted();
    await stopNativeProcess(root, "teamhub");
    state.teamhubPreStopped = true;
  }
}

/**
 * Drains running application services before `prepareNativeDatabase` when an
 * already-running PostgreSQL cluster will restart for a configuration or
 * supervisor change (preventing `SQLSTATE 57P01` connection termination).
 */
export async function drainBeforeDatabasePreparation(options: {
  readonly instance: Instance;
  readonly postgresBin: string;
  readonly postgresConfigurationExecutable?: string;
  readonly signal: AbortSignal;
  readonly state: NativeDrainState;
  readonly running: RunningNativeServices;
  readonly webConfiguration: () => NativeServiceConfiguration;
}): Promise<boolean> {
  const { instance, running, state } = options;
  const hasRunningBackend =
    (running.teamhub && !state.teamhubPreStopped) ||
    (running.nodeServices && !state.nodeServicesPreStopped);
  const webStillRunning = running.web && !state.webPreStopped;
  const webOnlyRunning =
    !running.teamhub && !running.nodeServices && running.web;
  if (
    (!hasRunningBackend && !(webOnlyRunning && webStillRunning)) ||
    !running.postgres
  )
    return false;
  const postgresChanged = await nativeConfigurationChanged(
    nativeDatabaseProcessConfiguration({
      instance,
      postgresBin: options.postgresBin,
      ...(options.postgresConfigurationExecutable
        ? {
            postgresConfigurationExecutable:
              options.postgresConfigurationExecutable,
          }
        : {}),
    }),
  );
  if (!postgresChanged) return false;
  await drainRunningBackendServices({
    root: instance.root,
    signal: options.signal,
    state,
    running,
    webConfiguration: options.webConfiguration,
    forceStopWeb: webOnlyRunning,
  });
  return true;
}

async function willLiveKitDisrupt(options: {
  readonly root: string;
  readonly livekitRunning: boolean;
  readonly voiceDeferred: boolean;
  readonly livekitExecutable?: string;
}): Promise<boolean> {
  if (options.voiceDeferred || !options.livekitRunning) return false;
  const liveKit =
    options.livekitExecutable && (await readLiveKitSettings(options.root));
  if (options.livekitExecutable && liveKit) {
    return nativeConfigurationChanged(
      nativeLiveKitProcessConfiguration({
        root: options.root,
        executable: options.livekitExecutable,
        settings: liveKit,
      }),
    );
  }
  return true;
}

/**
 * Drains any still-running application services before `migrate` and
 * `bindLiveKit` when a checkout switch, TeamHub/node-services/web
 * configuration or supervisor change, or LiveKit restart/stop would otherwise
 * disrupt live traffic.
 *
 * Normal same-version no-op resumes (no config/supervisor drift and no
 * checkout switch) return `false` without stopping healthy running services.
 */
export async function drainBeforeMigrateAndLiveKit(options: {
  readonly root: string;
  readonly signal: AbortSignal;
  readonly state: NativeDrainState;
  readonly running: RunningNativeServices;
  readonly switchingCheckout: boolean;
  readonly voiceDeferred: boolean;
  readonly livekitExecutable?: string;
  readonly teamhubConfiguration: () => NativeServiceConfiguration;
  readonly nodeServicesConfiguration: () => NativeServiceConfiguration;
  readonly webConfiguration: () => NativeServiceConfiguration;
}): Promise<boolean> {
  const { running, state } = options;
  const teamhubStillRunning = running.teamhub && !state.teamhubPreStopped;
  const nodeServicesStillRunning =
    running.nodeServices && !state.nodeServicesPreStopped;
  const webStillRunning = running.web && !state.webPreStopped;
  const hasRunningBackend = teamhubStillRunning || nodeServicesStillRunning;
  const webOnlyRunning =
    !running.teamhub && !running.nodeServices && running.web;
  if (!hasRunningBackend && !(webOnlyRunning && webStillRunning)) return false;

  let shouldDrain = options.switchingCheckout;
  if (!shouldDrain && teamhubStillRunning) {
    shouldDrain = await nativeConfigurationChanged(
      options.teamhubConfiguration(),
    );
  }
  if (!shouldDrain && nodeServicesStillRunning) {
    shouldDrain = await nativeConfigurationChanged(
      options.nodeServicesConfiguration(),
    );
  }
  if (!shouldDrain) {
    shouldDrain = await willLiveKitDisrupt({
      root: options.root,
      livekitRunning: running.livekit,
      voiceDeferred: options.voiceDeferred,
      ...(options.livekitExecutable
        ? { livekitExecutable: options.livekitExecutable }
        : {}),
    });
  }
  if (!shouldDrain && webOnlyRunning && webStillRunning) {
    shouldDrain = await nativeConfigurationChanged(options.webConfiguration());
  }
  if (!shouldDrain) return false;

  await drainRunningBackendServices({
    ...options,
    forceStopWeb: webOnlyRunning,
  });
  return true;
}

/**
 * Returns an idempotent callback suitable for `onBeforeRestart` /
 * `onBeforePostgresStop` hooks so no infrastructure stop can bypass draining.
 */
export function createInfrastructureStopDrain(options: {
  readonly root: string;
  readonly signal: AbortSignal;
  readonly state: NativeDrainState;
  readonly running: Pick<
    RunningNativeServices,
    "teamhub" | "nodeServices" | "web"
  >;
  readonly webConfiguration: () => NativeServiceConfiguration;
}): () => Promise<void> {
  return () =>
    drainRunningBackendServices({
      ...options,
      forceStopWeb:
        !options.running.teamhub &&
        !options.running.nodeServices &&
        options.running.web,
    });
}
