import { describe, expect, it, vi } from "vitest";

import type {
  RuntimeStateSchemas,
  TeamHubRuntimeStateClient,
} from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import type { AgentLogger } from "../../../src/agent/observability/agent-log.js";
import { createRuntimeStatusPublisher } from "../../../src/agent/executor/runtime-status.js";
import { projectRunEventToRuntimeStatus } from "../../../src/agent/agent-features/run-status/runtime-status-projection.js";
import { TeamHubRuntimeStateError } from "../../../src/agent/executor/teamhub-runtime-state-client.js";

const contextKey = '["meta","agent_1","room","room-1"]';

describe("TeamHub Runtime status publisher", () => {
  it("opens the Run's status under its epoch and publishes the initial working event", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });

    await publisher.open({
      executionId: "run_1",
      ref: { kind: "meta", agentId: "agent_1", roomId: "room-1" },
      epoch: "agent-epoch-test",
      sourceInboxIds: ["room:room_1", "room:room_1"],
    });

    expect(fixture.openStatus).toHaveBeenCalledWith({
      context_key: contextKey,
      epoch: "agent-epoch-test",
      local_run_id: "run_1",
      initial_source_ids: ["room:room_1"],
    });
    expect(fixture.offers).toEqual([
      {
        command_id: expect.any(String),
        local_run_id: "run_1",
        event: { type: "status.changed", status: "working" },
      },
    ]);
  });

  it("publishes an explicit queued loading_local_model initialStatus when opening early", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });

    await publisher.open({
      ...validOpenInput(),
      initialStatus: {
        type: "status.changed",
        status: "queued",
        stage: "loading_local_model",
      },
    });

    expect(fixture.offers).toEqual([
      {
        command_id: expect.any(String),
        local_run_id: "run_1",
        event: {
          type: "status.changed",
          status: "queued",
          stage: "loading_local_model",
        },
      },
    ]);
  });

  it("publishes each batch in one request", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });
    const session = await publisher.open(validOpenInput());

    await session.publish([
      { type: "status.changed", status: "thinking" },
      { type: "plan.updated", steps: [] },
    ]);

    expect(fixture.batches.map((batch) => batch.events.length)).toEqual([1, 2]);
    expect(fixture.offers.map(({ event }) => event.type)).toEqual([
      "status.changed",
      "status.changed",
      "plan.updated",
    ]);
  });

  it("serializes every batch in publish order", async () => {
    let releaseThinking!: () => void;
    const thinkingGate = new Promise<void>((resolve) => {
      releaseThinking = resolve;
    });
    const fixture = createClientFixture(async (body) => {
      if (
        body.event.type === "status.changed" &&
        body.event.status === "thinking"
      ) {
        await thinkingGate;
      }
    });
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });
    const session = await publisher.open(validOpenInput());

    const thinking = session.publish([
      {
        type: "status.changed",
        status: "thinking",
        title: "Inspecting runtime status",
      },
    ]);
    const plan = session.publish([
      {
        type: "plan.updated",
        explanation: "Next",
        steps: [{ content: "Inspect", status: "in_progress" }],
      },
    ]);
    await Promise.resolve();
    await Promise.resolve();

    expect(fixture.offers.map(({ event }) => event.type)).toEqual([
      "status.changed",
      "status.changed",
    ]);
    releaseThinking();
    await Promise.all([thinking, plan]);
    expect(fixture.offers.map(({ event }) => event.type)).toEqual([
      "status.changed",
      "status.changed",
      "plan.updated",
    ]);
    expect(fixture.offers[1]?.event).toEqual({
      type: "status.changed",
      status: "thinking",
      title: "Inspecting runtime status",
    });
  });

  it.each([
    { details: undefined },
    { details: [{ code: "presentation_activity_lifecycle" }] },
  ])(
    "isolates a conflicting singleton in order with its original command ID ($details)",
    async ({ details }) => {
      const fixture = createClientFixture();
      const { logger, log } = createTestLogger();
      const session = await createRuntimeStatusPublisher({
        client: fixture.client,
        logger,
      }).open({
        ...validOpenInput(),
        initialStatus: { type: "status.changed", status: "queued" },
      });
      const accept = fixture.offerPresentationEvents.getMockImplementation()!;
      fixture.offerPresentationEvents.mockImplementation(async (batch) => {
        if (
          batch.events.some(({ event }) => event.type === "activity.updated")
        ) {
          throw new TeamHubRuntimeStateError(
            409,
            "Conflict",
            "AGENT_RUNTIME_CONFLICT",
            false,
            false,
            details,
          );
        }
        return accept(batch);
      });
      const reconcile = vi.fn(async () => false);
      await session.publish(
        [
          {
            type: "activity.started",
            activityId: "tool",
            kind: "tool",
            title: "Read",
          },
          { type: "activity.updated", activityId: "other", detail: "Progress" },
          {
            type: "activity.finished",
            activityId: "tool",
            outcome: "succeeded",
          },
          { type: "status.changed", status: "working" },
        ],
        reconcile,
      );
      expect(reconcile).toHaveBeenCalledTimes(details === undefined ? 3 : 0);
      const calls = fixture.offerPresentationEvents.mock.calls.map(
        ([batch]) => batch.events,
      );
      const original = calls[0]!;
      expect(new Set(original.map((item) => item.command_id)).size).toBe(4);
      expect(calls).toEqual([
        original,
        original.slice(0, 2),
        [original[0]],
        [original[1]],
        original.slice(2),
      ]);
      expect(fixture.batches.flatMap((batch) => batch.events)).toEqual([
        original[0],
        ...original.slice(2),
      ]);
      expect(log).toHaveBeenCalledExactlyOnceWith(
        "warn",
        "runtime_status.conflicting_event_dropped",
        {
          run_id: "run_1",
          command_id: original[1]!.command_id,
          event_type: "activity.updated",
          activity_id: "other",
        },
      );
    },
  );

  it("rechecks revocation when a bisected offer receives a legacy conflict", async () => {
    const fixture = createClientFixture();
    const session = await createRuntimeStatusPublisher({
      client: fixture.client,
    }).open({
      ...validOpenInput(),
      initialStatus: { type: "status.changed", status: "queued" },
    });
    const legacyConflict = () =>
      new TeamHubRuntimeStateError(409, "Conflict", "AGENT_RUNTIME_CONFLICT");
    const batchConflict = legacyConflict();
    const sliceConflict = legacyConflict();
    fixture.offerPresentationEvents
      .mockRejectedValueOnce(batchConflict)
      .mockRejectedValueOnce(sliceConflict);
    const reconcile = vi
      .fn<(_error: unknown) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    await expect(
      session.publish(
        [
          { type: "plan.updated", steps: [] },
          { type: "status.changed", status: "working" },
        ],
        reconcile,
      ),
    ).rejects.toBe(sliceConflict);
    expect(reconcile.mock.calls).toEqual([[batchConflict], [sliceConflict]]);
    expect(
      fixture.offerPresentationEvents.mock.calls.map(
        ([batch]) => batch.events.length,
      ),
    ).toEqual([2, 1]);
  });

  it.each(["revoked", "no reconciliation"] as const)(
    "rethrows a legacy conflict before bisection (%s)",
    async (mode) => {
      const fixture = createClientFixture();
      const session = await createRuntimeStatusPublisher({
        client: fixture.client,
      }).open({
        ...validOpenInput(),
        initialStatus: { type: "status.changed", status: "queued" },
      });
      const error = new TeamHubRuntimeStateError(
        409,
        "Conflict",
        "AGENT_RUNTIME_CONFLICT",
      );
      fixture.offerPresentationEvents.mockRejectedValue(error);
      const reconcile = vi.fn(async () => true);
      await expect(
        session.publish(
          [
            { type: "plan.updated", steps: [] },
            { type: "status.changed", status: "working" },
          ],
          mode === "revoked" ? reconcile : undefined,
        ),
      ).rejects.toBe(error);
      expect(fixture.offerPresentationEvents).toHaveBeenCalledTimes(1);
      expect(reconcile).toHaveBeenCalledTimes(mode === "revoked" ? 1 : 0);
    },
  );

  it.each([
    [409, "AGENT_RUNTIME_CONFLICT", [{ code: "presentation_log_stopped" }]],
    [409, "AGENT_RUNTIME_CONFLICT", []],
    [
      409,
      "AGENT_RUNTIME_CONFLICT",
      [
        { code: "presentation_activity_lifecycle" },
        { code: "presentation_log_stopped" },
      ],
    ],
    [409, "AGENT_RUNTIME_CONFLICT", [{ code: "unknown_conflict" }]],
    [409, "CONTEXT_FENCED", undefined],
    [409, "IDEMPOTENCY_KEY_REUSED", undefined],
    [403, "INBOX_NOT_AUTHORIZED", undefined],
    [404, "NOT_FOUND", undefined],
    [400, "INVALID_REQUEST", undefined],
    [503, "AGENT_RUNTIME_DEPENDENCY_FAILED", undefined],
  ] as const)(
    "propagates %i %s during isolation without offering later events",
    async (status, code, details) => {
      const fixture = createClientFixture();
      const session = await createRuntimeStatusPublisher({
        client: fixture.client,
      }).open({
        ...validOpenInput(),
        initialStatus: { type: "status.changed", status: "queued" },
      });
      const failure = new TeamHubRuntimeStateError(
        status,
        "Offer failed",
        code,
        false,
        false,
        details,
      );
      fixture.offerPresentationEvents
        .mockRejectedValueOnce(
          new TeamHubRuntimeStateError(
            409,
            "Conflict",
            "AGENT_RUNTIME_CONFLICT",
            false,
            false,
            [{ code: "presentation_activity_lifecycle" }],
          ),
        )
        .mockRejectedValueOnce(failure);
      await expect(
        session.publish([
          { type: "plan.updated", steps: [] },
          { type: "status.changed", status: "working" },
          { type: "status.changed", status: "thinking" },
          { type: "status.changed", status: "working" },
        ]),
      ).rejects.toBe(failure);
      expect(
        fixture.offerPresentationEvents.mock.calls.map(
          ([batch]) => batch.events.length,
        ),
      ).toEqual([4, 2]);
    },
  );

  it("maps the complete public activity lifecycle", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });
    const session = await publisher.open(validOpenInput());

    await session.publish([
      {
        type: "activity.started",
        activityId: "activity-7",
        content: [
          { content: "runtime status", format: "text", label: "Query" },
        ],
        kind: "search",
        title: "Searching the web",
      },
    ]);
    await session.publish([
      {
        type: "activity.updated",
        activityId: "activity-7",
        detail: "Reading source pages",
      },
    ]);
    await session.publish([
      {
        type: "activity.finished",
        activityId: "activity-7",
        content: [{ content: "3 results", format: "text", label: "Results" }],
        outcome: "succeeded",
      },
    ]);

    expect(fixture.offers.slice(-3).map(({ event }) => event)).toEqual([
      {
        type: "activity.started",
        activity_id: "activity-7",
        content: [
          { content: "runtime status", format: "text", label: "Query" },
        ],
        kind: "search",
        title: "Searching the web",
      },
      {
        type: "activity.updated",
        activity_id: "activity-7",
        detail: "Reading source pages",
      },
      {
        type: "activity.finished",
        activity_id: "activity-7",
        content: [{ content: "3 results", format: "text", label: "Results" }],
        outcome: "succeeded",
      },
    ]);
  });

  it("drops public activity content outside its bounded contract", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });
    const session = await publisher.open(validOpenInput());

    await expect(
      session.publish([
        {
          type: "activity.started",
          activityId: "activity-7",
          content: [{ content: "x".repeat(4001), format: "code" }],
          kind: "command",
          title: "Running a command",
        },
      ]),
    ).resolves.toBeUndefined();
    expect(fixture.offers).toHaveLength(1);
  });

  it("serializes and validates bounded activity progress payloads", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });
    const session = await publisher.open(validOpenInput());

    await session.publish([
      {
        type: "activity.started",
        activityId: "phase-prefill",
        kind: "response",
        title: "prefilling_context",
        progress: { done: 450, total: 1000, cached: 100, percent: 45 },
      },
      {
        type: "activity.updated",
        activityId: "phase-prefill",
        detail: "prefilling_context",
        progress: { done: 820, total: 1000, cached: 100, percent: 82 },
      },
    ]);

    expect(fixture.offers.slice(-2).map(({ event }) => event)).toEqual([
      {
        type: "activity.started",
        activity_id: "phase-prefill",
        kind: "response",
        title: "prefilling_context",
        progress: { done: 450, total: 1000, cached: 100, percent: 45 },
      },
      {
        type: "activity.updated",
        activity_id: "phase-prefill",
        detail: "prefilling_context",
        progress: { done: 820, total: 1000, cached: 100, percent: 82 },
      },
    ]);

    const beforeInvalid = fixture.offers.length;
    await expect(
      session.publish([
        {
          type: "activity.updated",
          activityId: "phase-prefill",
          detail: "prefilling_context",
          progress: { done: 100, total: 1000, percent: 105 },
        },
      ]),
    ).resolves.toBeUndefined();
    expect(fixture.offers).toHaveLength(beforeInvalid);
  });

  it("keeps later batches live after one callback failure", async () => {
    let failures = 0;
    const fixture = createClientFixture((body) => {
      if (body.event.type === "plan.updated" && failures++ === 0) {
        throw new Error("temporary callback failure");
      }
    });
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });
    const session = await publisher.open(validOpenInput());

    await expect(
      session.publish([{ type: "plan.updated", steps: [] }]),
    ).rejects.toThrow("temporary callback failure");
    await expect(
      session.publish([{ type: "status.changed", status: "thinking" }]),
    ).resolves.toBeUndefined();
    expect(fixture.offers.at(-1)?.event).toEqual({
      type: "status.changed",
      status: "thinking",
    });
  });

  it("drops titles outside the public thinking-title boundary", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });
    const session = await publisher.open(validOpenInput());

    await expect(
      session.publish([
        {
          type: "status.changed",
          status: "working",
          title: "Not allowed",
        },
      ]),
    ).resolves.toBeUndefined();
    expect(fixture.offers).toHaveLength(1);
    await expect(
      session.publish([
        {
          type: "status.changed",
          status: "thinking",
          title: "x".repeat(201),
        },
      ]),
    ).resolves.toBeUndefined();
    expect(fixture.offers.at(-1)?.event).toEqual({
      type: "status.changed",
      status: "thinking",
      title: "x".repeat(201),
    });
  });

  it("opens runtime status for empty-source background checks with queued transitions", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });

    const session = await publisher.open({
      executionId: "run_bg",
      ref: { kind: "meta", agentId: "agent_1", roomId: "room-1" },
      epoch: "agent-epoch-test",
      sourceInboxIds: [],
      initialStatus: { type: "status.changed", status: "queued" },
    });
    await session.publish([
      { type: "status.changed", status: "queued", queueAhead: 1 },
    ]);
    await session.markReady?.();

    expect(fixture.openStatus).toHaveBeenCalledWith({
      context_key: contextKey,
      epoch: "agent-epoch-test",
      local_run_id: "run_bg",
      initial_source_ids: [],
    });
    expect(fixture.offers.map(({ event }) => event)).toEqual([
      { type: "status.changed", status: "queued", queue_ahead: 1 },
      { type: "status.changed", status: "working" },
    ]);
  });

  it("returns a no-op session for invalid or closed publishers", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });

    const invalid = await publisher.open({
      ...validOpenInput(),
      executionId: "   ",
    });
    await invalid.publish([{ type: "status.changed", status: "thinking" }]);
    await publisher.close();
    const closed = await publisher.open(validOpenInput());
    await closed.publish([{ type: "status.changed", status: "thinking" }]);

    expect(fixture.openStatus).not.toHaveBeenCalled();
    expect(fixture.offers).toEqual([]);
  });

  it("skips empty-source openStatus HTTP 400 cleanly while propagating non-empty 400 errors", async () => {
    const fixture = createClientFixture();
    fixture.openStatus.mockImplementation(async (body) => {
      if (body.initial_source_ids.length === 0) {
        throw new TeamHubRuntimeStateError(400, "initial_source_ids required");
      }
      throw new TeamHubRuntimeStateError(400, "invalid inbox");
    });
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });

    const emptySession = await publisher.open({
      executionId: "run_bg",
      ref: { kind: "meta", agentId: "agent_1", roomId: "room-1" },
      epoch: "agent-epoch-test",
      sourceInboxIds: [],
      initialStatus: { type: "status.changed", status: "queued" },
    });
    await emptySession.publish([{ type: "status.changed", status: "working" }]);

    await expect(publisher.open(validOpenInput())).rejects.toThrow(
      "invalid inbox",
    );
    expect(fixture.offers).toEqual([]);
  });

  it("falls back per request when offerPresentationEvents rejects queue_ahead with HTTP 400 without disabling later requests", async () => {
    const fixture = createClientFixture();
    const { log, logger } = createTestLogger();
    const defaultOffer =
      fixture.offerPresentationEvents.getMockImplementation()!;
    let rejectQueueAhead = true;
    fixture.offerPresentationEvents.mockImplementation(async (body) => {
      if (
        rejectQueueAhead &&
        body.events.some(
          (entry) =>
            entry.event.type === "status.changed" &&
            "queue_ahead" in entry.event &&
            entry.event.queue_ahead !== undefined,
        )
      ) {
        throw new TeamHubRuntimeStateError(400, "unknown field queue_ahead");
      }
      return defaultOffer(body);
    });
    const publisher = createRuntimeStatusPublisher({
      client: fixture.client,
      logger,
    });

    const session = await publisher.open({
      ...validOpenInput(),
      initialStatus: { type: "status.changed", status: "queued" },
    });
    await session.publish([
      { type: "status.changed", status: "queued", queueAhead: 3 },
    ]);
    await session.publish([
      {
        type: "status.changed",
        status: "queued",
        title: "Waiting for model",
        queueAhead: 2,
      },
      { type: "status.changed", status: "working" },
    ]);
    rejectQueueAhead = false;
    await session.publish([
      { type: "status.changed", status: "queued", queueAhead: 1 },
    ]);

    expect(fixture.offerPresentationEvents).toHaveBeenCalledTimes(4);
    const requests = fixture.offerPresentationEvents.mock.calls.map(
      ([batch]) => batch.events,
    );
    expect(requests[2]!.map((item) => item.command_id)).toEqual(
      requests[1]!.map((item) => item.command_id),
    );
    expect(fixture.offers.map(({ event }) => event)).toEqual([
      { type: "status.changed", status: "queued", title: "Waiting for model" },
      { type: "status.changed", status: "working" },
      { type: "status.changed", status: "queued", queue_ahead: 1 },
    ]);
    expect(log).toHaveBeenCalledWith(
      "warn",
      "runtime_status.legacy_teamhub_fallback",
      { executionId: "run_1", operation: "offerPresentationEvents" },
    );
  });

  it("retries mixed batches with activity progress stripped when an older TeamHub rejects progress with HTTP 400", async () => {
    const fixture = createClientFixture();
    const { log, logger } = createTestLogger();
    const defaultOffer =
      fixture.offerPresentationEvents.getMockImplementation()!;
    fixture.offerPresentationEvents.mockImplementation(async (body) => {
      if (body.events.some((entry) => "progress" in entry.event)) {
        throw new TeamHubRuntimeStateError(400, "unknown field progress");
      }
      return defaultOffer(body);
    });
    const publisher = createRuntimeStatusPublisher({
      client: fixture.client,
      logger,
    });

    const session = await publisher.open(validOpenInput());
    await session.publish([
      {
        type: "activity.started",
        activityId: "phase-wait",
        kind: "response",
        title: "awaiting_model",
      },
    ]);
    await session.publish([
      {
        type: "activity.finished",
        activityId: "phase-wait",
        outcome: "succeeded",
      },
      {
        type: "activity.started",
        activityId: "phase-prefill",
        kind: "response",
        title: "prefilling_context",
        progress: { done: 450, total: 1000, cached: 100, percent: 45 },
      },
      {
        type: "activity.updated",
        activityId: "phase-prefill",
        detail: "Working",
        progress: { done: 820, total: 1000, cached: 100, percent: 82 },
      },
      {
        type: "activity.finished",
        activityId: "phase-prefill",
        outcome: "succeeded",
      },
      {
        type: "status.changed",
        status: "thinking",
      },
    ]);

    const calls = fixture.offerPresentationEvents.mock.calls.map(
      ([batch]) => batch.events,
    );
    // Call 0: initial working; Call 1: awaiting_model start; Call 2: mixed batch rejected (400); Call 3: retried without progress
    expect(calls).toHaveLength(4);
    expect(calls[3]!.map((item) => item.command_id)).toEqual(
      calls[2]!.map((item) => item.command_id),
    );
    expect(fixture.offers.map(({ event }) => event)).toEqual([
      {
        type: "status.changed",
        status: "working",
      },
      {
        type: "activity.started",
        activity_id: "phase-wait",
        kind: "response",
        title: "awaiting_model",
      },
      {
        type: "activity.finished",
        activity_id: "phase-wait",
        outcome: "succeeded",
      },
      {
        type: "activity.started",
        activity_id: "phase-prefill",
        kind: "response",
        title: "prefilling_context",
      },
      {
        type: "activity.updated",
        activity_id: "phase-prefill",
        detail: "Working",
      },
      {
        type: "activity.finished",
        activity_id: "phase-prefill",
        outcome: "succeeded",
      },
      {
        type: "status.changed",
        status: "thinking",
      },
    ]);
    expect(log).toHaveBeenCalledWith(
      "warn",
      "runtime_status.legacy_teamhub_fallback",
      { executionId: "run_1", operation: "offerPresentationEvents" },
    );
  });

  it("publishes queued yielded status with optional queue_ahead and rejects yielded on non-queued status", async () => {
    const fixture = createClientFixture();
    const { log, logger } = createTestLogger();
    const publisher = createRuntimeStatusPublisher({
      client: fixture.client,
      logger,
    });
    const session = await publisher.open(validOpenInput());

    await session.publish([
      { type: "status.changed", status: "queued", stage: "yielded" },
      {
        type: "status.changed",
        status: "queued",
        stage: "yielded",
        queueAhead: 2,
      },
      {
        type: "status.changed",
        status: "working",
        stage: "yielded",
      } as unknown as Parameters<typeof session.publish>[0][number],
    ]);

    expect(fixture.offers.map(({ event }) => event)).toEqual([
      { type: "status.changed", status: "working" },
      { type: "status.changed", status: "queued", stage: "yielded" },
      {
        type: "status.changed",
        status: "queued",
        stage: "yielded",
        queue_ahead: 2,
      },
    ]);

    const projected = projectRunEventToRuntimeStatus({
      type: "status.changed",
      status: "queued",
      queueAhead: 3,
    });
    expect(projected).toEqual({
      type: "status.changed",
      status: "queued",
      queueAhead: 3,
    });
    await session.publish([projected!]);
    expect(fixture.offers.at(-1)?.event).toEqual({
      type: "status.changed",
      status: "queued",
      queue_ahead: 3,
    });
    expect(log).toHaveBeenCalledWith(
      "warn",
      "runtime_status.update_invalid",
      expect.objectContaining({
        executionId: "run_1",
        eventType: "status.changed",
      }),
    );
  });

  it("strips stage=yielded before stripping queue_ahead on HTTP 400 legacy TeamHub fallback", async () => {
    const fixture = createClientFixture();
    const { log, logger } = createTestLogger();
    const defaultOffer =
      fixture.offerPresentationEvents.getMockImplementation()!;
    let rejectQueueAhead = false;
    fixture.offerPresentationEvents.mockImplementation(async (body) => {
      if (
        body.events.some(
          (entry) =>
            entry.event.type === "status.changed" &&
            "stage" in entry.event &&
            entry.event.stage === "yielded",
        )
      ) {
        throw new TeamHubRuntimeStateError(400, "invalid stage yielded");
      }
      if (
        rejectQueueAhead &&
        body.events.some(
          (entry) =>
            entry.event.type === "status.changed" &&
            "queue_ahead" in entry.event &&
            entry.event.queue_ahead !== undefined,
        )
      ) {
        throw new TeamHubRuntimeStateError(400, "unknown field queue_ahead");
      }
      return defaultOffer(body);
    });
    const publisher = createRuntimeStatusPublisher({
      client: fixture.client,
      logger,
    });

    const session = await publisher.open(validOpenInput());
    // Older TeamHub that knows queue_ahead keeps queue_ahead after stripping stage=yielded.
    await session.publish([
      { type: "status.changed", status: "queued", stage: "yielded" },
      {
        type: "status.changed",
        status: "queued",
        stage: "yielded",
        queueAhead: 2,
      },
    ]);
    // Even older TeamHub that rejects both stage=yielded and queue_ahead falls back twice.
    rejectQueueAhead = true;
    await session.publish([
      {
        type: "status.changed",
        status: "queued",
        stage: "yielded",
        queueAhead: 3,
      },
      { type: "status.changed", status: "working" },
    ]);

    expect(fixture.offers.map(({ event }) => event)).toEqual([
      { type: "status.changed", status: "working" },
      { type: "status.changed", status: "queued" },
      { type: "status.changed", status: "queued", queue_ahead: 2 },
      { type: "status.changed", status: "working" },
    ]);
    expect(log).toHaveBeenCalledWith(
      "warn",
      "runtime_status.legacy_teamhub_fallback",
      { executionId: "run_1", operation: "offerPresentationEvents" },
    );
  });

  it("does not swallow non-400 errors during openStatus or offerPresentationEvents", async () => {
    const fixture = createClientFixture();
    fixture.openStatus.mockRejectedValueOnce(
      new TeamHubRuntimeStateError(500, "internal server error"),
    );
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });

    await expect(publisher.open(validOpenInput())).rejects.toThrow(
      "internal server error",
    );

    const session = await publisher.open(validOpenInput());
    fixture.offerPresentationEvents.mockRejectedValueOnce(
      new TeamHubRuntimeStateError(500, "temporary failure"),
    );
    await expect(
      session.publish([
        { type: "status.changed", status: "queued", queueAhead: 1 },
      ]),
    ).rejects.toThrow("temporary failure");
  });

  it("publishes usage.updated presentation events and strips them on legacy HTTP 400 fallback", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });
    const session = await publisher.open(validOpenInput());

    await session.publish([
      {
        type: "usage.updated",
        model: "localmodels-lib-omlx-qwen/qwen3-32b",
        granularity: "delta",
        startedAtUnixMs: 1_000,
        firstItemAtUnixMs: 1_240,
        respondedAtUnixMs: 2_500,
        lastUsage: {
          input: 400,
          cacheRead: 1600,
          cacheWrite: 0,
          output: 120,
        },
        cumulativeUsage: {
          input: 400,
          cacheRead: 1600,
          cacheWrite: 0,
          output: 120,
        },
        requestCount: 1,
        toolCount: 2,
        toolErrorCount: 1,
        toolTotalMs: 540,
        kvHitRatio: 0.8,
        cumulativeKvHitRatio: 0.8,
        kvDegradedReason: "prefix_eviction",
        final: true,
        steps: [
          {
            sequence: 1,
            model: "localmodels-lib-omlx-qwen/qwen3-32b",
            granularity: "delta",
            startedAtUnixMs: 1_000,
            firstItemAtUnixMs: 1_240,
            respondedAtUnixMs: 2_500,
            usage: {
              input: 400,
              cacheRead: 1600,
              cacheWrite: 0,
              output: 120,
            },
            kvHitRatio: 0.8,
            cumulativeKvHitRatio: 0.8,
            kvDegradedReason: "prefix_eviction",
          },
        ],
      },
    ]);

    expect(fixture.offers.at(-1)?.event).toEqual({
      type: "usage.updated",
      model: "localmodels-lib-omlx-qwen/qwen3-32b",
      granularity: "delta",
      started_at_unix_ms: 1_000,
      first_item_at_unix_ms: 1_240,
      responded_at_unix_ms: 2_500,
      last_usage: {
        input: 400,
        cache_read: 1600,
        cache_write: 0,
        output: 120,
      },
      cumulative_usage: {
        input: 400,
        cache_read: 1600,
        cache_write: 0,
        output: 120,
      },
      request_count: 1,
      tool_count: 2,
      tool_error_count: 1,
      tool_total_ms: 540,
      kv_hit_ratio: 0.8,
      cumulative_kv_hit_ratio: 0.8,
      kv_degraded_reason: "prefix_eviction",
      final: true,
      steps: [
        {
          sequence: 1,
          model: "localmodels-lib-omlx-qwen/qwen3-32b",
          granularity: "delta",
          started_at_unix_ms: 1_000,
          first_item_at_unix_ms: 1_240,
          responded_at_unix_ms: 2_500,
          usage: {
            input: 400,
            cache_read: 1600,
            cache_write: 0,
            output: 120,
          },
          kv_hit_ratio: 0.8,
          cumulative_kv_hit_ratio: 0.8,
          kv_degraded_reason: "prefix_eviction",
        },
      ],
    });

    // Legacy TeamHub rejecting usage.updated with HTTP 400 falls back cleanly
    // while keeping sibling events in the batch.
    const legacyFixture = createClientFixture((offered) => {
      if (offered.event.type === "usage.updated") {
        throw Object.assign(new Error("unknown event type"), { status: 400 });
      }
    });
    const legacyPublisher = createRuntimeStatusPublisher({
      client: legacyFixture.client,
    });
    const legacySession = await legacyPublisher.open(validOpenInput());
    await expect(
      legacySession.publish([
        { type: "status.changed", status: "thinking" },
        {
          type: "usage.updated",
          lastUsage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 5 },
          cumulativeUsage: {
            input: 10,
            cacheRead: 0,
            cacheWrite: 0,
            output: 5,
          },
          requestCount: 1,
          toolCount: 0,
          toolErrorCount: 0,
          toolTotalMs: 0,
        },
      ]),
    ).resolves.toBeUndefined();
    expect(
      legacyFixture.batches.at(-1)?.events.map((e) => e.event.type),
    ).toEqual(["status.changed"]);
  });

  it("serializes lastUsageSource and strips only last_usage_source on older TeamHub HTTP 400 fallback", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });
    const session = await publisher.open(validOpenInput());

    await session.publish([
      {
        type: "usage.updated",
        model: "gemini-4-neon",
        lastUsage: {
          input: 12_000,
          cacheRead: 106_000,
          cacheWrite: 0,
          output: 2_000,
        },
        lastUsageSource: "transcript_step",
        cumulativeUsage: {
          input: 22_000,
          cacheRead: 194_000,
          cacheWrite: 0,
          output: 4_000,
        },
        requestCount: 2,
        toolCount: 3,
        toolErrorCount: 0,
        toolTotalMs: 300,
        final: true,
      },
    ]);

    expect(fixture.offers.at(-1)?.event).toMatchObject({
      type: "usage.updated",
      last_usage_source: "transcript_step",
      request_count: 2,
      tool_count: 3,
    });

    // Older TeamHub that accepts usage.updated without last_usage_source gets
    // a clean retry with only last_usage_source stripped (preserving usage.updated).
    const olderTeamHub = createClientFixture((offered) => {
      if (
        offered.event.type === "usage.updated" &&
        "last_usage_source" in offered.event
      ) {
        throw Object.assign(new Error("unknown field last_usage_source"), {
          status: 400,
        });
      }
    });
    const olderSession = await createRuntimeStatusPublisher({
      client: olderTeamHub.client,
    }).open(validOpenInput());
    await expect(
      olderSession.publish([
        {
          type: "usage.updated",
          model: "gemini-4-neon",
          lastUsage: {
            input: 12_000,
            cacheRead: 106_000,
            cacheWrite: 0,
            output: 2_000,
          },
          lastUsageSource: "transcript_step",
          cumulativeUsage: {
            input: 22_000,
            cacheRead: 194_000,
            cacheWrite: 0,
            output: 4_000,
          },
          requestCount: 2,
          toolCount: 3,
          toolErrorCount: 0,
          toolTotalMs: 300,
        },
      ]),
    ).resolves.toBeUndefined();
    const retried = olderTeamHub.offers.at(-1)?.event;
    expect(retried).toMatchObject({
      type: "usage.updated",
      request_count: 2,
      tool_count: 3,
    });
    expect(retried && "last_usage_source" in retried).toBe(false);
  });

  it("serializes reply telemetry fields and degrades cleanly on older strictJSON TeamHub", async () => {
    const modernTeamHub = createClientFixture();
    const modernSession = await createRuntimeStatusPublisher({
      client: modernTeamHub.client,
    }).open(validOpenInput());
    const richUpdate = {
      type: "usage.updated" as const,
      model: "localmodels-lib-qwen/Qwen3-14B",
      granularity: "delta" as const,
      startedAtUnixMs: 1_000,
      firstItemAtUnixMs: 1_400,
      respondedAtUnixMs: 4_200,
      lastUsage: { input: 180, cacheRead: 820, cacheWrite: 0, output: 284 },
      lastUsageSource: "native_step" as const,
      cumulativeUsage: {
        input: 180,
        cacheRead: 820,
        cacheWrite: 0,
        output: 284,
      },
      cumulativeUsageSource: "usage" as const,
      requestCount: 1,
      toolCount: 0,
      toolErrorCount: 0,
      toolTotalMs: 0,
      kvHitRatio: 0.82,
      cumulativeKvHitRatio: 0.82,
      engine: "llama.cpp",
      isLocal: true,
      promptMs: 380,
      decodeMs: 3287,
      tokensPerSecond: 86.4,
      final: true,
      steps: [
        {
          sequence: 1,
          model: "localmodels-lib-qwen/Qwen3-14B",
          granularity: "delta" as const,
          startedAtUnixMs: 1_000,
          firstItemAtUnixMs: 1_400,
          respondedAtUnixMs: 4_200,
          usage: { input: 180, cacheRead: 820, cacheWrite: 0, output: 284 },
          kvHitRatio: 0.82,
          cumulativeKvHitRatio: 0.82,
          engine: "llama.cpp",
          promptMs: 380,
          decodeMs: 3287,
          tokensPerSecond: 86.4,
        },
      ],
    };
    await modernSession.publish([richUpdate]);
    expect(modernTeamHub.offers.at(-1)?.event).toMatchObject({
      type: "usage.updated",
      cumulative_usage_source: "usage",
      engine: "llama.cpp",
      is_local: true,
      prompt_ms: 380,
      decode_ms: 3287,
      tokens_per_second: 86.4,
      steps: [
        {
          sequence: 1,
          engine: "llama.cpp",
          prompt_ms: 380,
          decode_ms: 3287,
          tokens_per_second: 86.4,
        },
      ],
    });

    // Older TeamHub rejecting unknown reply-telemetry fields receives stripped
    // usage.updated while keeping last_usage_source and core counters intact.
    const olderTeamHub = createClientFixture((offered) => {
      if (
        offered.event.type === "usage.updated" &&
        ("cumulative_usage_source" in offered.event ||
          "engine" in offered.event ||
          "is_local" in offered.event ||
          "decode_ms" in offered.event ||
          "tokens_per_second" in offered.event ||
          "prompt_ms" in offered.event)
      ) {
        throw Object.assign(new Error("unknown field decode_ms"), {
          status: 400,
        });
      }
    });
    const olderSession = await createRuntimeStatusPublisher({
      client: olderTeamHub.client,
    }).open(validOpenInput());
    await expect(olderSession.publish([richUpdate])).resolves.toBeUndefined();
    const retried = olderTeamHub.offers.at(-1)?.event;
    expect(retried).toMatchObject({
      type: "usage.updated",
      last_usage_source: "native_step",
      request_count: 1,
    });
    expect(retried && "cumulative_usage_source" in retried).toBe(false);
    expect(retried && "engine" in retried).toBe(false);
    expect(retried && "decode_ms" in retried).toBe(false);
    expect(retried && "tokens_per_second" in retried).toBe(false);
    expect(retried && "is_local" in retried).toBe(false);

    // Out-of-range optional telemetry floats (e.g. 1e308 / Infinity) omit only
    // the malformed metric instead of throwing and dropping the entire event.
    const overflowClient = createClientFixture();
    const overflowSession = await createRuntimeStatusPublisher({
      client: overflowClient.client,
    }).open(validOpenInput());
    await expect(
      overflowSession.publish([
        {
          ...richUpdate,
          tokensPerSecond: 1e308,
          decodeMs: Number.POSITIVE_INFINITY,
          steps: [
            {
              ...richUpdate.steps[0]!,
              tokensPerSecond: Number.POSITIVE_INFINITY,
            },
          ],
        },
      ]),
    ).resolves.toBeUndefined();
    const offeredOverflow = overflowClient.offers.at(-1)?.event;
    expect(offeredOverflow).toMatchObject({
      type: "usage.updated",
      request_count: 1,
      engine: "llama.cpp",
    });
    expect(offeredOverflow && "tokens_per_second" in offeredOverflow).toBe(
      false,
    );
    expect(offeredOverflow && "decode_ms" in offeredOverflow).toBe(false);
  });

  it("publishes truncated_reason on usage.updated and downgrades only truncated_reason for legacy strictJSON TeamHub while preserving Phase 1A telemetry", async () => {
    const truncatedUpdate = {
      type: "usage.updated" as const,
      model: "localmodels-lib-qwen/Qwen3-14B",
      granularity: "delta" as const,
      startedAtUnixMs: 1_000,
      firstItemAtUnixMs: 1_300,
      respondedAtUnixMs: 4_500,
      lastUsage: { input: 200, cacheRead: 600, cacheWrite: 0, output: 2048 },
      lastUsageSource: "native_step" as const,
      cumulativeUsage: {
        input: 200,
        cacheRead: 600,
        cacheWrite: 0,
        output: 2048,
      },
      cumulativeUsageSource: "usage" as const,
      requestCount: 1,
      toolCount: 0,
      toolErrorCount: 0,
      toolTotalMs: 0,
      engine: "llama.cpp",
      isLocal: true,
      decodeMs: 3_200,
      tokensPerSecond: 64,
      truncatedReason: "max_tokens" as const,
      truncatedMessageId: "msg_partial_9",
      final: true,
      steps: [
        {
          sequence: 1,
          model: "localmodels-lib-qwen/Qwen3-14B",
          granularity: "delta" as const,
          startedAtUnixMs: 1_000,
          firstItemAtUnixMs: 1_300,
          respondedAtUnixMs: 4_500,
          usage: { input: 200, cacheRead: 600, cacheWrite: 0, output: 2048 },
          engine: "llama.cpp",
          decodeMs: 3_200,
          tokensPerSecond: 64,
          truncatedReason: "max_tokens" as const,
        },
      ],
    };

    // Modern TeamHub accepts truncated_reason on both top-level and step payloads.
    const modern = createClientFixture();
    const modernSession = await createRuntimeStatusPublisher({
      client: modern.client,
    }).open(validOpenInput());
    await expect(
      modernSession.publish([truncatedUpdate]),
    ).resolves.toBeUndefined();
    const modernEvent = modern.offers.at(-1)?.event;
    expect(modernEvent).toMatchObject({
      type: "usage.updated",
      engine: "llama.cpp",
      truncated_reason: "max_tokens",
      truncated_message_id: "msg_partial_9",
      steps: [{ sequence: 1, truncated_reason: "max_tokens" }],
    });

    // Phase 1A TeamHub (knows engine/decode_ms/tokens_per_second, rejects unknown truncated_reason/truncated_message_id via strictJSON HTTP 400):
    // strips ONLY truncation fields while preserving all Phase 1A telemetry fields.
    const phase1ATeamHub = createClientFixture((offered) => {
      const ev = offered.event;
      if (
        ev.type === "usage.updated" &&
        ("truncated_reason" in ev ||
          "truncated_message_id" in ev ||
          (Array.isArray(ev.steps) &&
            ev.steps.some((step) => "truncated_reason" in step)))
      ) {
        throw Object.assign(new Error("unknown field truncated_reason"), {
          status: 400,
        });
      }
    });
    const phase1ASession = await createRuntimeStatusPublisher({
      client: phase1ATeamHub.client,
    }).open(validOpenInput());
    await expect(
      phase1ASession.publish([truncatedUpdate]),
    ).resolves.toBeUndefined();
    const downgradedPhase1A = phase1ATeamHub.offers.at(-1)?.event;
    expect(downgradedPhase1A).toMatchObject({
      type: "usage.updated",
      engine: "llama.cpp",
      is_local: true,
      decode_ms: 3_200,
      tokens_per_second: 64,
    });
    expect(downgradedPhase1A && "truncated_reason" in downgradedPhase1A).toBe(
      false,
    );
    expect(
      downgradedPhase1A && "truncated_message_id" in downgradedPhase1A,
    ).toBe(false);
    if (
      downgradedPhase1A &&
      downgradedPhase1A.type === "usage.updated" &&
      Array.isArray(downgradedPhase1A.steps)
    ) {
      expect("truncated_reason" in downgradedPhase1A.steps[0]!).toBe(false);
      expect(downgradedPhase1A.steps[0]).toMatchObject({
        engine: "llama.cpp",
        decode_ms: 3_200,
      });
    }

    // Invalid truncated_reason value is dropped safely before hitting TeamHub.
    const { log, logger } = createTestLogger();
    const strictClient = createClientFixture();
    const strictSession = await createRuntimeStatusPublisher({
      client: strictClient.client,
      logger,
    }).open(validOpenInput());
    await strictSession.publish([
      {
        ...truncatedUpdate,
        truncatedReason: "unknown_reason" as unknown as "max_tokens",
      },
    ]);
    expect(
      strictClient.offers.some((entry) => entry.event.type === "usage.updated"),
    ).toBe(false);
    expect(log).toHaveBeenCalledWith(
      "warn",
      "runtime_status.update_invalid",
      expect.objectContaining({ eventType: "usage.updated" }),
    );
  });

  it("isolates HTTP 400 fallback across mixed batches so rejecting mcp_diagnosis preserves prompt_cache_* fields and command IDs", async () => {
    const { log, logger } = createTestLogger();
    const accepted: OfferedEvent[] = [];
    const seenBatches: OfferedBatch[] = [];
    const client = {
      openStatus: vi.fn(async () => ({ opened: true, room_id: "room_1" })),
      offerPresentationEvents: vi.fn(async (body: OfferedBatch) => {
        seenBatches.push(body);
        if (body.events.some((entry) => "mcp_diagnosis" in entry.event)) {
          throw new TeamHubRuntimeStateError(
            400,
            "unknown field mcp_diagnosis",
          );
        }
        for (const item of body.events) {
          accepted.push({ ...item, local_run_id: body.local_run_id });
        }
        return { accepted: true, event_ordinal: String(accepted.length) };
      }),
    } as unknown as TeamHubRuntimeStateClient;

    const session = await createRuntimeStatusPublisher({
      client,
      logger,
    }).open(validOpenInput());

    await session.publish([
      {
        type: "status.changed",
        status: "working",
        mcpDiagnosis: {
          status: "degraded",
          retryable: true,
          settingsRoute: "/settings/services#mcp",
          servers: [
            {
              serverId: "github",
              displayName: "GitHub",
              reason: "credentials_missing",
              detail: "Missing credentials",
              retryable: true,
            },
          ],
        },
      },
      {
        type: "usage.updated",
        model: "claude-sonnet-4-5",
        lastUsage: {
          input: 1_000,
          cacheRead: 18_000,
          cacheWrite: 2_000,
          output: 400,
        },
        cumulativeUsage: {
          input: 1_000,
          cacheRead: 18_000,
          cacheWrite: 2_000,
          output: 400,
        },
        requestCount: 1,
        toolCount: 0,
        toolErrorCount: 0,
        toolTotalMs: 0,
        promptCacheExpiresAt: "2026-12-29T12:05:00.000Z",
        promptCacheEstimated: false,
        promptCacheTokens: 20_000,
        promptCacheTtlSeconds: 300,
      },
    ]);

    const initialMixedBatch = seenBatches[1]!;
    expect(initialMixedBatch.events).toHaveLength(2);
    const [statusCmdId, usageCmdId] = initialMixedBatch.events.map(
      (item) => item.command_id,
    );

    const acceptedStatus = accepted.find(
      (item) => item.command_id === statusCmdId,
    );
    const acceptedUsage = accepted.find(
      (item) => item.command_id === usageCmdId,
    );

    expect(acceptedStatus?.event).toEqual({
      type: "status.changed",
      status: "working",
    });
    expect(acceptedUsage?.event).toMatchObject({
      type: "usage.updated",
      model: "claude-sonnet-4-5",
      prompt_cache_expires_at: "2026-12-29T12:05:00.000Z",
      prompt_cache_estimated: false,
      prompt_cache_tokens: 20_000,
      prompt_cache_ttl_seconds: 300,
    });
    expect(log).toHaveBeenCalledWith(
      "warn",
      "runtime_status.legacy_teamhub_fallback",
      { executionId: "run_1", operation: "offerPresentationEvents" },
    );
  });
});

type OpenStatusRequest = RuntimeStateSchemas["OpenAgentRuntimeStatusRequest"];
type OfferedBatch =
  RuntimeStateSchemas["OfferAgentRuntimePresentationEventsRequest"];
type OfferedEvent = OfferedBatch["events"][number] & { local_run_id: string };

const createTestLogger = () => {
  const log = vi.fn();
  const logger: AgentLogger = {
    log,
    child: () => logger,
  };
  return { log, logger };
};

const createClientFixture = (
  beforeOffer: (body: OfferedEvent) => void | Promise<void> = () => undefined,
) => {
  const offers: OfferedEvent[] = [];
  const batches: OfferedBatch[] = [];
  const openStatus = vi.fn(async (_body: OpenStatusRequest) => ({
    opened: true,
    room_id: "room_1",
  }));
  const offerPresentationEvents = vi.fn(async (body: OfferedBatch) => {
    batches.push(body);
    for (const event of body.events) {
      const offered = { ...event, local_run_id: body.local_run_id };
      offers.push(offered);
      await beforeOffer(offered);
    }
    return { accepted: true, event_ordinal: String(offers.length) };
  });
  const client = {
    openStatus,
    offerPresentationEvents,
  } as unknown as TeamHubRuntimeStateClient;
  return { client, offers, batches, openStatus, offerPresentationEvents };
};

const validOpenInput = () => ({
  executionId: "run_1",
  ref: { kind: "meta" as const, agentId: "agent_1", roomId: "room-1" },
  epoch: "agent-epoch-test",
  replyToMessageId: "message_1",
  sourceInboxIds: ["room:room_1"],
});
