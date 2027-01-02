import { afterEach, describe, expect, test, vi } from "vitest";
import type { Instance } from "./instance.js";
import { readLiveKitSettings } from "./native-livekit.js";
import {
  nativeConfigurationChanged,
  stopNativeProcess,
  stopNativeProcesses,
} from "./native-process.js";
import {
  createInfrastructureStopDrain,
  createNativeDrainState,
  drainBeforeDatabasePreparation,
  drainBeforeMigrateAndLiveKit,
  drainRunningBackendServices,
  shouldTrackServiceRollback,
  type NativeServiceConfiguration,
  type RunningNativeServices,
} from "./native-source-drain.js";

vi.mock("./native-livekit.js", async (original) => {
  const actual = await original<typeof import("./native-livekit.js")>();
  return {
    ...actual,
    readLiveKitSettings: vi.fn(),
  };
});

vi.mock("./native-process.js", () => ({
  nativeConfigurationChanged: vi.fn(async () => false),
  stopNativeProcess: vi.fn(async () => {}),
  stopNativeProcesses: vi.fn(async () => {}),
}));

afterEach(() => {
  vi.resetAllMocks();
});

const stubConfig = (
  name: NativeServiceConfiguration["name"],
): NativeServiceConfiguration => ({
  root: "/tmp/instance",
  name,
  executable: `/bin/${name}`,
  args: [],
  cwd: "/tmp/repo",
});

const stubInstance: Instance = {
  schemaVersion: 1,
  name: "desktop",
  mode: "source-native",
  root: "/tmp/instance",
  project: "linger-desktop",
  origin: "http://127.0.0.1:4100",
  port: 4100,
  releaseDir: "/tmp/repo",
  computerConfig: "/tmp/instance/computer.yaml",
  computerExecutable: "/tmp/instance/linger-computer-daemon",
  source: {
    repo: "/tmp/repo",
    ports: {
      postgres: 5432,
      teamhub: 4101,
      nodeServices: 4102,
      document: 4103,
      web: 4100,
    },
  },
};

const allRunning: RunningNativeServices = {
  teamhub: true,
  nodeServices: true,
  web: true,
  postgres: true,
  livekit: true,
};

describe("native-source-drain", () => {
  test("drains node-services strictly before teamhub and is idempotent across repeated calls", async () => {
    const state = createNativeDrainState();
    const events: string[] = [];
    vi.mocked(stopNativeProcess).mockImplementation(async (_root, name) => {
      events.push(`start:${name}`);
      await Promise.resolve();
      events.push(`end:${name}`);
    });

    await drainRunningBackendServices({
      root: stubInstance.root,
      signal: new AbortController().signal,
      state,
      running: allRunning,
      webConfiguration: () => stubConfig("web"),
    });

    expect(events).toEqual([
      "start:node-services",
      "end:node-services",
      "start:teamhub",
      "end:teamhub",
    ]);
    expect(state).toEqual({
      teamhubPreStopped: true,
      nodeServicesPreStopped: true,
      webPreStopped: false,
    });
    expect(shouldTrackServiceRollback(state, "teamhub")).toBe(false);
    expect(shouldTrackServiceRollback(state, "node-services")).toBe(false);
    expect(shouldTrackServiceRollback(state, "web")).toBe(true);

    // Repeating the drain is a no-op and never stops services twice.
    vi.mocked(stopNativeProcess).mockClear();
    await drainRunningBackendServices({
      root: stubInstance.root,
      signal: new AbortController().signal,
      state,
      running: allRunning,
      webConfiguration: () => stubConfig("web"),
    });
    expect(stopNativeProcess).not.toHaveBeenCalled();
  });

  test("handles partial running states and preserves rollback tracking for unstarted services", async () => {
    // Only teamhub running.
    const teamhubOnlyState = createNativeDrainState();
    await drainRunningBackendServices({
      root: stubInstance.root,
      signal: new AbortController().signal,
      state: teamhubOnlyState,
      running: { teamhub: true, nodeServices: false, web: false },
      webConfiguration: () => stubConfig("web"),
    });
    expect(
      vi.mocked(stopNativeProcess).mock.calls.map((call) => call[1]),
    ).toEqual(["teamhub"]);
    expect(shouldTrackServiceRollback(teamhubOnlyState, "teamhub")).toBe(false);
    expect(shouldTrackServiceRollback(teamhubOnlyState, "node-services")).toBe(
      true,
    );
    expect(shouldTrackServiceRollback(teamhubOnlyState, "web")).toBe(true);

    // Only node-services running.
    vi.mocked(stopNativeProcess).mockClear();
    const nodeOnlyState = createNativeDrainState();
    await drainRunningBackendServices({
      root: stubInstance.root,
      signal: new AbortController().signal,
      state: nodeOnlyState,
      running: { teamhub: false, nodeServices: true, web: false },
      webConfiguration: () => stubConfig("web"),
    });
    expect(
      vi.mocked(stopNativeProcess).mock.calls.map((call) => call[1]),
    ).toEqual(["node-services"]);
    expect(shouldTrackServiceRollback(nodeOnlyState, "teamhub")).toBe(true);
    expect(shouldTrackServiceRollback(nodeOnlyState, "node-services")).toBe(
      false,
    );
    expect(shouldTrackServiceRollback(nodeOnlyState, "web")).toBe(true);

    // Neither backend service running.
    vi.mocked(stopNativeProcess).mockClear();
    const neitherState = createNativeDrainState();
    await drainRunningBackendServices({
      root: stubInstance.root,
      signal: new AbortController().signal,
      state: neitherState,
      running: { teamhub: false, nodeServices: false, web: true },
      webConfiguration: () => stubConfig("web"),
    });
    expect(stopNativeProcess).not.toHaveBeenCalled();
  });

  test("aborts before stopping if signal fires during web config inspection or between stops", async () => {
    const controller = new AbortController();
    const state = createNativeDrainState();
    vi.mocked(nativeConfigurationChanged).mockImplementationOnce(async () => {
      controller.abort();
      return true;
    });

    await expect(
      drainRunningBackendServices({
        root: stubInstance.root,
        signal: controller.signal,
        state,
        running: allRunning,
        webConfiguration: () => stubConfig("web"),
      }),
    ).rejects.toThrow();
    expect(stopNativeProcess).not.toHaveBeenCalled();
    expect(stopNativeProcesses).not.toHaveBeenCalled();
    expect(state).toEqual({
      teamhubPreStopped: false,
      nodeServicesPreStopped: false,
      webPreStopped: false,
    });

    // Abort between node-services stop and teamhub stop skips teamhub stop.
    const betweenController = new AbortController();
    const betweenState = createNativeDrainState();
    vi.mocked(nativeConfigurationChanged).mockResolvedValue(false);
    vi.mocked(stopNativeProcess).mockImplementationOnce(async () => {
      betweenController.abort();
    });
    await expect(
      drainRunningBackendServices({
        root: stubInstance.root,
        signal: betweenController.signal,
        state: betweenState,
        running: allRunning,
        webConfiguration: () => stubConfig("web"),
      }),
    ).rejects.toThrow();
    expect(
      vi.mocked(stopNativeProcess).mock.calls.map((call) => call[1]),
    ).toEqual(["node-services"]);
    expect(betweenState).toEqual({
      teamhubPreStopped: false,
      nodeServicesPreStopped: true,
      webPreStopped: false,
    });
  });

  test("drainBeforeDatabasePreparation drains only when postgres is running and changing", async () => {
    const unchangedState = createNativeDrainState();
    vi.mocked(nativeConfigurationChanged).mockResolvedValue(false);
    expect(
      await drainBeforeDatabasePreparation({
        instance: stubInstance,
        postgresBin: "/pg/bin",
        signal: new AbortController().signal,
        state: unchangedState,
        running: allRunning,
        webConfiguration: () => stubConfig("web"),
      }),
    ).toBe(false);
    expect(stopNativeProcess).not.toHaveBeenCalled();

    // Postgres changing triggers node-services -> teamhub drain.
    const changedState = createNativeDrainState();
    vi.mocked(nativeConfigurationChanged).mockImplementation(
      async (options) => options.name === "postgres",
    );
    expect(
      await drainBeforeDatabasePreparation({
        instance: stubInstance,
        postgresBin: "/pg/bin",
        signal: new AbortController().signal,
        state: changedState,
        running: allRunning,
        webConfiguration: () => stubConfig("web"),
      }),
    ).toBe(true);
    expect(
      vi.mocked(stopNativeProcess).mock.calls.map((call) => call[1]),
    ).toEqual(["node-services", "teamhub"]);
  });

  test("drainBeforeMigrateAndLiveKit skips no-op resumes and drains on LiveKit stop or config change", async () => {
    vi.mocked(readLiveKitSettings).mockResolvedValue({
      httpPort: 7880,
      rtcPort: 7881,
      apiKey: "key",
      apiSecret: "secret",
    });
    vi.mocked(nativeConfigurationChanged).mockResolvedValue(false);

    // No-op resume: nothing changing -> returns false, zero stops.
    const noopState = createNativeDrainState();
    expect(
      await drainBeforeMigrateAndLiveKit({
        root: stubInstance.root,
        signal: new AbortController().signal,
        state: noopState,
        running: allRunning,
        switchingCheckout: false,
        voiceDeferred: false,
        livekitExecutable: "/voice/livekit-server",
        teamhubConfiguration: () => stubConfig("teamhub"),
        nodeServicesConfiguration: () => stubConfig("node-services"),
        webConfiguration: () => stubConfig("web"),
      }),
    ).toBe(false);
    expect(stopNativeProcess).not.toHaveBeenCalled();

    // LiveKit running while voice tools disappeared -> bindLiveKit will stop LiveKit -> drains.
    const voiceOffState = createNativeDrainState();
    expect(
      await drainBeforeMigrateAndLiveKit({
        root: stubInstance.root,
        signal: new AbortController().signal,
        state: voiceOffState,
        running: allRunning,
        switchingCheckout: false,
        voiceDeferred: false,
        teamhubConfiguration: () => stubConfig("teamhub"),
        nodeServicesConfiguration: () => stubConfig("node-services"),
        webConfiguration: () => stubConfig("web"),
      }),
    ).toBe(true);
    expect(
      vi.mocked(stopNativeProcess).mock.calls.map((call) => call[1]),
    ).toEqual(["node-services", "teamhub"]);
  });

  test("drains web when teamhub and web are running without node-services and web config changed", async () => {
    const state = createNativeDrainState();
    vi.mocked(nativeConfigurationChanged).mockImplementation(
      async (options) => options.name === "web",
    );

    await drainRunningBackendServices({
      root: stubInstance.root,
      signal: new AbortController().signal,
      state,
      running: { teamhub: true, nodeServices: false, web: true },
      webConfiguration: () => stubConfig("web"),
    });

    expect(
      vi.mocked(stopNativeProcess).mock.calls.map((call) => call[1]),
    ).toEqual(["web", "teamhub"]);
    expect(state).toEqual({
      teamhubPreStopped: true,
      nodeServicesPreStopped: false,
      webPreStopped: true,
    });
    expect(shouldTrackServiceRollback(state, "web")).toBe(false);
    expect(shouldTrackServiceRollback(state, "teamhub")).toBe(false);
    expect(shouldTrackServiceRollback(state, "node-services")).toBe(true);
  });

  test("drainBeforeMigrateAndLiveKit drains web-only instances on disruptive changes but skips no-op resumes", async () => {
    vi.mocked(readLiveKitSettings).mockResolvedValue({
      httpPort: 7880,
      rtcPort: 7881,
      apiKey: "key",
      apiSecret: "secret",
    });
    vi.mocked(nativeConfigurationChanged).mockResolvedValue(false);

    const webOnlyRunning: RunningNativeServices = {
      teamhub: false,
      nodeServices: false,
      web: true,
      postgres: true,
      livekit: true,
    };

    // Unchanged web-only resume -> returns false, zero stops.
    const noopState = createNativeDrainState();
    expect(
      await drainBeforeMigrateAndLiveKit({
        root: stubInstance.root,
        signal: new AbortController().signal,
        state: noopState,
        running: webOnlyRunning,
        switchingCheckout: false,
        voiceDeferred: false,
        livekitExecutable: "/voice/livekit-server",
        teamhubConfiguration: () => stubConfig("teamhub"),
        nodeServicesConfiguration: () => stubConfig("node-services"),
        webConfiguration: () => stubConfig("web"),
      }),
    ).toBe(false);
    expect(stopNativeProcess).not.toHaveBeenCalled();

    // Disruptive checkout switch with only web running -> drains web.
    const switchState = createNativeDrainState();
    expect(
      await drainBeforeMigrateAndLiveKit({
        root: stubInstance.root,
        signal: new AbortController().signal,
        state: switchState,
        running: webOnlyRunning,
        switchingCheckout: true,
        voiceDeferred: false,
        livekitExecutable: "/voice/livekit-server",
        teamhubConfiguration: () => stubConfig("teamhub"),
        nodeServicesConfiguration: () => stubConfig("node-services"),
        webConfiguration: () => stubConfig("web"),
      }),
    ).toBe(true);
    expect(
      vi.mocked(stopNativeProcess).mock.calls.map((call) => call[1]),
    ).toEqual(["web"]);
    expect(shouldTrackServiceRollback(switchState, "web")).toBe(false);

    // Disruptive LiveKit restart with only web running -> drains web.
    vi.mocked(stopNativeProcess).mockClear();
    vi.mocked(nativeConfigurationChanged).mockImplementation(
      async (options) => options.name === "livekit",
    );
    const livekitState = createNativeDrainState();
    expect(
      await drainBeforeMigrateAndLiveKit({
        root: stubInstance.root,
        signal: new AbortController().signal,
        state: livekitState,
        running: webOnlyRunning,
        switchingCheckout: false,
        voiceDeferred: false,
        livekitExecutable: "/voice/livekit-server",
        teamhubConfiguration: () => stubConfig("teamhub"),
        nodeServicesConfiguration: () => stubConfig("node-services"),
        webConfiguration: () => stubConfig("web"),
      }),
    ).toBe(true);
    expect(
      vi.mocked(stopNativeProcess).mock.calls.map((call) => call[1]),
    ).toEqual(["web"]);

    // Web-only config/supervisor change -> drains web.
    vi.mocked(stopNativeProcess).mockClear();
    vi.mocked(nativeConfigurationChanged).mockImplementation(
      async (options) => options.name === "web",
    );
    const webChangedState = createNativeDrainState();
    expect(
      await drainBeforeMigrateAndLiveKit({
        root: stubInstance.root,
        signal: new AbortController().signal,
        state: webChangedState,
        running: webOnlyRunning,
        switchingCheckout: false,
        voiceDeferred: false,
        livekitExecutable: "/voice/livekit-server",
        teamhubConfiguration: () => stubConfig("teamhub"),
        nodeServicesConfiguration: () => stubConfig("node-services"),
        webConfiguration: () => stubConfig("web"),
      }),
    ).toBe(true);
    expect(
      vi.mocked(stopNativeProcess).mock.calls.map((call) => call[1]),
    ).toEqual(["web"]);
  });

  test("drainBeforeDatabasePreparation drains web-only running instance on Postgres restart", async () => {
    const state = createNativeDrainState();
    vi.mocked(nativeConfigurationChanged).mockImplementation(
      async (options) => options.name === "postgres",
    );
    expect(
      await drainBeforeDatabasePreparation({
        instance: stubInstance,
        postgresBin: "/pg/bin",
        signal: new AbortController().signal,
        state,
        running: {
          teamhub: false,
          nodeServices: false,
          web: true,
          postgres: true,
          livekit: false,
        },
        webConfiguration: () => stubConfig("web"),
      }),
    ).toBe(true);
    expect(
      vi.mocked(stopNativeProcess).mock.calls.map((call) => call[1]),
    ).toEqual(["web"]);
    expect(shouldTrackServiceRollback(state, "web")).toBe(false);
  });

  test("createInfrastructureStopDrain drains running services idempotently", async () => {
    const state = createNativeDrainState();
    const drain = createInfrastructureStopDrain({
      root: stubInstance.root,
      signal: new AbortController().signal,
      state,
      running: allRunning,
      webConfiguration: () => stubConfig("web"),
    });
    await drain();
    await drain();
    expect(
      vi.mocked(stopNativeProcess).mock.calls.map((call) => call[1]),
    ).toEqual(["node-services", "teamhub"]);
  });
});
