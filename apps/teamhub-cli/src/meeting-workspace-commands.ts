import type { components as MeetingApiComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import type {
  CommandArguments,
  CommandDefinition,
} from "./command-definition.js";
import {
  assertPositionals,
  markdownBodySource,
  option,
  requiredOption,
} from "./command-input.js";
import { pendingConfirmationOutputSchema } from "./confirmation-contract.js";
import {
  dryRunCommandOptions,
  dryRunInputSchemaProperties,
  parseDryRunFlags,
  withDryRunOutputSchema,
} from "./dry-run-contract.js";
import { operationHeaders, teamHubData } from "./http-client.js";
import {
  conflictingFlags,
  inputIssue,
  invalidFlag,
  invalidInput,
  missingFlag,
} from "./input-issues.js";
import {
  meetingMemoOutputSchema,
  meetingSpeakerDeleteResultOutputSchema,
  meetingSpeakerSetResultOutputSchema,
  meetingTranscriptOutputSchema,
  renderMeetingHide,
  renderMeetingMemo,
  renderMeetingMemoSet,
  renderMeetingSpeakerDelete,
  renderMeetingSpeakerSet,
  renderMeetingTranscript,
  renderMeetingTranscriptEdit,
} from "./meeting-workspace-schemas.js";

type TranscriptEditOperation =
  MeetingApiComponents["schemas"]["AgentMeetingTranscriptEditOperation"];

const MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK =
  "Anarlog Meeting Workspace commands are unavailable inside a Task context; ask your Sponsor's AnotherMe in its Meta chat instead.";

const CAPTURE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const SPEAKER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const MAX_MEMO_RUNES = 100_000;
const MAX_SEGMENT_TEXT_RUNES = 20_000;
const MAX_SPEAKER_DISPLAY_NAME_RUNES = 120;
const MAX_WIKI_CONTACT_ID_RUNES = 256;
const MAX_RATIONALE_RUNES = 240;

const TRANSCRIPT_EDIT_OPERATIONS: readonly TranscriptEditOperation[] = [
  "edit_text",
  "split_segment",
  "merge_segments",
  "assign_segment_speaker",
  "reset_to_original",
];
const TRANSCRIPT_EDIT_OPERATION_SET = new Set<string>(
  TRANSCRIPT_EDIT_OPERATIONS,
);

const hasFlag = (args: CommandArguments, name: string) =>
  args.options[name] !== undefined;

function readOptionalString(
  input: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = input[key];
  return typeof value === "string" ? value : undefined;
}

function readOptionalBoolean(
  input: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = input[key];
  return typeof value === "boolean" ? value : undefined;
}

function readOptionalNumber(
  input: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = input[key];
  return typeof value === "number" ? value : undefined;
}

function parseCaptureId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || !CAPTURE_ID_PATTERN.test(trimmed)) {
    throw invalidInput(
      "Provide a valid 1-64 character opaque meeting capture_id.",
      [
        inputIssue(
          "capture_id",
          "invalid_value",
          "must be 1 to 64 letters, digits, underscores, or hyphens starting with a letter or digit.",
        ),
      ],
    );
  }
  return trimmed;
}

function parseSpeakerIdPositional(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || !SPEAKER_ID_PATTERN.test(trimmed)) {
    throw invalidInput(
      "Provide a valid 1-64 character lowercase speaker_id (e.g. speaker_0).",
      [
        inputIssue(
          "speaker_id",
          "invalid_value",
          "must be 1 to 64 lowercase letters, digits, underscores, or hyphens starting with a lowercase letter or digit.",
        ),
      ],
    );
  }
  return trimmed;
}

function parseSpeakerIdFlag(
  raw: string,
  flagName: string,
  allowEmpty: boolean,
): string {
  if (raw.includes("\0")) {
    throw invalidFlag(flagName, "invalid_value", "must not contain NUL bytes.");
  }
  const trimmed = raw.trim();
  if (trimmed === "" && allowEmpty) {
    return "";
  }
  if (!SPEAKER_ID_PATTERN.test(trimmed)) {
    throw invalidFlag(
      flagName,
      "invalid_value",
      "must be 1 to 64 lowercase letters, digits, underscores, or hyphens.",
    );
  }
  return trimmed;
}

function parseNonEmptyBoundedStringFlag(
  raw: string,
  flagName: string,
  maxRunes: number,
): string {
  if (raw.includes("\0")) {
    throw invalidFlag(flagName, "invalid_value", "must not contain NUL bytes.");
  }
  const trimmed = raw.trim();
  const len = [...trimmed].length;
  if (len < 1 || len > maxRunes) {
    throw invalidFlag(
      flagName,
      "out_of_range",
      `must be 1 to ${maxRunes} characters.`,
    );
  }
  return trimmed;
}

function parseNonNegativeIntFlag(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) {
    throw invalidFlag(
      flagName,
      "invalid_type",
      "must be a non-negative integer.",
    );
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw invalidFlag(
      flagName,
      "out_of_range",
      "must be a non-negative safe integer.",
    );
  }
  return parsed;
}

function parseSegmentIdsFlag(raw: string): string[] {
  if (raw.includes("\0")) {
    throw invalidFlag(
      "--segment-ids",
      "invalid_value",
      "must not contain NUL bytes.",
    );
  }
  const rawParts = raw.split(",");
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const rawPart of rawParts) {
    const id = rawPart.trim();
    if (!id) {
      throw invalidFlag(
        "--segment-ids",
        "invalid_value",
        "must not contain empty segment IDs.",
      );
    }
    if (id.length > 128) {
      throw invalidFlag(
        "--segment-ids",
        "out_of_range",
        "each segment ID must be at most 128 characters.",
      );
    }
    if (seen.has(id)) {
      throw invalidFlag(
        "--segment-ids",
        "invalid_value",
        `must not contain duplicate segment ID "${id}".`,
      );
    }
    seen.add(id);
    parts.push(id);
  }
  if (parts.length < 2 || parts.length > 200) {
    throw invalidFlag(
      "--segment-ids",
      "out_of_range",
      "must list 2 to 200 comma-separated segment IDs.",
    );
  }
  return parts;
}

function parseOptionalRationale(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  return parseNonEmptyBoundedStringFlag(
    raw,
    "--rationale",
    MAX_RATIONALE_RUNES,
  );
}

const TRANSCRIPT_EDIT_ALLOWED_FLAGS: Record<
  TranscriptEditOperation,
  readonly string[]
> = {
  edit_text: ["--segment-id", "--text"],
  split_segment: [
    "--segment-id",
    "--first-text",
    "--second-text",
    "--split-offset-ms",
    "--first-speaker-id",
    "--second-speaker-id",
  ],
  merge_segments: ["--segment-ids"],
  assign_segment_speaker: ["--segment-id", "--speaker-id"],
  reset_to_original: [],
};

const ALL_TRANSCRIPT_EDIT_OP_FLAGS = [
  "--segment-id",
  "--segment-ids",
  "--text",
  "--split-offset-ms",
  "--first-text",
  "--second-text",
  "--speaker-id",
  "--first-speaker-id",
  "--second-speaker-id",
] as const;

export const meetingWorkspaceCommandDefinitions: readonly CommandDefinition[] =
  [
    {
      command: ["meetings", "memo", "get"],
      toolName: "meetings_memo_get",
      description:
        "Read your Sponsor's private Markdown memo and optimistic-locking version for one meeting capture.",
      readOnly: true,
      tier: "A",
      schema: true,
      operationId: false,
      unavailableInTask: MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK,
      discoveryTags: [
        "meetings",
        "memo",
        "notes",
        "private",
        "anarlog",
        "read",
      ],
      discoveryAliases: [
        "get meeting memo",
        "read meeting memo",
        "meeting notes",
        "private meeting memo",
      ],
      usage: ["<capture-id> [flags]"],
      arguments: ["<capture-id>  Exact capture_id from teamhub meetings list."],
      options: {},
      examples: ["teamhub meetings memo get cap_01 --json"],
      notes: [
        "AnotherMe-only read backed by GET /api/agent/v1/meetings/memo (getAgentMeetingMemo).",
        "Returns state_version (mmemo1:...) for optimistic-locking updates via teamhub meetings memo set.",
      ],
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["capture_id"],
        properties: {
          capture_id: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            pattern: CAPTURE_ID_PATTERN.source,
          },
        },
      },
      outputSchema: meetingMemoOutputSchema,
      async normalize(args) {
        assertPositionals(args, 1);
        return {
          input: { capture_id: parseCaptureId(args.positionals[0]!) },
        };
      },
      async execute(input, { client }) {
        const captureId = readOptionalString(input, "capture_id") ?? "";
        return await teamHubData(
          client.api.GET("/api/agent/v1/meetings/memo", {
            params: { query: { capture_id: captureId } },
          }),
        );
      },
      render: renderMeetingMemo,
    },
    {
      command: ["meetings", "memo", "set"],
      toolName: "meetings_memo_set",
      description:
        "Save your Sponsor's private Markdown memo for one meeting capture with atomic CAS optimistic locking.",
      readOnly: false,
      tier: "B",
      schema: true,
      operationId: true,
      unavailableInTask: MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK,
      discoveryTags: [
        "meetings",
        "memo",
        "notes",
        "private",
        "anarlog",
        "save",
        "update",
      ],
      discoveryAliases: [
        "set meeting memo",
        "save meeting memo",
        "update meeting memo",
        "write meeting notes",
      ],
      usage: [
        "<capture-id> (--content <text> | --file <path|->) [--dry-run] [--expected-version <token>] [--operation-id <id>] [flags]",
      ],
      arguments: ["<capture-id>  Exact capture_id from teamhub meetings list."],
      options: {
        "--content": {
          description:
            "Inline Markdown memo text; exclusive with --file (outside code, \\n, \\t and \\\\ are decoded).",
          rejectLeadingHyphen: "separate-known-flag",
        },
        "--file": {
          description:
            "Read UTF-8 memo Markdown from a regular file or - for stdin; exclusive with --content.",
          rejectLeadingHyphen: "separate-known-flag",
        },
        ...dryRunCommandOptions,
      },
      examples: [
        'teamhub meetings memo set cap_01 --content "- Follow up with Alice" --dry-run --json',
        "teamhub meetings memo set cap_01 --file ./memo.md --expected-version mmemo1:0:0 --json",
      ],
      notes: [
        "AnotherMe-only Tier B write backed by POST /api/agent/v1/meetings/memo (putAgentMeetingMemo).",
        "Supports --dry-run, --expected-version (mmemo1:...), and transactional --operation-id replay.",
      ],
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["capture_id", "content"],
        properties: {
          capture_id: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            pattern: CAPTURE_ID_PATTERN.source,
          },
          content: {
            type: "string",
            maxLength: MAX_MEMO_RUNES,
          },
          ...dryRunInputSchemaProperties,
        },
      },
      outputSchema: withDryRunOutputSchema(meetingMemoOutputSchema),
      async normalize(args, reader) {
        assertPositionals(args, 1);
        const captureId = parseCaptureId(args.positionals[0]!);
        const dryRunFlags = parseDryRunFlags(args);
        const hasContent = hasFlag(args, "--content");
        const hasFile = hasFlag(args, "--file");
        if (hasContent && hasFile) {
          throw conflictingFlags(["--content", "--file"]);
        }
        if (!hasContent && !hasFile) {
          throw missingFlag(["--content", "--file"]);
        }
        const content = (await markdownBodySource(args, reader, false)) ?? "";
        if (content.includes("\0")) {
          throw invalidFlag(
            hasFile ? "--file" : "--content",
            "invalid_value",
            "must not contain NUL bytes.",
          );
        }
        if ([...content].length > MAX_MEMO_RUNES) {
          throw invalidFlag(
            hasFile ? "--file" : "--content",
            "out_of_range",
            `must be at most ${MAX_MEMO_RUNES} characters.`,
          );
        }
        return {
          input: {
            capture_id: captureId,
            content,
            ...dryRunFlags,
          },
        };
      },
      async execute(input, { client, operationId }) {
        const body: MeetingApiComponents["schemas"]["AgentMeetingMemoSetRequest"] =
          {
            capture_id: readOptionalString(input, "capture_id") ?? "",
            memo_markdown: readOptionalString(input, "content") ?? "",
            ...(readOptionalBoolean(input, "dry_run") === true
              ? { dry_run: true }
              : {}),
            ...(readOptionalString(input, "expected_state_version") !==
            undefined
              ? {
                  expected_state_version: readOptionalString(
                    input,
                    "expected_state_version",
                  ),
                }
              : {}),
            ...(operationId ? { operation_id: operationId } : {}),
          };
        return await teamHubData(
          client.api.POST("/api/agent/v1/meetings/memo", {
            body,
            headers: operationHeaders(operationId),
          }),
        );
      },
      render: renderMeetingMemoSet,
    },
    {
      command: ["meetings", "transcript", "get"],
      toolName: "meetings_transcript_get",
      description:
        "Read the revised meeting transcript segments, speaker bindings, and optional original ASR segments.",
      readOnly: true,
      tier: "A",
      schema: true,
      operationId: false,
      unavailableInTask: MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK,
      discoveryTags: [
        "meetings",
        "transcript",
        "asr",
        "speakers",
        "anarlog",
        "read",
      ],
      discoveryAliases: [
        "get meeting transcript",
        "read meeting transcript",
        "meeting speakers",
        "transcript segments",
      ],
      usage: ["<capture-id> [--include-original] [flags]"],
      arguments: ["<capture-id>  Exact capture_id from teamhub meetings list."],
      options: {
        "--include-original": {
          description:
            "Include immutable original_segments and original_markdown alongside revised segments.",
          boolean: true,
        },
      },
      examples: [
        "teamhub meetings transcript get cap_01 --json",
        "teamhub meetings transcript get cap_01 --include-original --json",
      ],
      notes: [
        "AnotherMe-only read backed by GET /api/agent/v1/meetings/transcript (getAgentMeetingTranscript).",
        "Returns state_version (mtrans1:...) for optimistic-locking edits via teamhub meetings transcript edit.",
      ],
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["capture_id"],
        properties: {
          capture_id: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            pattern: CAPTURE_ID_PATTERN.source,
          },
          include_original: {
            type: "boolean",
            description:
              "When true, include original_segments and original_markdown in the response.",
          },
        },
      },
      outputSchema: meetingTranscriptOutputSchema,
      async normalize(args) {
        assertPositionals(args, 1);
        const captureId = parseCaptureId(args.positionals[0]!);
        const includeOriginal = hasFlag(args, "--include-original")
          ? true
          : undefined;
        return {
          input: {
            capture_id: captureId,
            ...(includeOriginal !== undefined
              ? { include_original: includeOriginal }
              : {}),
          },
        };
      },
      async execute(input, { client }) {
        const captureId = readOptionalString(input, "capture_id") ?? "";
        const includeOriginal = readOptionalBoolean(input, "include_original");
        return await teamHubData(
          client.api.GET("/api/agent/v1/meetings/transcript", {
            params: {
              query: {
                capture_id: captureId,
                ...(includeOriginal !== undefined
                  ? { include_original: includeOriginal }
                  : {}),
              },
            },
          }),
        );
      },
      render: renderMeetingTranscript,
    },
    {
      command: ["meetings", "transcript", "edit"],
      toolName: "meetings_transcript_edit",
      description:
        "Apply an optimistic-locked non-destructive edit, split, merge, speaker assignment, or reset on a meeting transcript.",
      readOnly: false,
      tier: "B",
      schema: true,
      operationId: true,
      unavailableInTask: MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK,
      discoveryTags: [
        "meetings",
        "transcript",
        "edit",
        "split",
        "merge",
        "speaker",
        "correct",
        "anarlog",
      ],
      discoveryAliases: [
        "edit meeting transcript",
        "correct transcript text",
        "split transcript segment",
        "merge transcript segments",
        "assign transcript speaker",
        "reset meeting transcript",
      ],
      usage: [
        "<capture-id> --operation <edit_text|split_segment|merge_segments|assign_segment_speaker|reset_to_original> [flags]",
      ],
      arguments: ["<capture-id>  Exact capture_id from teamhub meetings list."],
      options: {
        "--operation": {
          description:
            "Required edit operation: edit_text, split_segment, merge_segments, assign_segment_speaker, or reset_to_original.",
          rejectLeadingHyphen: true,
        },
        "--segment-id": {
          description:
            "Target segment ID (required for edit_text, split_segment, assign_segment_speaker).",
          rejectLeadingHyphen: true,
        },
        "--segment-ids": {
          description:
            "Comma-separated adjacent segment IDs (2-200; required for merge_segments).",
          rejectLeadingHyphen: true,
        },
        "--text": {
          description:
            "Replacement segment text for edit_text (1-20000 chars; use --text=<val> for leading '-').",
          rejectLeadingHyphen: "separate-token",
        },
        "--split-offset-ms": {
          description:
            "Optional split timestamp in milliseconds for split_segment.",
          rejectLeadingHyphen: true,
        },
        "--first-text": {
          description:
            "First segment text for split_segment (1-20000 chars; use --first-text=<val> for leading '-').",
          rejectLeadingHyphen: "separate-token",
        },
        "--second-text": {
          description:
            "Second segment text for split_segment (1-20000 chars; use --second-text=<val> for leading '-').",
          rejectLeadingHyphen: "separate-token",
        },
        "--speaker-id": {
          description:
            "Speaker ID for assign_segment_speaker (omit or pass empty string to clear assignment).",
          rejectLeadingHyphen: true,
        },
        "--first-speaker-id": {
          description: "Optional speaker ID for first half of split_segment.",
          rejectLeadingHyphen: true,
        },
        "--second-speaker-id": {
          description: "Optional speaker ID for second half of split_segment.",
          rejectLeadingHyphen: true,
        },
        ...dryRunCommandOptions,
      },
      examples: [
        'teamhub meetings transcript edit cap_01 --operation edit_text --segment-id seg_1 --text "Corrected text" --dry-run --json',
        "teamhub meetings transcript edit cap_01 --operation merge_segments --segment-ids seg_1,seg_2 --json",
      ],
      notes: [
        "AnotherMe-only Tier B write backed by POST /api/agent/v1/meetings/transcript/edits (applyAgentMeetingTranscriptEdit).",
        "Preserves immutable original ASR rows; supports --dry-run, --expected-version (mtrans1:...), and --operation-id.",
      ],
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["capture_id", "operation"],
        properties: {
          capture_id: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            pattern: CAPTURE_ID_PATTERN.source,
          },
          operation: { enum: [...TRANSCRIPT_EDIT_OPERATIONS] },
          segment_id: { type: "string", minLength: 1, maxLength: 128 },
          segment_ids: {
            type: "array",
            minItems: 2,
            maxItems: 200,
            items: { type: "string", minLength: 1, maxLength: 128 },
          },
          text: { type: "string", minLength: 1, maxLength: 20000 },
          split_offset_ms: { type: "integer", minimum: 0 },
          first_text: { type: "string", minLength: 1, maxLength: 20000 },
          second_text: { type: "string", minLength: 1, maxLength: 20000 },
          speaker_id: { type: "string", maxLength: 64 },
          first_speaker_id: { type: "string", maxLength: 64 },
          second_speaker_id: { type: "string", maxLength: 64 },
          ...dryRunInputSchemaProperties,
        },
      },
      outputSchema: withDryRunOutputSchema(meetingTranscriptOutputSchema),
      async normalize(args) {
        assertPositionals(args, 1);
        const captureId = parseCaptureId(args.positionals[0]!);
        const rawOp = requiredOption(args, "--operation").trim();
        if (!TRANSCRIPT_EDIT_OPERATION_SET.has(rawOp)) {
          throw invalidFlag(
            "--operation",
            "invalid_value",
            `must be one of ${TRANSCRIPT_EDIT_OPERATIONS.join(", ")}.`,
          );
        }
        const operation = rawOp as TranscriptEditOperation;
        const allowedForOp = new Set(TRANSCRIPT_EDIT_ALLOWED_FLAGS[operation]);
        for (const flagName of ALL_TRANSCRIPT_EDIT_OP_FLAGS) {
          if (hasFlag(args, flagName) && !allowedForOp.has(flagName)) {
            throw conflictingFlags(["--operation", flagName]);
          }
        }
        const dryRunFlags = parseDryRunFlags(args);
        const input: Record<string, unknown> = {
          capture_id: captureId,
          operation,
          ...dryRunFlags,
        };
        switch (operation) {
          case "edit_text":
            input.segment_id = parseNonEmptyBoundedStringFlag(
              requiredOption(args, "--segment-id"),
              "--segment-id",
              128,
            );
            input.text = parseNonEmptyBoundedStringFlag(
              requiredOption(args, "--text"),
              "--text",
              MAX_SEGMENT_TEXT_RUNES,
            );
            break;
          case "split_segment": {
            input.segment_id = parseNonEmptyBoundedStringFlag(
              requiredOption(args, "--segment-id"),
              "--segment-id",
              128,
            );
            input.first_text = parseNonEmptyBoundedStringFlag(
              requiredOption(args, "--first-text"),
              "--first-text",
              MAX_SEGMENT_TEXT_RUNES,
            );
            input.second_text = parseNonEmptyBoundedStringFlag(
              requiredOption(args, "--second-text"),
              "--second-text",
              MAX_SEGMENT_TEXT_RUNES,
            );
            const rawOffset = option(args, "--split-offset-ms");
            if (rawOffset !== undefined) {
              input.split_offset_ms = parseNonNegativeIntFlag(
                rawOffset,
                "--split-offset-ms",
              );
            }
            const firstSpk = option(args, "--first-speaker-id");
            if (firstSpk !== undefined) {
              input.first_speaker_id = parseSpeakerIdFlag(
                firstSpk,
                "--first-speaker-id",
                false,
              );
            }
            const secondSpk = option(args, "--second-speaker-id");
            if (secondSpk !== undefined) {
              input.second_speaker_id = parseSpeakerIdFlag(
                secondSpk,
                "--second-speaker-id",
                false,
              );
            }
            break;
          }
          case "merge_segments":
            input.segment_ids = parseSegmentIdsFlag(
              requiredOption(args, "--segment-ids"),
            );
            break;
          case "assign_segment_speaker": {
            input.segment_id = parseNonEmptyBoundedStringFlag(
              requiredOption(args, "--segment-id"),
              "--segment-id",
              128,
            );
            const rawSpeaker = option(args, "--speaker-id");
            if (rawSpeaker !== undefined) {
              input.speaker_id = parseSpeakerIdFlag(
                rawSpeaker,
                "--speaker-id",
                true,
              );
            }
            break;
          }
          case "reset_to_original":
            break;
        }
        return { input };
      },
      async execute(input, { client, operationId }) {
        const op = readOptionalString(
          input,
          "operation",
        ) as TranscriptEditOperation;
        const segIds = Array.isArray(input.segment_ids)
          ? (input.segment_ids as string[])
          : undefined;
        const body: MeetingApiComponents["schemas"]["AgentMeetingTranscriptEditRequest"] =
          {
            capture_id: readOptionalString(input, "capture_id") ?? "",
            operation: op,
            ...(readOptionalString(input, "segment_id") !== undefined
              ? { segment_id: readOptionalString(input, "segment_id") }
              : {}),
            ...(segIds !== undefined ? { segment_ids: segIds } : {}),
            ...(readOptionalString(input, "text") !== undefined
              ? { text: readOptionalString(input, "text") }
              : {}),
            ...(readOptionalNumber(input, "split_offset_ms") !== undefined
              ? {
                  split_offset_ms: readOptionalNumber(input, "split_offset_ms"),
                }
              : {}),
            ...(readOptionalString(input, "first_text") !== undefined
              ? { first_text: readOptionalString(input, "first_text") }
              : {}),
            ...(readOptionalString(input, "second_text") !== undefined
              ? { second_text: readOptionalString(input, "second_text") }
              : {}),
            ...(readOptionalString(input, "speaker_id") !== undefined
              ? { speaker_id: readOptionalString(input, "speaker_id") }
              : {}),
            ...(readOptionalString(input, "first_speaker_id") !== undefined
              ? {
                  first_speaker_id: readOptionalString(
                    input,
                    "first_speaker_id",
                  ),
                }
              : {}),
            ...(readOptionalString(input, "second_speaker_id") !== undefined
              ? {
                  second_speaker_id: readOptionalString(
                    input,
                    "second_speaker_id",
                  ),
                }
              : {}),
            ...(readOptionalBoolean(input, "dry_run") === true
              ? { dry_run: true }
              : {}),
            ...(readOptionalString(input, "expected_state_version") !==
            undefined
              ? {
                  expected_state_version: readOptionalString(
                    input,
                    "expected_state_version",
                  ),
                }
              : {}),
            ...(operationId ? { operation_id: operationId } : {}),
          };
        return await teamHubData(
          client.api.POST("/api/agent/v1/meetings/transcript/edits", {
            body,
            headers: operationHeaders(operationId),
          }),
        );
      },
      render: renderMeetingTranscriptEdit,
    },
    {
      command: ["meetings", "speakers", "set"],
      toolName: "meetings_speaker_set",
      description:
        "Bind a meeting speaker label to a display name, optional Personal Wiki contact, or self speaker profile.",
      readOnly: false,
      tier: "B",
      schema: true,
      operationId: true,
      unavailableInTask: MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK,
      discoveryTags: [
        "meetings",
        "speakers",
        "speaker",
        "diarization",
        "label",
        "self",
        "anarlog",
      ],
      discoveryAliases: [
        "set meeting speaker",
        "rename meeting speaker",
        "bind meeting speaker",
        "label speaker",
        "mark speaker as self",
      ],
      usage: [
        "<capture-id> <speaker-id> --display-name <name> [--wiki-contact-id <id>] [--contact-document-id <id>] [--self] [--no-save-self-profile] [--dry-run] [--expected-version <token>] [--operation-id <id>] [flags]",
      ],
      arguments: [
        "<capture-id>  Exact capture_id from teamhub meetings list.",
        "<speaker-id>  Lowercase speaker identifier (e.g. speaker_0).",
      ],
      options: {
        "--display-name": {
          description:
            "Required display name for this speaker (1-120 characters).",
          rejectLeadingHyphen: "separate-token",
        },
        "--wiki-contact-id": {
          description: "Optional Personal Wiki contact page key to link.",
          rejectLeadingHyphen: true,
        },
        "--contact-document-id": {
          description: "Optional owner Personal Wiki contact Document ID.",
          rejectLeadingHyphen: true,
        },
        "--self": {
          description:
            "Mark this speaker as the Sponsor (also saves self_speaker_profile unless --no-save-self-profile is set).",
          boolean: true,
        },
        "--no-save-self-profile": {
          description:
            "With --self, keep the self binding local to this meeting without updating self_speaker_profile.",
          boolean: true,
        },
        ...dryRunCommandOptions,
      },
      examples: [
        'teamhub meetings speakers set cap_01 speaker_0 --display-name "Alice Chen" --dry-run --json',
        'teamhub meetings speakers set cap_01 speaker_1 --display-name "Me" --self --json',
      ],
      notes: [
        "AnotherMe-only Tier B write backed by POST /api/agent/v1/meetings/speakers/set (upsertAgentMeetingSpeaker).",
        "Supports --dry-run, --expected-version (mspk1:...), and transactional --operation-id replay.",
      ],
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["capture_id", "speaker_id", "display_name"],
        properties: {
          capture_id: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            pattern: CAPTURE_ID_PATTERN.source,
          },
          speaker_id: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            pattern: SPEAKER_ID_PATTERN.source,
          },
          display_name: {
            type: "string",
            minLength: 1,
            maxLength: MAX_SPEAKER_DISPLAY_NAME_RUNES,
          },
          wiki_contact_id: {
            type: "string",
            minLength: 1,
            maxLength: MAX_WIKI_CONTACT_ID_RUNES,
          },
          contact_document_id: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            pattern: CAPTURE_ID_PATTERN.source,
          },
          self: { type: "boolean" },
          no_save_self_profile: { type: "boolean" },
          ...dryRunInputSchemaProperties,
        },
      },
      outputSchema: withDryRunOutputSchema(meetingSpeakerSetResultOutputSchema),
      async normalize(args) {
        assertPositionals(args, 2);
        const captureId = parseCaptureId(args.positionals[0]!);
        const speakerId = parseSpeakerIdPositional(args.positionals[1]!);
        const displayName = parseNonEmptyBoundedStringFlag(
          requiredOption(args, "--display-name"),
          "--display-name",
          MAX_SPEAKER_DISPLAY_NAME_RUNES,
        );
        const rawWikiContact = option(args, "--wiki-contact-id");
        const wikiContactId =
          rawWikiContact !== undefined
            ? parseNonEmptyBoundedStringFlag(
                rawWikiContact,
                "--wiki-contact-id",
                MAX_WIKI_CONTACT_ID_RUNES,
              )
            : undefined;
        const rawContactDoc = option(args, "--contact-document-id");
        let contactDocumentId: string | undefined;
        if (rawContactDoc !== undefined) {
          const trimmed = rawContactDoc.trim();
          if (
            !trimmed ||
            trimmed !== rawContactDoc ||
            !CAPTURE_ID_PATTERN.test(trimmed)
          ) {
            throw invalidFlag(
              "--contact-document-id",
              "invalid_value",
              "must be a valid 1-64 character opaque Document ID.",
            );
          }
          contactDocumentId = trimmed;
        }
        const isSelf = hasFlag(args, "--self");
        const noSaveSelfProfile = hasFlag(args, "--no-save-self-profile");
        if (noSaveSelfProfile && !isSelf) {
          throw invalidFlag(
            "--no-save-self-profile",
            "conflict",
            "requires --self.",
          );
        }
        const dryRunFlags = parseDryRunFlags(args);
        return {
          input: {
            capture_id: captureId,
            speaker_id: speakerId,
            display_name: displayName,
            ...(wikiContactId !== undefined
              ? { wiki_contact_id: wikiContactId }
              : {}),
            ...(contactDocumentId !== undefined
              ? { contact_document_id: contactDocumentId }
              : {}),
            ...(isSelf ? { self: true } : {}),
            ...(noSaveSelfProfile ? { no_save_self_profile: true } : {}),
            ...dryRunFlags,
          },
        };
      },
      async execute(input, { client, operationId }) {
        const isSelf = readOptionalBoolean(input, "self") === true;
        const noSaveSelf =
          readOptionalBoolean(input, "no_save_self_profile") === true;
        const body: MeetingApiComponents["schemas"]["AgentMeetingSpeakerSetRequest"] =
          {
            capture_id: readOptionalString(input, "capture_id") ?? "",
            speaker_id: readOptionalString(input, "speaker_id") ?? "",
            display_name: readOptionalString(input, "display_name") ?? "",
            ...(readOptionalString(input, "wiki_contact_id") !== undefined
              ? {
                  wiki_contact_id: readOptionalString(input, "wiki_contact_id"),
                }
              : {}),
            ...(readOptionalString(input, "contact_document_id") !== undefined
              ? {
                  contact_document_id: readOptionalString(
                    input,
                    "contact_document_id",
                  ),
                }
              : {}),
            ...(isSelf ? { is_self: true } : {}),
            ...(isSelf && noSaveSelf ? { save_as_self_profile: false } : {}),
            ...(readOptionalBoolean(input, "dry_run") === true
              ? { dry_run: true }
              : {}),
            ...(readOptionalString(input, "expected_state_version") !==
            undefined
              ? {
                  expected_state_version: readOptionalString(
                    input,
                    "expected_state_version",
                  ),
                }
              : {}),
            ...(operationId ? { operation_id: operationId } : {}),
          };
        return await teamHubData(
          client.api.POST("/api/agent/v1/meetings/speakers/set", {
            body,
            headers: operationHeaders(operationId),
          }),
        );
      },
      render: renderMeetingSpeakerSet,
    },
    {
      command: ["meetings", "speakers", "delete"],
      toolName: "meetings_speaker_delete",
      description:
        "Remove a custom per-meeting speaker binding so it reverts to its fallback diarized speaker label.",
      readOnly: false,
      tier: "B",
      schema: true,
      operationId: true,
      unavailableInTask: MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK,
      discoveryTags: [
        "meetings",
        "speakers",
        "speaker",
        "delete",
        "remove",
        "reset",
        "anarlog",
      ],
      discoveryAliases: [
        "delete meeting speaker",
        "remove meeting speaker",
        "reset meeting speaker",
        "unbind speaker",
      ],
      usage: [
        "<capture-id> <speaker-id> [--dry-run] [--expected-version <token>] [--operation-id <id>] [flags]",
      ],
      arguments: [
        "<capture-id>  Exact capture_id from teamhub meetings list.",
        "<speaker-id>  Lowercase speaker identifier (e.g. speaker_0).",
      ],
      options: {
        ...dryRunCommandOptions,
      },
      examples: [
        "teamhub meetings speakers delete cap_01 speaker_0 --dry-run --json",
      ],
      notes: [
        "AnotherMe-only Tier B write backed by POST /api/agent/v1/meetings/speakers/delete (deleteAgentMeetingSpeaker).",
        "Reversible: only removes the custom display binding; transcript segments and Personal Wiki contacts remain intact.",
      ],
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["capture_id", "speaker_id"],
        properties: {
          capture_id: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            pattern: CAPTURE_ID_PATTERN.source,
          },
          speaker_id: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            pattern: SPEAKER_ID_PATTERN.source,
          },
          ...dryRunInputSchemaProperties,
        },
      },
      outputSchema: withDryRunOutputSchema(
        meetingSpeakerDeleteResultOutputSchema,
      ),
      async normalize(args) {
        assertPositionals(args, 2);
        const captureId = parseCaptureId(args.positionals[0]!);
        const speakerId = parseSpeakerIdPositional(args.positionals[1]!);
        const dryRunFlags = parseDryRunFlags(args);
        return {
          input: {
            capture_id: captureId,
            speaker_id: speakerId,
            ...dryRunFlags,
          },
        };
      },
      async execute(input, { client, operationId }) {
        const body: MeetingApiComponents["schemas"]["AgentMeetingSpeakerDeleteRequest"] =
          {
            capture_id: readOptionalString(input, "capture_id") ?? "",
            speaker_id: readOptionalString(input, "speaker_id") ?? "",
            ...(readOptionalBoolean(input, "dry_run") === true
              ? { dry_run: true }
              : {}),
            ...(readOptionalString(input, "expected_state_version") !==
            undefined
              ? {
                  expected_state_version: readOptionalString(
                    input,
                    "expected_state_version",
                  ),
                }
              : {}),
            ...(operationId ? { operation_id: operationId } : {}),
          };
        return await teamHubData(
          client.api.POST("/api/agent/v1/meetings/speakers/delete", {
            body,
            headers: operationHeaders(operationId),
          }),
        );
      },
      render: renderMeetingSpeakerDelete,
    },
    {
      command: ["meetings", "hide"],
      toolName: "meetings_hide",
      description:
        "Request Sponsor confirmation to hide one meeting from your Sponsor's Meetings view.",
      readOnly: false,
      tier: "C",
      approval: "confirm",
      schema: true,
      operationId: true,
      unavailableInTask: MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK,
      discoveryTags: [
        "meetings",
        "hide",
        "remove",
        "archive",
        "clean",
        "anarlog",
      ],
      discoveryAliases: [
        "hide meeting",
        "remove meeting from list",
        "hide meeting capture",
      ],
      usage: [
        "<capture-id> [--rationale <reason>] [--dry-run] [--expected-version <token>] [--operation-id <id>] [flags]",
      ],
      arguments: ["<capture-id>  Exact capture_id from teamhub meetings list."],
      options: {
        "--rationale": {
          description:
            "Optional reason displayed on the Sponsor's confirmation card (1-240 characters).",
          rejectLeadingHyphen: true,
        },
        ...dryRunCommandOptions,
      },
      examples: [
        "teamhub meetings hide cap_01 --dry-run --json",
        'teamhub meetings hide cap_01 --rationale "Accidental test recording" --json',
      ],
      notes: [
        "Requires explicit Sponsor approval on a cli_action_confirmation card (action_code: meetings.hide, exits with code 6).",
        "Hiding removes the meeting from the Sponsor's Meetings view only; underlying Capture, Documents, and Memory stay preserved.",
        "Use --dry-run to inspect the current state version (mhide1:...) without opening a confirmation card (exits with code 0).",
      ],
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["capture_id"],
        properties: {
          capture_id: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            pattern: CAPTURE_ID_PATTERN.source,
          },
          rationale: {
            type: "string",
            minLength: 1,
            maxLength: MAX_RATIONALE_RUNES,
          },
          ...dryRunInputSchemaProperties,
        },
      },
      outputSchema: withDryRunOutputSchema(pendingConfirmationOutputSchema),
      async normalize(args) {
        assertPositionals(args, 1);
        const captureId = parseCaptureId(args.positionals[0]!);
        const rationale = parseOptionalRationale(option(args, "--rationale"));
        const dryRunFlags = parseDryRunFlags(args);
        return {
          input: {
            capture_id: captureId,
            ...(rationale !== undefined ? { rationale } : {}),
            ...dryRunFlags,
          },
        };
      },
      async execute(input, { client, operationId }) {
        const body: MeetingApiComponents["schemas"]["AgentMeetingHideRequest"] =
          {
            capture_id: readOptionalString(input, "capture_id") ?? "",
            ...(readOptionalString(input, "rationale") !== undefined
              ? { rationale: readOptionalString(input, "rationale") }
              : {}),
            ...(readOptionalBoolean(input, "dry_run") === true
              ? { dry_run: true }
              : {}),
            ...(readOptionalString(input, "expected_state_version") !==
            undefined
              ? {
                  expected_state_version: readOptionalString(
                    input,
                    "expected_state_version",
                  ),
                }
              : {}),
            ...(operationId ? { operation_id: operationId } : {}),
          };
        return await teamHubData(
          client.api.POST("/api/agent/v1/meetings/hide", {
            body,
            headers: operationHeaders(operationId),
          }),
        );
      },
      render: renderMeetingHide,
    },
  ];
