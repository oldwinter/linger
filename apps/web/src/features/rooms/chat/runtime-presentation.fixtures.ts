import type { TeamHubRuntimePresentationEventRecord } from "../../teamhub/teamhub-types";

export function runtimeStatusRecord(
  eventOrdinal: string,
  status: "queued" | "working" | "thinking",
  title?: string,
  segmentId = "segment-1",
): TeamHubRuntimePresentationEventRecord {
  return {
    event: {
      status,
      ...(title === undefined ? {} : { title }),
      type: "status.changed",
    },
    event_ordinal: eventOrdinal,
    segment_id: segmentId,
  };
}

export function inputBlock(input: Record<string, unknown>) {
  return [
    { label: "Input", format: "json" as const, content: JSON.stringify(input) },
  ];
}

export function runtimeActivityStartedRecord(
  eventOrdinal: string,
  activityId: string,
  kind: Extract<
    TeamHubRuntimePresentationEventRecord["event"],
    { type: "activity.started" }
  >["kind"],
  title: string,
  segmentId = "segment-1",
  content?: NonNullable<
    Extract<
      TeamHubRuntimePresentationEventRecord["event"],
      { type: "activity.started" }
    >["content"]
  >,
  progress?: NonNullable<
    Extract<
      TeamHubRuntimePresentationEventRecord["event"],
      { type: "activity.started" }
    >["progress"]
  >,
): TeamHubRuntimePresentationEventRecord {
  return {
    event: {
      activity_id: activityId,
      ...(content === undefined ? {} : { content }),
      ...(progress === undefined ? {} : { progress }),
      kind,
      title,
      type: "activity.started",
    },
    event_ordinal: eventOrdinal,
    segment_id: segmentId,
  };
}

export function runtimeActivityUpdatedRecord(
  eventOrdinal: string,
  activityId: string,
  detail: string,
  segmentId = "segment-1",
  progress?: NonNullable<
    Extract<
      TeamHubRuntimePresentationEventRecord["event"],
      { type: "activity.updated" }
    >["progress"]
  >,
): TeamHubRuntimePresentationEventRecord {
  return {
    event: {
      activity_id: activityId,
      detail,
      ...(progress === undefined ? {} : { progress }),
      type: "activity.updated",
    },
    event_ordinal: eventOrdinal,
    segment_id: segmentId,
  };
}

export function runtimeActivityFinishedRecord(
  eventOrdinal: string,
  activityId: string,
  outcome: Extract<
    TeamHubRuntimePresentationEventRecord["event"],
    { type: "activity.finished" }
  >["outcome"],
  segmentId = "segment-1",
  content?: NonNullable<
    Extract<
      TeamHubRuntimePresentationEventRecord["event"],
      { type: "activity.finished" }
    >["content"]
  >,
): TeamHubRuntimePresentationEventRecord {
  return {
    event: {
      activity_id: activityId,
      ...(content === undefined ? {} : { content }),
      outcome,
      type: "activity.finished",
    },
    event_ordinal: eventOrdinal,
    segment_id: segmentId,
  };
}

export function runtimeOutputRecord(
  eventOrdinal: string,
  messageId: string,
  segmentId = "segment-1",
): TeamHubRuntimePresentationEventRecord {
  return {
    event: {
      output_id: messageId,
      output_kind: "message",
      surface: "room_timeline",
      type: "presentation.output_created",
    },
    event_ordinal: eventOrdinal,
    message_id: messageId,
    segment_id: segmentId,
  };
}

export function runtimeMessageOutputRecord(
  eventOrdinal: string,
  outputId: string,
  segmentId = "segment-1",
): TeamHubRuntimePresentationEventRecord {
  return {
    event: {
      output_id: outputId,
      output_kind: "message",
      surface: "room_timeline",
      type: "presentation.output_created",
    },
    event_ordinal: eventOrdinal,
    segment_id: segmentId,
  };
}

export function runtimeTerminalStatusRecord(
  eventOrdinal: string,
  outcome: "canceled" | "completed" | "failed",
  segmentId = "segment-1",
): TeamHubRuntimePresentationEventRecord {
  return {
    event: {
      outcome,
      status: "stopped",
      type: "status.changed",
    },
    event_ordinal: eventOrdinal,
    segment_id: segmentId,
  };
}
