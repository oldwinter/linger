import { displayText } from "./display-text.js";
import { isDryRunPlanResult, renderDryRunPlan } from "./dry-run-contract.js";

export type MeetingWorkspaceJson = Record<string, unknown>;

export const cleanLine = (value: unknown): string =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

export const meetingMemoOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["capture_id", "memo_markdown", "version", "state_version"],
  properties: {
    capture_id: { type: "string", minLength: 1, maxLength: 64 },
    memo_markdown: { type: "string", maxLength: 100000 },
    version: { type: "integer", minimum: 0 },
    updated_at: { type: "string", format: "date-time" },
    state_version: { type: "string", minLength: 1, maxLength: 256 },
  },
} as const;

export const meetingSpeakerBindingSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "speaker_id",
    "fallback_label",
    "display_name",
    "is_self",
    "segment_count",
  ],
  properties: {
    speaker_id: { type: "string", minLength: 1, maxLength: 64 },
    fallback_label: { type: "string" },
    display_name: { type: "string", maxLength: 120 },
    wiki_contact_id: { type: "string", maxLength: 256 },
    contact_document_id: { type: "string", minLength: 1, maxLength: 64 },
    is_self: { type: "boolean" },
    segment_count: { type: "integer", minimum: 0 },
    updated_at: { type: "string", format: "date-time" },
  },
} as const;

export const meetingSelfSpeakerProfileSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    display_name: { type: "string", maxLength: 120 },
    default_speaker_id: { type: "string", maxLength: 64 },
    wiki_contact_id: { type: "string", maxLength: 256 },
  },
} as const;

export const meetingTranscriptOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "capture_id",
    "revision_version",
    "base_offset_ms",
    "has_edits",
    "state_version",
    "segments",
    "speakers",
    "rendered_markdown",
  ],
  properties: {
    capture_id: { type: "string", minLength: 1, maxLength: 64 },
    revision_version: { type: "integer", minimum: 0 },
    updated_at: { type: "string", format: "date-time" },
    base_offset_ms: { type: "integer", minimum: 0 },
    has_edits: { type: "boolean" },
    state_version: { type: "string", minLength: 1, maxLength: 256 },
    segments: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "id",
          "source_segment_ids",
          "start_offset_ms",
          "end_offset_ms",
          "text",
          "edited",
          "speaker_is_self",
        ],
        properties: {
          id: { type: "string", minLength: 1 },
          source_segment_ids: { type: "array", items: { type: "string" } },
          start_offset_ms: { type: "integer", minimum: 0 },
          end_offset_ms: { type: "integer", minimum: 0 },
          speaker_id: { type: "string", maxLength: 64 },
          speaker_name: { type: "string", maxLength: 120 },
          speaker_is_self: { type: "boolean" },
          wiki_contact_id: { type: "string", maxLength: 256 },
          contact_document_id: { type: "string", minLength: 1, maxLength: 64 },
          text: { type: "string" },
          edited: { type: "boolean" },
          split_from_id: { type: "string" },
          merged_from_ids: { type: "array", items: { type: "string" } },
        },
      },
    },
    original_segments: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "start_offset_ms", "end_offset_ms", "text"],
        properties: {
          id: { type: "string", minLength: 1 },
          start_offset_ms: { type: "integer", minimum: 0 },
          end_offset_ms: { type: "integer", minimum: 0 },
          speaker_id: { type: "string", maxLength: 64 },
          text: { type: "string" },
        },
      },
    },
    speakers: {
      type: "array",
      items: meetingSpeakerBindingSchema,
    },
    self_speaker_profile: meetingSelfSpeakerProfileSchema,
    rendered_markdown: { type: "string" },
    original_markdown: { type: "string" },
  },
} as const;

export const meetingSpeakerSetResultOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["capture_id", "speaker", "state_version"],
  properties: {
    capture_id: { type: "string", minLength: 1, maxLength: 64 },
    speaker: meetingSpeakerBindingSchema,
    self_speaker_profile: meetingSelfSpeakerProfileSchema,
    state_version: { type: "string", minLength: 1, maxLength: 256 },
  },
} as const;

export const meetingSpeakerDeleteResultOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["capture_id", "speaker_id", "deleted"],
  properties: {
    capture_id: { type: "string", minLength: 1, maxLength: 64 },
    speaker_id: { type: "string", minLength: 1, maxLength: 64 },
    deleted: { type: "boolean" },
  },
} as const;

export function renderMeetingMemo(result: MeetingWorkspaceJson): string {
  const version = typeof result.version === "number" ? result.version : 0;
  const updatedAt =
    typeof result.updated_at === "string" && result.updated_at
      ? `  updated=${cleanLine(result.updated_at)}`
      : "";
  const lines = [
    `Meeting Memo ${cleanLine(result.capture_id)} (v${version}${updatedAt})`,
    `State version: ${cleanLine(result.state_version)}`,
  ];
  const body =
    typeof result.memo_markdown === "string" ? result.memo_markdown : "";
  lines.push(body ? displayText(body) : "(empty memo)");
  return lines.join("\n");
}

export function renderMeetingMemoSet(result: MeetingWorkspaceJson): string {
  return isDryRunPlanResult(result)
    ? renderDryRunPlan(result, { command: ["meetings", "memo", "set"] })
    : renderMeetingMemo(result);
}

function formatTranscriptClockMs(offsetMs: number): string {
  const safeMs = Number.isFinite(offsetMs) && offsetMs > 0 ? offsetMs : 0;
  const totalSeconds = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

function renderOriginalSegmentsPlain(
  segments: readonly MeetingWorkspaceJson[],
  baseOffsetMs: number,
): string {
  if (segments.length === 0) {
    return "(no original transcript segments)";
  }
  const safeBase = Number.isFinite(baseOffsetMs) ? baseOffsetMs : 0;
  return segments
    .map((seg) => {
      const rawStart =
        typeof seg.start_offset_ms === "number" &&
        Number.isFinite(seg.start_offset_ms)
          ? seg.start_offset_ms
          : 0;
      const rawEnd =
        typeof seg.end_offset_ms === "number" &&
        Number.isFinite(seg.end_offset_ms)
          ? seg.end_offset_ms
          : 0;
      const relStart = Math.max(0, rawStart - safeBase);
      const relEnd = Math.max(relStart, rawEnd - safeBase);
      const start = formatTranscriptClockMs(relStart);
      const end = formatTranscriptClockMs(relEnd);
      const spk =
        typeof seg.speaker_id === "string" && seg.speaker_id.trim() !== ""
          ? ` ${cleanLine(seg.speaker_id)}:`
          : "";
      const text = typeof seg.text === "string" ? cleanLine(seg.text) : "";
      return `[${start} - ${end}]${spk} ${text}`.trim();
    })
    .join("\n");
}

export function renderMeetingTranscript(result: MeetingWorkspaceJson): string {
  const version =
    typeof result.revision_version === "number" ? result.revision_version : 0;
  const segments = Array.isArray(result.segments)
    ? (result.segments as MeetingWorkspaceJson[])
    : [];
  const speakers = Array.isArray(result.speakers)
    ? (result.speakers as MeetingWorkspaceJson[])
    : [];
  const hasOriginal =
    typeof result.original_markdown === "string" ||
    Array.isArray(result.original_segments);
  const lines = [
    `Meeting Transcript ${cleanLine(result.capture_id)} (rev v${version}, segments=${segments.length}, speakers=${speakers.length}, edited=${String(result.has_edits === true)})`,
    `State version: ${cleanLine(result.state_version)}`,
  ];
  if (speakers.length > 0) {
    const spkSummary = speakers
      .map((s) => {
        const selfTag = s.is_self === true ? " [self]" : "";
        return `${cleanLine(s.speaker_id)}=${cleanLine(s.display_name)}${selfTag}`;
      })
      .join(", ");
    lines.push(`Speakers: ${spkSummary}`);
  }
  const md =
    typeof result.rendered_markdown === "string"
      ? result.rendered_markdown
      : "";
  if (hasOriginal) {
    lines.push("Revised Transcript:");
  }
  if (md) {
    lines.push(displayText(md));
  } else if (segments.length === 0) {
    lines.push("(no transcript segments)");
  }
  if (hasOriginal) {
    lines.push("", "Original Transcript:");
    const origMd =
      typeof result.original_markdown === "string"
        ? result.original_markdown
        : "";
    if (origMd.trim() !== "") {
      lines.push(displayText(origMd));
    } else if (Array.isArray(result.original_segments)) {
      const baseOffsetMs =
        typeof result.base_offset_ms === "number" &&
        Number.isFinite(result.base_offset_ms)
          ? result.base_offset_ms
          : 0;
      lines.push(
        renderOriginalSegmentsPlain(
          result.original_segments as MeetingWorkspaceJson[],
          baseOffsetMs,
        ),
      );
    } else {
      lines.push("(no original transcript segments)");
    }
  }
  return lines.join("\n");
}

export function renderMeetingTranscriptEdit(
  result: MeetingWorkspaceJson,
): string {
  return isDryRunPlanResult(result)
    ? renderDryRunPlan(result, { command: ["meetings", "transcript", "edit"] })
    : renderMeetingTranscript(result);
}

export function renderMeetingSpeakerSet(result: MeetingWorkspaceJson): string {
  if (isDryRunPlanResult(result)) {
    return renderDryRunPlan(result, {
      command: ["meetings", "speakers", "set"],
    });
  }
  const speaker =
    result.speaker && typeof result.speaker === "object"
      ? (result.speaker as MeetingWorkspaceJson)
      : {};
  const selfTag = speaker.is_self === true ? " [self]" : "";
  return [
    `Bound speaker ${cleanLine(speaker.speaker_id)} on ${cleanLine(result.capture_id)} -> ${cleanLine(speaker.display_name)}${selfTag}`,
    `State version: ${cleanLine(result.state_version)}`,
  ].join("\n");
}

export function renderMeetingSpeakerDelete(
  result: MeetingWorkspaceJson,
): string {
  if (isDryRunPlanResult(result)) {
    return renderDryRunPlan(result, {
      command: ["meetings", "speakers", "delete"],
    });
  }
  return `Removed custom speaker binding ${cleanLine(result.speaker_id)} on ${cleanLine(result.capture_id)} (deleted=${String(result.deleted === true)}).`;
}

export function renderMeetingHide(result: MeetingWorkspaceJson): string {
  return isDryRunPlanResult(result)
    ? renderDryRunPlan(result, { command: ["meetings", "hide"] })
    : `Meeting hide requested (${cleanLine(result.approval_request_id)}).`;
}
