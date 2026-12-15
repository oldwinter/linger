import path from "node:path";
import type { CommandDefinition } from "./command-definition.js";
import {
  assertPositionals,
  oneOf,
  option,
  requiredOption,
} from "./command-input.js";
import { operationHeaders, teamHubData } from "./http-client.js";
import {
  inputIssue,
  invalidFlag,
  invalidInput,
  usageError,
} from "./input-issues.js";
import {
  assertSafeBriefingInputPath,
  BRIEFING_MUTATION_UNAVAILABLE_IN_TASK,
  type BriefingSchemas,
  briefingLine,
  decodeBase64UrlHeader,
  downloadBriefingChapterWav,
  ensureBriefingOutputDirectory,
  parseBriefingInt,
  parseBriefingOutputOption,
  parseHeaderInt,
  postBriefingAudioDownload,
  readBriefingWavClip,
  saveBriefingAudioFile,
} from "./briefing-audio-io.js";
import { briefingSpeechCommandDefinitions } from "./briefing-speech-commands.js";

type BriefingJson = Record<string, unknown>;
type BriefingStyle = BriefingSchemas["AgentBriefingStyle"];
type DjEventKind = BriefingSchemas["AgentBriefingDjEventKind"];

const VALID_STYLES = new Set<BriefingStyle>(["solo", "duo"]);
const VALID_DJ_EVENTS = new Set<DjEventKind>([
  "idle",
  "working",
  "look_around",
  "needs_you",
  "error",
  "waiting_quota",
  "done",
  "milestone",
  "briefing_ack",
]);
const BRIEFING_ID_RE = /^[A-Za-z0-9._-]{1,128}$/u;

const briefingChapterSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "chapter_id",
    "index",
    "title",
    "speaker",
    "speaker_role",
    "text",
    "start_ms",
    "end_ms",
    "duration_ms",
    "has_audio",
  ],
  properties: {
    chapter_id: { type: "string" },
    index: { type: "integer", minimum: 0 },
    title: { type: "string" },
    speaker: { type: "string" },
    speaker_role: { type: "string" },
    voice_profile_id: { type: "string" },
    text: { type: "string" },
    start_ms: { type: "integer", minimum: 0 },
    end_ms: { type: "integer", minimum: 0 },
    duration_ms: { type: "integer", minimum: 0 },
    has_audio: { type: "boolean" },
    content_type: { type: "string" },
    sample_rate_hz: { type: "integer", minimum: 0 },
  },
} as const;

const briefingManifestSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "title",
    "style",
    "generated_by",
    "created_at",
    "total_duration_ms",
    "target_duration_sec",
    "audio_format",
    "chapters",
  ],
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    style: { enum: ["solo", "duo"] },
    generated_by: { type: "string" },
    created_at: { type: "string" },
    total_duration_ms: { type: "integer", minimum: 0 },
    target_duration_sec: { type: "integer", minimum: 0 },
    audio_format: { type: "string" },
    chapters: { type: "array", items: briefingChapterSchema },
  },
} as const;

const briefingPlaybackSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "position_ms", "chapter_index", "playback_rate"],
  properties: {
    kind: { type: "string" },
    position_ms: { type: "integer", minimum: 0 },
    chapter_index: { type: "integer", minimum: 0 },
    playback_rate: { type: "number", minimum: 0.25, maximum: 4.0 },
  },
} as const;

const briefingSessionOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["manifest", "playback", "audio_stripped"],
  properties: {
    manifest: briefingManifestSchema,
    playback: briefingPlaybackSchema,
    audio_stripped: { type: "boolean" },
  },
} as const;

function validateBriefingId(raw: string, field: string): string {
  const trimmed = raw.trim();
  if (!BRIEFING_ID_RE.test(trimmed) || trimmed.includes("..")) {
    throw invalidInput(
      `Provide a valid ${field} matching [A-Za-z0-9._-] without path traversal.`,
      [
        inputIssue(
          field,
          "invalid_format",
          "Must be 1 to 128 characters matching [A-Za-z0-9._-] without '..'.",
        ),
      ],
    );
  }
  return trimmed;
}

function renderBriefingContext(result: BriefingJson): string {
  const counts = (result.counts ?? {}) as BriefingJson;
  return [
    `Briefing context (${briefingLine(result.date_label)}):`,
    `Away recap: ${briefingLine(counts.away_recap ?? 0)}  Calendar: ${briefingLine(counts.calendar_events ?? 0)}  Follow-ups: ${briefingLine(counts.meeting_follow_ups ?? 0)}  Pocket notes: ${briefingLine(counts.pocket_notes ?? 0)}  Highlights: ${briefingLine(counts.highlights ?? 0)}`,
  ].join("\n");
}

function renderBriefingSession(session: BriefingJson): string {
  const manifest = (session.manifest ?? {}) as BriefingJson;
  const chapters = Array.isArray(manifest.chapters)
    ? (manifest.chapters as BriefingJson[])
    : [];
  const rows = [
    `Briefing ${briefingLine(manifest.id)} [${briefingLine(manifest.style)}]: ${briefingLine(manifest.title)} (${chapters.length} chapters, ${briefingLine(manifest.total_duration_ms)}ms, audio_stripped=${briefingLine(session.audio_stripped)})`,
  ];
  for (const ch of chapters) {
    rows.push(
      `- [${briefingLine(ch.index)}] ${briefingLine(ch.title)} (${briefingLine(ch.speaker)}, ${briefingLine(ch.duration_ms)}ms, audio=${briefingLine(ch.has_audio)})`,
    );
  }
  if (Array.isArray(session.audio_files) && session.audio_files.length > 0) {
    rows.push(`Exported chapter audio files (${session.audio_files.length}):`);
    for (const file of session.audio_files as BriefingJson[]) {
      rows.push(
        `  -> [${briefingLine(file.chapter_index)}] ${briefingLine(file.output_path)} (${briefingLine(file.audio_bytes)} bytes)`,
      );
    }
  }
  return rows.join("\n");
}

function renderBriefingLatest(result: BriefingJson): string {
  if (result.available !== true || !result.briefing) {
    return "No commute briefing is currently cached (available=false).";
  }
  return renderBriefingSession(result.briefing as BriefingJson);
}

function renderDjSpeak(result: BriefingJson): string {
  if (typeof result.skipped_reason === "string" && result.skipped_reason) {
    return `Bot FM DJ drop skipped (${briefingLine(result.skipped_reason)}): ${briefingLine(result.text)}`;
  }
  const dest =
    typeof result.output_path === "string"
      ? ` -> ${briefingLine(result.output_path)}`
      : " (metadata only; pass -o <path> to save WAV)";
  return `Bot FM DJ drop (${briefingLine(result.audio_bytes)} bytes): ${briefingLine(result.text)}${dest}`;
}

const briefingCompanionCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["briefing", "context"],
    toolName: "briefing_context",
    description:
      "Read your Sponsor's live aggregated commute briefing context (away recap, calendar, meeting follow-ups, pocket notes, and look-around highlights).",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "briefing",
      "context",
      "commute",
      "recap",
      "calendar",
      "follow-ups",
      "highlights",
    ],
    discoveryAliases: [
      "commute briefing context",
      "daily briefing inputs",
      "voice companion context",
    ],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub briefing context --json"],
    notes: [
      "Read-only snapshot aggregated live from your Sponsor's authorized TeamHub state.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "date_label",
        "away_recap",
        "calendar_events",
        "meeting_follow_ups",
        "pocket_notes",
        "highlights",
        "counts",
      ],
      properties: {
        date_label: { type: "string" },
        listener_name: { type: "string" },
        away_recap: { type: "array", items: { type: "object" } },
        calendar_events: { type: "array", items: { type: "object" } },
        meeting_follow_ups: { type: "array", items: { type: "object" } },
        pocket_notes: { type: "array", items: { type: "object" } },
        highlights: { type: "array", items: { type: "object" } },
        counts: { type: "object" },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client }) {
      return await teamHubData(
        client.api.GET("/api/agent/v1/briefing/context", {}),
      );
    },
    render: renderBriefingContext,
  },
  {
    command: ["briefing", "barge-in"],
    toolName: "briefing_barge_in",
    description:
      "Hand off a commute briefing voice barge-in utterance to Another Me or a Sponsor-owned Agent Room.",
    readOnly: false,
    approval: "judge",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: BRIEFING_MUTATION_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "briefing",
      "barge-in",
      "voice",
      "handoff",
      "interrupt",
      "commute",
    ],
    discoveryAliases: [
      "briefing voice interrupt",
      "submit briefing barge in",
      "voice companion handoff",
    ],
    usage: [
      "--briefing-id <id> --chapter <title> (--utterance <text> | --utterance-file <path>) [--target-actor-id <actor-id>] [flags]",
    ],
    arguments: [],
    options: {
      "--briefing-id": {
        description: "Briefing session ID being listened to.",
      },
      "--chapter": {
        description: "Current chapter title (1 to 240 characters).",
      },
      "--utterance": {
        description: "Spoken follow-up or command text (1 to 4000 characters).",
      },
      "--utterance-file": {
        description:
          "Read the utterance text from a UTF-8 file or - for stdin.",
      },
      "--target-actor-id": {
        description:
          "Optional Sponsor-owned Agent actor ID to route the handoff to instead of Another Me.",
      },
    },
    examples: [
      'teamhub briefing barge-in --briefing-id brief_20261215 --chapter "Morning Recap" --utterance "Draft a reply to Alice about Friday." --json',
    ],
    notes: [
      "Commits the handoff message into the resolved direct Room with idempotency protection.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["briefing_id", "chapter_title", "utterance"],
      properties: {
        briefing_id: { type: "string", minLength: 1, maxLength: 128 },
        chapter_title: { type: "string", minLength: 1, maxLength: 240 },
        utterance: { type: "string", minLength: 1, maxLength: 4000 },
        target_actor_id: { type: "string", minLength: 1, maxLength: 128 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["room_id", "message_id", "acknowledgement_text"],
      properties: {
        room_id: { type: "string" },
        message_id: { type: "string" },
        run_id: { type: "string" },
        acknowledgement_text: { type: "string" },
      },
    },
    async normalize(args, reader) {
      assertPositionals(args, 0);
      const briefingId = validateBriefingId(
        requiredOption(args, "--briefing-id"),
        "briefing_id",
      );
      const chapterTitle = requiredOption(args, "--chapter").trim();
      if (!chapterTitle || [...chapterTitle].length > 240) {
        throw invalidFlag(
          "--chapter",
          "out_of_range",
          "Chapter title must be 1 to 240 characters.",
        );
      }
      const inlineUtterance = option(args, "--utterance");
      const utteranceFile = option(args, "--utterance-file");
      oneOf(args, ["--utterance", "--utterance-file"]);
      if (utteranceFile !== undefined) {
        await assertSafeBriefingInputPath(
          utteranceFile,
          reader,
          "--utterance-file",
        );
      }
      const utterance = (
        inlineUtterance ??
        (await reader.text(utteranceFile!, "--utterance-file"))
      ).trim();
      if (!utterance || [...utterance].length > 4000) {
        throw invalidFlag(
          inlineUtterance !== undefined ? "--utterance" : "--utterance-file",
          "out_of_range",
          "Utterance must be 1 to 4000 characters.",
        );
      }
      const rawTarget = option(args, "--target-actor-id");
      let targetActorId: string | undefined;
      if (rawTarget !== undefined) {
        const trimmed = rawTarget.trim();
        if (!trimmed || trimmed.length > 128 || /\s/u.test(trimmed)) {
          throw invalidFlag(
            "--target-actor-id",
            "invalid_value",
            "Target actor ID must be 1 to 128 non-whitespace characters.",
          );
        }
        targetActorId = trimmed;
      }
      return {
        input: {
          briefing_id: briefingId,
          chapter_title: chapterTitle,
          utterance,
          ...(targetActorId !== undefined
            ? { target_actor_id: targetActorId }
            : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/briefing/barge-in", {
          body: {
            ...(input as BriefingSchemas["AgentBriefingBargeInRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return `Briefing barge-in routed to Room ${briefingLine(result.room_id)} (message=${briefingLine(result.message_id)}): ${briefingLine(result.acknowledgement_text)}`;
    },
  },
  {
    command: ["briefing", "latest"],
    toolName: "briefing_latest",
    description:
      "Read the latest cached commute briefing manifest and chapter metadata (always strips inline base64 audio).",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "briefing",
      "latest",
      "commute",
      "podcast",
      "chapters",
      "manifest",
    ],
    discoveryAliases: [
      "latest commute briefing",
      "get current briefing",
      "show briefing chapters",
    ],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub briefing latest --json"],
    notes: [
      "Always fetches includeAudio=false and strips inline base64 audio; use teamhub briefing audio <briefing-id> <chapter-index> -o <path> to download a chapter WAV.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["available", "audio_stripped"],
      properties: {
        available: { type: "boolean" },
        audio_stripped: { type: "boolean" },
        briefing: briefingSessionOutputSchema,
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client }) {
      return await teamHubData(
        client.api.GET("/api/agent/v1/briefing/latest", {}),
      );
    },
    render: renderBriefingLatest,
  },
  {
    command: ["briefing", "generate"],
    toolName: "briefing_generate",
    description:
      "Generate a local offline commute briefing (auto-hydrates Sponsor context when --input-file is omitted; strips inline base64 audio and optionally exports chapter WAVs to -o <dir>).",
    readOnly: false,
    approval: "allow",
    judgeFlags: ["-o", "--output"],
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: BRIEFING_MUTATION_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "briefing",
      "generate",
      "commute",
      "podcast",
      "audio",
      "daily",
      "voice",
    ],
    discoveryAliases: [
      "generate commute briefing",
      "create daily audio briefing",
      "build voice briefing",
    ],
    usage: [
      "[--style <solo|duo>] [--duration <30-1800>] [--locale <locale>] [--no-audio] [--input-file <json-path>] [-o <dir> | --output <dir>] [flags]",
    ],
    arguments: [],
    options: {
      "--style": {
        description: "Narration style: solo (default) or duo.",
      },
      "--duration": {
        description: "Target duration in seconds (30 to 1800).",
      },
      "--locale": {
        description: "Optional locale hint (for example en-US or zh-CN).",
      },
      "--no-audio": {
        description:
          "Generate script chapters only without synthesizing WAV audio.",
        boolean: true,
      },
      "--input-file": {
        description:
          "Optional JSON file (or - for stdin) overriding auto-hydrated briefing context.",
      },
      "-o": {
        description:
          "Export synthesized chapter WAV files into this local directory (chapter-00.wav, ...; never overwrites).",
      },
      "--output": {
        description:
          "Export synthesized chapter WAV files into this local directory (chapter-00.wav, ...; never overwrites).",
      },
    },
    examples: [
      "teamhub briefing generate --style solo --duration 180 --json",
      "teamhub briefing generate --style duo -o ./playground/briefing-audio --json",
    ],
    notes: [
      "Never returns inline base64 audio in JSON; pass -o <dir> to download chapter WAV files directly to disk.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        style: { enum: ["solo", "duo"] },
        target_duration_sec: { type: "integer", minimum: 30, maximum: 1800 },
        locale: { type: "string", minLength: 1, maxLength: 32 },
        synthesize_audio: { type: "boolean" },
        input: { type: "object" },
        output: { type: "string", minLength: 1 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["manifest", "playback", "audio_stripped"],
      properties: {
        manifest: briefingManifestSchema,
        playback: briefingPlaybackSchema,
        audio_stripped: { type: "boolean" },
        output_dir: { type: "string", minLength: 1 },
        audio_files: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: [
              "chapter_index",
              "chapter_id",
              "output_path",
              "audio_bytes",
              "content_type",
            ],
            properties: {
              chapter_index: { type: "integer", minimum: 0 },
              chapter_id: { type: "string" },
              output_path: { type: "string", minLength: 1 },
              audio_bytes: { type: "integer", minimum: 0 },
              content_type: { type: "string" },
            },
          },
        },
      },
    },
    async normalize(args, reader) {
      assertPositionals(args, 0);
      const rawStyle = option(args, "--style");
      let style: BriefingStyle | undefined;
      if (rawStyle !== undefined) {
        const trimmed = rawStyle.trim() as BriefingStyle;
        if (!VALID_STYLES.has(trimmed)) {
          throw invalidFlag(
            "--style",
            "invalid_value",
            "Style must be solo or duo.",
          );
        }
        style = trimmed;
      }
      const rawDuration = option(args, "--duration");
      const targetDurationSec =
        rawDuration !== undefined
          ? parseBriefingInt(rawDuration, "--duration", 30, 1800)
          : undefined;
      const rawLocale = option(args, "--locale");
      let locale: string | undefined;
      if (rawLocale !== undefined) {
        const trimmed = rawLocale.trim();
        if (!trimmed || trimmed.length > 32) {
          throw invalidFlag(
            "--locale",
            "out_of_range",
            "Locale must be 1 to 32 characters.",
          );
        }
        locale = trimmed;
      }
      const noAudio = args.options["--no-audio"] !== undefined;
      const output = parseBriefingOutputOption(args, reader, false);
      if (noAudio && output !== undefined) {
        throw usageError("Cannot combine --no-audio with -o/--output.");
      }
      const inputFile = option(args, "--input-file");
      let customInput: Record<string, unknown> | undefined;
      if (inputFile !== undefined) {
        await assertSafeBriefingInputPath(inputFile, reader, "--input-file");
        const parsed = await reader.json(inputFile, "--input-file");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw invalidFlag(
            "--input-file",
            "invalid_type",
            "Briefing input file must contain a JSON object.",
          );
        }
        customInput = parsed as Record<string, unknown>;
      }
      return {
        input: {
          ...(style !== undefined ? { style } : {}),
          ...(targetDurationSec !== undefined
            ? { target_duration_sec: targetDurationSec }
            : {}),
          ...(locale !== undefined ? { locale } : {}),
          ...(noAudio ? { synthesize_audio: false } : {}),
          ...(customInput !== undefined ? { input: customInput } : {}),
          ...(output !== undefined ? { output } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      const { output, ...rest } = input;
      const session = await teamHubData(
        client.api.POST("/api/agent/v1/briefing/generate", {
          body: {
            ...(rest as BriefingSchemas["AgentBriefingGenerateRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
      if (typeof output !== "string") {
        return session;
      }
      const outDir = await ensureBriefingOutputDirectory(output);
      const audioFiles: Array<{
        chapter_index: number;
        chapter_id: string;
        output_path: string;
        audio_bytes: number;
        content_type: string;
      }> = [];
      for (const ch of session.manifest.chapters) {
        if (!ch.has_audio) continue;
        const fileName = `chapter-${String(ch.index).padStart(2, "0")}.wav`;
        const saved = await downloadBriefingChapterWav(
          client,
          session.manifest.id,
          ch.index,
          path.join(outDir, fileName),
        );
        audioFiles.push({
          chapter_index: ch.index,
          chapter_id: ch.chapter_id,
          output_path: saved.outputPath,
          audio_bytes: saved.bytesWritten,
          content_type: saved.contentType,
        });
      }
      return {
        ...session,
        output_dir: outDir,
        audio_files: audioFiles,
      };
    },
    render: renderBriefingSession,
  },
  {
    command: ["briefing", "audio"],
    toolName: "briefing_audio",
    description:
      "Download raw WAV binary audio for one commute briefing chapter strictly to a local file via -o <path>.",
    readOnly: true,
    approval: "allow",
    judgeFlags: ["-o", "--output"],
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "briefing",
      "audio",
      "chapter",
      "wav",
      "download",
      "commute",
    ],
    discoveryAliases: [
      "download briefing chapter audio",
      "save briefing wav",
      "get briefing chapter wav",
    ],
    usage: [
      "<briefing-id> <chapter-index> (-o <path> | --output <path>) [flags]",
    ],
    arguments: [
      "<briefing-id>    Briefing manifest ID from briefing latest or briefing generate.",
      "<chapter-index>  Zero-based chapter index (0-100).",
    ],
    options: {
      "-o": {
        description:
          "Required local destination path for the downloaded WAV file (never overwrites).",
      },
      "--output": {
        description:
          "Required local destination path for the downloaded WAV file (never overwrites).",
      },
    },
    examples: [
      "teamhub briefing audio brief_20261215 0 -o ./playground/chapter-00.wav --json",
    ],
    notes: [
      "Strictly requires -o / --output and refuses protected paths, symlinks, or overwriting existing files.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["briefing_id", "chapter_index", "output"],
      properties: {
        briefing_id: { type: "string", pattern: BRIEFING_ID_RE.source },
        chapter_index: { type: "integer", minimum: 0, maximum: 100 },
        output: { type: "string", minLength: 1 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "briefing_id",
        "chapter_index",
        "output_path",
        "audio_bytes",
        "content_type",
      ],
      properties: {
        briefing_id: { type: "string" },
        chapter_index: { type: "integer", minimum: 0, maximum: 100 },
        output_path: { type: "string", minLength: 1 },
        audio_bytes: { type: "integer", minimum: 0 },
        content_type: { type: "string", minLength: 1 },
      },
    },
    async normalize(args, reader) {
      assertPositionals(args, 2);
      const briefingId = validateBriefingId(
        args.positionals[0]!,
        "briefing_id",
      );
      const chapterIndex = parseBriefingInt(
        args.positionals[1]!,
        "<chapter-index>",
        0,
        100,
      );
      const output = parseBriefingOutputOption(args, reader, true)!;
      return {
        input: {
          briefing_id: briefingId,
          chapter_index: chapterIndex,
          output,
        },
      };
    },
    async execute(input, { client }) {
      const briefingId = String(input.briefing_id);
      const chapterIndex = Number(input.chapter_index);
      const saved = await downloadBriefingChapterWav(
        client,
        briefingId,
        chapterIndex,
        String(input.output),
      );
      return {
        briefing_id: briefingId,
        chapter_index: chapterIndex,
        output_path: saved.outputPath,
        audio_bytes: saved.bytesWritten,
        content_type: saved.contentType,
      };
    },
    render(result) {
      return `Saved briefing ${briefingLine(result.briefing_id)} chapter ${briefingLine(result.chapter_index)} (${briefingLine(result.audio_bytes)} bytes) -> ${briefingLine(result.output_path)}`;
    },
  },
  {
    command: ["briefing", "transcribe"],
    toolName: "briefing_transcribe",
    description:
      "Transcribe a short local WAV audio clip via your Sponsor's loopback local ASR runtime.",
    readOnly: false,
    approval: "judge",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: BRIEFING_MUTATION_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "briefing",
      "transcribe",
      "asr",
      "stt",
      "audio",
      "wav",
      "speech",
    ],
    discoveryAliases: [
      "transcribe wav audio",
      "speech to text clip",
      "local audio transcription",
    ],
    usage: ["<wav-file> [--language <lang>] [--mime-type <mime>] [flags]"],
    arguments: [
      "<wav-file>  Path to a local WAV audio clip (44 bytes to 10 MiB).",
    ],
    options: {
      "--language": {
        description:
          "Optional language hint (for example auto, en, zh, zh-CN).",
      },
      "--mime-type": {
        description: "Optional audio MIME type (defaults to audio/wav).",
      },
    },
    examples: [
      "teamhub briefing transcribe ./playground/clip.wav --language auto --json",
    ],
    notes: [
      "Reads a regular local audio file (non-symlink, up to 10 MiB) and transcribes it through the local ASR runtime.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["file"],
      properties: {
        file: { type: "string", minLength: 1 },
        language: { type: "string", minLength: 1, maxLength: 32 },
        mime_type: { type: "string", minLength: 1, maxLength: 128 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["transcript"],
      properties: {
        transcript: { type: "string" },
        duration_ms: { type: "integer", minimum: 0 },
        language: { type: "string", maxLength: 32 },
      },
    },
    async normalize(args, reader) {
      assertPositionals(args, 1);
      const file = await assertSafeBriefingInputPath(
        args.positionals[0]!,
        reader,
        "<wav-file>",
      );
      const rawLang = option(args, "--language");
      let language: string | undefined;
      if (rawLang !== undefined) {
        const trimmed = rawLang.trim();
        if (!trimmed || trimmed.length > 32) {
          throw invalidFlag(
            "--language",
            "out_of_range",
            "Language hint must be 1 to 32 characters.",
          );
        }
        language = trimmed;
      }
      const rawMime = option(args, "--mime-type");
      let mimeType: string | undefined;
      if (rawMime !== undefined) {
        const trimmed = rawMime.trim();
        if (!trimmed || trimmed.length > 128) {
          throw invalidFlag(
            "--mime-type",
            "out_of_range",
            "MIME type must be 1 to 128 characters.",
          );
        }
        mimeType = trimmed;
      }
      return {
        input: {
          file,
          ...(language !== undefined ? { language } : {}),
          ...(mimeType !== undefined ? { mime_type: mimeType } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      const clip = await readBriefingWavClip(String(input.file));
      const body: BriefingSchemas["AgentBriefingTranscribeRequest"] = {
        audio_wav_base64: clip.base64,
        ...(typeof input.language === "string"
          ? { language: input.language }
          : {}),
        ...(typeof input.mime_type === "string"
          ? { mime_type: input.mime_type }
          : {}),
        ...(operationId ? { operation_id: operationId } : {}),
      };
      return await teamHubData(
        client.api.POST("/api/agent/v1/briefing/transcribe", {
          body,
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return `Transcript (${briefingLine(result.language ?? "auto")}, ${briefingLine(result.duration_ms ?? 0)}ms):\n${briefingLine(result.transcript)}`;
    },
  },
  {
    command: ["briefing", "dj", "speak"],
    toolName: "briefing_dj_speak",
    description:
      "Synthesize a Bot FM negative-persona DJ drop; strips inline base64 audio by default or writes WAV strictly to -o <path>.",
    readOnly: false,
    approval: "allow",
    judgeFlags: ["-o", "--output"],
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: BRIEFING_MUTATION_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "briefing",
      "dj",
      "bot-fm",
      "speak",
      "radio",
      "announcement",
      "audio",
    ],
    discoveryAliases: [
      "bot fm dj drop",
      "synthesize radio dj announcement",
      "speak studio milestone dj",
    ],
    usage: [
      "--event <kind> --summary <text> [--actor-name <name>] [--room-name <name>] [--locale <locale>] [-o <path> | --output <path>] [flags]",
    ],
    arguments: [],
    options: {
      "--event": {
        description:
          "Event kind: idle, working, look_around, needs_you, error, waiting_quota, done, milestone, or briefing_ack.",
      },
      "--summary": {
        description: "Event summary text (1 to 1000 characters).",
      },
      "--actor-name": {
        description: "Optional Agent or Actor display name (1-120 characters).",
      },
      "--room-name": {
        description: "Optional Room display name (1-240 characters).",
      },
      "--locale": {
        description: "Optional locale hint (1-32 characters).",
      },
      "-o": {
        description:
          "Save binary WAV audio to this local path (never overwrites; skipped drops create no file).",
      },
      "--output": {
        description:
          "Save binary WAV audio to this local path (never overwrites; skipped drops create no file).",
      },
    },
    examples: [
      'teamhub briefing dj speak --event milestone --summary "All 14 briefing CLI endpoints shipped." -o ./playground/dj.wav --json',
      'teamhub briefing dj speak --event done --summary "Build passed." --json',
    ],
    notes: [
      "Never returns inline base64 audio in JSON; pass -o <path> to write WAV bytes directly to disk when audio is synthesized.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["event_kind", "summary"],
      properties: {
        event_kind: {
          enum: [
            "idle",
            "working",
            "look_around",
            "needs_you",
            "error",
            "waiting_quota",
            "done",
            "milestone",
            "briefing_ack",
          ],
        },
        summary: { type: "string", minLength: 1, maxLength: 1000 },
        actor_name: { type: "string", minLength: 1, maxLength: 120 },
        room_name: { type: "string", minLength: 1, maxLength: 240 },
        locale: { type: "string", minLength: 1, maxLength: 32 },
        output: { type: "string", minLength: 1 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["text", "audio_bytes", "audio_stripped"],
      properties: {
        output_path: { type: "string", minLength: 1 },
        text: { type: "string" },
        audio_bytes: { type: "integer", minimum: 0 },
        audio_stripped: { type: "boolean" },
        content_type: { type: "string", maxLength: 128 },
        duration_ms: { type: "integer", minimum: 0 },
        skipped_reason: { type: "string", maxLength: 128 },
      },
    },
    async normalize(args, reader) {
      assertPositionals(args, 0);
      const rawEvent = requiredOption(args, "--event").trim() as DjEventKind;
      if (!VALID_DJ_EVENTS.has(rawEvent)) {
        throw invalidFlag(
          "--event",
          "invalid_value",
          "Event must be one of idle, working, look_around, needs_you, error, waiting_quota, done, milestone, or briefing_ack.",
        );
      }
      const summary = requiredOption(args, "--summary").trim();
      if (!summary || [...summary].length > 1000) {
        throw invalidFlag(
          "--summary",
          "out_of_range",
          "Summary must be 1 to 1000 characters.",
        );
      }
      const rawActor = option(args, "--actor-name");
      let actorName: string | undefined;
      if (rawActor !== undefined) {
        const trimmed = rawActor.trim();
        if (!trimmed || [...trimmed].length > 120) {
          throw invalidFlag(
            "--actor-name",
            "out_of_range",
            "Actor name must be 1 to 120 characters.",
          );
        }
        actorName = trimmed;
      }
      const rawRoom = option(args, "--room-name");
      let roomName: string | undefined;
      if (rawRoom !== undefined) {
        const trimmed = rawRoom.trim();
        if (!trimmed || [...trimmed].length > 240) {
          throw invalidFlag(
            "--room-name",
            "out_of_range",
            "Room name must be 1 to 240 characters.",
          );
        }
        roomName = trimmed;
      }
      const rawLocale = option(args, "--locale");
      let locale: string | undefined;
      if (rawLocale !== undefined) {
        const trimmed = rawLocale.trim();
        if (!trimmed || trimmed.length > 32) {
          throw invalidFlag(
            "--locale",
            "out_of_range",
            "Locale must be 1 to 32 characters.",
          );
        }
        locale = trimmed;
      }
      const output = parseBriefingOutputOption(args, reader, false);
      return {
        input: {
          event_kind: rawEvent,
          summary,
          ...(actorName !== undefined ? { actor_name: actorName } : {}),
          ...(roomName !== undefined ? { room_name: roomName } : {}),
          ...(locale !== undefined ? { locale } : {}),
          ...(output !== undefined ? { output } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      const { output, ...rest } = input;
      const body: BriefingSchemas["AgentBriefingDjSpeakRequest"] = {
        ...(rest as BriefingSchemas["AgentBriefingDjSpeakRequest"]),
        ...(operationId ? { operation_id: operationId } : {}),
      };
      if (typeof output === "string") {
        const response = await postBriefingAudioDownload(
          client,
          "/api/agent/v1/briefing/dj/speak?download=true",
          body,
          operationId,
        );
        const contentType = (response.headers.get("content-type") ?? "")
          .split(";")[0]!
          .trim()
          .toLowerCase();
        if (contentType === "application/json") {
          return (await response.json()) as BriefingJson;
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        const saved = await saveBriefingAudioFile(output, bytes);
        const text = decodeBase64UrlHeader(
          response.headers.get("x-teamhub-dj-text"),
        );
        const durationHeader = response.headers.get("x-teamhub-dj-duration-ms");
        const durationMs =
          durationHeader !== null
            ? parseHeaderInt(durationHeader, 0)
            : undefined;
        const skippedReason =
          response.headers.get("x-teamhub-dj-skipped-reason")?.trim() ||
          undefined;
        return {
          output_path: saved.outputPath,
          text,
          audio_bytes: saved.bytesWritten,
          audio_stripped: false,
          content_type: contentType || "audio/wav",
          ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
          ...(skippedReason ? { skipped_reason: skippedReason } : {}),
        };
      }
      return (await teamHubData(
        client.api.POST("/api/agent/v1/briefing/dj/speak", {
          body,
          headers: operationHeaders(operationId),
        }),
      )) as BriefingJson;
    },
    render: renderDjSpeak,
  },
];

export const briefingCommandDefinitions: readonly CommandDefinition[] = [
  ...briefingSpeechCommandDefinitions,
  ...briefingCompanionCommandDefinitions,
];
