import { queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubRuntimeExecutionFailure,
  TeamHubRuntimePresentationEventPage,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import {
  isPlainRecord,
  nonEmptyString,
  safeString,
  safeStringArray,
} from "@/lib/payload-records";
import { roomRuntimePresentationEventsQueryKey } from "../room-queries";

type SequenceErrorReason =
  | "invalid_ordinal"
  | "cached_watermark_mismatch"
  | "non_contiguous_ordinal"
  | "page_did_not_advance"
  | "final_watermark_mismatch";

export class RuntimePresentationSequenceError extends Error {
  override readonly name = "RuntimePresentationSequenceError";

  constructor(
    readonly reason: SequenceErrorReason,
    message: string,
  ) {
    super(message);
  }
}

function normalizeActivityContentBlocks(raw: unknown) {
  if (!Array.isArray(raw)) return [];
  const blocks: Array<{
    content: string;
    format: "code" | "json" | "text";
    label?: string;
  }> = [];
  for (const item of raw) {
    if (!isPlainRecord(item) || typeof item.content !== "string") continue;
    const format: "code" | "json" | "text" =
      item.format === "code" || item.format === "json" ? item.format : "text";
    blocks.push({
      content: item.content,
      format,
      ...(typeof item.label === "string" ? { label: item.label } : {}),
    });
  }
  return blocks;
}

type PlanStepStatus = "canceled" | "completed" | "in_progress" | "pending";
type StoppedOutcome = "canceled" | "completed" | "failed";
type ActiveStatus = "queued" | "thinking" | "waiting_background" | "working";

const VALID_PLAN_STEP_STATUSES = new Set<PlanStepStatus>([
  "canceled",
  "completed",
  "in_progress",
  "pending",
]);
const VALID_STOPPED_OUTCOMES = new Set<StoppedOutcome>([
  "canceled",
  "completed",
  "failed",
]);
const VALID_ACTIVE_STATUSES = new Set<ActiveStatus>([
  "queued",
  "thinking",
  "waiting_background",
  "working",
]);
const FAILURE_STRING_FIELDS = [
  "runtime_type",
  "runtime_version",
  "detail",
  "quota_resets_at",
  "profile_id",
  "account_email",
  "executable_override",
  "executable_override_source",
  "message",
  "reason",
  "summary",
] as const;

function normalizeExecutionFailure(
  raw: unknown,
): TeamHubRuntimeExecutionFailure | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const code =
    typeof raw.code === "string" && raw.code.trim().length > 0
      ? raw.code
      : "unclassified";
  const normalized: Record<string, unknown> = { code };
  for (const key of FAILURE_STRING_FIELDS) {
    if (typeof raw[key] === "string") {
      normalized[key] = raw[key];
    }
  }
  if (isPlainRecord(raw.mcp_diagnosis)) {
    normalized.mcp_diagnosis = raw.mcp_diagnosis;
  }
  return normalized as unknown as TeamHubRuntimeExecutionFailure;
}

function normalizeStatusChangedEvent(
  event: Record<string, unknown>,
): TeamHubRuntimePresentationEventRecord["event"] {
  if (event.status === "stopped") {
    const outcome: StoppedOutcome =
      typeof event.outcome === "string" &&
      VALID_STOPPED_OUTCOMES.has(event.outcome as StoppedOutcome)
        ? (event.outcome as StoppedOutcome)
        : "failed";
    const failure = normalizeExecutionFailure(event.failure);
    const unconfirmedInputIds =
      event.unconfirmed_input_ids !== undefined
        ? safeStringArray(event.unconfirmed_input_ids)
        : undefined;
    const next: Record<string, unknown> = {
      ...event,
      type: "status.changed",
      status: "stopped",
      outcome,
    };
    if (failure !== undefined) {
      next.failure = failure;
    } else {
      delete next.failure;
    }
    if (unconfirmedInputIds !== undefined) {
      next.unconfirmed_input_ids = unconfirmedInputIds;
    } else {
      delete next.unconfirmed_input_ids;
    }
    return next as TeamHubRuntimePresentationEventRecord["event"];
  }
  const status: ActiveStatus =
    typeof event.status === "string" &&
    VALID_ACTIVE_STATUSES.has(event.status as ActiveStatus)
      ? (event.status as ActiveStatus)
      : "working";
  const next: Record<string, unknown> = {
    ...event,
    type: "status.changed",
    status,
  };
  if (event.stage === "loading_local_model" || event.stage === "yielded") {
    next.stage = event.stage;
  } else {
    delete next.stage;
  }
  if (
    typeof event.queue_ahead === "number" &&
    Number.isFinite(event.queue_ahead)
  ) {
    next.queue_ahead = event.queue_ahead;
  } else {
    delete next.queue_ahead;
  }
  if (typeof event.title === "string") {
    next.title = event.title;
  } else {
    delete next.title;
  }
  return next as TeamHubRuntimePresentationEventRecord["event"];
}

function normalizePlanSteps(
  raw: unknown,
): Array<{ content: string; status: PlanStepStatus }> {
  if (!Array.isArray(raw)) return [];
  const steps: Array<{ content: string; status: PlanStepStatus }> = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const status: PlanStepStatus =
      typeof item.status === "string" &&
      VALID_PLAN_STEP_STATUSES.has(item.status as PlanStepStatus)
        ? (item.status as PlanStepStatus)
        : "pending";
    steps.push({
      content: safeString(item.content),
      status,
    });
  }
  return steps;
}

/** Sanitizes runtime presentation events at ingest so malformed content, failure details, or plan steps never reach React or parsers. */
export function normalizeRuntimePresentationEventRecord(
  record: TeamHubRuntimePresentationEventRecord,
): TeamHubRuntimePresentationEventRecord {
  const event = record?.event;
  if (!isPlainRecord(event)) return record;
  if (event.type === "status.changed") {
    return {
      ...record,
      event: normalizeStatusChangedEvent(event),
    };
  }
  if (event.type === "plan.updated") {
    const explanation = nonEmptyString(event.explanation);
    return {
      ...record,
      event: {
        type: "plan.updated",
        ...(explanation !== null ? { explanation } : {}),
        steps: normalizePlanSteps(event.steps),
      },
    };
  }
  if (event.type === "activity.started") {
    return {
      ...record,
      event: {
        ...event,
        ...(event.content !== undefined
          ? { content: normalizeActivityContentBlocks(event.content) }
          : {}),
        kind: typeof event.kind === "string" ? event.kind : "tool",
        ...(event.progress !== undefined && !isPlainRecord(event.progress)
          ? { progress: undefined }
          : {}),
        title: safeString(event.title),
      },
    };
  }
  if (event.type === "activity.updated") {
    return {
      ...record,
      event: {
        ...event,
        detail: safeString(event.detail),
        ...(event.progress !== undefined && !isPlainRecord(event.progress)
          ? { progress: undefined }
          : {}),
      },
    };
  }
  if (event.type === "activity.finished") {
    return {
      ...record,
      event: {
        ...event,
        ...(event.content !== undefined
          ? { content: normalizeActivityContentBlocks(event.content) }
          : {}),
      },
    };
  }
  return record;
}

function parseOrdinal(value: string): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,18})$/u.test(value)) {
    throw new RuntimePresentationSequenceError(
      "invalid_ordinal",
      "Invalid Runtime presentation event ordinal.",
    );
  }
  return BigInt(value);
}

export function roomRuntimePresentationEventsQueryOptions(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  roomId: string,
  runStatusId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      collectRuntimePresentationEvents(
        client,
        roomId,
        runStatusId,
        undefined,
        signal,
      ),
    queryKey: roomRuntimePresentationEventsQueryKey(
      tenantId,
      roomId,
      runStatusId,
    ),
    staleTime: Number.POSITIVE_INFINITY,
  });
}

export async function collectRuntimePresentationEvents(
  client: Pick<TeamHubClient, "api">,
  roomId: string,
  runStatusId: string,
  previous?: TeamHubRuntimePresentationEventPage,
  signal?: AbortSignal,
): Promise<TeamHubRuntimePresentationEventPage> {
  const items: TeamHubRuntimePresentationEventPage["items"] = [
    ...(previous?.items ?? []),
  ];
  let after = previous ? previous.published_through_ordinal : "0";
  let cursor = parseOrdinal(after);
  const previousLast = items.at(-1);
  if (
    parseOrdinal(previousLast ? previousLast.event_ordinal : "0") !== cursor
  ) {
    throw new RuntimePresentationSequenceError(
      "cached_watermark_mismatch",
      "Cached Runtime presentation event sequence does not match its published watermark.",
    );
  }

  for (;;) {
    const page = await teamHubData(
      client.api.GET(
        "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
        {
          params: {
            path: { roomId, runId: runStatusId },
            query: { after, limit: 200 },
          },
          signal,
        },
      ),
    );
    const watermark = parseOrdinal(page.published_through_ordinal);
    for (const record of page.items) {
      const ordinal = parseOrdinal(record.event_ordinal);
      if (ordinal !== cursor + 1n) {
        throw new RuntimePresentationSequenceError(
          "non_contiguous_ordinal",
          "Runtime presentation event sequence is not contiguous.",
        );
      }
      cursor = ordinal;
      items.push(normalizeRuntimePresentationEventRecord(record));
    }

    const last = page.items.at(-1)?.event_ordinal;
    if (!page.has_more) {
      if (watermark !== cursor) {
        throw new RuntimePresentationSequenceError(
          "final_watermark_mismatch",
          "Runtime presentation event page ended before its published watermark.",
        );
      }
      return {
        has_more: false,
        items,
        published_through_ordinal: page.published_through_ordinal,
      };
    }
    if (!last) {
      throw new RuntimePresentationSequenceError(
        "page_did_not_advance",
        "Runtime presentation event page did not advance.",
      );
    }
    after = last;
  }
}
