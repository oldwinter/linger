import { testComputerRelease } from "../test-support/runner-gateway.js";
import { computerTargetRelease } from "../../../src/agent/runner-gateway/computer-release.js";
import { describe, expect, it, vi } from "vitest";
import type {
  OperationStart,
  PluginDiagnostic,
  RunnerHello,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  LocalComputerOfflineError,
  MINIMUM_CURRENT_COMPUTER_VERSION,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import {
  RUNNER_HEARTBEAT_TIMEOUT_CLOSE_CODE,
  RunnerDaemonIdentityInUseError,
  RunnerGateway,
  RunnerUpgradeRequiredError,
  type RunnerGatewayConnection,
} from "../../../src/agent/runner-gateway/runner-gateway.js";
import { createTeamHubLocalComputerRegistry } from "../../../src/agent/runner-gateway/local-computer-registry.js";
import {
  createTestRunnerGateway,
  testRegistrationId,
  testRegistryOf,
} from "../test-support/runner-gateway.js";
import { TeamHubRuntimeStateError } from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import {
  renderStaticPrefixBundle,
  type LiveVoicePrefix,
} from "../../../src/agent/prompt/index.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

import {
  hello,
  contextHello,
  authenticatedPrincipal,
  RecordingPeer,
  defaultAgentPlacement,
  localContextViewIdentity,
  acknowledgeEnsuredAgent,
  acceptReadyConnection,
  BlockingWelcomePeer,
  sessionTarget,
  runTarget,
  contextRunTarget,
  event,
  sequenceIds,
  waitFor,
  placeAgent,
  settledWithTimers,
} from "./runner-gateway-fixtures.js";

describe("RunnerGateway", () => {
  it("answers an outdated Computer only with the release to update to", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const touch = vi.spyOn(testRegistryOf(gateway), "touch");
    const welcome = await gateway.acceptOutdatedComputer(
      authenticatedPrincipal(),
      { protocolVersion: "1.2", daemonVersion: "0.42.0" },
    );
    expect(welcome).toMatchObject({
      type: "runner.welcome",
      protocol_version: "1.2",
      runner_id: "runner-local",
      reconcile_operation_ids: [],
      target_release: computerTargetRelease(testComputerRelease),
    });
    expect(touch).toHaveBeenCalledWith(
      "runner-local",
      expect.objectContaining({
        status: "offline",
        daemonVersion: "0.42.0",
        recommendedVersion: testComputerRelease.version,
      }),
    );
    expect(gateway.isLocalComputerExecutionReady("runner-local")).toBe(false);
    await expect(gateway.startOperation(runTarget())).rejects.toThrow();
  });

  it("has no update answer when this image ships no Computer release", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      computerRelease: undefined,
    });
    await expect(
      gateway.acceptOutdatedComputer(authenticatedPrincipal(), {
        protocolVersion: "1.2",
        daemonVersion: "0.42.0",
      }),
    ).rejects.toBeInstanceOf(RunnerUpgradeRequiredError);
  });

  it("refuses a release below the current floor as a Runner connection", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    await expect(
      gateway.acceptConnection(
        authenticatedPrincipal(),
        { ...hello(), daemon_version: "0.42.0" },
        new RecordingPeer(),
      ),
    ).rejects.toBeInstanceOf(RunnerUpgradeRequiredError);
  });

  it.each([
    [MINIMUM_CURRENT_COMPUTER_VERSION, true],
    ["0.87.0", true],
  ])(
    "prepares durable empty sessions on a current release (%s)",
    async (daemonVersion, supported) => {
      const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 60_000 });
      const peer = new RecordingPeer();
      let connection: RunnerGatewayConnection | undefined;
      try {
        expect(gateway.supportsDurableCodexSession("runner-local")).toBe(false);
        connection = await gateway.acceptConnection(
          authenticatedPrincipal(),
          {
            ...hello(),
            daemon_version: daemonVersion,
            capabilities: [...hello().capabilities],
          },
          peer,
        );
        expect(gateway.supportsDurableCodexSession("runner-local")).toBe(
          supported,
        );
        connection.disconnect();
        expect(gateway.supportsDurableCodexSession("runner-local")).toBe(false);
      } finally {
        connection?.disconnect();
      }
    },
  );

  it("requires current ready authentication before preparing a durable session", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 60_000 });
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        daemon_version: MINIMUM_CURRENT_COMPUTER_VERSION,
        runtime_diagnostics: runtimeDiagnostics({
          authenticationRequired: ["codex"],
          ready: [],
        }),
      },
      new RecordingPeer(),
    );
    try {
      expect(gateway.supportsDurableCodexSession("runner-local")).toBe(false);
      await connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-07-29T00:00:15.000Z",
        revision: 2,
        runtime_diagnostics: runtimeDiagnostics(),
      });
      expect(gateway.supportsDurableCodexSession("runner-local")).toBe(true);
      await connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-07-29T00:00:30.000Z",
        revision: 3,
        runtime_diagnostics: runtimeDiagnostics({
          authenticationRequired: ["codex"],
          ready: [],
        }),
      });
      expect(gateway.supportsDurableCodexSession("runner-local")).toBe(false);
    } finally {
      connection.disconnect();
    }
  });

  it("hands each herdr pane event to TeamHub and survives a lost report", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 60_000 });
    const registry = testRegistryOf(gateway);
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      hello(),
      peer,
    );
    const herdrEvent = (stateChangeSeq: number) =>
      ({
        type: "runner.herdr_event",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-11-13T01:00:00.000Z",
        event: {
          kind: "agent_blocked",
          pane_id: "w1:p1",
          state_change_seq: stateChangeSeq,
          agent: "codex",
          tail: "A or B?",
        },
      }) as const;
    try {
      await connection.receive(herdrEvent(3));
      expect(registry.herdrEvents).toEqual([
        {
          computerId: "runner-local",
          event: {
            kind: "agent_blocked",
            pane_id: "w1:p1",
            state_change_seq: 3,
            agent: "codex",
            tail: "A or B?",
          },
        },
      ]);
      vi.spyOn(registry, "reportHerdrEvent").mockRejectedValueOnce(
        new TeamHubRuntimeStateError(503, "TeamHub is restarting"),
      );
      await connection.receive(herdrEvent(4));
      await connection.receive(herdrEvent(5));
      expect(peer.closed).toEqual([]);
      expect(
        registry.herdrEvents.map(({ event }) => event.state_change_seq),
      ).toEqual([3, 5]);
    } finally {
      connection.disconnect();
    }
  });

  it("admits no Computer until the Agent Service epoch starts, then ensures its placed Agents", async () => {
    const gateway = createTestRunnerGateway({ openConnectionsLater: true });
    placeAgent(gateway, defaultAgentPlacement());
    await expect(
      gateway.acceptConnection(
        authenticatedPrincipal(),
        hello(),
        new RecordingPeer(),
      ),
    ).rejects.toThrow("Agent Service is starting");
    gateway.openConnections();
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      hello(),
      peer,
    );
    expect(peer.sent).toContainEqual(
      expect.objectContaining({
        type: "agent_runner.ensure",
        agent_id: "agent-reviewer",
        runner_revision: 1,
        registration_id: testRegistrationId("codex"),
      }),
    );
    connection.disconnect();
  });

  it("registers a Runtime that first appears in a diagnostics update", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 60_000 });
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        runtime_registrations: [
          {
            tenant_id: "tenant-acme",
            owner_actor_id: "actor-alice",
            provider_type: "codex",
            status: "online",
            revision: 1,
            capabilities: ["turn"],
            runtime_diagnostics: { status: "ready" },
          },
        ],
      },
      peer,
    );
    try {
      // The Computer left Antigravity out until agy was installed.
      await connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-07-29T00:00:15.000Z",
        revision: 2,
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex", "antigravity"],
        }),
      });
      const registrations = peer.registrationSnapshots.at(-1)!.registrations;
      expect(
        registrations.find(
          ({ registration_id }) =>
            registration_id === testRegistrationId("antigravity"),
        ),
      ).toMatchObject({
        observation: {
          tenant_id: "tenant-acme",
          owner_actor_id: "actor-alice",
          provider_type: "antigravity",
          status: "online",
          revision: 2,
          capabilities: ["turn"],
        },
      });
      expect(
        registrations.filter(
          ({ observation }) => observation.provider_type === "codex",
        ),
      ).toHaveLength(1);
    } finally {
      connection.disconnect();
    }
  });

  it("records a Runtime update at the Gateway's time, not the Computer's", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 60_000 });
    const touch = vi.spyOn(testRegistryOf(gateway), "touch");
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      hello(),
      new RecordingPeer(),
    );
    try {
      const before = Date.now();
      // A Computer whose clock runs behind stamps an older time than the
      // Gateway's last heartbeat, which TeamHub would ignore.
      await connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2001-01-01T00:00:00.000Z",
        revision: 2,
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex", "antigravity"],
        }),
      });
      const recorded = touch.mock.calls
        .map(([, update]) => update)
        .filter((update) => update.runtimeDiagnostics !== undefined)
        .at(-1);
      expect(Date.parse(recorded?.seenAt ?? "")).toBeGreaterThanOrEqual(before);
    } finally {
      connection.disconnect();
    }
  });

  it("proves the Daemon Identity and names Runtime Registrations on every hello", async () => {
    const verify = vi.fn();
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      computerDaemonIdentityVerifier: { verify },
    });
    const value: RunnerHello = {
      ...hello(),
      runtime_registrations: [
        {
          tenant_id: "tenant-acme",
          owner_actor_id: "actor-alice",
          provider_type: "codex",
          status: "online",
          revision: 1,
          capabilities: ["turn"],
          runtime_diagnostics: { status: "ready" },
        },
      ],
    };
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      value,
      peer,
    );

    expect(verify).toHaveBeenCalledWith({
      computerId: "runner-local",
      hello: value,
    });
    expect(peer.registrationSnapshots).toMatchObject([
      {
        runner_id: "runner-local",
        registrations: [{ registration_id: testRegistrationId("codex") }],
      },
    ]);
    const snapshot = peer.registrationSnapshots[0]!;
    await expect(
      connection.receive({
        type: "runtime.registration.observed",
        protocol_version: snapshot.protocol_version,
        command_id: snapshot.command_id,
        runner_id: snapshot.runner_id,
        connection_epoch: snapshot.connection_epoch,
        observed_count: 1,
      }),
    ).resolves.toBeUndefined();
    await expect(
      connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-07-29T00:00:15.000Z",
        revision: 2,
        runtime_diagnostics: runtimeDiagnostics({
          authenticationRequired: ["codex"],
          ready: [],
        }),
      }),
    ).resolves.toBeUndefined();
    expect(peer.registrationSnapshots[1]).toMatchObject({
      registrations: [
        {
          registration_id: testRegistrationId("codex"),
          observation: {
            revision: 2,
            runtime_diagnostics: { status: "authentication_required" },
          },
        },
      ],
    });
    connection.disconnect();
  });

  it("advances registration revisions monotonically when diagnostics carry a lower revision than hello", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 60_000 });
    const peer = new RecordingPeer();
    const initialClockRevision = 1_760_000_000_000;
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
        runtime_registrations: [
          {
            tenant_id: "tenant-acme",
            owner_actor_id: "actor-alice",
            provider_type: "codex",
            status: "online",
            revision: initialClockRevision,
            capabilities: ["turn"],
            runtime_diagnostics: { status: "ready" },
          },
          {
            tenant_id: "tenant-acme",
            owner_actor_id: "actor-alice",
            provider_type: "pi",
            status: "unavailable",
            revision: initialClockRevision,
            capabilities: [],
            runtime_diagnostics: { status: "not_installed" },
          },
        ],
      },
      peer,
    );
    try {
      await connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-07-29T00:00:15.000Z",
        revision: 2,
        runtime_diagnostics: runtimeDiagnostics({ ready: ["codex", "pi"] }),
      });
      const firstUpdate = peer.registrationSnapshots.at(-1)!.registrations;
      expect(
        firstUpdate.find(
          ({ registration_id }) => registration_id === testRegistrationId("pi"),
        ),
      ).toMatchObject({
        observation: {
          provider_type: "pi",
          status: "online",
          revision: initialClockRevision + 1,
          capabilities: ["turn"],
        },
      });
      expect(
        firstUpdate.find(
          ({ registration_id }) =>
            registration_id === testRegistrationId("codex"),
        ),
      ).toMatchObject({
        observation: {
          provider_type: "codex",
          status: "online",
          revision: initialClockRevision + 1,
        },
      });

      await connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-07-29T00:00:30.000Z",
        revision: 3,
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex"],
          authenticationRequired: ["pi"],
        }),
      });
      const secondUpdate = peer.registrationSnapshots.at(-1)!.registrations;
      expect(
        secondUpdate.find(
          ({ registration_id }) => registration_id === testRegistrationId("pi"),
        ),
      ).toMatchObject({
        observation: {
          provider_type: "pi",
          status: "online",
          revision: initialClockRevision + 2,
        },
      });
    } finally {
      connection.disconnect();
    }
  });

  it("accepts a receipt for a snapshot that a newer snapshot overtook", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      hello(),
      peer,
    );
    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "runner-local",
      sent_at: "2026-07-29T00:00:15.000Z",
      revision: 2,
      runtime_diagnostics: runtimeDiagnostics({
        authenticationRequired: ["codex"],
        ready: [],
      }),
    });
    expect(peer.registrationSnapshots).toHaveLength(2);
    const receipt = (snapshot: (typeof peer.registrationSnapshots)[number]) =>
      connection.receive({
        type: "runtime.registration.observed",
        protocol_version: snapshot.protocol_version,
        command_id: snapshot.command_id,
        runner_id: snapshot.runner_id,
        connection_epoch: snapshot.connection_epoch,
        observed_count: 1,
      });
    // The Daemon acknowledges the first snapshot after the second was sent.
    await expect(
      receipt(peer.registrationSnapshots[0]!),
    ).resolves.toBeUndefined();
    await expect(
      receipt(peer.registrationSnapshots[1]!),
    ).resolves.toBeUndefined();
    // A receipt for a snapshot never sent, or sent twice, is still a violation.
    await expect(receipt(peer.registrationSnapshots[0]!)).rejects.toThrow(
      "Local Runtime Registration receipt identity mismatch",
    );
    expect(peer.closed).toContainEqual({
      code: 1002,
      reason: "Runner protocol violation",
    });
  });

  it("omits target_release when this image ships no Computer release", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      computerRelease: undefined,
    });
    const peer = new RecordingPeer();
    await acceptReadyConnection(gateway, peer, {
      ...hello(),
      capabilities: [...hello().capabilities],
    });
    expect(peer.sent[0]).toMatchObject({ type: "runner.welcome" });
    expect(peer.sent[0]).not.toHaveProperty("target_release");
  });

  it("settles Local waiters when the Computer disconnect write fails", async () => {
    const gateway = createTestRunnerGateway();
    const computerRegistry = testRegistryOf(gateway);
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        capabilities: [...hello().capabilities],
      },
      peer,
    );
    const controller = new AbortController();
    const scanning = gateway
      .scanLocalSkills({
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "runner-local",
        commandId: "disconnect-skill-scan-command",
        scanId: "disconnect-skill-scan",
        runtimeType: "codex",
        expiresAt: "2099-08-17T09:10:00.000Z",
        signal: controller.signal,
      })
      .catch((error: unknown) => error);
    const disconnect = vi
      .spyOn(computerRegistry, "touch")
      .mockRejectedValue(new LocalComputerOfflineError());
    try {
      expect(() => connection.disconnect()).not.toThrow();
      expect(disconnect).toHaveBeenCalledTimes(1);
      await expect(scanning).resolves.toBeInstanceOf(LocalComputerOfflineError);
      expect(() => connection.disconnect()).not.toThrow();
      expect(disconnect).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort();
      disconnect.mockRestore();
      connection.disconnect();
      await scanning;
    }
  });

  it("keeps an online Computer online while peer close synchronously disconnects the replaced connection", async () => {
    const gateway = createTestRunnerGateway();
    const placement = defaultAgentPlacement({
      workspaceGrantId: "grant-owner",
    });
    const firstPeer = new RecordingPeer();
    const first = await acceptReadyConnection(
      gateway,
      firstPeer,
      contextHello(),
      placement,
    );
    firstPeer.onClose = () => first.disconnect();

    const secondPeer = new RecordingPeer();
    const second = await gateway.acceptConnection(
      authenticatedPrincipal(),
      contextHello(),
      secondPeer,
    );

    expect(firstPeer.closed).toEqual([
      { code: 1012, reason: "Runner connection replaced" },
    ]);
    first.disconnect();
    await acknowledgeEnsuredAgent(second, secondPeer);
    second.disconnect();
  });

  it("isolates replacement connection local-skill waiters from delayed disconnect of the replaced socket", async () => {
    const gateway = createTestRunnerGateway({ createId: sequenceIds() });
    const firstPeer = new RecordingPeer();
    const first = await acceptReadyConnection(gateway, firstPeer, {
      ...hello(),
      capabilities: [...hello().capabilities],
    });
    const staleScan = gateway
      .scanLocalSkills({
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "runner-local",
        commandId: "stale-skill-scan-cmd",
        scanId: "stale-skill-scan",
        runtimeType: "codex",
        expiresAt: "2099-08-17T09:10:00.000Z",
      })
      .catch((error: unknown) => error);

    // Replace the connection without firing first.disconnect() yet (async peer close).
    const secondPeer = new RecordingPeer();
    const second = await acceptReadyConnection(gateway, secondPeer, {
      ...hello(),
      capabilities: [...hello().capabilities],
    });
    try {
      // Waiters belonging to the replaced connection fail immediately on replacement.
      await expect(staleScan).resolves.toBeInstanceOf(
        LocalComputerOfflineError,
      );

      // Start a live skill scan on the replacement connection, then fire delayed close on first.
      const liveScan = gateway.scanLocalSkills({
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "runner-local",
        commandId: "live-skill-scan-cmd",
        scanId: "live-skill-scan",
        runtimeType: "codex",
        expiresAt: "2099-08-17T09:10:00.000Z",
      });
      await vi.waitFor(() =>
        expect(
          secondPeer.sent.some(
            (frame) => frame.type === "execute" && frame.kind === "skills_scan",
          ),
        ).toBe(true),
      );
      first.disconnect();

      const sentScan = secondPeer.sent.find(
        (frame) => frame.type === "execute" && frame.kind === "skills_scan",
      );
      if (
        !sentScan ||
        sentScan.type !== "execute" ||
        sentScan.kind !== "skills_scan"
      ) {
        throw new Error("Expected skills_scan on replacement connection");
      }
      await second.receive({
        type: "executed",
        kind: "skills_scan",
        protocol_version: sentScan.protocol_version,
        command_id: sentScan.command_id,
        runner_id: sentScan.runner_id,
        tenant_id: sentScan.tenant_id,
        owner_actor_id: sentScan.owner_actor_id,
        connection_epoch: sentScan.connection_epoch,
        scan_id: sentScan.scan_id,
        runtime_type: sentScan.runtime_type,
        expires_at: sentScan.expires_at,
        outcome: "succeeded",
        items: [],
      });
      await expect(liveScan).resolves.toMatchObject({
        scanId: "live-skill-scan",
        items: [],
      });
    } finally {
      second.disconnect();
    }
  });

  it("requires explicit Tenant-owner claims from the authenticated principal", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });

    await expect(
      gateway.acceptConnection(
        {
          runnerId: "runner-local",
          credentialGeneration: 0,
          tenantOwners: [{ tenantId: "tenant-acme", ownerActorId: "" }],
        },
        hello(),
        new RecordingPeer(),
      ),
    ).rejects.toThrow("Authenticated Runner principal is invalid");
  });

  it("persists Computer liveness on heartbeat rather than every operation frame", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      createId: sequenceIds(),
    });
    const touch = vi.spyOn(testRegistryOf(gateway), "touch");
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(gateway, peer);
    touch.mockClear();

    const operation = await gateway.startOperation(sessionTarget());
    const start = peer.sent[1] as OperationStart;
    await connection.receive(
      event(start, 1, {
        type: "operation.accepted",
        command_id: start.command_id,
        runner_pid: 100,
      }),
    );
    expect(touch).not.toHaveBeenCalled();

    await connection.receive({
      type: "runner.heartbeat",
      protocol_version: "2",
      runner_id: "runner-local",
      sent_at: "2026-07-29T00:00:01.000Z",
      active_operation_ids: [start.operation_id],
    });
    expect(touch).toHaveBeenCalledTimes(1);

    await connection.receive(
      event(start, 2, {
        type: "operation.completed",
        result: {
          type: "run",
          final_response: "",
          session: { thread_id: "thread-1" },
        },
      }),
    );
    await expect(operation.result).resolves.toMatchObject({ type: "run" });
    expect(touch).toHaveBeenCalledTimes(1);
  });

  it("writes Computer liveness at most every 20 seconds of heartbeats", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 60_000,
      createId: sequenceIds(),
    });
    const touch = vi.spyOn(testRegistryOf(gateway), "touch");
    const connection = await acceptReadyConnection(
      gateway,
      new RecordingPeer(),
    );
    touch.mockClear();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (let second = 0; second <= 40; second += 5) {
        await connection.receive({
          type: "runner.heartbeat",
          protocol_version: "2",
          runner_id: "runner-local",
          sent_at: new Date().toISOString(),
          active_operation_ids: [],
        });
        vi.advanceTimersByTime(5_000);
      }
    } finally {
      vi.useRealTimers();
      connection.disconnect();
    }
    // Heartbeats at 0..40s write at 0s, 20s and 40s.
    expect(
      touch.mock.calls.filter(([, write]) => write.status === "online"),
    ).toHaveLength(3);
  });

  it("keeps the Runner connected when a heartbeat liveness write fails transiently but disconnects a removed Computer", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      createId: sequenceIds(),
    });
    const touch = vi.spyOn(testRegistryOf(gateway), "touch");
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(gateway, peer);
    touch.mockClear();
    const heartbeat = () =>
      connection.receive({
        type: "runner.heartbeat",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-07-29T00:00:01.000Z",
        active_operation_ids: [],
      });

    // A failed write is retried on the next heartbeat, not after 20 seconds.
    for (const error of [
      new TeamHubRuntimeStateError(503, "TeamHub unavailable"),
      new TeamHubRuntimeStateError(429, "TeamHub rate limited"),
      new TeamHubRuntimeStateError(null, "TeamHub request failed"),
    ]) {
      touch.mockRejectedValueOnce(error);
      await expect(heartbeat()).resolves.toBeUndefined();
    }
    expect(touch).toHaveBeenCalledTimes(3);
    expect(peer.closed).toEqual([]);

    touch.mockRejectedValueOnce(
      new TeamHubRuntimeStateError(404, "Local Computer not found"),
    );
    await expect(heartbeat()).rejects.toThrow("Local Computer not found");
    expect(peer.closed).toEqual([
      { code: 1011, reason: "Runner service failure" },
    ]);
  });

  it("rejects a reconnect that reports an Operation under another identity", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1000,
      createId: sequenceIds(),
    });
    const capableHello = contextHello();
    const peer = new RecordingPeer();
    const first = await acceptReadyConnection(
      gateway,
      peer,
      capableHello,
      defaultAgentPlacement({ workspaceGrantId: "grant-owner" }),
    );
    const context = localContextViewIdentity();
    const operation = await gateway.startOperation(
      contextRunTarget(context, []),
    );
    const start = peer.sent.at(-1);
    if (start?.type !== "operation.start") throw new Error("Expected start");
    await first.receive(
      event(start, 1, {
        type: "operation.accepted",
        command_id: start.command_id,
        runner_pid: 100,
      }),
    );
    first.disconnect();
    const {
      request: _request,
      type: _type,
      command_id: _command,
      ...identity
    } = start;
    const reconnectHello = contextHello([
      {
        ...identity,
        execution_lease_id: "wrong-lease",
        kind: "run.start",
        last_emitted_seq: 3,
        last_acked_seq: 1,
      },
    ]);
    reconnectHello.capabilities = capableHello.capabilities;
    await expect(
      acceptReadyConnection(
        gateway,
        new RecordingPeer(),
        reconnectHello,
        defaultAgentPlacement({ workspaceGrantId: "grant-owner" }),
      ),
    ).rejects.toThrow("identity mismatch");
    // The failed connection leaves the existing handle available for retry.
    void operation.result.catch(() => undefined);
  });

  it("rejects admission until Runner reconciliation is complete", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      heartbeatTimeoutMs: 20,
      createId: sequenceIds(),
    });
    const peer = new BlockingWelcomePeer();
    placeAgent(gateway, defaultAgentPlacement());
    const accepting = gateway.acceptConnection(
      authenticatedPrincipal(),
      hello(),
      peer,
    );
    await peer.welcomeStarted.promise;

    await expect(gateway.startOperation(sessionTarget())).rejects.toThrow(
      "not yet reconciled",
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(peer.closed).toEqual([]);

    peer.releaseWelcome.resolve(undefined);
    const connection = await accepting;
    await acknowledgeEnsuredAgent(connection, peer);
  });

  it("treats valid operation traffic as Runner liveness", async () => {
    vi.useFakeTimers();
    try {
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        heartbeatTimeoutMs: 30,
        createId: sequenceIds(),
      });
      const peer = new RecordingPeer();
      const connection = await acceptReadyConnection(gateway, peer);
      await gateway.startOperation(sessionTarget());
      const start = peer.sent[1] as OperationStart;

      await vi.advanceTimersByTimeAsync(15);
      await connection.receive(
        event(start, 1, {
          type: "operation.accepted",
          command_id: start.command_id,
          runner_pid: 100,
        }),
      );
      await vi.advanceTimersByTimeAsync(16);

      expect(peer.closed).toEqual([]);
      await vi.advanceTimersByTimeAsync(14);
      expect(peer.closed).toEqual([
        {
          code: RUNNER_HEARTBEAT_TIMEOUT_CLOSE_CODE,
          reason: "Runner heartbeat timed out",
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("expires a stale Runner connection after the heartbeat deadline", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      heartbeatTimeoutMs: 20,
      createId: sequenceIds(),
    });
    const peer = new RecordingPeer();
    await gateway.acceptConnection(authenticatedPrincipal(), hello(), peer);

    await waitFor(() => peer.closed.length > 0);
    expect(peer.closed).toEqual([
      {
        code: RUNNER_HEARTBEAT_TIMEOUT_CLOSE_CODE,
        reason: "Runner heartbeat timed out",
      },
    ]);
  });

  it.each(["transport activity", "runner.heartbeat"] as const)(
    "grants one wake-drift grace window with a ping probe and recovers on %s",
    async (recovery) => {
      vi.useFakeTimers();
      let connection: RunnerGatewayConnection | undefined;
      try {
        let nowMs = 1_000_000;
        const gateway = createTestRunnerGateway({
          heartbeatIntervalMs: 1_000,
          heartbeatTimeoutMs: 30,
          heartbeatWakeDriftThresholdMs: 1_000,
          heartbeatWakeGraceMs: 20,
          now: () => nowMs,
          createId: sequenceIds(),
        });
        const peer = new PingRecordingPeer();
        connection = await acceptReadyConnection(gateway, peer);

        // Simulate host suspend/wake so the heartbeat timer fires well past its deadline.
        nowMs += 5_000;
        await vi.advanceTimersByTimeAsync(30);
        expect(peer.pings).toBe(1);
        expect(peer.closed).toEqual([]);
        expect(gateway.isLocalComputerExecutionReady("runner-local")).toBe(
          true,
        );

        nowMs += 10;
        await vi.advanceTimersByTimeAsync(10);
        if (recovery === "transport activity") {
          connection.recordTransportActivity?.();
        } else {
          await connection.receive({
            type: "runner.heartbeat",
            protocol_version: "2",
            runner_id: "runner-local",
            sent_at: "2026-07-29T00:00:01.000Z",
            active_operation_ids: [],
          });
        }

        // Recovery clears the grace window and re-arms the full heartbeat timeout.
        nowMs += 15;
        await vi.advanceTimersByTimeAsync(15);
        expect(peer.closed).toEqual([]);
        expect(peer.pings).toBe(1);
        expect(gateway.isLocalComputerExecutionReady("runner-local")).toBe(
          true,
        );

        // A later normal timeout without clock drift closes at heartbeatTimeoutMs.
        nowMs += 15;
        await vi.advanceTimersByTimeAsync(15);
        expect(peer.pings).toBe(1);
        expect(peer.closed).toEqual([
          {
            code: RUNNER_HEARTBEAT_TIMEOUT_CLOSE_CODE,
            reason: "Runner heartbeat timed out",
          },
        ]);
        expect(gateway.isLocalComputerExecutionReady("runner-local")).toBe(
          false,
        );
        expect(() => connection?.recordTransportActivity?.()).not.toThrow();
      } finally {
        connection?.disconnect();
        vi.useRealTimers();
      }
    },
  );

  it("closes after one wake-drift grace window even if clock drift repeats during grace", async () => {
    vi.useFakeTimers();
    let connection: RunnerGatewayConnection | undefined;
    try {
      let nowMs = 1_000_000;
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        heartbeatTimeoutMs: 30,
        heartbeatWakeDriftThresholdMs: 1_000,
        heartbeatWakeGraceMs: 20,
        now: () => nowMs,
        createId: sequenceIds(),
      });
      const peer = new PingRecordingPeer();
      connection = await acceptReadyConnection(gateway, peer);

      nowMs += 5_000;
      await vi.advanceTimersByTimeAsync(30);
      expect(peer.pings).toBe(1);
      expect(peer.closed).toEqual([]);

      // A second large clock jump during grace must not grant another grace window.
      nowMs += 5_000;
      await vi.advanceTimersByTimeAsync(20);
      expect(peer.pings).toBe(1);
      expect(peer.closed).toEqual([
        {
          code: RUNNER_HEARTBEAT_TIMEOUT_CLOSE_CODE,
          reason: "Runner heartbeat timed out",
        },
      ]);
      expect(gateway.isLocalComputerExecutionReady("runner-local")).toBe(false);
    } finally {
      connection?.disconnect();
      vi.useRealTimers();
    }
  });

  it("does not grant wake-drift grace on a backward clock jump", async () => {
    vi.useFakeTimers();
    let connection: RunnerGatewayConnection | undefined;
    try {
      let nowMs = 1_000_000;
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        heartbeatTimeoutMs: 30,
        heartbeatWakeDriftThresholdMs: 1_000,
        heartbeatWakeGraceMs: 20,
        now: () => nowMs,
        createId: sequenceIds(),
      });
      const peer = new PingRecordingPeer();
      connection = await acceptReadyConnection(gateway, peer);

      nowMs -= 10_000;
      await vi.advanceTimersByTimeAsync(30);
      expect(peer.pings).toBe(0);
      expect(peer.closed).toEqual([
        {
          code: RUNNER_HEARTBEAT_TIMEOUT_CLOSE_CODE,
          reason: "Runner heartbeat timed out",
        },
      ]);
      expect(gateway.isLocalComputerExecutionReady("runner-local")).toBe(false);
    } finally {
      connection?.disconnect();
      vi.useRealTimers();
    }
  });

  it("clears the grace timer when peer.ping() synchronously reports transport activity", async () => {
    vi.useFakeTimers();
    let connection: RunnerGatewayConnection | undefined;
    try {
      let nowMs = 1_000_000;
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        heartbeatTimeoutMs: 50,
        heartbeatWakeDriftThresholdMs: 1_000,
        heartbeatWakeGraceMs: 20,
        now: () => nowMs,
        createId: sequenceIds(),
      });
      const peer = new PingRecordingPeer();
      connection = await acceptReadyConnection(gateway, peer);
      peer.onPing = () => connection?.recordTransportActivity?.();

      nowMs += 5_000;
      await vi.advanceTimersByTimeAsync(50);
      expect(peer.pings).toBe(1);
      expect(peer.closed).toEqual([]);

      // Past heartbeatWakeGraceMs (20ms), the synchronously armed 50ms timer keeps the connection open.
      nowMs += 30;
      await vi.advanceTimersByTimeAsync(30);
      expect(peer.closed).toEqual([]);
      expect(gateway.isLocalComputerExecutionReady("runner-local")).toBe(true);

      nowMs += 20;
      await vi.advanceTimersByTimeAsync(20);
      expect(peer.closed).toEqual([
        {
          code: RUNNER_HEARTBEAT_TIMEOUT_CLOSE_CODE,
          reason: "Runner heartbeat timed out",
        },
      ]);
    } finally {
      connection?.disconnect();
      vi.useRealTimers();
    }
  });

  it("contains synchronous peer.ping() throws during wake-drift grace and still closes on silence", async () => {
    vi.useFakeTimers();
    let connection: RunnerGatewayConnection | undefined;
    try {
      let nowMs = 1_000_000;
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        heartbeatTimeoutMs: 30,
        heartbeatWakeDriftThresholdMs: 1_000,
        heartbeatWakeGraceMs: 20,
        now: () => nowMs,
        createId: sequenceIds(),
      });
      const peer = new PingRecordingPeer();
      connection = await acceptReadyConnection(gateway, peer);
      peer.onPing = () => {
        throw new Error("synchronous ping write error");
      };

      nowMs += 5_000;
      await expect(vi.advanceTimersByTimeAsync(30)).resolves.toBe(vi);
      expect(peer.pings).toBe(1);
      expect(peer.closed).toEqual([]);
      expect(gateway.isLocalComputerExecutionReady("runner-local")).toBe(true);

      nowMs += 20;
      await vi.advanceTimersByTimeAsync(20);
      expect(peer.closed).toEqual([
        {
          code: RUNNER_HEARTBEAT_TIMEOUT_CLOSE_CODE,
          reason: "Runner heartbeat timed out",
        },
      ]);
      expect(gateway.isLocalComputerExecutionReady("runner-local")).toBe(false);
    } finally {
      connection?.disconnect();
      vi.useRealTimers();
    }
  });

  it("cancels an active grace timer on disconnect and connection replacement", async () => {
    vi.useFakeTimers();
    let replacement: RunnerGatewayConnection | undefined;
    try {
      let nowMs = 1_000_000;
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        heartbeatTimeoutMs: 100,
        heartbeatWakeDriftThresholdMs: 1_000,
        heartbeatWakeGraceMs: 20,
        now: () => nowMs,
        createId: sequenceIds(),
      });

      const disconnectedPeer = new PingRecordingPeer();
      const disconnected = await acceptReadyConnection(
        gateway,
        disconnectedPeer,
      );
      nowMs += 5_000;
      await vi.advanceTimersByTimeAsync(100);
      expect(disconnectedPeer.pings).toBe(1);
      disconnected.disconnect();
      nowMs += 30;
      await vi.advanceTimersByTimeAsync(30);
      expect(disconnectedPeer.closed).toEqual([]);

      const replacedPeer = new PingRecordingPeer();
      const replaced = await acceptReadyConnection(gateway, replacedPeer);
      nowMs += 5_000;
      await vi.advanceTimersByTimeAsync(100);
      expect(replacedPeer.pings).toBe(1);
      expect(replacedPeer.closed).toEqual([]);

      const replacementPeer = new PingRecordingPeer();
      replacement = await acceptReadyConnection(gateway, replacementPeer);
      expect(replacedPeer.closed).toEqual([
        { code: 1012, reason: "Runner connection replaced" },
      ]);

      // Stale activity on the replaced connection is ignored and the old grace timer never fires.
      expect(() => replaced.recordTransportActivity?.()).not.toThrow();
      nowMs += 30;
      await vi.advanceTimersByTimeAsync(30);
      expect(replacedPeer.closed).toEqual([
        { code: 1012, reason: "Runner connection replaced" },
      ]);
      expect(replacementPeer.closed).toEqual([]);
      expect(gateway.isLocalComputerExecutionReady("runner-local")).toBe(true);
    } finally {
      replacement?.disconnect();
      vi.useRealTimers();
    }
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid wake-drift threshold or grace value (%s)",
    (invalid) => {
      expect(() =>
        createTestRunnerGateway({ heartbeatWakeDriftThresholdMs: invalid }),
      ).toThrow(TypeError);
      expect(() =>
        createTestRunnerGateway({ heartbeatWakeGraceMs: invalid }),
      ).toThrow(TypeError);
    },
  );
});

class PingRecordingPeer extends RecordingPeer {
  pings = 0;
  onPing?: () => void;

  ping(): void {
    this.pings += 1;
    this.onPing?.();
  }
}

describe("RunnerGateway local Computer reconnect wait", () => {
  const localRequirement = () => ({
    type: "local" as const,
    computerId: "runner-local",
    tenantId: "tenant-acme",
    ownerActorId: "actor-alice",
    workspaceGrantId: "grant-owner",
    runtimeType: "codex" as const,
    assignmentRevision: 1,
  });
  const acceptRestoredConnection = async (
    gateway: RunnerGateway,
    peer: RecordingPeer,
  ) => {
    placeAgent(
      gateway,
      defaultAgentPlacement({ workspaceGrantId: "grant-owner" }),
    );
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      contextHello(),
      peer,
    );
    await acknowledgeEnsuredAgent(connection, peer);
    return connection;
  };
  const settled = async (promise: Promise<void>) => {
    let done = false;
    void promise.then(
      () => (done = true),
      () => (done = true),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    return done;
  };

  it("reports execution readiness only for an execution-ready connection", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    expect(gateway.isLocalComputerExecutionReady("runner-local")).toBe(false);
    await acceptReadyConnection(gateway, new RecordingPeer());
    expect(gateway.isLocalComputerExecutionReady("runner-local")).toBe(true);
    expect(gateway.isLocalComputerExecutionReady("runner-other")).toBe(false);
  });

  it("returns immediately when the Computer is already execution-ready", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      localComputerReconnectWaitMs: 1_000,
    });
    await acceptReadyConnection(gateway, new RecordingPeer());

    await expect(
      gateway.awaitLocalComputerReconnect(
        "runner-local",
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
  });

  it("resolves on the ready event when the Computer reconnects inside the startup window", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      localComputerReconnectWaitMs: 5_000,
    });
    const waiting = gateway.awaitLocalComputerReconnect(
      "runner-local",
      new AbortController().signal,
    );
    expect(await settled(waiting)).toBe(false);

    await acceptRestoredConnection(gateway, new RecordingPeer());
    await waiting;
    expect(() =>
      gateway.requireLocalPlacement(localRequirement(), "codex-default"),
    ).not.toThrow();
  });

  it("resolves at the deadline when the Computer never connects", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      localComputerReconnectWaitMs: 30,
    });
    await gateway.awaitLocalComputerReconnect(
      "runner-local",
      new AbortController().signal,
    );
    expect(() =>
      gateway.requireLocalPlacement(localRequirement(), "codex-default"),
    ).toThrow(LocalComputerOfflineError);
  });

  it("does not wait once the startup window has closed", async () => {
    vi.useFakeTimers();
    try {
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        localComputerReconnectWaitMs: 100,
      });
      await vi.advanceTimersByTimeAsync(150);
      const waiting = gateway.awaitLocalComputerReconnect(
        "runner-local",
        new AbortController().signal,
      );
      expect(await settledWithTimers(waiting)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects with the abort reason and removes the waiter", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      localComputerReconnectWaitMs: 5_000,
    });
    const controller = new AbortController();
    const waiting = gateway.awaitLocalComputerReconnect(
      "runner-local",
      controller.signal,
    );
    const reason = new Error("activation stopped");
    controller.abort(reason);

    await expect(waiting).rejects.toBe(reason);
    await acceptReadyConnection(gateway, new RecordingPeer());
  });

  it("wakes every waiter for the Computer and leaves other Computers waiting", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      localComputerReconnectWaitMs: 5_000,
    });
    const first = gateway.awaitLocalComputerReconnect(
      "runner-local",
      new AbortController().signal,
    );
    const second = gateway.awaitLocalComputerReconnect(
      "runner-local",
      new AbortController().signal,
    );
    const otherController = new AbortController();
    const other = gateway.awaitLocalComputerReconnect(
      "runner-other",
      otherController.signal,
    );
    const otherSettled = other.then(
      () => "resolved",
      () => "rejected",
    );

    await acceptReadyConnection(gateway, new RecordingPeer());
    await Promise.all([first, second]);
    expect(await settled(other)).toBe(false);
    otherController.abort();
    await expect(otherSettled).resolves.toBe("rejected");
  });

  it("opens a fresh window from the Computer's disconnect time", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      localComputerReconnectWaitMs: 40,
    });
    const connection = await acceptReadyConnection(
      gateway,
      new RecordingPeer(),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    connection.disconnect();

    const waiting = gateway.awaitLocalComputerReconnect(
      "runner-local",
      new AbortController().signal,
    );
    expect(await settled(waiting)).toBe(false);
    await acceptReadyConnection(gateway, new RecordingPeer());
    await waiting;
  });

  it("forwards the redacted Computer plugin snapshot independently of runtime diagnostics", async () => {
    const touchLocalComputer = vi.fn();
    const registry = createTeamHubLocalComputerRegistry({
      getLocalComputer: vi.fn(),
      connectLocalComputer: vi.fn(),
      touchLocalComputer,
      removeLocalComputer: vi.fn(),
      recordLocalModels: vi.fn(),
    });
    const heartbeat = {
      status: "online" as const,
      seenAt: "2026-07-29T00:00:00Z",
    };
    const update = {
      ...heartbeat,
      runtimeDiagnostics: hello().runtime_diagnostics,
    };
    const plugin: PluginDiagnostic = {
      id: "notes",
      name: "Notes",
      source: "local",
      enabled: false,
      installed: true,
      status: "error",
      allowed_env: [],
      configured_env_keys: [],
      models: [],
      authorization_origins: ["https://login.example.org"],
      connectors: [
        {
          id: "docs",
          name: "Docs",
          transport: "http",
          status: "disabled",
          tool_count: 0,
        },
      ],
      error: { code: "PLUGIN_CREDENTIALS_LOCKED", message: "Unavailable" },
    };
    await registry.touch("computer-local", {
      ...update,
      pluginInventory: { allow_unverified: false, plugins: [plugin] },
    });
    const recorded = touchLocalComputer.mock.calls[0]![0];
    expect(recorded.plugin_inventory).toMatchObject({
      allow_unverified: false,
      plugins: [
        {
          id: "notes",
          authorization_origins: ["https://login.example.org"],
          connectors: [{ id: "docs", tool_count: 0 }],
          error_code: "PLUGIN_CREDENTIALS_LOCKED",
          message: "Unavailable",
        },
      ],
    });
    expect(recorded.plugin_inventory.plugins[0]).not.toHaveProperty("error");
    expect(recorded.runtime_diagnostics).toEqual(update.runtimeDiagnostics);
    await registry.touch("computer-local", heartbeat);
    expect(touchLocalComputer.mock.calls[1]![0]).not.toHaveProperty(
      "plugin_inventory",
    );
    await registry.touch("computer-local", {
      ...update,
      pluginInventory: { allow_unverified: false, plugins: [] },
    });
    touchLocalComputer.mockRejectedValueOnce(
      new TeamHubRuntimeStateError(400, "unsupported inventory"),
    );
    vi.stubEnv("AGENT_LOG_LEVEL", "warn");
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    await registry.touch("computer-local", {
      ...update,
      pluginInventory: { allow_unverified: false, plugins: [plugin] },
    });
    const logged = warnings.mock.calls.flat().join("\n");
    warnings.mockRestore();
    vi.unstubAllEnvs();
    expect(logged).toContain("runner.plugin_inventory.rejected");
    expect(logged).toContain("unsupported inventory");
    expect(touchLocalComputer.mock.calls[4]![0]).not.toHaveProperty(
      "plugin_inventory",
    );
    expect(touchLocalComputer.mock.calls[4]![0].seen_at).toBe(
      touchLocalComputer.mock.calls[3]![0].seen_at,
    );
    touchLocalComputer.mockRejectedValueOnce(
      new TeamHubRuntimeStateError(503, "unavailable"),
    );
    await expect(
      registry.touch("computer-local", {
        ...update,
        pluginInventory: { allow_unverified: false, plugins: [plugin] },
      }),
    ).rejects.toThrow("unavailable");
    expect(touchLocalComputer).toHaveBeenCalledTimes(6);
    expect(touchLocalComputer.mock.calls[2]![0].plugin_inventory).toEqual({
      plugins: [],
      allow_unverified: false,
    });
  });

  it("passes an old Computer's reported limit through to a mixed-version TeamHub", async () => {
    const voicePrefix = {
      instructions: "Rules.\n## Call Context",
      anchor: "## Call Context",
      tools: [],
    };
    const connectLocalComputer = vi
      .fn()
      .mockResolvedValueOnce({ placements: [], voice_prefix: voicePrefix })
      .mockResolvedValue({ placements: [] });
    const registry = createTeamHubLocalComputerRegistry({
      getLocalComputer: vi.fn(),
      connectLocalComputer,
      touchLocalComputer: vi.fn(),
      removeLocalComputer: vi.fn(),
      reportHerdrEvent: vi.fn(),
      recordLocalModels: vi.fn(),
    });
    const connection = {
      computerId: "computer-local",
      owner: { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
      credentialGeneration: 0,
      status: "offline" as const,
    };
    expect(
      await registry.connect({ ...connection, hello: hello([], 5) }),
    ).toEqual({ placements: [], voicePrefix });
    expect(
      await registry.connect({ ...connection, hello: hello([], null) }),
    ).toEqual({ placements: [] });
    expect(connectLocalComputer.mock.calls[0]![0]).toHaveProperty(
      "capacity",
      5,
    );
    expect(connectLocalComputer.mock.calls[1]![0]).not.toHaveProperty(
      "capacity",
    );
  });

  it("maps DAEMON_IDENTITY_IN_USE from TeamHub connect to RunnerDaemonIdentityInUseError", async () => {
    const connectLocalComputer = vi
      .fn()
      .mockRejectedValueOnce(
        new TeamHubRuntimeStateError(
          409,
          "Daemon Identity is already bound to another Local Computer",
          "DAEMON_IDENTITY_IN_USE",
          false,
        ),
      )
      .mockRejectedValueOnce(
        new TeamHubRuntimeStateError(
          409,
          "Agent Runtime State conflicts with the request",
          "AGENT_RUNTIME_CONFLICT",
          false,
        ),
      );
    const registry = createTeamHubLocalComputerRegistry({
      getLocalComputer: vi.fn(),
      connectLocalComputer,
      touchLocalComputer: vi.fn(),
      removeLocalComputer: vi.fn(),
      reportHerdrEvent: vi.fn(),
      recordLocalModels: vi.fn(),
    });
    const connection = {
      computerId: "computer-local",
      owner: { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
      credentialGeneration: 0,
      hello: hello(),
      status: "offline" as const,
    };
    await expect(registry.connect(connection)).rejects.toBeInstanceOf(
      RunnerDaemonIdentityInUseError,
    );
    await expect(registry.connect(connection)).rejects.toMatchObject({
      code: "AGENT_RUNTIME_CONFLICT",
    });
  });

  it("keeps seen_at strictly monotonic across same-ms connect and touch and clears on remove", async () => {
    const fixedNow = Date.parse("2026-11-25T12:00:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
    try {
      const connectLocalComputer = vi
        .fn()
        .mockResolvedValue({ placements: [] });
      const touchLocalComputer = vi.fn().mockResolvedValue(undefined);
      const removeLocalComputer = vi
        .fn()
        .mockResolvedValueOnce({ status: "has_agents" })
        .mockResolvedValueOnce({ status: "removed" })
        .mockResolvedValueOnce({ status: "already_removed" });
      const registry = createTeamHubLocalComputerRegistry({
        getLocalComputer: vi.fn(),
        connectLocalComputer,
        touchLocalComputer,
        removeLocalComputer,
        recordLocalModels: vi.fn(),
        reportHerdrEvent: vi.fn(),
      });
      const owner = { tenantId: "tenant-acme", ownerActorId: "actor-alice" };
      await registry.connect({
        computerId: "computer-mono",
        owner,
        credentialGeneration: 0,
        hello: hello(),
        status: "offline",
      });
      await registry.touch("computer-mono", {
        status: "online",
        seenAt: new Date(fixedNow).toISOString(),
      });
      await registry.touch("computer-mono", {
        status: "online",
        seenAt: new Date(fixedNow).toISOString(),
      });
      const connectSeenAt = connectLocalComputer.mock.calls[0]?.[0]?.seen_at;
      const firstTouchSeenAt = touchLocalComputer.mock.calls[0]?.[0]?.seen_at;
      const secondTouchSeenAt = touchLocalComputer.mock.calls[1]?.[0]?.seen_at;
      expect(Date.parse(connectSeenAt)).toBe(fixedNow);
      expect(Date.parse(firstTouchSeenAt)).toBe(fixedNow + 1);
      expect(Date.parse(secondTouchSeenAt)).toBe(fixedNow + 2);

      // Failed removal keeps monotonic state; removed/already_removed clears it.
      await expect(
        registry.remove({ ...owner, computerId: "computer-mono" }),
      ).resolves.toBe("has-agents");
      await registry.touch("computer-mono", {
        status: "online",
        seenAt: new Date(fixedNow).toISOString(),
      });
      expect(Date.parse(touchLocalComputer.mock.calls[2]?.[0]?.seen_at)).toBe(
        fixedNow + 3,
      );

      await expect(
        registry.remove({ ...owner, computerId: "computer-mono" }),
      ).resolves.toBe("removed");
      await registry.connect({
        computerId: "computer-mono",
        owner,
        credentialGeneration: 1,
        hello: hello(),
        status: "offline",
      });
      expect(Date.parse(connectLocalComputer.mock.calls[1]?.[0]?.seen_at)).toBe(
        fixedNow,
      );

      await registry.touch("computer-mono", {
        status: "online",
        seenAt: new Date(fixedNow).toISOString(),
      });
      await expect(
        registry.remove({ ...owner, computerId: "computer-mono" }),
      ).resolves.toBe("already-removed");
      await registry.connect({
        computerId: "computer-mono",
        owner,
        credentialGeneration: 2,
        hello: hello(),
        status: "offline",
      });
      expect(Date.parse(connectLocalComputer.mock.calls[2]?.[0]?.seen_at)).toBe(
        fixedNow,
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("propagates TeamHub connect prompt feature flags to served static prefixes", async () => {
    let flags: {
      connectedApps: boolean;
      permissionReview: boolean;
      voicePrefix?: LiveVoicePrefix;
    } = { connectedApps: false, permissionReview: true };
    const inner = testRegistryOf(
      createTestRunnerGateway({ heartbeatIntervalMs: 1_000 }),
    );
    const registry = {
      ...inner,
      connect: async (input: Parameters<typeof inner.connect>[0]) => ({
        ...(await inner.connect(input)),
        ...flags,
      }),
    };
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      computerRegistry: registry,
      contextContent: {
        publicOrigin: "https://agent.example",
        signingKey: "k".repeat(32),
      },
    });

    const fetchPrefixes = async (epoch: number, query = "") => {
      const content = gateway.contextViewContent;
      expect(content).toBeDefined();
      const baseUrl = content!.contentUrl("runner-local", epoch);
      const token = baseUrl.slice(baseUrl.lastIndexOf("/") + 1);
      const response = await content!.handle(
        token,
        "static-prefixes",
        "v1",
        new Request(`${baseUrl}/static-prefixes/v1${query}`),
      );
      expect(response.status).toBe(200);
      return (await response.json()) as {
        voice?: { instructions: string; anchor: string };
        prefixes: {
          meta: { full: string; compact: string; minimal: string };
          alter_ego: { full: string; compact: string; minimal: string };
        };
      };
    };

    const conn1 = await acceptReadyConnection(gateway, new RecordingPeer());
    const first = await fetchPrefixes(1);
    expect(first.prefixes).toEqual(
      renderStaticPrefixBundle({
        connectedApps: false,
        permissionReview: true,
        shellDialect: "posix",
      }).prefixes,
    );
    expect(first.prefixes.meta.full).toContain("<tool-approval-protocol>");
    conn1.disconnect();

    expect(first).not.toHaveProperty("voice");

    flags = {
      connectedApps: true,
      permissionReview: false,
      voicePrefix: {
        instructions: "Rules.\n## Call Context",
        anchor: "## Call Context",
        tools: [],
      },
    };
    const conn2 = await acceptReadyConnection(gateway, new RecordingPeer());
    const second = await fetchPrefixes(2);
    expect(second.prefixes).toEqual(
      renderStaticPrefixBundle({
        connectedApps: true,
        permissionReview: false,
        shellDialect: "posix",
      }).prefixes,
    );
    expect(second.prefixes.meta.full).not.toContain("<tool-approval-protocol>");
    expect(second.prefixes.meta.full).not.toBe(first.prefixes.meta.full);
    expect(second.voice).toMatchObject({ anchor: "## Call Context" });
    conn2.disconnect();

    const winConn = await acceptReadyConnection(gateway, new RecordingPeer(), {
      ...hello(),
      platform: "win32",
    });
    const windowsFallback = await fetchPrefixes(3);
    expect(windowsFallback.prefixes).toEqual(
      renderStaticPrefixBundle({
        connectedApps: true,
        permissionReview: false,
        shellDialect: "windows-pi",
      }).prefixes,
    );
    expect(windowsFallback.prefixes.meta.full).toContain("powershell");
    expect(windowsFallback.prefixes.meta.full).not.toContain("<<'EOF'");
    winConn.disconnect();

    const winBashPeer = new RecordingPeer();
    const winBashConn = await acceptReadyConnection(gateway, winBashPeer, {
      ...hello(),
      platform: "win32",
    });
    const welcome = winBashPeer.sent.find(
      (frame) => frame.type === "runner.welcome",
    );
    expect(welcome?.service_features).toContain("windows_git_bash");
    const beforeBashReport = await fetchPrefixes(4);
    expect(beforeBashReport.prefixes).toEqual(
      renderStaticPrefixBundle({
        connectedApps: true,
        permissionReview: false,
        shellDialect: "windows-pi",
      }).prefixes,
    );
    // Warm-up requests carrying ?windows_git_bash=1 never race WebSocket diagnostics.
    const explicitQueryDualShell = await fetchPrefixes(
      4,
      "?windows_git_bash=1",
    );
    expect(explicitQueryDualShell.prefixes).toEqual(
      renderStaticPrefixBundle({
        connectedApps: true,
        permissionReview: false,
        shellDialect: "posix",
      }).prefixes,
    );
    await winBashConn.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "runner-local",
      sent_at: "2026-07-29T00:00:15.000Z",
      revision: 1,
      runtime_diagnostics: runtimeDiagnostics({ ready: ["pi"] }),
      windows_git_bash: true,
    });
    const windowsDualShell = await fetchPrefixes(4);
    expect(windowsDualShell.prefixes).toEqual(
      renderStaticPrefixBundle({
        connectedApps: true,
        permissionReview: false,
        shellDialect: "posix",
      }).prefixes,
    );
    expect(windowsDualShell.prefixes.meta.full).toContain("<<'EOF'");
    expect(windowsDualShell.prefixes.alter_ego.minimal).toContain("find -L");
    winBashConn.disconnect();

    // Reconnecting the same Windows Computer preserves windowsGitBash immediately.
    const reconnectedWinBash = await acceptReadyConnection(
      gateway,
      new RecordingPeer(),
      {
        ...hello(),
        platform: "win32",
      },
    );
    expect(gateway.localComputerHasWindowsGitBash("runner-local")).toBe(true);
    const reconnectedPrefixes = await fetchPrefixes(5);
    expect(reconnectedPrefixes.prefixes).toEqual(windowsDualShell.prefixes);
    // Warm-up requests carrying ?windows_git_bash=0 override cached true immediately.
    const explicitQueryFallback = await fetchPrefixes(5, "?windows_git_bash=0");
    expect(explicitQueryFallback.prefixes).toEqual(beforeBashReport.prefixes);
    // Post-welcome windows_git_bash=false resets both the live connection and cached value.
    await reconnectedWinBash.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "runner-local",
      sent_at: "2026-07-29T00:00:25.000Z",
      revision: 1,
      runtime_diagnostics: runtimeDiagnostics({ ready: ["pi"] }),
      windows_git_bash: false,
    });
    expect(gateway.localComputerHasWindowsGitBash("runner-local")).toBe(false);
    const resetPrefixes = await fetchPrefixes(5);
    expect(resetPrefixes.prefixes).toEqual(beforeBashReport.prefixes);
    reconnectedWinBash.disconnect();

    // Subsequent same-version reconnect retains the reset false value.
    const afterResetReconnect = await acceptReadyConnection(
      gateway,
      new RecordingPeer(),
      {
        ...hello(),
        platform: "win32",
      },
    );
    expect(gateway.localComputerHasWindowsGitBash("runner-local")).toBe(false);
    const afterResetPrefixes = await fetchPrefixes(6);
    expect(afterResetPrefixes.prefixes).toEqual(beforeBashReport.prefixes);
    afterResetReconnect.disconnect();
  });

  it("evicts expired and over-capacity per-runner metadata and clears caches on close()", async () => {
    let nowMs = 1_700_000_000_000;
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      now: () => nowMs,
      localComputerReconnectWaitMs: 30_000,
      runnerMetadataTtlMs: 60_000,
      maxCachedRunnerMetadata: 2,
    });

    const connectWinRunner = async (runnerId: string) => {
      const peer = new RecordingPeer();
      const connection = await gateway.acceptConnection(
        { ...authenticatedPrincipal(), runnerId },
        {
          ...hello(),
          runner_id: runnerId,
          platform: "win32",
        },
        peer,
      );
      return { connection, peer };
    };

    const reportGitBash = async (
      connection: RunnerGatewayConnection,
      runnerId: string,
      enabled: boolean,
    ) => {
      await connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: runnerId,
        sent_at: "2026-07-29T00:00:15.000Z",
        revision: 1,
        runtime_diagnostics: runtimeDiagnostics({ ready: ["pi"] }),
        windows_git_bash: enabled,
      });
    };

    // Advance past startup reconnect window so only #lastDisconnectedAtMs drives reconnect waits.
    nowMs += 40_000;

    // 1. Capacity eviction (LRU cap = 2) on #lastWindowsGitBash and #lastDisconnectedAtMs.
    const r1 = await connectWinRunner("runner-1");
    await reportGitBash(r1.connection, "runner-1", true);
    r1.connection.disconnect();

    nowMs += 1_000;
    const r2 = await connectWinRunner("runner-2");
    await reportGitBash(r2.connection, "runner-2", true);
    r2.connection.disconnect();

    nowMs += 1_000;
    const r3 = await connectWinRunner("runner-3");
    await reportGitBash(r3.connection, "runner-3", true);
    r3.connection.disconnect();

    // runner-1 was evicted from #lastDisconnectedAtMs (LRU cap 2), so reconnect wait returns immediately.
    const abortR1 = new AbortController();
    await expect(
      gateway.awaitLocalComputerReconnect("runner-1", abortR1.signal),
    ).resolves.toBeUndefined();

    // runner-2 and runner-3 are still within reconnect window and retained in #lastDisconnectedAtMs.
    const abortR2 = new AbortController();
    const waitR2 = gateway.awaitLocalComputerReconnect(
      "runner-2",
      abortR2.signal,
    );
    abortR2.abort(new Error("still-waiting"));
    await expect(waitR2).rejects.toThrow("still-waiting");

    // runner-1 was evicted from #lastWindowsGitBash while runner-2 and runner-3 remain cached.
    const r1Reconnected = await connectWinRunner("runner-1");
    expect(gateway.localComputerHasWindowsGitBash("runner-1")).toBe(false);
    r1Reconnected.connection.disconnect();

    const r2Reconnected = await connectWinRunner("runner-2");
    expect(gateway.localComputerHasWindowsGitBash("runner-2")).toBe(true);
    r2Reconnected.connection.disconnect();

    const r3Reconnected = await connectWinRunner("runner-3");
    expect(gateway.localComputerHasWindowsGitBash("runner-3")).toBe(true);

    // 2. Staying connected longer than TTL preserves windowsGitBash across a subsequent quick reconnect.
    nowMs += 100_000; // > 60_000ms TTL while r3 is still connected
    r3Reconnected.connection.disconnect();
    nowMs += 5_000; // 5s after disconnect (< 60_000ms TTL)
    const r3QuickReconnect = await connectWinRunner("runner-3");
    expect(gateway.localComputerHasWindowsGitBash("runner-3")).toBe(true);
    r3QuickReconnect.connection.disconnect();

    // 3. TTL expiration (> 60_000ms after disconnect) evicts #lastWindowsGitBash.
    nowMs += 60_001;
    const r3ExpiredReconnect = await connectWinRunner("runner-3");
    expect(gateway.localComputerHasWindowsGitBash("runner-3")).toBe(false);

    // 4. close() disconnects active runners and clears cached per-runner metadata
    // without resetting monotonic connection_epoch values.
    const welcomeBeforeClose = r3ExpiredReconnect.peer.sent.find(
      (frame) => frame.type === "runner.welcome",
    );
    expect(welcomeBeforeClose?.connection_epoch).toBeGreaterThan(1);
    await reportGitBash(r3ExpiredReconnect.connection, "runner-3", true);
    expect(gateway.localComputerHasWindowsGitBash("runner-3")).toBe(true);
    gateway.close();
    expect(gateway.localComputerPlatform("runner-3")).toBeUndefined();
    expect(gateway.localComputerHasWindowsGitBash("runner-3")).toBe(false);

    gateway.openConnections();
    const r3AfterClose = await connectWinRunner("runner-3");
    expect(gateway.localComputerHasWindowsGitBash("runner-3")).toBe(false);
    const welcomeAfterClose = r3AfterClose.peer.sent.find(
      (frame) => frame.type === "runner.welcome",
    );
    expect(welcomeAfterClose?.connection_epoch).toBeGreaterThan(
      welcomeBeforeClose!.connection_epoch,
    );
    r3AfterClose.connection.disconnect();
  });

  it("never resets connection_epoch after offline TTL expiry while an accepted Operation is retained (#698)", async () => {
    for (const runnerMetadataTtlMs of [60_000, 0]) {
      let nowMs = 1_700_000_000_000;
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 60_000,
        now: () => nowMs,
        createId: sequenceIds(),
        runnerMetadataTtlMs,
        maxCachedRunnerMetadata: 10,
      });
      try {
        const peer1 = new RecordingPeer();
        const conn1 = await acceptReadyConnection(gateway, peer1);
        const welcome1 = peer1.sent.find(
          (frame) => frame.type === "runner.welcome",
        );
        expect(welcome1?.connection_epoch).toBe(1);

        const operation = await gateway.startOperation(sessionTarget());
        void operation.result.catch(() => undefined);
        const start1 = peer1.sent.find(
          (frame): frame is OperationStart => frame.type === "operation.start",
        );
        expect(start1?.connection_epoch).toBe(1);

        await conn1.receive(
          event(start1!, 1, {
            type: "operation.accepted",
            command_id: start1!.command_id,
            runner_pid: 100,
          }),
        );
        conn1.disconnect();

        // Expire per-runner metadata TTL while the accepted Operation remains retained.
        nowMs += runnerMetadataTtlMs + 1;

        // Simulate a crashed and restarted Daemon reconnecting with an empty active_operations inventory.
        const peer2 = new RecordingPeer();
        const conn2 = await acceptReadyConnection(gateway, peer2, {
          ...hello(),
          active_operations: [],
        });
        const welcome2 = peer2.sent.find(
          (frame) => frame.type === "runner.welcome",
        );
        const start2 = peer2.sent.find(
          (frame): frame is OperationStart => frame.type === "operation.start",
        );
        expect(welcome2?.connection_epoch).toBeGreaterThan(
          start1!.connection_epoch,
        );
        expect(start2).toMatchObject({
          operation_id: start1!.operation_id,
          command_id: start1!.command_id,
          connection_epoch: start1!.connection_epoch,
        });
        expect(welcome2!.connection_epoch).not.toBe(start2!.connection_epoch);
        conn2.disconnect();
      } finally {
        gateway.close();
      }
    }
  });

  it("never resets connection_epoch after offline LRU eviction at 0ms elapsed (#698)", async () => {
    const fixedNowMs = 1_700_000_000_000;
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 60_000,
      now: () => fixedNowMs,
      createId: sequenceIds(),
      runnerMetadataTtlMs: 60_000,
      maxCachedRunnerMetadata: 1,
    });
    try {
      const peer1 = new RecordingPeer();
      const conn1 = await acceptReadyConnection(gateway, peer1, {
        ...hello(),
        platform: "win32",
      });
      await conn1.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-07-29T00:00:15.000Z",
        revision: 1,
        runtime_diagnostics: runtimeDiagnostics({ ready: ["codex", "pi"] }),
        windows_git_bash: true,
      });

      const operation = await gateway.startOperation(sessionTarget());
      void operation.result.catch(() => undefined);
      const start1 = peer1.sent.find(
        (frame): frame is OperationStart => frame.type === "operation.start",
      );
      expect(start1?.connection_epoch).toBe(1);

      await conn1.receive(
        event(start1!, 1, {
          type: "operation.accepted",
          command_id: start1!.command_id,
          runner_pid: 100,
        }),
      );
      conn1.disconnect();

      // At 0ms elapsed, churn other runners to evict runner-local from every LRU-bounded metadata cache.
      for (const otherId of ["runner-2", "runner-3"]) {
        const otherPeer = new RecordingPeer();
        const otherConn = await gateway.acceptConnection(
          { ...authenticatedPrincipal(), runnerId: otherId },
          { ...hello(), runner_id: otherId, platform: "win32" },
          otherPeer,
        );
        await otherConn.receive({
          type: "runner.runtime_diagnostics",
          protocol_version: "2",
          runner_id: otherId,
          sent_at: "2026-07-29T00:00:15.000Z",
          revision: 1,
          runtime_diagnostics: runtimeDiagnostics({ ready: ["codex", "pi"] }),
          windows_git_bash: true,
        });
        otherConn.disconnect();
      }

      // Reconnect runner-local at 0ms elapsed with active_operations: [] (restarted Daemon).
      const peer2 = new RecordingPeer();
      const conn2 = await acceptReadyConnection(gateway, peer2, {
        ...hello(),
        platform: "win32",
        active_operations: [],
      });
      // Metadata cache was indeed evicted by LRU cap 1, while connection_epoch stays strictly monotonic.
      expect(gateway.localComputerHasWindowsGitBash("runner-local")).toBe(
        false,
      );
      const welcome2 = peer2.sent.find(
        (frame) => frame.type === "runner.welcome",
      );
      const start2 = peer2.sent.find(
        (frame): frame is OperationStart => frame.type === "operation.start",
      );
      expect(welcome2?.connection_epoch).toBeGreaterThan(
        start1!.connection_epoch,
      );
      expect(start2).toMatchObject({
        operation_id: start1!.operation_id,
        command_id: start1!.command_id,
        connection_epoch: start1!.connection_epoch,
      });
      expect(welcome2!.connection_epoch).not.toBe(start2!.connection_epoch);
      conn2.disconnect();
    } finally {
      gateway.close();
    }
  });

  it("never resets connection_epoch on connected ReplaceConnection under maxCachedRunnerMetadata = 1 (#698)", async () => {
    const fixedNowMs = 1_700_000_000_000;
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 60_000,
      now: () => fixedNowMs,
      createId: sequenceIds(),
      runnerMetadataTtlMs: 60_000,
      maxCachedRunnerMetadata: 1,
    });
    try {
      const peer1 = new RecordingPeer();
      const conn1 = await acceptReadyConnection(gateway, peer1);
      const welcome1 = peer1.sent.find(
        (frame) => frame.type === "runner.welcome",
      );
      expect(welcome1?.connection_epoch).toBe(1);

      const operation = await gateway.startOperation(sessionTarget());
      void operation.result.catch(() => undefined);
      const start1 = peer1.sent.find(
        (frame): frame is OperationStart => frame.type === "operation.start",
      );
      expect(start1?.connection_epoch).toBe(1);
      await conn1.receive(
        event(start1!, 1, {
          type: "operation.accepted",
          command_id: start1!.command_id,
          runner_pid: 100,
        }),
      );

      // Connect a second runner while runner-local stays connected (over capacity 2 > 1).
      const otherPeer1 = new RecordingPeer();
      const otherConn1 = await gateway.acceptConnection(
        { ...authenticatedPrincipal(), runnerId: "runner-2" },
        { ...hello(), runner_id: "runner-2" },
        otherPeer1,
      );
      const otherWelcome1 = otherPeer1.sent.find(
        (frame) => frame.type === "runner.welcome",
      );
      expect(otherWelcome1?.connection_epoch).toBeGreaterThan(
        welcome1!.connection_epoch,
      );

      // ReplaceConnection on runner-local while conn1 is still live (simulating crashed Daemon reconnecting).
      const peer2 = new RecordingPeer();
      const conn2 = await acceptReadyConnection(gateway, peer2, {
        ...hello(),
        active_operations: [],
      });
      expect(peer1.closed).toContainEqual({
        code: 1012,
        reason: "Runner connection replaced",
      });
      const welcome2 = peer2.sent.find(
        (frame) => frame.type === "runner.welcome",
      );
      const start2 = peer2.sent.find(
        (frame): frame is OperationStart => frame.type === "operation.start",
      );
      expect(welcome2?.connection_epoch).toBeGreaterThan(
        otherWelcome1!.connection_epoch,
      );
      expect(start2).toMatchObject({
        operation_id: start1!.operation_id,
        command_id: start1!.command_id,
        connection_epoch: start1!.connection_epoch,
      });
      expect(welcome2!.connection_epoch).not.toBe(start2!.connection_epoch);

      // ReplaceConnection on runner-2 must also strictly advance its epoch.
      const otherPeer2 = new RecordingPeer();
      const otherConn2 = await gateway.acceptConnection(
        { ...authenticatedPrincipal(), runnerId: "runner-2" },
        { ...hello(), runner_id: "runner-2" },
        otherPeer2,
      );
      const otherWelcome2 = otherPeer2.sent.find(
        (frame) => frame.type === "runner.welcome",
      );
      expect(otherWelcome2?.connection_epoch).toBeGreaterThan(
        welcome2!.connection_epoch,
      );

      conn1.disconnect();
      conn2.disconnect();
      otherConn1.disconnect();
      otherConn2.disconnect();
    } finally {
      gateway.close();
    }
  });

  it("keeps connection_epoch strictly monotonic across high runner churn, outdated welcomes, removeLocalComputer, and close() while bounding metadata caches (#698)", async () => {
    let nowMs = 1_700_000_000_000;
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 60_000,
      now: () => nowMs,
      createId: sequenceIds(),
      localComputerReconnectWaitMs: 30_000,
      runnerMetadataTtlMs: 0,
      maxCachedRunnerMetadata: 2,
    });
    try {
      // Advance past startup reconnect wait window.
      nowMs += 40_000;

      let previousEpoch = 0;

      // 1. acceptOutdatedComputer consumes a monotonic epoch before normal admission.
      const outdatedWelcome = await gateway.acceptOutdatedComputer(
        { ...authenticatedPrincipal(), runnerId: "churn-0" },
        { protocolVersion: "1.2", daemonVersion: "0.42.0" },
      );
      expect(outdatedWelcome.connection_epoch).toBeGreaterThan(previousEpoch);
      previousEpoch = outdatedWelcome.connection_epoch;

      // 2. High churn of 50 distinct disconnected runners: epochs strictly increase while metadata stays bounded.
      for (let idx = 0; idx < 50; idx += 1) {
        const runnerId = `churn-${idx}`;
        const peer = new RecordingPeer();
        const conn = await gateway.acceptConnection(
          { ...authenticatedPrincipal(), runnerId },
          { ...hello(), runner_id: runnerId, platform: "win32" },
          peer,
        );
        const welcome = peer.sent.find(
          (frame) => frame.type === "runner.welcome",
        );
        expect(welcome?.connection_epoch).toBe(previousEpoch + 1);
        previousEpoch = welcome!.connection_epoch;
        await conn.receive({
          type: "runner.runtime_diagnostics",
          protocol_version: "2",
          runner_id: runnerId,
          sent_at: "2026-07-29T00:00:15.000Z",
          revision: 1,
          runtime_diagnostics: runtimeDiagnostics({ ready: ["pi"] }),
          windows_git_bash: true,
        });
        conn.disconnect();
      }

      // Early churned runner metadata was evicted by maxCachedRunnerMetadata = 2.
      await expect(
        gateway.awaitLocalComputerReconnect(
          "churn-0",
          new AbortController().signal,
        ),
      ).resolves.toBeUndefined();
      const churn0Peer = new RecordingPeer();
      const churn0Conn = await gateway.acceptConnection(
        { ...authenticatedPrincipal(), runnerId: "churn-0" },
        { ...hello(), runner_id: "churn-0", platform: "win32" },
        churn0Peer,
      );
      expect(gateway.localComputerHasWindowsGitBash("churn-0")).toBe(false);
      const churn0Welcome = churn0Peer.sent.find(
        (frame) => frame.type === "runner.welcome",
      );
      expect(churn0Welcome?.connection_epoch).toBe(previousEpoch + 1);
      previousEpoch = churn0Welcome!.connection_epoch;
      churn0Conn.disconnect();

      // 3. removeLocalComputer + re-connecting the same computerId never resets connection_epoch.
      await gateway.removeLocalComputer({
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "churn-0",
      });
      const postRemovePeer = new RecordingPeer();
      const postRemoveConn = await gateway.acceptConnection(
        { ...authenticatedPrincipal(), runnerId: "churn-0" },
        { ...hello(), runner_id: "churn-0", platform: "win32" },
        postRemovePeer,
      );
      const postRemoveWelcome = postRemovePeer.sent.find(
        (frame) => frame.type === "runner.welcome",
      );
      expect(postRemoveWelcome?.connection_epoch).toBe(previousEpoch + 1);
      previousEpoch = postRemoveWelcome!.connection_epoch;
      postRemoveConn.disconnect();

      // 4. close() + openConnections() with a retained accepted Operation never collides epochs.
      const opPeer1 = new RecordingPeer();
      const opConn1 = await acceptReadyConnection(gateway, opPeer1);
      const opWelcome1 = opPeer1.sent.find(
        (frame) => frame.type === "runner.welcome",
      );
      expect(opWelcome1?.connection_epoch).toBe(previousEpoch + 1);
      previousEpoch = opWelcome1!.connection_epoch;

      const operation = await gateway.startOperation(sessionTarget());
      void operation.result.catch(() => undefined);
      const start1 = opPeer1.sent.find(
        (frame): frame is OperationStart => frame.type === "operation.start",
      );
      expect(start1?.connection_epoch).toBe(previousEpoch);
      await opConn1.receive(
        event(start1!, 1, {
          type: "operation.accepted",
          command_id: start1!.command_id,
          runner_pid: 100,
        }),
      );

      gateway.close();
      gateway.openConnections();

      const opPeer2 = new RecordingPeer();
      const opConn2 = await acceptReadyConnection(gateway, opPeer2, {
        ...hello(),
        active_operations: [],
      });
      const opWelcome2 = opPeer2.sent.find(
        (frame) => frame.type === "runner.welcome",
      );
      const start2 = opPeer2.sent.find(
        (frame): frame is OperationStart => frame.type === "operation.start",
      );
      expect(opWelcome2?.connection_epoch).toBe(previousEpoch + 1);
      expect(start2).toMatchObject({
        operation_id: start1!.operation_id,
        command_id: start1!.command_id,
        connection_epoch: start1!.connection_epoch,
      });
      expect(opWelcome2!.connection_epoch).not.toBe(start2!.connection_epoch);
      opConn2.disconnect();
    } finally {
      gateway.close();
    }
  });

  it("pauses new Operation capacity and model_invoke admissions while runner.heartbeat reports draining=true", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 60_000,
      createId: sequenceIds(),
    });
    try {
      const peer = new RecordingPeer();
      const connection = await acceptReadyConnection(gateway, peer, {
        ...hello(),
        runtime_diagnostics: runtimeDiagnostics({ link: "api" }),
      });
      const welcome = peer.sent.find(
        (frame) => frame.type === "runner.welcome",
      );
      expect(welcome?.service_features).toContain("runner_draining");

      // Engage the update drain fence via runner.heartbeat.
      await connection.receive({
        type: "runner.heartbeat",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-12-12T06:00:00.000Z",
        active_operation_ids: [],
        draining: true,
      });

      // Model invocations short-circuit cleanly without sending to the Daemon.
      const sentBefore = peer.sent.length;
      const invokeOutcome = await gateway.invokeModel("runner-local", {
        tenantId: "tenant-acme",
        ownerActorId: "human-alice",
        agentId: "agent-another-me",
        runtimeType: "codex",
        mode: "structured",
        reasoningEffort: "low",
        input: "Notes",
        timeoutMs: 60_000,
        queue: { priority: 2, kind: "memory", key: "memory:drain-test" },
        signal: new AbortController().signal,
      });
      expect(invokeOutcome).toEqual({
        outcome: "unavailable",
        duration_ms: 0,
        reason: "Local Computer Daemon is draining",
      });
      expect(peer.sent).toHaveLength(sentBefore);

      // New Operation capacity waits cleanly instead of claiming or failing.
      const queueWaits: number[] = [];
      let acquired = false;
      const permitPromise = gateway
        .acquireOperationCapacity(
          runTarget(),
          new AbortController().signal,
          (ahead) => queueWaits.push(ahead),
        )
        .then((permit) => {
          acquired = true;
          return permit;
        });

      await vi.waitFor(() => expect(queueWaits).toEqual([1]));
      expect(acquired).toBe(false);

      // Clearing draining=false wakes waiting capacity immediately.
      await connection.receive({
        type: "runner.heartbeat",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-12-12T06:00:01.000Z",
        active_operation_ids: [],
        draining: false,
      });

      const permit = await permitPromise;
      expect(acquired).toBe(true);
      expect(queueWaits).toEqual([1, 0]);
      permit.release();
      connection.disconnect();
    } finally {
      gateway.close();
    }
  });

  it("emits ordered per-runtime ready notifications strictly after touch/snapshot/refresh and only on unready->ready transitions", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 60_000 });
    const registry = testRegistryOf(gateway);
    const peer = new RecordingPeer();
    const events: string[] = [];
    const readyCalls: Array<{
      computerId: string;
      runtimeTypes?: readonly string[];
    }> = [];
    const unsubscribe = gateway.subscribeLocalComputerReady(
      (computerId, runtimeTypes) => {
        events.push(`ready:${(runtimeTypes ?? ["*"]).join(",")}`);
        readyCalls.push({ computerId, runtimeTypes });
      },
    );
    try {
      const [codexDiag, claudeDiag, piDiag] = runtimeDiagnostics({
        ready: ["codex", "pi"],
        authenticationRequired: ["claude"],
      });
      // pi starts ready with an explicit empty model catalog -> NOT execution ready.
      piDiag.models = [];
      const connection = await acceptReadyConnection(gateway, peer, {
        ...hello(),
        runtimes: ["codex", "claude", "pi"],
        runtime_diagnostics: [
          codexDiag,
          claudeDiag,
          piDiag,
          {
            type: "antigravity",
            status: "error",
            protocol: "acp",
            checked_at: "2026-07-29T00:00:00.000Z",
            models: [],
            error: {
              code: "RUNTIME_DIAGNOSTIC_FAILED",
              message: "Antigravity catalog empty",
            },
          },
        ],
      });
      readyCalls.length = 0;
      events.length = 0;

      expect(
        gateway.isLocalRuntimeExecutionReady("runner-local", "codex"),
      ).toBe(true);
      expect(gateway.isLocalRuntimeExecutionReady("runner-local", "pi")).toBe(
        false,
      );
      expect(
        gateway.isLocalRuntimeExecutionReady("runner-local", "claude"),
      ).toBe(false);
      expect(
        gateway.isLocalRuntimeExecutionReady("runner-local", "antigravity"),
      ).toBe(false);

      // Spy on touch and peer.send to assert strict ordering before ready notification.
      const originalTouch = registry.touch.bind(registry);
      vi.spyOn(registry, "touch").mockImplementation(async (...args) => {
        await originalTouch(...args);
        events.push("touch");
      });
      const originalSend = peer.send.bind(peer);
      vi.spyOn(peer, "send").mockImplementation((frame) => {
        if (frame.type === "runtime.registration.snapshot") {
          events.push("snapshot");
        }
        return originalSend(frame);
      });

      // 1) Steady-state / downgrade (codex ready -> error): MUST NOT notify ready.
      const [codexErr, claudeAuth, piEmpty] = runtimeDiagnostics({
        ready: ["pi"],
        authenticationRequired: ["claude"],
      });
      codexErr.status = "error";
      codexErr.error = {
        code: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "codex degraded",
      };
      piEmpty.models = [];
      await connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-07-29T00:00:10.000Z",
        revision: 2,
        runtime_diagnostics: [codexErr, claudeAuth, piEmpty],
      });
      expect(readyCalls).toEqual([]);
      expect(
        gateway.isLocalRuntimeExecutionReady("runner-local", "codex"),
      ).toBe(false);

      // 2) Transitions: claude (auth_required -> ready), pi (models:[] -> [m]),
      //    antigravity (error -> ready); codex remains error.
      events.length = 0;
      const [codexStillErr, claudeReady, piReady] = runtimeDiagnostics({
        ready: ["claude", "pi"],
      });
      codexStillErr.status = "error";
      codexStillErr.error = {
        code: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "codex degraded",
      };
      piReady.models = [
        { id: "pi-default", label: "Pi Default", allowed_reasoning_effort: [] },
      ];
      await connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-07-29T00:00:20.000Z",
        revision: 3,
        runtime_diagnostics: [
          codexStillErr,
          claudeReady,
          piReady,
          {
            type: "antigravity",
            status: "ready",
            protocol: "acp",
            checked_at: "2026-07-29T00:00:20.000Z",
            models: [
              { id: "ag-pro", label: "AG Pro", allowed_reasoning_effort: [] },
            ],
          },
        ],
      });

      expect(readyCalls).toHaveLength(1);
      expect(readyCalls[0]?.computerId).toBe("runner-local");
      expect([...(readyCalls[0]?.runtimeTypes ?? [])].sort()).toEqual([
        "antigravity",
        "claude",
        "pi",
      ]);
      // Ready notification MUST come strictly after touch and registration snapshot.
      const touchIdx = events.indexOf("touch");
      const snapshotIdx = events.indexOf("snapshot");
      const readyIdx = events.findIndex((entry) => entry.startsWith("ready:"));
      expect(touchIdx).toBeGreaterThanOrEqual(0);
      expect(snapshotIdx).toBeGreaterThan(touchIdx);
      expect(readyIdx).toBeGreaterThan(snapshotIdx);

      // 3) Repeat identical diagnostics -> zero duplicate ready notifications.
      readyCalls.length = 0;
      await connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-07-29T00:00:30.000Z",
        revision: 4,
        runtime_diagnostics: [
          codexStillErr,
          claudeReady,
          piReady,
          {
            type: "antigravity",
            status: "ready",
            protocol: "acp",
            checked_at: "2026-07-29T00:00:30.000Z",
            models: [
              { id: "ag-pro", label: "AG Pro", allowed_reasoning_effort: [] },
            ],
          },
        ],
      });
      expect(readyCalls).toEqual([]);
      connection.disconnect();
    } finally {
      unsubscribe();
      gateway.close();
    }
  });
});
