import type {
  LocalModelsKitUpdateStatus,
  LocalModelsSnapshot,
  LocalSpeechSnapshot,
  LocalTtsSnapshot,
} from "@linger/wire-contracts/runner-gateway/types";
import { parseDaemonToAgentEnvelope } from "@linger/wire-contracts/runner-gateway/validator";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TeamHubRuntimeStateError } from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import type {
  RunnerGateway,
  RunnerGatewayConnection,
} from "../../../src/agent/runner-gateway/runner-gateway.js";
import {
  createTestLocalComputerRegistry,
  type TestLocalComputerRegistry,
} from "../test-support/local-computer-registry.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

const target = {
  computerId: "computer-relay-leak",
  tenantId: "tenant-1",
  ownerActorId: "actor-1",
} as const;

const gateways: RunnerGateway[] = [];
const connections: RunnerGatewayConnection[] = [];

afterEach(() => {
  for (const conn of connections.splice(0)) conn.disconnect();
  for (const gw of gateways.splice(0)) gw.close();
  vi.useRealTimers();
});

const flushMicrotasks = async (rounds = 4): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
};

const modelsSnapshot = (version: string): LocalModelsSnapshot => ({
  available: true,
  observed_at: new Date().toISOString(),
  tool_version: version,
  pools: [],
  models: [],
});

const ttsSnapshot = (version: string): LocalTtsSnapshot => ({
  available: true,
  observed_at: new Date().toISOString(),
  tool_version: version,
  models: [],
});

const speechSnapshot = (version: string): LocalSpeechSnapshot => ({
  available: true,
  observed_at: new Date().toISOString(),
  tool_version: version,
  models: [],
});

const kitStatus = (version: string): LocalModelsKitUpdateStatus => ({
  state: "available",
  channel: "stable",
  current_version: version,
  current_origin: "bundled",
  available_version: "0.2.0",
  auto_check_enabled: true,
});

const acceptConnection = async (
  gateway: RunnerGateway,
  nonce: string,
): Promise<RunnerGatewayConnection> => {
  const connection = await gateway.acceptConnection(
    {
      runnerId: target.computerId,
      credentialGeneration: 0,
      tenantOwners: [
        { tenantId: target.tenantId, ownerActorId: target.ownerActorId },
      ],
    },
    {
      type: "runner.hello",
      platform: "darwin",
      protocol_version: "2",
      daemon_version: "0.87.0",
      ...currentRunnerIdentity(),
      runner_id: target.computerId,
      display_name: "Relay Leak Test Mac",
      connection_nonce: nonce,
      sent_at: new Date().toISOString(),
      runtimes: ["codex"],
      runtime_diagnostics: runtimeDiagnostics(),
      workspace_grants: [],
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runtime_registrations: [],
      agent_runners: [],
      active_operations: [],
    },
    {
      send: async () => {},
      close: vi.fn(),
    },
  );
  connections.push(connection);
  return connection;
};

const createGateway = (registry: TestLocalComputerRegistry): RunnerGateway => {
  registry.enroll({ ...target });
  const gateway = createTestRunnerGateway({
    heartbeatIntervalMs: 60_000,
    computerRegistry: registry,
    localSpeech: true,
  });
  gateways.push(gateway);
  return gateway;
};

const sendModels = (
  connection: RunnerGatewayConnection,
  revision: number,
  version: string,
) =>
  connection.receive(
    parseDaemonToAgentEnvelope({
      type: "runner.local_models",
      protocol_version: "2",
      runner_id: target.computerId,
      sent_at: new Date().toISOString(),
      revision,
      local_models: modelsSnapshot(version),
    }),
  );

const sendTts = (
  connection: RunnerGatewayConnection,
  revision: number,
  version: string,
) =>
  connection.receive(
    parseDaemonToAgentEnvelope({
      type: "runner.local_tts",
      protocol_version: "2",
      runner_id: target.computerId,
      sent_at: new Date().toISOString(),
      revision,
      local_tts: ttsSnapshot(version),
    }),
  );

const sendKit = (
  connection: RunnerGatewayConnection,
  revision: number,
  version: string,
) =>
  connection.receive(
    parseDaemonToAgentEnvelope({
      type: "runner.local_models_kit",
      protocol_version: "2",
      runner_id: target.computerId,
      sent_at: new Date().toISOString(),
      revision,
      observed_at: new Date().toISOString(),
      status: kitStatus(version),
    }),
  );

const sendSpeech = (
  connection: RunnerGatewayConnection,
  revision: number,
  version: string,
) =>
  connection.receive(
    parseDaemonToAgentEnvelope({
      type: "runner.local_speech",
      protocol_version: "2",
      runner_id: target.computerId,
      sent_at: new Date().toISOString(),
      revision,
      local_speech: speechSnapshot(version),
    }),
  );

describe("RunnerSnapshotRelay lifecycle across all owners (#3751)", () => {
  it("cancels pending retry backoff immediately on disconnect for local_models, local_tts, and local_models_kit", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-28T00:00:00.000Z"));

    const attempts = { models: 0, tts: 0, kit: 0 };
    const registry = createTestLocalComputerRegistry();
    registry.recordLocalModels = vi.fn(async () => {
      attempts.models += 1;
      throw new TeamHubRuntimeStateError(503, "TeamHub models unavailable");
    });
    registry.recordLocalTts = vi.fn(async () => {
      attempts.tts += 1;
      throw new TeamHubRuntimeStateError(503, "TeamHub tts unavailable");
    });
    registry.recordLocalModelsKit = vi.fn(async () => {
      attempts.kit += 1;
      throw new TeamHubRuntimeStateError(503, "TeamHub kit unavailable");
    });

    const gateway = createGateway(registry);
    const conn = await acceptConnection(gateway, "nonce-disconnect-all");

    await sendModels(conn, 1, "m-v1");
    await sendTts(conn, 1, "t-v1");
    await sendKit(conn, 1, "0.1.0");
    await flushMicrotasks();

    expect(attempts).toEqual({ models: 1, tts: 1, kit: 1 });

    // Disconnect while all 3 relays have pending 1s backoff timers.
    conn.disconnect();
    expect(vi.getTimerCount()).toBe(0);

    // Advance 70s (would otherwise fire retries at 1s, 3s, 7s, 15s, 31s, 63s).
    await vi.advanceTimersByTimeAsync(70_000);
    expect(attempts).toEqual({ models: 1, tts: 1, kit: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not cancel a replacement connection relay when the superseded connection disconnects late", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-28T01:00:00.000Z"));

    const delivered = {
      models: [] as string[],
      tts: [] as string[],
      kit: [] as string[],
    };
    const seen = { models: 0, tts: 0, kit: 0 };
    const registry = createTestLocalComputerRegistry();
    registry.recordLocalModels = vi.fn(async (_id, snap) => {
      seen.models += 1;
      if (snap.tool_version === "connA" || seen.models <= 2) {
        throw new TeamHubRuntimeStateError(503, "transient models 503");
      }
      delivered.models.push(snap.tool_version ?? "");
    });
    registry.recordLocalTts = vi.fn(async (_id, snap) => {
      seen.tts += 1;
      if (snap.tool_version === "connA" || seen.tts <= 2) {
        throw new TeamHubRuntimeStateError(503, "transient tts 503");
      }
      delivered.tts.push(snap.tool_version ?? "");
    });
    registry.recordLocalModelsKit = vi.fn(async (_id, report) => {
      seen.kit += 1;
      if (report.status.current_version === "connA" || seen.kit <= 2) {
        throw new TeamHubRuntimeStateError(503, "transient kit 503");
      }
      delivered.kit.push(report.status.current_version ?? "");
    });

    const gateway = createGateway(registry);
    const connA = await acceptConnection(gateway, "nonce-race-a");

    await sendModels(connA, 1, "connA");
    await sendTts(connA, 1, "connA");
    await sendKit(connA, 1, "connA");
    await flushMicrotasks();
    expect(seen).toEqual({ models: 1, tts: 1, kit: 1 });

    // Replacement connection B connects and schedules its own failing snapshots.
    const connB = await acceptConnection(gateway, "nonce-race-b");
    await sendModels(connB, 1, "connB");
    await sendTts(connB, 1, "connB");
    await sendKit(connB, 1, "connB");
    await flushMicrotasks();
    expect(seen).toEqual({ models: 2, tts: 2, kit: 2 });

    // Late disconnect callback for superseded connA MUST NOT cancel connB's relays.
    connA.disconnect();

    // Advance 1s so connB's retry succeeds and delivers connB's snapshots.
    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();
    expect(delivered).toEqual({
      models: ["connB"],
      tts: ["connB"],
      kit: ["connB"],
    });
  });

  it("stops all 4 relay owners permanently on RunnerGateway.close() including late in-flight 503 failures", async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      vi.setSystemTime(new Date("2026-12-28T02:00:00.000Z"));

      const attempts = { models: 0, tts: 0, kit: 0, speech: 0 };
      const rejectInFlight: Array<(err: Error) => void> = [];
      const makeDeferredFail = (key: keyof typeof attempts) =>
        vi.fn(async () => {
          attempts[key] += 1;
          await new Promise<void>((_resolve, reject) => {
            rejectInFlight.push(reject);
          });
        });

      const registry = createTestLocalComputerRegistry();
      registry.recordLocalModels = makeDeferredFail("models");
      registry.recordLocalTts = makeDeferredFail("tts");
      registry.recordLocalModelsKit = makeDeferredFail("kit");
      registry.recordLocalSpeech = makeDeferredFail("speech");

      const gateway = createGateway(registry);
      const conn = await acceptConnection(gateway, "nonce-close-all");

      await sendModels(conn, 1, "m-close");
      await sendTts(conn, 1, "t-close");
      await sendKit(conn, 1, "0.1.0");
      await sendSpeech(conn, 1, "s-close");
      await flushMicrotasks();

      expect(attempts).toEqual({ models: 1, tts: 1, kit: 1, speech: 1 });
      expect(rejectInFlight).toHaveLength(4);

      gateway.close();
      expect(vi.getTimerCount()).toBe(0);

      // Fail all 4 in-flight writes AFTER gateway.close() -> zero retry timers armed.
      for (const reject of rejectInFlight) {
        reject(new TeamHubRuntimeStateError(503, "TeamHub down during close"));
      }
      await flushMicrotasks(6);
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(72_000);
      expect(attempts).toEqual({ models: 1, tts: 1, kit: 1, speech: 1 });
      expect(vi.getTimerCount()).toBe(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
