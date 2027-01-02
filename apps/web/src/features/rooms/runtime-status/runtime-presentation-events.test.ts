import { describe, expect, it } from "vitest";

import type { TeamHubRuntimePresentationEventRecord } from "@/features/teamhub/teamhub-types";

import { commandFromActivityEntries } from "./runtime-activity-command";
import { normalizeRuntimePresentationEventRecord } from "./runtime-presentation-events-query";
import {
  projectRuntimeChatPresentation,
  type RuntimeActivityEntry,
} from "./runtime-presentation-events";

describe("Runtime presentation events", () => {
  it("restores queued status from persisted events and clears it when execution starts", () => {
    const queued = statusRecord("1", "queued");
    expect(projectRuntimeChatPresentation([queued]).items).toEqual([
      expect.objectContaining({ status: "queued" }),
    ]);
    expect(
      projectRuntimeChatPresentation([queued, statusRecord("2", "working")])
        .items,
    ).toEqual([expect.objectContaining({ status: "working" })]);
    expect(
      projectRuntimeChatPresentation([queued, statusRecord("2", "working")])
        .items[0],
    ).not.toHaveProperty("title");
  });

  it("projects status and formal Messages in durable ordinal order", () => {
    const presentation = projectRuntimeChatPresentation([
      statusRecord("1", "working", undefined, "segment-1"),
      planRecord("2", "segment-1"),
      outputRecord("3", "segment-1", "message-1"),
      statusRecord("4", "thinking", "Inspecting runtime status", "segment-2"),
      outputRecord("5", "segment-2", "message-2"),
    ]);

    expect(presentation.items).toEqual([
      {
        key: "segment-1",
        plan: {
          explanation: "private plan detail",
          steps: [{ content: "private step", status: "in_progress" }],
        },
        outputs: [
          {
            kind: "message",
            outputId: "message-1",
          },
        ],
        segmentId: "segment-1",
        status: "working",
        type: "status",
      },
      {
        key: "output:segment-1:message-1",
        messageId: "message-1",
        segmentId: "segment-1",
        type: "message",
      },
      {
        key: "segment-2",
        marks: [
          {
            key: "thinking:4",
            title: "Inspecting runtime status",
            type: "thinking",
          },
        ],
        plan: {
          explanation: "private plan detail",
          steps: [{ content: "private step", status: "in_progress" }],
        },
        outputs: [
          {
            kind: "message",
            outputId: "message-2",
          },
        ],
        segmentId: "segment-2",
        status: "thinking",
        title: "Inspecting runtime status",
        type: "status",
      },
      {
        key: "output:segment-2:message-2",
        messageId: "message-2",
        segmentId: "segment-2",
        type: "message",
      },
    ]);
    expect(presentation.currentStatus).toBe("thinking");
    expect(presentation.currentTitle).toBe("Inspecting runtime status");
  });

  it("suppresses stopped status and renders a repeated Message once", () => {
    const presentation = projectRuntimeChatPresentation([
      statusRecord("1", "working", undefined, "segment-1"),
      outputRecord("2", "segment-1", "message-1"),
      statusRecord("3", "thinking", undefined, "segment-2"),
      outputRecord("4", "segment-2", "message-1"),
      stoppedRecord("5", "segment-3"),
    ]);

    expect(presentation.items).toEqual([
      {
        key: "segment-1",
        outputs: [
          {
            kind: "message",
            outputId: "message-1",
          },
        ],
        segmentId: "segment-1",
        status: "working",
        type: "status",
      },
      {
        key: "output:segment-1:message-1",
        messageId: "message-1",
        segmentId: "segment-1",
        type: "message",
      },
      {
        key: "segment-2",
        marks: [{ key: "thinking:3", type: "thinking" }],
        outputs: [
          {
            kind: "message",
            outputId: "message-1",
          },
        ],
        segmentId: "segment-2",
        status: "thinking",
        type: "status",
      },
      {
        key: "segment-3",
        segmentId: "segment-3",
        status: "thinking",
        terminalOutcome: "completed",
        type: "status",
      },
    ]);
    expect(presentation.currentStatus).toBeUndefined();
    expect(presentation.currentTitle).toBeUndefined();
  });

  it("keeps one activity identity across a Message segment boundary", () => {
    const presentation = projectRuntimeChatPresentation([
      statusRecord("1", "working", undefined, "segment-1"),
      activityStartedRecord(
        "2",
        "activity-1",
        "tool",
        "Using Send Message",
        "segment-1",
      ),
      activityUpdatedRecord(
        "3",
        "activity-1",
        "Publishing the answer",
        "segment-1",
      ),
      outputRecord("4", "segment-1", "message-1"),
      activityFinishedRecord("5", "activity-1", "succeeded", "segment-2"),
      activityStartedRecord(
        "6",
        "activity-2",
        "response",
        "Composing a response",
        "segment-2",
      ),
    ]);

    expect(presentation.items).toEqual([
      {
        activities: [
          {
            activityId: "activity-1",
            detail: "Publishing the answer",
            entries: [{ detail: "Publishing the answer", type: "progress" }],
            kind: "tool",
            title: "Using Send Message",
          },
        ],
        key: "segment-1",
        marks: [{ activityId: "activity-1", type: "activity" }],
        outputs: [
          {
            kind: "message",
            outputId: "message-1",
          },
        ],
        segmentId: "segment-1",
        status: "working",
        type: "status",
      },
      {
        key: "output:segment-1:message-1",
        messageId: "message-1",
        segmentId: "segment-1",
        type: "message",
      },
      {
        activities: [
          {
            activityId: "activity-1",
            detail: "Publishing the answer",
            entries: [{ detail: "Publishing the answer", type: "progress" }],
            kind: "tool",
            outcome: "succeeded",
            title: "Using Send Message",
          },
          {
            activityId: "activity-2",
            kind: "response",
            title: "Composing a response",
          },
        ],
        key: "segment-2",
        marks: [{ activityId: "activity-2", type: "activity" }],
        segmentId: "segment-2",
        status: "working",
        type: "status",
      },
    ]);
  });

  it("keeps concrete activity content and progress in event order", () => {
    const presentation = projectRuntimeChatPresentation([
      statusRecord("1", "working"),
      activityStartedRecord(
        "2",
        "activity-command",
        "command",
        "Running a command",
        "segment-1",
        [{ content: "pnpm test", format: "code", label: "Command" }],
      ),
      activityUpdatedRecord(
        "3",
        "activity-command",
        "Running Web tests",
        "segment-1",
      ),
      activityFinishedRecord(
        "4",
        "activity-command",
        "succeeded",
        "segment-1",
        [{ content: "43 tests passed", format: "text", label: "Result" }],
      ),
    ]);

    expect(presentation.items[0]).toMatchObject({
      activities: [
        {
          activityId: "activity-command",
          entries: [
            {
              block: {
                content: "pnpm test",
                format: "code",
                label: "Command",
              },
              type: "content",
            },
            { detail: "Running Web tests", type: "progress" },
            {
              block: {
                content: "43 tests passed",
                format: "text",
                label: "Result",
              },
              type: "content",
            },
          ],
          outcome: "succeeded",
        },
      ],
    });
  });

  it("projects waiting_background status without inheriting stale status titles", () => {
    const thinking = statusRecord("1", "thinking", "Checking workspace");
    const waiting = statusRecord("2", "waiting_background");
    expect(projectRuntimeChatPresentation([thinking, waiting]).items).toEqual([
      {
        key: "segment-1",
        marks: [
          {
            key: "thinking:1",
            title: "Checking workspace",
            type: "thinking",
          },
        ],
        segmentId: "segment-1",
        status: "waiting_background",
        type: "status",
      },
    ]);
    expect(
      projectRuntimeChatPresentation([thinking, waiting]).items[0],
    ).not.toHaveProperty("title");
  });
});

function statusRecord(
  eventOrdinal: string,
  status: "queued" | "working" | "thinking" | "waiting_background",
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

function stoppedRecord(
  eventOrdinal: string,
  segmentId: string,
): TeamHubRuntimePresentationEventRecord {
  return {
    event: {
      outcome: "completed",
      status: "stopped",
      type: "status.changed",
    },
    event_ordinal: eventOrdinal,
    segment_id: segmentId,
  };
}

function planRecord(
  eventOrdinal: string,
  segmentId: string,
): TeamHubRuntimePresentationEventRecord {
  return {
    event: {
      explanation: "private plan detail",
      steps: [{ content: "private step", status: "in_progress" }],
      type: "plan.updated",
    },
    event_ordinal: eventOrdinal,
    segment_id: segmentId,
  };
}

function outputRecord(
  eventOrdinal: string,
  segmentId: string,
  messageId: string,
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

function activityStartedRecord(
  eventOrdinal: string,
  activityId: string,
  kind: "command" | "tool" | "response",
  title: string,
  segmentId: string,
  content?: NonNullable<
    Extract<
      TeamHubRuntimePresentationEventRecord["event"],
      { type: "activity.started" }
    >["content"]
  >,
): TeamHubRuntimePresentationEventRecord {
  return {
    event: {
      activity_id: activityId,
      ...(content === undefined ? {} : { content }),
      kind,
      title,
      type: "activity.started",
    },
    event_ordinal: eventOrdinal,
    segment_id: segmentId,
  };
}

function activityUpdatedRecord(
  eventOrdinal: string,
  activityId: string,
  detail: string,
  segmentId: string,
): TeamHubRuntimePresentationEventRecord {
  return {
    event: {
      activity_id: activityId,
      detail,
      type: "activity.updated",
    },
    event_ordinal: eventOrdinal,
    segment_id: segmentId,
  };
}

function activityFinishedRecord(
  eventOrdinal: string,
  activityId: string,
  outcome: "succeeded",
  segmentId: string,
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

it("preserves unconfirmed follow-up evidence on a successful terminal event", () => {
  const result = projectRuntimeChatPresentation([
    {
      event_ordinal: "1",
      segment_id: "segment-follow-up",
      event: {
        type: "status.changed",
        status: "stopped",
        outcome: "completed",
        unconfirmed_input_ids: ["input-follow-up"],
      },
    },
  ]);
  expect(result.currentStatus).toBeUndefined();
  expect(result.items[0]).toMatchObject({
    terminalOutcome: "completed",
    unconfirmedInputIds: ["input-follow-up"],
  });
});

it("projects loading_local_model stage on queued status and clears it on working", () => {
  const loadingEvent: TeamHubRuntimePresentationEventRecord = {
    event: {
      stage: "loading_local_model",
      status: "queued",
      type: "status.changed",
    },
    event_ordinal: "1",
    segment_id: "segment-1",
  };
  const loading = projectRuntimeChatPresentation([loadingEvent]);
  expect(loading.currentStatus).toBe("queued");
  expect(loading.currentStage).toBe("loading_local_model");
  expect(loading.items[0]).toMatchObject({
    stage: "loading_local_model",
    status: "queued",
  });

  const started = projectRuntimeChatPresentation([
    loadingEvent,
    statusRecord("2", "working"),
  ]);
  expect(started.currentStatus).toBe("working");
  expect(started.currentStage).toBeUndefined();
  expect(started.items[0]).not.toHaveProperty("stage");
});

it("handles missing, null, and empty segment_id records without crashing", () => {
  const missingSegmentId = {
    event: { status: "working", type: "status.changed" },
    event_ordinal: "1",
  } as unknown as TeamHubRuntimePresentationEventRecord;

  const singleMissing = projectRuntimeChatPresentation([missingSegmentId]);
  expect(singleMissing.currentStatus).toBe("working");
  expect(singleMissing.items).toEqual([
    expect.objectContaining({
      key: "segment-fallback-1",
      segmentId: "segment-fallback-1",
      status: "working",
      type: "status",
    }),
  ]);

  const nullSegmentId = {
    event: {
      activity_id: "act-legacy-1",
      kind: "tool",
      title: "Checking status",
      type: "activity.started",
    },
    event_ordinal: "2",
    segment_id: null,
  } as unknown as TeamHubRuntimePresentationEventRecord;

  const emptySegmentId = {
    event: {
      activity_id: "act-legacy-1",
      outcome: "succeeded",
      type: "activity.finished",
    },
    event_ordinal: "3",
    segment_id: "   ",
  } as unknown as TeamHubRuntimePresentationEventRecord;

  const sequence = projectRuntimeChatPresentation([
    missingSegmentId,
    nullSegmentId,
    emptySegmentId,
    statusRecord("4", "thinking", "Summarizing", "segment-explicit"),
  ]);
  expect(sequence.currentStatus).toBe("thinking");
  expect(sequence.items).toHaveLength(2);
  expect(sequence.items[0]).toMatchObject({
    activities: [
      {
        activityId: "act-legacy-1",
        kind: "tool",
        outcome: "succeeded",
        title: "Checking status",
      },
    ],
    segmentId: "segment-fallback-1",
    status: "working",
    type: "status",
  });
  expect(sequence.items[1]).toMatchObject({
    segmentId: "segment-explicit",
    status: "thinking",
    title: "Summarizing",
    type: "status",
  });
});

it("handles malformed legacy plan and ordinal fields defensively", () => {
  const result = projectRuntimeChatPresentation([
    {
      event: {
        explanation: "Legacy plan",
        steps: null,
        type: "plan.updated",
      },
      event_ordinal: undefined,
      segment_id: "",
    } as unknown as TeamHubRuntimePresentationEventRecord,
    {
      event: {
        activity_id: "act-1",
        content: null,
        kind: "command",
        title: "Run check",
        type: "activity.started",
      },
      event_ordinal: "not-a-number",
      segment_id: null,
    } as unknown as TeamHubRuntimePresentationEventRecord,
  ]);
  expect(result.items).toHaveLength(1);
  expect(result.items[0]).toMatchObject({
    activities: [
      {
        activityId: "act-1",
        kind: "command",
        title: "Run check",
      },
    ],
    plan: { explanation: "Legacy plan", steps: [] },
    segmentId: "segment-fallback-0",
    type: "status",
  });
});

it("preserves both messages in order when an explicit segment is followed by a missing-segment_id output record", () => {
  const presentation = projectRuntimeChatPresentation([
    statusRecord("1", "working", undefined, "segment-A"),
    outputRecord("2", "segment-A", "m1"),
    {
      event: {
        output_id: "m2",
        output_kind: "message",
        surface: "room_timeline",
        type: "presentation.output_created",
      },
      event_ordinal: "3",
      message_id: "m2",
    } as unknown as TeamHubRuntimePresentationEventRecord,
  ]);

  const messageItems = presentation.items.filter(
    (item) => item.type === "message",
  );
  expect(messageItems.map((item) => item.messageId)).toEqual(["m1", "m2"]);
});

it("preserves input order for activity ordinals ['50', null] and disjoint keys for thinking ordinals ['1', null]", () => {
  const presentation = projectRuntimeChatPresentation([
    {
      event: {
        activity_id: "act-first",
        kind: "tool",
        title: "First tool",
        type: "activity.started",
      },
      event_ordinal: "50",
      segment_id: "segment-order",
    },
    {
      event: {
        activity_id: "act-second",
        kind: "tool",
        title: "Second tool",
        type: "activity.started",
      },
      event_ordinal: null,
      segment_id: "segment-order",
    } as unknown as TeamHubRuntimePresentationEventRecord,
  ]);

  const statusItem = presentation.items[0];
  expect(statusItem?.type).toBe("status");
  if (statusItem?.type === "status") {
    expect(statusItem.activities?.map((a) => a.activityId)).toEqual([
      "act-first",
      "act-second",
    ]);
  }

  const thinkingPresentation = projectRuntimeChatPresentation([
    {
      event: {
        status: "thinking",
        title: "Step 1",
        type: "status.changed",
      },
      event_ordinal: "1",
      segment_id: "segment-think",
    },
    {
      event: {
        status: "thinking",
        title: "Step 2",
        type: "status.changed",
      },
      event_ordinal: null,
      segment_id: "segment-think",
    } as unknown as TeamHubRuntimePresentationEventRecord,
  ]);

  const thinkStatus = thinkingPresentation.items[0];
  expect(thinkStatus?.type).toBe("status");
  if (thinkStatus?.type === "status") {
    const keys = (thinkStatus.marks ?? [])
      .filter((mark) => mark.type === "thinking")
      .map((mark) => mark.key);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
    expect(keys).toEqual(["thinking:1", "thinking:fallback:1"]);
  }
});

it("treats negative ordinals as malformed and preserves input order for activity ordinals ['50', '-1']", () => {
  const presentation = projectRuntimeChatPresentation([
    {
      event: {
        activity_id: "act-50",
        kind: "tool",
        title: "First tool",
        type: "activity.started",
      },
      event_ordinal: "50",
      segment_id: "segment-neg",
    },
    {
      event: {
        activity_id: "act-neg",
        kind: "tool",
        title: "Second tool",
        type: "activity.started",
      },
      event_ordinal: "-1",
      segment_id: "segment-neg",
    },
  ]);

  const statusItem = presentation.items[0];
  expect(statusItem?.type).toBe("status");
  if (statusItem?.type === "status") {
    expect(statusItem.activities?.map((a) => a.activityId)).toEqual([
      "act-50",
      "act-neg",
    ]);
  }
});

it("disambiguates colliding normalized thinking ordinals ['1', '01'] and repeated/adversarial segment keys ['A', null, 'A', 'A#2']", () => {
  const thinkingPresentation = projectRuntimeChatPresentation([
    {
      event: { status: "thinking", title: "One", type: "status.changed" },
      event_ordinal: "1",
      segment_id: "segment-think-dup",
    },
    {
      event: { status: "thinking", title: "Zero-one", type: "status.changed" },
      event_ordinal: "01",
      segment_id: "segment-think-dup",
    },
  ]);

  const thinkStatus = thinkingPresentation.items[0];
  expect(thinkStatus?.type).toBe("status");
  if (thinkStatus?.type === "status") {
    const keys = (thinkStatus.marks ?? [])
      .filter((mark) => mark.type === "thinking")
      .map((mark) => mark.key);
    expect(keys).toEqual(["thinking:1", "thinking:1#2"]);
    expect(new Set(keys).size).toBe(2);
  }

  const repeatedSegments = projectRuntimeChatPresentation([
    statusRecord("1", "working", undefined, "A"),
    {
      event: { status: "working", type: "status.changed" },
      event_ordinal: "2",
      segment_id: null,
    } as unknown as TeamHubRuntimePresentationEventRecord,
    statusRecord("3", "working", undefined, "A"),
    statusRecord("4", "working", undefined, "A#2"),
  ]);

  const statusKeys = repeatedSegments.items
    .filter((item) => item.type === "status")
    .map((item) => item.key);
  expect(statusKeys).toHaveLength(4);
  expect(new Set(statusKeys).size).toBe(4);
  expect(statusKeys).toEqual(["A", "segment-fallback-2", "A#2", "A#2#2"]);
});

it("anchors negative ordinals to running max valid ordinal for ['50', '10', '-1'] across string, number, and bigint", () => {
  for (const negOrdinal of ["-1", -1, -1n] as unknown as string[]) {
    const presentation = projectRuntimeChatPresentation([
      {
        event: {
          activity_id: "act-50",
          kind: "tool",
          title: "Fifty",
          type: "activity.started",
        },
        event_ordinal: "50",
        segment_id: "seg-max",
      },
      {
        event: {
          activity_id: "act-10",
          kind: "tool",
          title: "Ten",
          type: "activity.started",
        },
        event_ordinal: "10",
        segment_id: "seg-max",
      },
      {
        event: {
          activity_id: "act-neg",
          kind: "tool",
          title: "Negative",
          type: "activity.started",
        },
        event_ordinal: negOrdinal,
        segment_id: "seg-max",
      },
    ]);

    const statusItem = presentation.items[0];
    expect(statusItem?.type).toBe("status");
    if (statusItem?.type === "status") {
      expect(statusItem.activities?.map((a) => a.activityId)).toEqual([
        "act-10",
        "act-50",
        "act-neg",
      ]);
    }
  }
});

it("allocates all top-level status and message keys from one shared unique namespace for ['A', null, 'A', 'output:A#2:m3']", () => {
  const presentation = projectRuntimeChatPresentation([
    outputRecord("1", "A", "m1"),
    {
      event: {
        output_id: "m2",
        output_kind: "message",
        surface: "room_timeline",
        type: "presentation.output_created",
      },
      event_ordinal: "2",
      message_id: "m2",
      segment_id: null,
    } as unknown as TeamHubRuntimePresentationEventRecord,
    outputRecord("3", "A", "m3"),
    outputRecord("4", "output:A#2:m3", "m4"),
  ]);

  const allKeys = presentation.items.map((item) => item.key);
  expect(allKeys).toHaveLength(8);
  expect(new Set(allKeys).size).toBe(8);
});

it("allocates 6,000 colliding normalized thinking keys in linear amortized O(1) time", () => {
  const records: TeamHubRuntimePresentationEventRecord[] = [];
  for (let index = 0; index < 6_000; index += 1) {
    records.push({
      event: {
        status: "thinking",
        title: `Step ${index}`,
        type: "status.changed",
      },
      event_ordinal: index % 2 === 0 ? "1" : "01",
      segment_id: "seg-perf",
    });
  }

  const startMs = performance.now();
  const presentation = projectRuntimeChatPresentation(records);
  const elapsedMs = performance.now() - startMs;

  const statusItem = presentation.items[0];
  expect(statusItem?.type).toBe("status");
  if (statusItem?.type === "status") {
    const keys = (statusItem.marks ?? [])
      .filter((mark) => mark.type === "thinking")
      .map((mark) => mark.key);
    expect(keys).toHaveLength(6_000);
    expect(new Set(keys).size).toBe(6_000);
    expect(keys[0]).toBe("thinking:1");
    expect(keys[1]).toBe("thinking:1#2");
    expect(keys[5_999]).toBe("thinking:1#6000");
  }
  expect(elapsedMs).toBeLessThan(200);
});

it("sanitizes null/object activity content blocks at ingest and guards commandFromActivityEntries (#3760 P1-2)", () => {
  const presentation = projectRuntimeChatPresentation(
    [
      statusRecord("1", "working"),
      {
        event: {
          activity_id: "act-malformed",
          content: [
            null,
            { content: null, format: "code", label: "command" },
            { content: { bad: 1 }, format: "json", label: { bad: 2 } },
            { content: "echo healthy", format: "code", label: "command" },
          ],
          kind: "command",
          title: { bad: 3 },
          type: "activity.started",
        },
        event_ordinal: "2",
        segment_id: "seg-malformed",
      } as unknown as TeamHubRuntimePresentationEventRecord,
      {
        event: {
          activity_id: "act-malformed",
          detail: { bad: 4 },
          type: "activity.updated",
        },
        event_ordinal: "3",
        segment_id: "seg-malformed",
      } as unknown as TeamHubRuntimePresentationEventRecord,
      {
        event: {
          activity_id: "act-malformed",
          content: [{ content: null, format: "text", label: "Result" }],
          outcome: "succeeded",
          type: "activity.finished",
        },
        event_ordinal: "4",
        segment_id: "seg-malformed",
      } as unknown as TeamHubRuntimePresentationEventRecord,
    ].map(normalizeRuntimePresentationEventRecord),
  );

  const statusItem = presentation.items.find(
    (item) => item.type === "status" && item.segmentId === "seg-malformed",
  );
  expect(statusItem?.type).toBe("status");
  if (statusItem?.type === "status") {
    const activity = statusItem.activities?.[0];
    expect(activity?.title).toBe("");
    expect(activity?.entries).toEqual([
      {
        block: { content: "echo healthy", format: "code", label: "command" },
        type: "content",
      },
      { detail: "", type: "progress" },
    ]);
    expect(commandFromActivityEntries(activity?.entries)).toBe("echo healthy");
  }

  // Direct unsanitized entries passed to commandFromActivityEntries must never throw.
  const rawMalformedEntries = [
    null,
    {
      block: { content: null, format: "code", label: "command" },
      type: "content",
    },
    {
      block: { content: { bad: 1 }, format: "json", label: { bad: 2 } },
      type: "content",
    },
    {
      block: { content: "ls -la", format: "code", label: "command" },
      type: "content",
    },
  ] as unknown as RuntimeActivityEntry[];
  expect(commandFromActivityEntries(rawMalformedEntries)).toBe("ls -la");
});
