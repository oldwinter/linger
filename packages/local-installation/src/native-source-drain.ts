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
  type NativeService,
} from "./native-process.js";

export interface NativeServiceConfiguration {
  readonly root: string;
  readonly name: NativeService;
  readonly executable: string;
  readonly args: string[];
  readonly cwd: string;
  readonly configurationExecutable?: string;
  readonly settings?: string;
}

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
}

/**
 * Gracefully drains running backend application services before a disruptive
 * infrastructure restart or schema migration:
 * 1. Stops `node-services` first (concurrently with `web` when `web`'s
 *    configuration also changed) so in-flight runs requeue while old `teamhub`
 *    is still online.
 * 2. Stops `teamhub` strictly after `node-services` exits.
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
  if (!stopNodeServices && !stopTeamhub) return;

  signal.throwIfAborted();
  const stopWeb =
    stopNodeServices &&
    running.web &&
    !state.webPreStopped &&
    (await nativeConfigurationChanged(options.webConfiguration()));
  signal.throwIfAborted();

  if (stopNodeServices) {
    if (stopWeb) {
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
        const stopFailed = stopped.find(
          (result) => result.status === "rejected",
        );
        if (stopFailed) throw stopFailed.reason;
      }
    } else {
      await stopNativeProcess(root, "node-services");
      state.nodeServicesPreStopped = true;
    }
  }

  if (stopTeamhub) {
    signal.throwIfAborted();
    await stopNativeProcess(root, "teamhub");
    state.teamhubPreStopped = true;
  }
}

/**
 * Drains running backend services before `prepareNativeDatabase` when an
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
  if (!hasRunningBackend || !running.postgres) return false;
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
 * Drains any still-running backend services before `migrate` and `bindLiveKit`
 * when a checkout switch, TeamHub/node-services configuration change, or
 * LiveKit restart/stop would otherwise disrupt live traffic.
 *
 * Normal same-version no-op resumes (no config changes and no checkout switch)
 * return `false` without stopping healthy running services.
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
  if (!teamhubStillRunning && !nodeServicesStillRunning) return false;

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
  if (!shouldDrain) return false;

  await drainRunningBackendServices(options);
  return true;
}
