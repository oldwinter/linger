import { describe, expect, it, vi } from "vitest";
import {
  allowsPresencePreparation,
  createSessionRevisionTracker,
  isLocalRuntimeExecutionReady,
  isRestartRestoreIneligibleFailure,
  isRestartRestoreRuntimeUnavailableFailure,
  supportsRoomContextPreparation,
} from "../../../src/agent/executor/application.js";
import type { LocalRuntimeSettings } from "../../../src/agent/runtime-settings.js";
import {
  LocalComputerOfflineError,
  LocalRuntimeAdmissionUnavailableError,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import { TeamHubRuntimeStateError } from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import { TeamHubMcpContextResolverError } from "../../../src/agent/executor/teamhub-context-resolvers.js";

describe("Room preparation Runtime eligibility", () => {
  const local: LocalRuntimeSettings = {
    type: "local",
    placement: {
      type: "local",
      computerId: "computer-ready",
      tenantId: "tenant-1",
      ownerActorId: "owner-1",
      runtimeType: "codex",
      workspaceGrantId: "grant-1",
      assignmentRevision: 1,
    },
  };

  it("prepares Local Codex only when its connected daemon guarantees durable empty sessions", () => {
    expect(supportsRoomContextPreparation(local)).toBe(false);
    expect(supportsRoomContextPreparation(local, {})).toBe(false);
    const supportsDurableCodexSession = vi.fn(() => false);
    expect(
      supportsRoomContextPreparation(local, { supportsDurableCodexSession }),
    ).toBe(false);
    supportsDurableCodexSession.mockReturnValue(true);
    expect(
      supportsRoomContextPreparation(local, { supportsDurableCodexSession }),
    ).toBe(true);
    expect(supportsDurableCodexSession).toHaveBeenLastCalledWith(
      "computer-ready",
    );
    expect(
      supportsRoomContextPreparation(
        { ...local, placement: { ...local.placement, runtimeType: "claude" } },
        { supportsDurableCodexSession },
      ),
    ).toBe(false);
  });

  it("allows presence activation only for Meta Contexts on an execution-ready Computer", () => {
    const meta = {
      kind: "meta",
      agentId: "agent-1",
      roomId: "room-1",
    } as const;
    const claude = {
      ...local,
      placement: { ...local.placement, runtimeType: "claude" as const },
    };
    const isLocalComputerExecutionReady = vi.fn(() => true);
    const gateway = { isLocalComputerExecutionReady };

    expect(
      allowsPresencePreparation({ ref: meta, runtime: claude }, gateway),
    ).toBe(true);
    expect(isLocalComputerExecutionReady).toHaveBeenLastCalledWith(
      "computer-ready",
    );
    // A non-Meta Context is never pre-activated.
    expect(
      allowsPresencePreparation(
        {
          ref: { kind: "alter_ego", agentId: "agent-1", taskId: "task-1" },
          runtime: claude,
        },
        gateway,
      ),
    ).toBe(false);
    // Codex defers its thread to the first run.start like every Runtime.
    expect(
      allowsPresencePreparation({ ref: meta, runtime: local }, gateway),
    ).toBe(true);
    // An offline Computer, or a gateway without the readiness check, is never woken.
    isLocalComputerExecutionReady.mockReturnValue(false);
    expect(
      allowsPresencePreparation({ ref: meta, runtime: claude }, gateway),
    ).toBe(false);
    expect(allowsPresencePreparation({ ref: meta, runtime: claude })).toBe(
      false,
    );
  });

  it("tracks session revisions only for Meta Contexts with owner-checked cleanup", () => {
    const tracker = createSessionRevisionTracker();
    const meta = {
      kind: "meta",
      agentId: "agent-1",
      roomId: "room-1",
    } as const;
    const alterEgo = {
      kind: "alter_ego",
      agentId: "agent-1",
      taskId: "task-1",
    } as const;

    const nonMetaBinding = tracker.bindOwner(alterEgo);
    nonMetaBinding.update("9");
    expect(tracker.read(alterEgo)).toBeUndefined();
    nonMetaBinding.release();

    const first = tracker.bindOwner(meta);
    first.update("1");
    expect(tracker.read(meta)).toBe("1");

    // Rebinding the key transfers ownership; closing the older instance must not evict it.
    const second = tracker.bindOwner(meta);
    second.update("2");
    first.release();
    expect(tracker.read(meta)).toBe("2");

    second.release();
    expect(tracker.read(meta)).toBeUndefined();

    const third = tracker.bindOwner(meta);
    third.update("3");
    tracker.clear();
    expect(tracker.read(meta)).toBeUndefined();
  });

  it("checks runtime readiness when the gateway exposes isLocalComputerRuntimeReady", () => {
    const isLocalComputerExecutionReady = vi.fn(() => true);
    const isLocalComputerRuntimeReady = vi.fn(() => false);
    const gateway = {
      isLocalComputerExecutionReady,
      isLocalComputerRuntimeReady,
    };
    expect(isLocalRuntimeExecutionReady(local, gateway)).toBe(false);
    expect(isLocalComputerRuntimeReady).toHaveBeenLastCalledWith(
      "computer-ready",
      "codex",
    );
    isLocalComputerRuntimeReady.mockReturnValue(true);
    expect(isLocalRuntimeExecutionReady(local, gateway)).toBe(true);
  });

  it("classifies restart-restore 409 conflicts and runtime admission errors accurately", () => {
    const conflict = new TeamHubRuntimeStateError(
      409,
      "Agent Runtime State conflicts with the request",
      "AGENT_RUNTIME_CONFLICT",
      false,
    );
    const mcpConflict = new TeamHubMcpContextResolverError(
      "context_identity_invalid",
      { status: 409, code: "context_identity_invalid" },
    );
    const unavailable = new LocalRuntimeAdmissionUnavailableError();
    const offline = new LocalComputerOfflineError();

    expect(isRestartRestoreIneligibleFailure(conflict)).toBe(true);
    expect(
      isRestartRestoreIneligibleFailure(new AggregateError([conflict])),
    ).toBe(true);
    expect(isRestartRestoreIneligibleFailure(mcpConflict)).toBe(false);
    expect(isRestartRestoreIneligibleFailure(unavailable)).toBe(false);

    expect(isRestartRestoreRuntimeUnavailableFailure(unavailable)).toBe(true);
    expect(
      isRestartRestoreRuntimeUnavailableFailure(
        new AggregateError([unavailable]),
      ),
    ).toBe(true);
    expect(isRestartRestoreRuntimeUnavailableFailure(offline)).toBe(false);
    expect(isRestartRestoreRuntimeUnavailableFailure(conflict)).toBe(false);
  });
});
