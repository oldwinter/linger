import type {
  TeamHubRuntimePresentationEventRecord,
  TeamHubUsageUpdatedEvent,
} from "@/features/teamhub/teamhub-types";

import {
  buildEventOrdinalSortKey,
  compareEventOrdinalSortKeys,
  normalizeEventOrdinalLabel,
  type EventOrdinalSortKey,
} from "./runtime-event-ordinal";

type RuntimeEvent = TeamHubRuntimePresentationEventRecord["event"];

export function latestRuntimeUsageEvent(
  records: readonly TeamHubRuntimePresentationEventRecord[] | undefined,
): TeamHubUsageUpdatedEvent | undefined {
  if (!records) return undefined;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const event = records[i]?.event;
    if (event?.type === "usage.updated") return event;
  }
  return undefined;
}

export function runtimeStoppedEvent(
  records: readonly TeamHubRuntimePresentationEventRecord[] | undefined,
) {
  if (!records) return undefined;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const event = records[i]?.event;
    if (event?.type === "status.changed" && event.status === "stopped")
      return event;
  }
  return undefined;
}

export type RuntimeExecutionFailure = NonNullable<
  Extract<RuntimeEvent, { status: "stopped" }>["failure"]
>;

export type RuntimeActivityProgress = NonNullable<
  Extract<RuntimeEvent, { type: "activity.started" }>["progress"]
>;

export interface RuntimeActivityPresentation {
  activityId: string;
  detail?: string;
  entries?: readonly RuntimeActivityEntry[];
  kind: Extract<RuntimeEvent, { type: "activity.started" }>["kind"];
  outcome?: Extract<RuntimeEvent, { type: "activity.finished" }>["outcome"];
  progress?: RuntimeActivityProgress;
  title: string;
}

/** Blocking input, review and recovery take precedence over provider phases. */
export function livePhasePriority(activity: RuntimeActivityPresentation) {
  switch (activity.kind) {
    case "interaction":
      return 4;
    case "review":
      return 3;
    case "recovery":
      return 2;
    case "response":
      return activity.title === "responding" ||
        activity.title === "awaiting_model" ||
        activity.title === "prefilling_context"
        ? 1
        : 0;
    default:
      return 0;
  }
}

/** Machine phases that the Sidebar renders as a compact clock notice. */
export function isRuntimePhaseNotice(activity: RuntimeActivityPresentation) {
  return (
    (activity.kind === "response" && livePhasePriority(activity) > 0) ||
    (activity.kind === "review" &&
      (activity.title === "permission_review" ||
        activity.title === "stop_review")) ||
    (activity.kind === "recovery" &&
      (activity.title === "model_retry" ||
        activity.title === "context_compaction" ||
        activity.title === "kv_cache_degraded"))
  );
}

/**
 * Live-only streaming and composition placeholders (`awaiting_model`,
 * `prefilling_context`, `responding`, and `phase-*` tool composition steps)
 * that never belong in settled failure history.
 */
export function isEphemeralFrontierActivity(
  activity: RuntimeActivityPresentation,
) {
  return (
    (activity.kind === "response" && livePhasePriority(activity) > 0) ||
    (activity.kind === "tool" && activity.activityId.startsWith("phase-"))
  );
}

export type RuntimeActivityContentBlock = NonNullable<
  Extract<RuntimeEvent, { type: "activity.started" }>["content"]
>[number];

export type RuntimeActivityEntry =
  | { block: RuntimeActivityContentBlock; type: "content" }
  | { detail: string; type: "progress" };

export interface RuntimePlanPresentation {
  explanation?: string;
  steps: Extract<RuntimeEvent, { type: "plan.updated" }>["steps"];
}

/**
 * What the Room status line names, in the order it happened: thinking, with
 * its title when there is one, and each Activity that started.
 */
export type RuntimeStatusMark =
  | { key: string; title?: string; type: "thinking" }
  | { activityId: string; type: "activity" };

export interface RuntimeOutputPresentation {
  kind: Extract<
    RuntimeEvent,
    { type: "presentation.output_created" }
  >["output_kind"];
  outputId: string;
}

export type RuntimeStatusStage = "loading_local_model" | "yielded";

export type RuntimeChatPresentationItem =
  | {
      activities?: readonly RuntimeActivityPresentation[];
      key: string;
      marks?: readonly RuntimeStatusMark[];
      outputs?: readonly RuntimeOutputPresentation[];
      plan?: RuntimePlanPresentation;
      queueAhead?: number;
      segmentId: string;
      stage?: RuntimeStatusStage;
      status: "queued" | "working" | "thinking" | "waiting_background";
      terminalOutcome?: "canceled" | "completed" | "failed";
      failure?: RuntimeExecutionFailure;
      unconfirmedInputIds?: readonly string[];
      title?: string;
      type: "status";
    }
  | {
      key: string;
      messageId: string;
      segmentId: string;
      type: "message";
    };

export interface RuntimeChatPresentation {
  currentQueueAhead?: number;
  currentStage?: RuntimeStatusStage;
  currentStatus?: "queued" | "working" | "thinking" | "waiting_background";
  currentTitle?: string;
  items: readonly RuntimeChatPresentationItem[];
  latestUsage?: TeamHubUsageUpdatedEvent;
}

type MutableActivity = RuntimeActivityPresentation & {
  readonly activityEntries: RuntimeActivityEntry[];
  readonly sortKey: EventOrdinalSortKey;
};

interface MutableSegment {
  activityIds: Set<string>;
  implicit: boolean;
  marks: RuntimeStatusMark[];
  messageIds: Set<string>;
  outputs: RuntimeOutputPresentation[];
  plan?: RuntimePlanPresentation;
  queueAhead?: number;
  segmentId: string;
  stage?: RuntimeStatusStage;
  status?: "queued" | "working" | "thinking" | "waiting_background";
  terminalOutcome?: "canceled" | "completed" | "failed";
  failure?: RuntimeExecutionFailure;
  unconfirmedInputIds?: readonly string[];
  title?: string;
}

function asReadonlyArray<T>(
  value: readonly T[] | null | undefined,
): readonly T[] {
  return Array.isArray(value) ? value : [];
}

function resolveSegmentIdentity(
  record: TeamHubRuntimePresentationEventRecord,
  recordIndex: number,
  currentSegment: MutableSegment | undefined,
): { readonly implicit: boolean; readonly segmentId: string } {
  if (typeof record.segment_id === "string") {
    const trimmed = record.segment_id.trim();
    if (trimmed.length > 0) {
      return { implicit: false, segmentId: trimmed };
    }
  }
  const canReuseImplicit =
    currentSegment !== undefined &&
    currentSegment.implicit &&
    (!record.message_id ||
      currentSegment.messageIds.size === 0 ||
      currentSegment.messageIds.has(record.message_id));
  if (canReuseImplicit) {
    return { implicit: true, segmentId: currentSegment.segmentId };
  }
  const ordinalLabel = normalizeEventOrdinalLabel(
    record.event_ordinal,
    recordIndex,
  );
  return {
    implicit: true,
    segmentId:
      ordinalLabel === `fallback-${recordIndex}`
        ? `segment-fallback-${recordIndex}`
        : `segment-fallback-${ordinalLabel}`,
  };
}

interface UniqueKeyAllocator {
  readonly nextSuffixByBase: Map<string, number>;
  readonly usedKeys: Set<string>;
}

function createUniqueKeyAllocator(): UniqueKeyAllocator {
  return {
    nextSuffixByBase: new Map<string, number>(),
    usedKeys: new Set<string>(),
  };
}

function allocateUniqueKey(
  allocator: UniqueKeyAllocator,
  baseKey: string,
): string {
  if (!allocator.usedKeys.has(baseKey)) {
    allocator.usedKeys.add(baseKey);
    return baseKey;
  }
  let occurrence = allocator.nextSuffixByBase.get(baseKey) ?? 2;
  let candidate = `${baseKey}#${occurrence}`;
  while (allocator.usedKeys.has(candidate)) {
    occurrence += 1;
    candidate = `${baseKey}#${occurrence}`;
  }
  allocator.nextSuffixByBase.set(baseKey, occurrence + 1);
  allocator.usedKeys.add(candidate);
  return candidate;
}

export function projectRuntimeChatPresentation(
  records: readonly TeamHubRuntimePresentationEventRecord[],
): RuntimeChatPresentation {
  if (!records || records.length === 0) {
    return { items: [] };
  }
  const placedMessageIds = new Set<string>();
  const topLevelKeyAllocator = createUniqueKeyAllocator();
  const thinkingKeyAllocator = createUniqueKeyAllocator();
  const items: RuntimeChatPresentationItem[] = [];
  const activities = new Map<string, MutableActivity>();
  let currentPlan: RuntimePlanPresentation | undefined;
  let currentQueueAhead: number | undefined;
  let currentStage: RuntimeStatusStage | undefined;
  let currentStatus:
    | "queued"
    | "working"
    | "thinking"
    | "waiting_background"
    | undefined;
  let currentTitle: string | undefined;
  let runningMaxValidOrdinal: bigint | undefined;
  let latestUsage: TeamHubUsageUpdatedEvent | undefined;
  let segment: MutableSegment | undefined;

  const flushSegment = () => {
    if (!segment) return;
    const segmentActivities = [...segment.activityIds]
      .map((activityId) => activities.get(activityId))
      .filter((activity): activity is MutableActivity => Boolean(activity))
      .sort((left, right) =>
        compareEventOrdinalSortKeys(left.sortKey, right.sortKey),
      )
      .map((activity) => ({
        activityId: activity.activityId,
        ...(activity.activityEntries.length === 0
          ? {}
          : {
              entries: activity.activityEntries.map((entry) =>
                entry.type === "content"
                  ? { block: { ...entry.block }, type: entry.type }
                  : { ...entry },
              ),
            }),
        ...(activity.detail === undefined ? {} : { detail: activity.detail }),
        kind: activity.kind,
        ...(activity.outcome === undefined
          ? {}
          : { outcome: activity.outcome }),
        ...(activity.progress === undefined
          ? {}
          : { progress: { ...activity.progress } }),
        title: activity.title,
      }));
    const statusKey = allocateUniqueKey(
      topLevelKeyAllocator,
      segment.segmentId,
    );
    items.push({
      key: statusKey,
      segmentId: segment.segmentId,
      ...(segment.queueAhead === undefined
        ? {}
        : { queueAhead: segment.queueAhead }),
      ...(segment.stage === undefined ? {} : { stage: segment.stage }),
      status: segment.status ?? "working",
      ...(segment.title === undefined ? {} : { title: segment.title }),
      ...(segment.failure ? { failure: segment.failure } : {}),
      ...(segment.unconfirmedInputIds?.length
        ? { unconfirmedInputIds: segment.unconfirmedInputIds }
        : {}),
      ...(segment.terminalOutcome === undefined
        ? {}
        : { terminalOutcome: segment.terminalOutcome }),
      ...(segmentActivities.length === 0
        ? {}
        : { activities: segmentActivities }),
      ...(segment.marks.length === 0
        ? {}
        : { marks: segment.marks.map((mark) => ({ ...mark })) }),
      ...(segment.outputs.length === 0
        ? {}
        : { outputs: segment.outputs.map((output) => ({ ...output })) }),
      ...(segment.plan === undefined ? {} : { plan: segment.plan }),
      type: "status",
    });
    for (const messageId of segment.messageIds) {
      if (!placedMessageIds.has(messageId)) {
        placedMessageIds.add(messageId);
        const messageKey = allocateUniqueKey(
          topLevelKeyAllocator,
          `output:${statusKey}:${messageId}`,
        );
        items.push({
          key: messageKey,
          messageId,
          segmentId: segment.segmentId,
          type: "message",
        });
      }
    }
    segment = undefined;
  };

  const selectSegment = (
    record: TeamHubRuntimePresentationEventRecord,
    fallbackIndex: number,
  ): MutableSegment => {
    const resolved = resolveSegmentIdentity(record, fallbackIndex, segment);
    if (segment !== undefined && segment.segmentId === resolved.segmentId) {
      return segment;
    }
    flushSegment();
    segment = {
      activityIds: new Set(
        [...activities.values()]
          .filter((activity) => activity.outcome === undefined)
          .map((activity) => activity.activityId),
      ),
      implicit: resolved.implicit,
      ...(currentPlan === undefined ? {} : { plan: currentPlan }),
      marks: [],
      messageIds: new Set<string>(),
      outputs: [],
      segmentId: resolved.segmentId,
      ...(currentQueueAhead === undefined
        ? {}
        : { queueAhead: currentQueueAhead }),
      ...(currentStage === undefined ? {} : { stage: currentStage }),
      ...(currentStatus === undefined ? {} : { status: currentStatus }),
      ...(currentTitle === undefined ? {} : { title: currentTitle }),
    };
    return segment;
  };

  for (let recordIndex = 0; recordIndex < records.length; recordIndex += 1) {
    const record = records[recordIndex];
    const event = record?.event;
    if (!record || !event || typeof event.type !== "string") {
      continue;
    }
    const ordinalInfo = buildEventOrdinalSortKey(
      record.event_ordinal,
      recordIndex,
      runningMaxValidOrdinal,
    );
    runningMaxValidOrdinal = ordinalInfo.nextMaxValidOrdinal;
    if (event.type === "usage.updated") {
      latestUsage = event;
      continue;
    }
    const selected = selectSegment(record, recordIndex);
    if (event.type === "status.changed") {
      if (event.status === "stopped") {
        selected.status ??= currentStatus ?? "working";
        selected.title ??= currentTitle;
        selected.stage = undefined;
        selected.queueAhead = undefined;
        selected.terminalOutcome = event.outcome;
        selected.unconfirmedInputIds = Array.isArray(
          event.unconfirmed_input_ids,
        )
          ? event.unconfirmed_input_ids
          : undefined;
        selected.failure =
          event.outcome === "failed" ? event.failure : undefined;
        currentStage = undefined;
        currentQueueAhead = undefined;
        currentStatus = undefined;
        currentTitle = undefined;
      } else {
        currentStatus = event.status;
        currentQueueAhead =
          event.status === "queued" ? event.queue_ahead : undefined;
        currentStage = event.status === "queued" ? event.stage : undefined;
        const continuedThought =
          selected.status === "thinking" &&
          selected.marks.at(-1)?.type === "thinking";
        currentTitle =
          event.status === "thinking"
            ? (typeof event.title === "string" ? event.title.trim() : "") ||
              (continuedThought ? currentTitle : undefined)
            : event.status === "queued"
              ? event.title
              : undefined;
        selected.status = currentStatus;
        selected.stage = currentStage;
        selected.queueAhead = currentQueueAhead;
        selected.title = currentTitle;
        // A resumed or post-compaction live phase in the same segment supersedes
        // any prior stopped marker so Stop stays reachable.
        selected.terminalOutcome = undefined;
        selected.failure = undefined;
        if (event.status === "thinking") {
          const baseThinkingKey =
            ordinalInfo.validOrdinal !== undefined
              ? `thinking:${ordinalInfo.validOrdinal.toString()}`
              : `thinking:fallback:${recordIndex}`;
          const thinkingKey = allocateUniqueKey(
            thinkingKeyAllocator,
            baseThinkingKey,
          );
          selected.marks.push({
            key: thinkingKey,
            ...(currentTitle === undefined ? {} : { title: currentTitle }),
            type: "thinking",
          });
        }
      }
      continue;
    }
    if (
      (currentStatus === "queued" || currentStatus === "waiting_background") &&
      (event.type === "activity.started" ||
        event.type === "plan.updated" ||
        event.type === "presentation.output_created")
    ) {
      currentStatus = selected.status = "working";
      currentQueueAhead = selected.queueAhead = undefined;
      currentStage = selected.stage = undefined;
      currentTitle = selected.title = undefined;
    }
    if (event.type === "plan.updated") {
      currentPlan = {
        ...(event.explanation === undefined
          ? {}
          : { explanation: event.explanation }),
        steps: asReadonlyArray(event.steps).map((step) => ({ ...step })),
      };
      selected.plan = currentPlan;
      continue;
    }
    if (event.type === "activity.started") {
      if (typeof event.activity_id !== "string" || !event.activity_id) {
        continue;
      }
      // A live activity (such as context_compaction) arriving after a stopped
      // marker in the same segment supersedes the terminal outcome so Stop stays visible.
      if (selected.terminalOutcome !== undefined) {
        selected.terminalOutcome = undefined;
        selected.failure = undefined;
        if (currentStatus === undefined) {
          currentStatus = "working";
          selected.status = "working";
        }
      }
      activities.set(event.activity_id, {
        activityEntries: asReadonlyArray(event.content).map((block) => ({
          block: { ...block },
          type: "content" as const,
        })),
        activityId: event.activity_id,
        kind: event.kind,
        ...(event.progress === undefined
          ? {}
          : { progress: { ...event.progress } }),
        sortKey: ordinalInfo.sortKey,
        title: event.title,
      });
      selected.activityIds.add(event.activity_id);
      selected.marks.push({ activityId: event.activity_id, type: "activity" });
      continue;
    }
    if (event.type === "activity.updated") {
      if (typeof event.activity_id !== "string" || !event.activity_id) {
        continue;
      }
      const activity = activities.get(event.activity_id);
      if (activity) {
        activity.detail = event.detail;
        if (event.progress !== undefined) {
          activity.progress = { ...event.progress };
        }
        const isTransientPrefillTick =
          activity.kind === "response" &&
          activity.title === "prefilling_context" &&
          event.progress !== undefined;
        const latestEntry = activity.activityEntries.at(-1);
        if (
          !isTransientPrefillTick &&
          (latestEntry?.type !== "progress" ||
            latestEntry.detail !== event.detail)
        ) {
          activity.activityEntries.push({
            detail: event.detail,
            type: "progress",
          });
        }
      }
      selected.activityIds.add(event.activity_id);
      continue;
    }
    if (event.type === "activity.finished") {
      if (typeof event.activity_id !== "string" || !event.activity_id) {
        continue;
      }
      const activity = activities.get(event.activity_id);
      if (activity) {
        activity.outcome = event.outcome;
        const finishedContent = asReadonlyArray(event.content);
        if (finishedContent.length > 0) {
          activity.activityEntries.push(
            ...finishedContent.map((block) => ({
              block: { ...block },
              type: "content" as const,
            })),
          );
        }
      }
      selected.activityIds.add(event.activity_id);
      continue;
    }
    if (event.type === "presentation.output_created") {
      selected.outputs.push({
        kind: event.output_kind,
        outputId: event.output_id,
      });
      if (record.message_id) {
        selected.messageIds.add(record.message_id);
      }
    }
  }

  flushSegment();
  return {
    ...(currentQueueAhead === undefined ? {} : { currentQueueAhead }),
    ...(currentStage === undefined ? {} : { currentStage }),
    ...(currentStatus === undefined ? {} : { currentStatus }),
    ...(currentTitle === undefined ? {} : { currentTitle }),
    ...(latestUsage === undefined ? {} : { latestUsage }),
    items,
  };
}
