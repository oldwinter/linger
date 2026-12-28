import { isRecord } from "@linger/service-kit";
import { encodeExecutionContextRef } from "./context-ref.js";
import type { ExecutionContextRef } from "./context-ref.js";
import type { AgentLogger } from "../observability/agent-log.js";
import { randomUUID } from "node:crypto";
import type { TeamHubRuntimeStateClient } from "./teamhub-runtime-state-client.js";
import type {
  GoalState,
  RunActivityContentBlock,
  RunActivityProgress,
  RunActivityStage,
  RunEvent,
  RunMcpDiagnosis,
} from "./provider.js";
import type { RuntimeStateAwaitable } from "./context-runtime-state.js";

export interface RuntimeUsageTokenCounts {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
  readonly reasoning?: number;
}

export type RuntimeTurnMetricsGranularity = "delta" | "block" | "item";

export type RuntimeLastUsageSource =
  | "native_step"
  | "transcript_step"
  | "context_used";

export type RuntimeCumulativeUsageSource = "usage" | "context_used";

export type RuntimeTruncatedReason = "max_tokens";

export interface RuntimeTurnMetricsStep {
  readonly sequence: number;
  readonly model?: string;
  readonly granularity: RuntimeTurnMetricsGranularity;
  readonly startedAtUnixMs: number;
  readonly firstItemAtUnixMs?: number;
  readonly respondedAtUnixMs: number;
  readonly usage: RuntimeUsageTokenCounts;
  readonly kvHitRatio?: number;
  readonly cumulativeKvHitRatio?: number;
  readonly kvDegradedReason?: string;
  readonly engine?: string;
  readonly promptMs?: number;
  readonly decodeMs?: number;
  readonly tokensPerSecond?: number;
  readonly truncatedReason?: RuntimeTruncatedReason;
}

export interface RuntimeUsageUpdatedEvent {
  readonly type: "usage.updated";
  readonly model?: string;
  readonly granularity?: RuntimeTurnMetricsGranularity;
  readonly startedAtUnixMs?: number;
  readonly firstItemAtUnixMs?: number;
  readonly respondedAtUnixMs?: number;
  readonly lastUsage: RuntimeUsageTokenCounts;
  readonly lastUsageSource?: RuntimeLastUsageSource;
  readonly cumulativeUsage: RuntimeUsageTokenCounts;
  readonly cumulativeUsageSource?: RuntimeCumulativeUsageSource;
  readonly requestCount: number;
  readonly toolCount: number;
  readonly toolErrorCount: number;
  readonly toolTotalMs: number;
  readonly kvHitRatio?: number;
  readonly cumulativeKvHitRatio?: number;
  readonly kvDegradedReason?: string;
  readonly engine?: string;
  readonly isLocal?: boolean;
  readonly promptMs?: number;
  readonly decodeMs?: number;
  readonly tokensPerSecond?: number;
  readonly truncatedReason?: RuntimeTruncatedReason;
  readonly truncatedMessageId?: string;
  readonly final?: boolean;
  readonly steps?: readonly RuntimeTurnMetricsStep[];
}

/** The Run events TeamHub persists as the status line and Activity log. */
export type RuntimeStatusUpdate = Readonly<
  | Extract<
      RunEvent,
      {
        readonly type:
          | "status.changed"
          | "plan.updated"
          | "activity.started"
          | "activity.updated"
          | "activity.finished";
      }
    >
  | {
      readonly type: "status.changed";
      readonly status: "queued";
      readonly stage?: RunActivityStage;
      readonly queueAhead?: number;
      readonly title?: string;
      readonly goalState?: GoalState;
      readonly mcpDiagnosis?: RunMcpDiagnosis;
    }
  | RuntimeUsageUpdatedEvent
>;

type ReconcileRevocation = (error: unknown) => Promise<boolean>;

/** Publishes a Run's status updates in ordered batches. */
export interface RuntimeStatusSession {
  publish(
    updates: readonly RuntimeStatusUpdate[],
    reconcileRevocation?: ReconcileRevocation,
  ): RuntimeStateAwaitable<void>;
  markReady?(): RuntimeStateAwaitable<void>;
}

export interface RuntimeStatusOpenInput {
  readonly executionId: string;
  readonly ref: ExecutionContextRef;
  /** The Agent Service epoch that claimed the Run. */
  readonly epoch: string;
  readonly sourceInboxIds: readonly string[];
  /** Optional first status event; defaults to working when omitted. */
  readonly initialStatus?: Extract<
    RuntimeStatusUpdate,
    { readonly type: "status.changed" }
  >;
}

export interface RuntimeStatusPublisher {
  open(input: RuntimeStatusOpenInput): Promise<RuntimeStatusSession>;
  close(): Promise<void>;
}

export interface RuntimeStatusPublisherOptions {
  readonly client: TeamHubRuntimeStateClient;
  readonly logger?: AgentLogger;
}

export const createRuntimeStatusPublisher = (
  options: RuntimeStatusPublisherOptions,
): RuntimeStatusPublisher => new TeamHubRuntimeStatusPublisher(options);

class TeamHubRuntimeStatusPublisher implements RuntimeStatusPublisher {
  readonly #options: RuntimeStatusPublisherOptions;
  #closed = false;

  constructor(options: RuntimeStatusPublisherOptions) {
    this.#options = options;
  }

  async open(input: RuntimeStatusOpenInput): Promise<RuntimeStatusSession> {
    if (this.#closed) return NOOP_SESSION;
    if (!input.executionId.trim()) {
      this.#log("warn", "runtime_status.invalid_open", {
        executionId: input.executionId,
      });
      return NOOP_SESSION;
    }

    // TeamHub checks the epoch against the current one and the Run's.
    const baseRequest: OpenStatusRequest = {
      context_key: encodeExecutionContextRef(input.ref),
      epoch: input.epoch,
      local_run_id: input.executionId,
      initial_source_ids: [...new Set(input.sourceInboxIds)],
    };
    let result: OpenStatusResult;
    try {
      result = await this.#options.client.openStatus(baseRequest);
    } catch (error) {
      if (
        baseRequest.initial_source_ids.length === 0 &&
        isHttpBadRequest(error)
      ) {
        return NOOP_SESSION;
      }
      throw error;
    }
    if (!result?.opened) return NOOP_SESSION;

    const session = new TeamHubRuntimeStatusSession((updates, reconcile) =>
      this.#publish(input.executionId, updates, reconcile),
    );
    const { initialStatus } = input;
    const isBareQueued =
      initialStatus?.status === "queued" &&
      initialStatus.stage === undefined &&
      initialStatus.title === undefined &&
      initialStatus.goalState === undefined &&
      initialStatus.mcpDiagnosis === undefined &&
      !(
        "queueAhead" in initialStatus && initialStatus.queueAhead !== undefined
      );
    if (!isBareQueued) {
      await session.publish([
        initialStatus ?? { type: "status.changed", status: "working" },
      ]);
    }
    return session;
  }

  async close(): Promise<void> {
    this.#closed = true;
  }

  async #publish(
    executionId: string,
    updates: readonly RuntimeStatusUpdate[],
    reconcileRevocation?: ReconcileRevocation,
  ): Promise<void> {
    if (this.#closed) return;
    const batchId = randomUUID().replaceAll("-", "");
    const events: OfferedEvent[] = [];
    for (const [index, update] of updates.entries()) {
      try {
        events.push({
          command_id: `offer-presentation-event-${batchId}-${index}`,
          event: toContractEvent(update),
        });
      } catch (error) {
        // One malformed update must not drop the rest of its batch.
        this.#log("warn", "runtime_status.update_invalid", {
          executionId,
          eventType: update.type,
          error,
        });
      }
    }
    await this.#offer(executionId, events, reconcileRevocation);
  }

  async #offer(
    executionId: string,
    events: OfferedEvent[],
    isRunRevoked?: ReconcileRevocation,
  ): Promise<void> {
    if (events.length === 0) return;
    try {
      await this.#options.client.offerPresentationEvents({
        local_run_id: executionId,
        events,
      });
    } catch (error) {
      const conflict = presentationConflict(error);
      if (
        conflict === "legacy" &&
        (!isRunRevoked || (await isRunRevoked(error)))
      )
        throw error;
      if (conflict) {
        if (events.length === 1) {
          const { command_id, event } = events[0]!;
          this.#log("warn", "runtime_status.conflicting_event_dropped", {
            run_id: executionId,
            command_id,
            event_type: event.type,
            ...("activity_id" in event
              ? { activity_id: event.activity_id }
              : {}),
          });
          return;
        }
        // Each offer commits atomically. Preserve command identities and order
        // so a successful start is visible when its update or finish is retried.
        const mid = Math.floor(events.length / 2);
        await this.#offer(executionId, events.slice(0, mid), isRunRevoked);
        await this.#offer(executionId, events.slice(mid), isRunRevoked);
        return;
      }
      const hasLegacyIncompatibleEvent = events.some(
        ({ event }) =>
          "mcp_diagnosis" in event ||
          "queue_ahead" in event ||
          "progress" in event ||
          "goal_state" in event ||
          event.type === "usage.updated" ||
          ("stage" in event && event.stage === "yielded"),
      );
      if (!isHttpBadRequest(error) || !hasLegacyIncompatibleEvent) {
        throw error;
      }
      this.#log("warn", "runtime_status.legacy_teamhub_fallback", {
        executionId,
        operation: "offerPresentationEvents",
      });
      // Strip only the newest optional fields first so older TeamHub releases
      // that already accept usage.updated / queue_ahead keep core telemetry.
      const hasMcpDiagnosis = events.some(
        ({ event }) => "mcp_diagnosis" in event,
      );
      const hasGoalStateField = events.some(
        ({ event }) => "goal_state" in event,
      );
      const hasYieldedStage = events.some(
        ({ event }) => "stage" in event && event.stage === "yielded",
      );
      const hasTruncationReasonFields = events.some(
        ({ event }) =>
          event.type === "usage.updated" &&
          ("truncated_reason" in event ||
            "truncated_message_id" in event ||
            (Array.isArray(event.steps) &&
              event.steps.some((step) => "truncated_reason" in step))),
      );
      const hasReplyTelemetryFields = events.some(
        ({ event }) =>
          event.type === "usage.updated" &&
          ("cumulative_usage_source" in event ||
            "engine" in event ||
            "is_local" in event ||
            "prompt_ms" in event ||
            "decode_ms" in event ||
            "tokens_per_second" in event ||
            (Array.isArray(event.steps) &&
              event.steps.some(
                (step) =>
                  "engine" in step ||
                  "prompt_ms" in step ||
                  "decode_ms" in step ||
                  "tokens_per_second" in step,
              ))),
      );
      const hasLastUsageSource = events.some(
        ({ event }) =>
          event.type === "usage.updated" && "last_usage_source" in event,
      );
      const legacy = events.flatMap((offered) => {
        const { event } = offered;
        if (hasMcpDiagnosis) {
          if ("mcp_diagnosis" in event) {
            const { mcp_diagnosis: _, ...rest } = event;
            return [{ ...offered, event: rest }];
          }
          return [offered];
        }
        if (hasGoalStateField) {
          if ("goal_state" in event) {
            const { goal_state: _, ...rest } = event;
            return [{ ...offered, event: rest }];
          }
          return [offered];
        }
        if (hasYieldedStage) {
          if ("stage" in event && event.stage === "yielded") {
            const { stage: _, ...rest } = event;
            return [{ ...offered, event: rest }];
          }
          return [offered];
        }
        if (hasTruncationReasonFields) {
          if (event.type === "usage.updated") {
            const {
              truncated_reason: _truncatedReason,
              truncated_message_id: _truncatedMessageId,
              steps,
              ...rest
            } = event;
            const strippedSteps = steps?.map((step) => {
              const { truncated_reason: _stepTruncatedReason, ...stepRest } =
                step;
              return stepRest;
            });
            return [
              {
                ...offered,
                event: {
                  ...rest,
                  ...(strippedSteps === undefined
                    ? {}
                    : { steps: strippedSteps }),
                },
              },
            ];
          }
          return [offered];
        }
        if (hasReplyTelemetryFields) {
          if (event.type === "usage.updated") {
            const {
              cumulative_usage_source: _cumulativeUsageSource,
              engine: _engine,
              is_local: _isLocal,
              prompt_ms: _promptMs,
              decode_ms: _decodeMs,
              tokens_per_second: _tps,
              steps,
              ...rest
            } = event;
            const strippedSteps = steps?.map((step) => {
              const {
                engine: _stepEngine,
                prompt_ms: _stepPromptMs,
                decode_ms: _stepDecodeMs,
                tokens_per_second: _stepTps,
                ...stepRest
              } = step;
              return stepRest;
            });
            return [
              {
                ...offered,
                event: {
                  ...rest,
                  ...(strippedSteps === undefined
                    ? {}
                    : { steps: strippedSteps }),
                },
              },
            ];
          }
          return [offered];
        }
        if (hasLastUsageSource) {
          if (event.type === "usage.updated" && "last_usage_source" in event) {
            const { last_usage_source: _, ...rest } = event;
            return [{ ...offered, event: rest }];
          }
          return [offered];
        }
        if (event.type === "usage.updated") return [];
        if ("queue_ahead" in event) {
          const { queue_ahead: _, ...rest } = event;
          return rest.stage === undefined && rest.title === undefined
            ? []
            : [{ ...offered, event: rest }];
        }
        if ("progress" in event) {
          const { progress: _, ...rest } = event;
          return [{ ...offered, event: rest }];
        }
        return [offered];
      });
      await this.#offer(executionId, legacy, isRunRevoked);
    }
  }

  #log(
    level: "debug" | "info" | "warn" | "error",
    event: string,
    fields: Readonly<Record<string, unknown>> = {},
  ): void {
    try {
      this.#options.logger?.log(level, event, fields);
    } catch {
      // Status observation must not alter Runtime execution semantics.
    }
  }
}

type OpenStatusRequest = Parameters<
  RuntimeStatusPublisherOptions["client"]["openStatus"]
>[0];
type OpenStatusResult = Awaited<
  ReturnType<RuntimeStatusPublisherOptions["client"]["openStatus"]>
>;
type OfferedEvent = Parameters<
  RuntimeStatusPublisherOptions["client"]["offerPresentationEvents"]
>[0]["events"][number];

const isHttpBadRequest = (error: unknown): boolean =>
  isRecord(error) && error.status === 400;

function presentationConflict(
  error: unknown,
): "lifecycle" | "legacy" | undefined {
  if (
    !isRecord(error) ||
    error.status !== 409 ||
    error.code !== "AGENT_RUNTIME_CONFLICT"
  )
    return;
  const { details } = error;
  if (details === undefined) return "legacy";
  if (
    Array.isArray(details) &&
    details.length > 0 &&
    details.every(
      (detail: unknown) =>
        isRecord(detail) && detail.code === "presentation_activity_lifecycle",
    )
  )
    return "lifecycle";
}

class TeamHubRuntimeStatusSession implements RuntimeStatusSession {
  readonly #publishUpdates: RuntimeStatusSession["publish"];
  #tail: Promise<void> = Promise.resolve();

  constructor(publish: RuntimeStatusSession["publish"]) {
    this.#publishUpdates = publish;
  }

  publish(
    updates: readonly RuntimeStatusUpdate[],
    reconcileRevocation?: ReconcileRevocation,
  ): Promise<void> {
    const batch = [...updates];
    const operation = this.#tail.then(async () => {
      if (batch.length > 0)
        await this.#publishUpdates(batch, reconcileRevocation);
    });
    this.#tail = operation.catch(() => undefined);
    return operation;
  }

  markReady(): Promise<void> {
    return this.publish([{ type: "status.changed", status: "working" }]);
  }
}

const NOOP_SESSION: RuntimeStatusSession = Object.freeze({
  publish: () => undefined,
  markReady: () => undefined,
});

const toContractEvent = (
  update: RuntimeStatusUpdate,
): OfferedEvent["event"] => {
  if (update.type === "status.changed") {
    if (
      update.status !== "queued" &&
      update.status !== "working" &&
      update.status !== "thinking" &&
      update.status !== "waiting_background"
    ) {
      throw new TypeError(
        "Runtime status must be queued, working, thinking, or waiting_background",
      );
    }
    if (update.stage !== undefined) {
      if (
        update.status !== "queued" ||
        (update.stage !== "loading_local_model" && update.stage !== "yielded")
      ) {
        throw new TypeError("Runtime status stage is invalid");
      }
    }
    if (update.title !== undefined) {
      if (
        (update.status !== "thinking" && update.status !== "queued") ||
        update.title.trim().length === 0 ||
        [...update.title].length > 50_000
      ) {
        throw new TypeError(
          "Runtime status title must be a non-empty string of at most 50000 characters",
        );
      }
    }
    const queueAhead = "queueAhead" in update ? update.queueAhead : undefined;
    if (queueAhead !== undefined) {
      if (
        update.status !== "queued" ||
        !Number.isSafeInteger(queueAhead) ||
        queueAhead < 0
      ) {
        throw new TypeError(
          "Runtime status queue_ahead must be a non-negative integer on queued status",
        );
      }
    }
    const goalState = serializeGoalState(update.goalState);
    const mcpDiagnosis = serializeMcpDiagnosis(
      "mcpDiagnosis" in update ? update.mcpDiagnosis : undefined,
    );
    return {
      type: "status.changed",
      status: update.status,
      ...(update.stage === undefined ? {} : { stage: update.stage }),
      ...(queueAhead === undefined ? {} : { queue_ahead: queueAhead }),
      ...(update.title === undefined ? {} : { title: update.title }),
      ...(goalState === undefined ? {} : { goal_state: goalState }),
      ...(mcpDiagnosis === undefined ? {} : { mcp_diagnosis: mcpDiagnosis }),
    };
  }
  if (update.type === "activity.started") {
    assertActivityId(update.activityId);
    assertPublicActivityText(update.title, "title");
    assertPublicActivityContent(update.content);
    const progress = serializePublicActivityProgress(update.progress);
    return {
      type: update.type,
      activity_id: update.activityId,
      kind: update.kind,
      title: update.title,
      ...(update.content === undefined
        ? {}
        : { content: update.content.map((block) => ({ ...block })) }),
      ...(progress === undefined ? {} : { progress }),
    };
  }
  if (update.type === "activity.updated") {
    assertActivityId(update.activityId);
    assertPublicActivityText(update.detail, "detail");
    const progress = serializePublicActivityProgress(update.progress);
    return {
      type: update.type,
      activity_id: update.activityId,
      detail: update.detail,
      ...(progress === undefined ? {} : { progress }),
    };
  }
  if (update.type === "activity.finished") {
    assertActivityId(update.activityId);
    assertPublicActivityContent(update.content);
    return {
      type: update.type,
      activity_id: update.activityId,
      outcome: update.outcome,
      ...(update.content === undefined
        ? {}
        : { content: update.content.map((block) => ({ ...block })) }),
    };
  }
  if (update.type === "usage.updated") {
    return toContractUsageUpdatedEvent(update);
  }
  if (!Array.isArray(update.steps)) {
    throw new TypeError("Runtime status update type is invalid");
  }
  if (
    update.explanation !== undefined &&
    typeof update.explanation !== "string"
  ) {
    throw new TypeError("Runtime plan explanation must be a string");
  }
  return {
    type: "plan.updated",
    ...(update.explanation === undefined
      ? {}
      : { explanation: update.explanation }),
    steps: update.steps.map((step) => ({ ...step })),
  };
};

const MAX_GOAL_OBJECTIVE_CHARS = 2000;

const serializeGoalState = (
  goalState: GoalState | undefined,
):
  | {
      status: "active" | "completed" | "cancelled";
      objective?: string;
      started_at?: string;
      updated_at?: string;
    }
  | undefined => {
  if (!goalState) return undefined;
  if (
    goalState.status !== "active" &&
    goalState.status !== "completed" &&
    goalState.status !== "cancelled"
  ) {
    throw new TypeError("Runtime goal_state status is invalid");
  }
  const trimmedObjective = goalState.objective?.trim();
  const objective =
    trimmedObjective && trimmedObjective.length > 0
      ? [...trimmedObjective].slice(0, MAX_GOAL_OBJECTIVE_CHARS).join("")
      : undefined;
  return {
    status: goalState.status,
    ...(objective !== undefined ? { objective } : {}),
    ...(goalState.started_at ? { started_at: goalState.started_at } : {}),
    ...(goalState.updated_at ? { updated_at: goalState.updated_at } : {}),
  };
};

const activityIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

const assertActivityId = (activityId: string): void => {
  if (!activityIdPattern.test(activityId)) {
    throw new TypeError("Runtime activity ID is invalid");
  }
};

const assertPublicActivityText = (value: string, field: string): void => {
  if (value.trim().length === 0 || [...value].length > 200) {
    throw new TypeError(
      `Runtime activity ${field} must be a non-empty string of at most 200 characters`,
    );
  }
};

const assertNonNegativeInt = (value: number, field: string): number => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(
      `Runtime usage ${field} must be a non-negative integer`,
    );
  }
  return value;
};

const assertUnitRatio = (value: number, field: string): number => {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new TypeError(`Runtime usage ${field} must be in [0, 1]`);
  }
  return value;
};

const toContractUsageTokenCounts = (counts: RuntimeUsageTokenCounts) => {
  const input = assertNonNegativeInt(counts.input, "input");
  const cache_read = assertNonNegativeInt(counts.cacheRead, "cache_read");
  const cache_write = assertNonNegativeInt(counts.cacheWrite, "cache_write");
  const output = assertNonNegativeInt(counts.output, "output");
  const reasoning =
    counts.reasoning === undefined
      ? undefined
      : assertNonNegativeInt(counts.reasoning, "reasoning");
  return {
    input,
    cache_read,
    cache_write,
    output,
    ...(reasoning === undefined ? {} : { reasoning }),
  };
};

const MAX_CONTRACT_TOKENS_PER_SECOND = 1e7;
const MAX_CONTRACT_TELEMETRY_MS = 31_536_000_000;

const sanitizeOptionalContractTelemetryMs = (
  value: number | undefined,
): number | undefined => {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_CONTRACT_TELEMETRY_MS
  ) {
    return undefined;
  }
  return value;
};

const sanitizeOptionalContractTokensPerSecond = (
  value: number | undefined,
): number | undefined => {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > MAX_CONTRACT_TOKENS_PER_SECOND
  ) {
    return undefined;
  }
  const rounded = Math.round(value * 100) / 100;
  if (
    !Number.isFinite(rounded) ||
    rounded < 0 ||
    rounded > MAX_CONTRACT_TOKENS_PER_SECOND
  ) {
    return undefined;
  }
  return rounded;
};

const toContractUsageUpdatedEvent = (
  update: RuntimeUsageUpdatedEvent,
): Extract<OfferedEvent["event"], { type: "usage.updated" }> => {
  if (
    update.granularity !== undefined &&
    update.granularity !== "delta" &&
    update.granularity !== "block" &&
    update.granularity !== "item"
  ) {
    throw new TypeError("Runtime usage granularity is invalid");
  }
  if (
    update.model !== undefined &&
    (update.model.trim().length === 0 || [...update.model].length > 200)
  ) {
    throw new TypeError("Runtime usage model is invalid");
  }
  if (
    update.engine !== undefined &&
    (update.engine.trim().length === 0 || [...update.engine].length > 64)
  ) {
    throw new TypeError("Runtime usage engine is invalid");
  }
  if (
    update.lastUsageSource !== undefined &&
    update.lastUsageSource !== "native_step" &&
    update.lastUsageSource !== "transcript_step" &&
    update.lastUsageSource !== "context_used"
  ) {
    throw new TypeError("Runtime usage last_usage_source is invalid");
  }
  if (
    update.cumulativeUsageSource !== undefined &&
    update.cumulativeUsageSource !== "usage" &&
    update.cumulativeUsageSource !== "context_used"
  ) {
    throw new TypeError("Runtime usage cumulative_usage_source is invalid");
  }
  if (
    update.kvDegradedReason !== undefined &&
    (update.kvDegradedReason.trim().length === 0 ||
      [...update.kvDegradedReason].length > 64)
  ) {
    throw new TypeError("Runtime usage kv_degraded_reason is invalid");
  }
  if (
    update.truncatedReason !== undefined &&
    update.truncatedReason !== "max_tokens"
  ) {
    throw new TypeError("Runtime usage truncated_reason is invalid");
  }
  if (
    update.truncatedMessageId !== undefined &&
    (update.truncatedMessageId.trim().length === 0 ||
      [...update.truncatedMessageId.trim()].length > 128 ||
      update.truncatedReason !== "max_tokens")
  ) {
    throw new TypeError("Runtime usage truncated_message_id is invalid");
  }
  if (update.steps !== undefined && update.steps.length > 32) {
    throw new TypeError("Runtime usage steps must contain at most 32 items");
  }
  const steps = update.steps?.map((step) => {
    if (
      step.granularity !== "delta" &&
      step.granularity !== "block" &&
      step.granularity !== "item"
    ) {
      throw new TypeError("Runtime usage step granularity is invalid");
    }
    if (
      step.model !== undefined &&
      (step.model.trim().length === 0 || [...step.model].length > 200)
    ) {
      throw new TypeError("Runtime usage step model is invalid");
    }
    if (
      step.engine !== undefined &&
      (step.engine.trim().length === 0 || [...step.engine].length > 64)
    ) {
      throw new TypeError("Runtime usage step engine is invalid");
    }
    if (
      step.kvDegradedReason !== undefined &&
      (step.kvDegradedReason.trim().length === 0 ||
        [...step.kvDegradedReason].length > 64)
    ) {
      throw new TypeError("Runtime usage step kv_degraded_reason is invalid");
    }
    if (
      step.truncatedReason !== undefined &&
      step.truncatedReason !== "max_tokens"
    ) {
      throw new TypeError("Runtime usage step truncated_reason is invalid");
    }
    if (!Number.isSafeInteger(step.sequence) || step.sequence < 1) {
      throw new TypeError(
        "Runtime usage step sequence must be a positive integer",
      );
    }
    return {
      sequence: step.sequence,
      ...(step.model === undefined ? {} : { model: step.model.trim() }),
      granularity: step.granularity,
      started_at_unix_ms: assertNonNegativeInt(
        step.startedAtUnixMs,
        "step.started_at_unix_ms",
      ),
      ...(step.firstItemAtUnixMs === undefined
        ? {}
        : {
            first_item_at_unix_ms: assertNonNegativeInt(
              step.firstItemAtUnixMs,
              "step.first_item_at_unix_ms",
            ),
          }),
      responded_at_unix_ms: assertNonNegativeInt(
        step.respondedAtUnixMs,
        "step.responded_at_unix_ms",
      ),
      usage: toContractUsageTokenCounts(step.usage),
      ...(step.kvHitRatio === undefined
        ? {}
        : {
            kv_hit_ratio: assertUnitRatio(step.kvHitRatio, "step.kv_hit_ratio"),
          }),
      ...(step.cumulativeKvHitRatio === undefined
        ? {}
        : {
            cumulative_kv_hit_ratio: assertUnitRatio(
              step.cumulativeKvHitRatio,
              "step.cumulative_kv_hit_ratio",
            ),
          }),
      ...(step.kvDegradedReason === undefined
        ? {}
        : { kv_degraded_reason: step.kvDegradedReason.trim() }),
      ...(step.engine === undefined ? {} : { engine: step.engine.trim() }),
      ...(() => {
        const prompt_ms = sanitizeOptionalContractTelemetryMs(step.promptMs);
        const decode_ms = sanitizeOptionalContractTelemetryMs(step.decodeMs);
        const tokens_per_second = sanitizeOptionalContractTokensPerSecond(
          step.tokensPerSecond,
        );
        return {
          ...(prompt_ms === undefined ? {} : { prompt_ms }),
          ...(decode_ms === undefined ? {} : { decode_ms }),
          ...(tokens_per_second === undefined ? {} : { tokens_per_second }),
          ...(step.truncatedReason === undefined
            ? {}
            : { truncated_reason: step.truncatedReason }),
        };
      })(),
    };
  });
  return {
    type: "usage.updated",
    ...(update.model === undefined ? {} : { model: update.model.trim() }),
    ...(update.granularity === undefined
      ? {}
      : { granularity: update.granularity }),
    ...(update.startedAtUnixMs === undefined
      ? {}
      : {
          started_at_unix_ms: assertNonNegativeInt(
            update.startedAtUnixMs,
            "started_at_unix_ms",
          ),
        }),
    ...(update.firstItemAtUnixMs === undefined
      ? {}
      : {
          first_item_at_unix_ms: assertNonNegativeInt(
            update.firstItemAtUnixMs,
            "first_item_at_unix_ms",
          ),
        }),
    ...(update.respondedAtUnixMs === undefined
      ? {}
      : {
          responded_at_unix_ms: assertNonNegativeInt(
            update.respondedAtUnixMs,
            "responded_at_unix_ms",
          ),
        }),
    last_usage: toContractUsageTokenCounts(update.lastUsage),
    ...(update.lastUsageSource === undefined
      ? {}
      : { last_usage_source: update.lastUsageSource }),
    cumulative_usage: toContractUsageTokenCounts(update.cumulativeUsage),
    ...(update.cumulativeUsageSource === undefined
      ? {}
      : { cumulative_usage_source: update.cumulativeUsageSource }),
    request_count: assertNonNegativeInt(update.requestCount, "request_count"),
    tool_count: assertNonNegativeInt(update.toolCount, "tool_count"),
    tool_error_count: assertNonNegativeInt(
      update.toolErrorCount,
      "tool_error_count",
    ),
    tool_total_ms: assertNonNegativeInt(update.toolTotalMs, "tool_total_ms"),
    ...(update.kvHitRatio === undefined
      ? {}
      : { kv_hit_ratio: assertUnitRatio(update.kvHitRatio, "kv_hit_ratio") }),
    ...(update.cumulativeKvHitRatio === undefined
      ? {}
      : {
          cumulative_kv_hit_ratio: assertUnitRatio(
            update.cumulativeKvHitRatio,
            "cumulative_kv_hit_ratio",
          ),
        }),
    ...(update.kvDegradedReason === undefined
      ? {}
      : { kv_degraded_reason: update.kvDegradedReason.trim() }),
    ...(update.engine === undefined ? {} : { engine: update.engine.trim() }),
    ...(update.isLocal === undefined ? {} : { is_local: update.isLocal }),
    ...(() => {
      const prompt_ms = sanitizeOptionalContractTelemetryMs(update.promptMs);
      const decode_ms = sanitizeOptionalContractTelemetryMs(update.decodeMs);
      const tokens_per_second = sanitizeOptionalContractTokensPerSecond(
        update.tokensPerSecond,
      );
      return {
        ...(prompt_ms === undefined ? {} : { prompt_ms }),
        ...(decode_ms === undefined ? {} : { decode_ms }),
        ...(tokens_per_second === undefined ? {} : { tokens_per_second }),
        ...(update.truncatedReason === undefined
          ? {}
          : { truncated_reason: update.truncatedReason }),
        ...(update.truncatedMessageId === undefined
          ? {}
          : { truncated_message_id: update.truncatedMessageId.trim() }),
      };
    })(),
    ...(update.final === undefined ? {} : { final: update.final }),
    ...(steps === undefined || steps.length === 0 ? {} : { steps }),
  };
};

const assertPublicActivityContent = (
  blocks: readonly RunActivityContentBlock[] | undefined,
): void => {
  if (blocks === undefined) return;
  if (blocks.length > 6) {
    throw new TypeError(
      "Runtime activity content must contain at most 6 blocks",
    );
  }
  for (const block of blocks) {
    if (
      !["text", "code", "json"].includes(block.format) ||
      block.content.trim().length === 0 ||
      [...block.content].length > 4000 ||
      (block.label !== undefined &&
        (block.label.trim().length === 0 || [...block.label].length > 80))
    ) {
      throw new TypeError("Runtime activity content block is invalid");
    }
  }
};

const serializePublicActivityProgress = (
  progress: RunActivityProgress | undefined,
): RunActivityProgress | undefined => {
  if (progress === undefined) return undefined;
  const serialized: RunActivityProgress = {};
  for (const key of ["done", "total", "cached"] as const) {
    const value = progress[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError(
        `Runtime activity progress.${key} must be a non-negative integer`,
      );
    }
    serialized[key] = value;
  }
  if (progress.percent !== undefined) {
    if (
      !Number.isSafeInteger(progress.percent) ||
      progress.percent < 0 ||
      progress.percent > 100
    ) {
      throw new TypeError(
        "Runtime activity progress.percent must be an integer between 0 and 100",
      );
    }
    serialized.percent = progress.percent;
  }
  return serialized;
};

const CANONICAL_MCP_FAILURE_DETAILS: Readonly<
  Record<
    | "start_failed"
    | "timeout"
    | "credentials_missing"
    | "policy_blocked"
    | "tools_changed",
    string
  >
> = {
  start_failed: "MCP server failed to start",
  timeout: "MCP server timed out while starting",
  credentials_missing: "MCP server requires credentials",
  policy_blocked: "MCP server is blocked by policy",
  tools_changed: "MCP server tools changed and require approval",
};

const SAFE_MCP_SERVER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const SAFE_MCP_DISPLAY_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,63}$/u;
const UNSAFE_MCP_IDENTIFIER_CHARS = /[/\\:=@?&;"'<>|]/u;
const MCP_SECRET_KEYWORD_PATTERN =
  /(?:^|[^A-Za-z0-9])(token|api[_-]?key|apikey|secret|password|passwd|authorization|cookie|bearer|basic|credential)(?:$|[^A-Za-z0-9])/iu;
const MCP_SECRET_PREFIX_PATTERN =
  /\b(?:th_agent_|mcp_ctx_|cli_ctx_|sk-[A-Za-z0-9_-]{6,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{12,})/iu;
const MCP_HIGH_ENTROPY_TOKEN_PATTERN = /^[A-Za-z0-9_-]{24,}$/u;

const DEFAULT_SAFE_MCP_SERVER_ID = "mcp_server";
const DEFAULT_SAFE_MCP_DISPLAY_NAME = "MCP Server";

const hasControlCharacter = (value: string): boolean => {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

const looksLikeOpaqueMcpSecret = (token: string): boolean => {
  if (!MCP_HIGH_ENTROPY_TOKEN_PATTERN.test(token)) return false;
  return /[0-9]/u.test(token) && /[A-Za-z]/u.test(token);
};

const hasUnsafeMcpIdentifierContent = (raw: string): boolean => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return true;
  if (UNSAFE_MCP_IDENTIFIER_CHARS.test(trimmed) || hasControlCharacter(trimmed))
    return true;
  if (
    MCP_SECRET_KEYWORD_PATTERN.test(trimmed) ||
    MCP_SECRET_PREFIX_PATTERN.test(trimmed)
  ) {
    return true;
  }
  for (const part of trimmed.split(/\s+/u)) {
    if (looksLikeOpaqueMcpSecret(part)) return true;
  }
  return false;
};

const sanitizeMcpServerId = (raw: string): string => {
  const trimmed = raw.trim();
  if (
    hasUnsafeMcpIdentifierContent(trimmed) ||
    !SAFE_MCP_SERVER_ID_PATTERN.test(trimmed)
  ) {
    return DEFAULT_SAFE_MCP_SERVER_ID;
  }
  return trimmed;
};

const sanitizeMcpDisplayName = (raw: string, fallbackId: string): string => {
  const normalized = raw.trim().replace(/\s+/gu, " ");
  if (
    hasUnsafeMcpIdentifierContent(normalized) ||
    !SAFE_MCP_DISPLAY_NAME_PATTERN.test(normalized)
  ) {
    return fallbackId !== DEFAULT_SAFE_MCP_SERVER_ID
      ? fallbackId
      : DEFAULT_SAFE_MCP_DISPLAY_NAME;
  }
  return normalized;
};

const sanitizeMcpSettingsRoute = (
  route: string | undefined,
): string | undefined => {
  if (route === undefined) return undefined;
  const trimmed = route.trim();
  if (trimmed.length === 0) return undefined;
  if (
    trimmed.length > 200 ||
    /[\s\\]/u.test(trimmed) ||
    hasControlCharacter(trimmed) ||
    trimmed.includes("..") ||
    trimmed.includes("://") ||
    trimmed.startsWith("//")
  ) {
    return "/settings/services#mcp";
  }
  if (
    trimmed.startsWith("/settings/") ||
    trimmed === "/apps" ||
    trimmed.startsWith("/apps/") ||
    trimmed.startsWith("/apps#")
  ) {
    return trimmed;
  }
  return "/settings/services#mcp";
};

const isMcpFailureReason = (
  value: string,
): value is keyof typeof CANONICAL_MCP_FAILURE_DETAILS =>
  Object.hasOwn(CANONICAL_MCP_FAILURE_DETAILS, value);

const serializeMcpDiagnosis = (
  diagnosis: RunMcpDiagnosis | undefined,
):
  | {
      status: "degraded" | "healthy";
      servers?: {
        server_id: string;
        display_name: string;
        reason:
          | "start_failed"
          | "timeout"
          | "credentials_missing"
          | "policy_blocked"
          | "tools_changed";
        detail?: string;
        retryable: boolean;
      }[];
      retryable: boolean;
      settings_route?: string;
      agent_actor_id?: string;
    }
  | undefined => {
  if (diagnosis === undefined) return undefined;
  if (diagnosis.status !== "degraded" && diagnosis.status !== "healthy") {
    throw new TypeError("Runtime MCP diagnosis status is invalid");
  }
  if (diagnosis.status === "healthy") {
    if (diagnosis.servers && diagnosis.servers.length > 0) {
      throw new TypeError(
        "Healthy Runtime MCP diagnosis must not list failing servers",
      );
    }
    return {
      status: "healthy",
      retryable: false,
      ...(diagnosis.agentActorId === undefined
        ? {}
        : { agent_actor_id: diagnosis.agentActorId }),
    };
  }
  if (
    !Array.isArray(diagnosis.servers) ||
    diagnosis.servers.length === 0 ||
    diagnosis.servers.length > 20
  ) {
    throw new TypeError(
      "Degraded Runtime MCP diagnosis must list between 1 and 20 servers",
    );
  }
  const seenIds = new Map<string, number>();
  const servers = diagnosis.servers.map((server) => {
    const reason = server.reason;
    if (
      !isMcpFailureReason(reason) ||
      server.serverId.trim().length === 0 ||
      server.displayName.trim().length === 0
    ) {
      throw new TypeError("Runtime MCP server diagnosis entry is invalid");
    }
    const baseId = sanitizeMcpServerId(server.serverId);
    const count = seenIds.get(baseId) ?? 0;
    seenIds.set(baseId, count + 1);
    const serverId = count > 0 ? `${baseId}_${count + 1}` : baseId;
    const displayName = sanitizeMcpDisplayName(server.displayName, baseId);
    return {
      server_id: serverId,
      display_name: displayName,
      reason,
      detail: CANONICAL_MCP_FAILURE_DETAILS[reason],
      retryable:
        Boolean(server.retryable) &&
        reason !== "policy_blocked" &&
        reason !== "tools_changed",
    };
  });
  const settingsRoute = sanitizeMcpSettingsRoute(diagnosis.settingsRoute);
  return {
    status: "degraded",
    servers,
    retryable:
      Boolean(diagnosis.retryable) &&
      servers.some((server) => server.retryable),
    ...(settingsRoute === undefined ? {} : { settings_route: settingsRoute }),
    ...(diagnosis.agentActorId === undefined
      ? {}
      : { agent_actor_id: diagnosis.agentActorId }),
  };
};
