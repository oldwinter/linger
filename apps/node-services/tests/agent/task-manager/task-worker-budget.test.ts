import { describe, expect, it, vi } from "vitest";

import { createTaskWorker } from "../../../src/agent/task-manager/index.js";
import {
  cancelLocalRunMock,
  cancelTrustedTurnMock,
  execution,
  participant,
  scriptedClient,
  step,
  submitEffect,
} from "./task-worker-fixtures.js";

describe("Task Worker", () => {
  it("leaves the pending turn untouched when TeamHub parks it for budget", async () => {
    const pending = submitEffect({
      id: "effect-budget",
      recipients: ["actor-result"],
      inputManifest: { room_id: "room-task" },
      messageId: "message-budget",
      text: "Continue research",
      routed: true,
    });
    const initial = execution({
      participants: [participant("actor-result", "agent-result")],
      effects: [pending],
    });
    const scripted = scriptedClient(initial, [
      step("begin_effect_dispatch", initial, true),
    ]);
    const submitTrustedTurn = vi.fn();
    const worker = createTaskWorker({
      client: scripted.client,
      agentManager: {
        steerActiveTurn: vi.fn(async () => null),
        cancelLocalRun: cancelLocalRunMock(),
        cancelTrustedTurn: cancelTrustedTurnMock(),
        submitTrustedTurn,
        observeTurn: vi.fn(),
      },
    });
    await expect(worker.runOnce()).resolves.toBe(true);
    expect(scripted.remainingSteps()).toBe(0);
    expect(scripted.transitions).toHaveLength(1);
    expect(submitTrustedTurn).not.toHaveBeenCalled();
  });
});
