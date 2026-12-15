import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals, oneOf, option } from "./command-input.js";
import {
  pendingConfirmationOutputSchema,
  renderPendingConfirmation,
} from "./confirmation-contract.js";
import { operationHeaders, teamHubData } from "./http-client.js";
import { inputIssue, invalidFlag, invalidInput } from "./input-issues.js";
import {
  assertSafeBriefingInputPath,
  BRIEFING_MUTATION_UNAVAILABLE_IN_TASK,
  type BriefingSchemas,
  briefingLine,
  parseBooleanFlagPair,
  parseBriefingFloat,
  parseBriefingInt,
  parseBriefingOutputOption,
  parseBriefingRationale,
  parseHeaderFloat,
  parseHeaderInt,
  postBriefingAudioDownload,
  saveBriefingAudioFile,
} from "./briefing-audio-io.js";

type BriefingJson = Record<string, unknown>;
type SpeechActionKind = BriefingSchemas["AgentBriefingLocalSpeechActionKind"];
type TtsResponseFormat = BriefingSchemas["AgentBriefingLocalTtsResponseFormat"];

const VALID_SPEECH_ACTIONS = new Set<SpeechActionKind>([
  "download",
  "cancel",
  "remove",
  "load",
  "unload",
  "configure",
]);
const MODEL_REQUIRED_ACTIONS = new Set<SpeechActionKind>([
  "download",
  "cancel",
  "remove",
  "load",
]);
const VALID_TTS_FORMATS = new Set<TtsResponseFormat>(["wav", "pcm"]);
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;
const VOICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const LANGUAGE_RE = /^(auto|[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*)$/u;

function parseSpeechAction(raw: string): SpeechActionKind {
  const trimmed = raw.trim() as SpeechActionKind;
  if (!VALID_SPEECH_ACTIONS.has(trimmed)) {
    throw invalidInput(
      "Action must be one of download, cancel, remove, load, unload, or configure.",
      [
        inputIssue(
          "action",
          "invalid_value",
          "Expected download, cancel, remove, load, unload, or configure.",
        ),
      ],
    );
  }
  return trimmed;
}

function parseOptionalModelId(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!MODEL_ID_RE.test(trimmed)) {
    throw invalidFlag(
      "--model",
      "invalid_format",
      "Model ID must be 1 to 160 alphanumeric/._:- characters.",
    );
  }
  return trimmed;
}

function parseOptionalVoiceId(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!VOICE_ID_RE.test(trimmed)) {
    throw invalidFlag(
      "--voice",
      "invalid_format",
      "Voice ID must be 1 to 200 alphanumeric/._:- characters.",
    );
  }
  return trimmed;
}

function parseOptionalLanguage(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!LANGUAGE_RE.test(trimmed) || trimmed.length > 32) {
    throw invalidFlag(
      "--language",
      "invalid_format",
      'Language must be "auto" or a BCP-47 language tag (for example en, zh, zh-CN).',
    );
  }
  return trimmed;
}

function parseOptionalTtsFormat(
  raw: string | undefined,
): TtsResponseFormat | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim() as TtsResponseFormat;
  if (!VALID_TTS_FORMATS.has(trimmed)) {
    throw invalidFlag(
      "--format",
      "invalid_value",
      "Response format must be wav or pcm.",
    );
  }
  return trimmed;
}

const refreshOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["computer_id", "action"],
  properties: {
    computer_id: { type: "string", minLength: 1, maxLength: 128 },
    action: { const: "refresh" },
  },
} as const;

const asrModelSummarySchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "name",
    "engine",
    "languages",
    "state",
    "active",
    "gpu_supported",
    "disk_size_bytes",
  ],
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    engine: { type: "string" },
    languages: { type: "array", items: { type: "string" } },
    state: { type: "string" },
    active: { type: "boolean" },
    gpu_supported: { type: "boolean" },
    disk_size_bytes: { type: "integer", minimum: 0 },
  },
} as const;

const ttsModelSummarySchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "name",
    "engine",
    "languages",
    "state",
    "active",
    "gpu_supported",
    "disk_size_bytes",
  ],
  properties: {
    ...asrModelSummarySchema.properties,
    default_voice: { type: "string" },
    voice_count: { type: "integer", minimum: 0 },
  },
} as const;

function renderAsrStatus(result: BriefingJson): string {
  const models = Array.isArray(result.models)
    ? (result.models as BriefingJson[])
    : [];
  const rows = [
    `Local ASR (${briefingLine(result.computer_id)}): online=${briefingLine(result.online)}  available=${briefingLine(result.available)}  state=${briefingLine(result.runtime_state ?? "unknown")}  active=${briefingLine(result.active_model ?? "none")}`,
  ];
  if (typeof result.unavailable_reason === "string") {
    rows.push(`Reason: ${briefingLine(result.unavailable_reason)}`);
  }
  for (const model of models) {
    rows.push(
      `- ${briefingLine(model.id)} [${briefingLine(model.state)}${model.active === true ? ", active" : ""}] ${briefingLine(model.name)} (${briefingLine(model.engine)})`,
    );
  }
  return rows.join("\n");
}

function renderTtsStatus(result: BriefingJson): string {
  const models = Array.isArray(result.models)
    ? (result.models as BriefingJson[])
    : [];
  const rows = [
    `Local TTS (${briefingLine(result.computer_id)}): online=${briefingLine(result.online)}  available=${briefingLine(result.available)}  state=${briefingLine(result.runtime_state ?? "unknown")}  active=${briefingLine(result.active_model ?? "none")}  voice=${briefingLine(result.default_voice ?? "default")}`,
  ];
  if (typeof result.unavailable_reason === "string") {
    rows.push(`Reason: ${briefingLine(result.unavailable_reason)}`);
  }
  for (const model of models) {
    rows.push(
      `- ${briefingLine(model.id)} [${briefingLine(model.state)}${model.active === true ? ", active" : ""}] ${briefingLine(model.name)} (voices=${briefingLine(model.voice_count ?? 0)})`,
    );
  }
  return rows.join("\n");
}

function renderTtsSpeak(result: BriefingJson): string {
  const dest =
    typeof result.output_path === "string"
      ? ` -> ${briefingLine(result.output_path)}`
      : " (metadata only; pass -o <path> to save audio)";
  return `Local TTS synthesized ${briefingLine(result.audio_bytes)} bytes (${briefingLine(result.duration_seconds)}s, ${briefingLine(result.sample_rate)}Hz, model=${briefingLine(result.model)}, voice=${briefingLine(result.voice)})${dest}`;
}

export const briefingSpeechCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["briefing", "asr", "status"],
    toolName: "briefing_asr_status",
    description:
      "Read local ASR speech runtime status, active model, language config, and installed catalog on your Sponsor's Computer.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "briefing",
      "asr",
      "speech",
      "whisper",
      "voice",
      "local",
      "status",
      "stt",
    ],
    discoveryAliases: [
      "local asr status",
      "local speech recognition status",
      "speech to text runtime status",
    ],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub briefing asr status --json"],
    notes: [
      "Read-only snapshot scoped strictly to your Sponsor's owned Local Computer.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["computer_id", "online", "available", "models"],
      properties: {
        computer_id: { type: "string" },
        online: { type: "boolean" },
        available: { type: "boolean" },
        unavailable_reason: { type: "string" },
        observed_at: { type: "string", format: "date-time" },
        tool_version: { type: "string" },
        active_model: { type: "string" },
        language: { type: "string" },
        runtime_state: { type: "string" },
        effective_device: { type: "string" },
        use_gpu: { type: "boolean" },
        keep_loaded_seconds: { type: "integer" },
        models: { type: "array", items: asrModelSummarySchema },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client }) {
      return await teamHubData(
        client.api.GET("/api/agent/v1/briefing/asr/status", {}),
      );
    },
    render: renderAsrStatus,
  },
  {
    command: ["briefing", "asr", "refresh"],
    toolName: "briefing_asr_refresh",
    description:
      "Ask your Sponsor's online Computer to refresh its local ASR speech runtime snapshot.",
    readOnly: false,
    approval: "allow",
    tier: "A",
    schema: true,
    operationId: true,
    discoveryTags: ["briefing", "asr", "speech", "refresh", "rescan", "local"],
    discoveryAliases: [
      "refresh local asr",
      "rescan local speech runtime",
      "reload asr status",
    ],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub briefing asr refresh --json"],
    notes: [
      "Triggers an online snapshot refresh on your Sponsor's Computer without changing models or settings.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: refreshOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/briefing/asr/refresh", {
          body: operationId ? { operation_id: operationId } : {},
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return `Local ASR refresh accepted for Computer ${briefingLine(result.computer_id)}.`;
    },
  },
  {
    command: ["briefing", "asr", "action"],
    toolName: "briefing_asr_action",
    description:
      "Request a local ASR model or runtime action (download, cancel, remove, load, unload, configure) behind Sponsor confirmation (Tier C, exits with code 6).",
    readOnly: false,
    approval: "confirm",
    tier: "C",
    schema: true,
    operationId: true,
    unavailableInTask: BRIEFING_MUTATION_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "briefing",
      "asr",
      "speech",
      "download",
      "load",
      "unload",
      "remove",
      "configure",
    ],
    discoveryAliases: [
      "manage local asr model",
      "download whisper model",
      "load local speech model",
      "configure local asr",
    ],
    usage: [
      "<download|cancel|remove|load|unload|configure> [--model <model-id>] [--language <lang>] [--gpu | --no-gpu] [--keep-loaded-seconds <-1..86400>] [--include-gpu-engine] [--rationale <reason>] [flags]",
    ],
    arguments: [
      "<action>  Local ASR action: download, cancel, remove, load, unload, or configure.",
    ],
    options: {
      "--model": {
        description:
          "Local ASR model ID (required for download, cancel, remove, and load).",
      },
      "--language": {
        description:
          'Preferred ASR language ("auto" or BCP-47 tag such as en, zh, zh-CN).',
      },
      "--gpu": {
        description: "Prefer GPU acceleration when loading or configuring ASR.",
        boolean: true,
      },
      "--no-gpu": {
        description: "Force CPU execution when loading or configuring ASR.",
        boolean: true,
      },
      "--keep-loaded-seconds": {
        description:
          "Idle residency timeout in seconds (-1 keeps loaded until unloaded; 0-86400).",
      },
      "--include-gpu-engine": {
        description:
          "Also download optional GPU runtime engine assets when downloading.",
        boolean: true,
      },
      "--rationale": {
        description:
          "Optional reason shown on the Sponsor confirmation card (1-240 characters).",
      },
    },
    examples: [
      'teamhub briefing asr action load --model whisper-small --language auto --rationale "Prepare offline transcription" --json',
    ],
    notes: [
      "Tier C protected action: posts a Sponsor confirmation card and exits with code 6.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          enum: ["download", "cancel", "remove", "load", "unload", "configure"],
        },
        model_id: { type: "string", pattern: MODEL_ID_RE.source },
        use_gpu: { type: "boolean" },
        keep_loaded_seconds: { type: "integer", minimum: -1, maximum: 86400 },
        language: {
          type: "string",
          pattern: LANGUAGE_RE.source,
          maxLength: 32,
        },
        include_gpu_engine: { type: "boolean" },
        rationale: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: pendingConfirmationOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const action = parseSpeechAction(args.positionals[0]!);
      const modelId = parseOptionalModelId(option(args, "--model"));
      if (MODEL_REQUIRED_ACTIONS.has(action) && !modelId) {
        throw invalidFlag(
          "--model",
          "missing",
          `--model is required for action "${action}".`,
        );
      }
      const language = parseOptionalLanguage(option(args, "--language"));
      const useGpu = parseBooleanFlagPair(args, "--gpu", "--no-gpu");
      const rawKeep = option(args, "--keep-loaded-seconds");
      const keepLoadedSeconds =
        rawKeep !== undefined
          ? parseBriefingInt(rawKeep, "--keep-loaded-seconds", -1, 86400)
          : undefined;
      const includeGpuEngine =
        args.options["--include-gpu-engine"] !== undefined ? true : undefined;
      const rationale = parseBriefingRationale(option(args, "--rationale"));
      return {
        input: {
          action,
          ...(modelId !== undefined ? { model_id: modelId } : {}),
          ...(useGpu !== undefined ? { use_gpu: useGpu } : {}),
          ...(keepLoadedSeconds !== undefined
            ? { keep_loaded_seconds: keepLoadedSeconds }
            : {}),
          ...(language !== undefined ? { language } : {}),
          ...(includeGpuEngine !== undefined
            ? { include_gpu_engine: includeGpuEngine }
            : {}),
          ...(rationale !== undefined ? { rationale } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/briefing/asr/action", {
          body: {
            ...(input as BriefingSchemas["AgentBriefingAsrActionRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: renderPendingConfirmation,
  },
  {
    command: ["briefing", "tts", "status"],
    toolName: "briefing_tts_status",
    description:
      "Read local TTS speech synthesis runtime status, active model, default voice, and catalog on your Sponsor's Computer.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "briefing",
      "tts",
      "speech",
      "voice",
      "kokoro",
      "synthesis",
      "local",
      "status",
    ],
    discoveryAliases: [
      "local tts status",
      "text to speech runtime status",
      "list local tts voices",
    ],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub briefing tts status --json"],
    notes: [
      "Read-only snapshot scoped strictly to your Sponsor's owned Local Computer.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["computer_id", "online", "available", "models"],
      properties: {
        computer_id: { type: "string" },
        online: { type: "boolean" },
        available: { type: "boolean" },
        unavailable_reason: { type: "string" },
        observed_at: { type: "string", format: "date-time" },
        tool_version: { type: "string" },
        active_model: { type: "string" },
        default_voice: { type: "string" },
        speed: { type: "number" },
        response_format: { enum: ["wav", "pcm"] },
        language: { type: "string" },
        runtime_state: { type: "string" },
        effective_device: { type: "string" },
        use_gpu: { type: "boolean" },
        keep_loaded_seconds: { type: "integer" },
        models: { type: "array", items: ttsModelSummarySchema },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client }) {
      return await teamHubData(
        client.api.GET("/api/agent/v1/briefing/tts/status", {}),
      );
    },
    render: renderTtsStatus,
  },
  {
    command: ["briefing", "tts", "refresh"],
    toolName: "briefing_tts_refresh",
    description:
      "Ask your Sponsor's online Computer to refresh its local TTS runtime snapshot.",
    readOnly: false,
    approval: "allow",
    tier: "A",
    schema: true,
    operationId: true,
    discoveryTags: ["briefing", "tts", "speech", "refresh", "rescan", "local"],
    discoveryAliases: [
      "refresh local tts",
      "rescan local tts runtime",
      "reload tts status",
    ],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub briefing tts refresh --json"],
    notes: [
      "Triggers an online snapshot refresh on your Sponsor's Computer without changing models or settings.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: refreshOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/briefing/tts/refresh", {
          body: operationId ? { operation_id: operationId } : {},
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return `Local TTS refresh accepted for Computer ${briefingLine(result.computer_id)}.`;
    },
  },
  {
    command: ["briefing", "tts", "action"],
    toolName: "briefing_tts_action",
    description:
      "Request a local TTS model or runtime action (download, cancel, remove, load, unload, configure) behind Sponsor confirmation (Tier C, exits with code 6).",
    readOnly: false,
    approval: "confirm",
    tier: "C",
    schema: true,
    operationId: true,
    unavailableInTask: BRIEFING_MUTATION_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "briefing",
      "tts",
      "speech",
      "voice",
      "download",
      "load",
      "unload",
      "remove",
      "configure",
    ],
    discoveryAliases: [
      "manage local tts model",
      "download kokoro tts",
      "load local tts model",
      "configure local tts voice",
    ],
    usage: [
      "<download|cancel|remove|load|unload|configure> [--model <model-id>] [--voice <voice-id>] [--speed <0.5-2.0>] [--format <wav|pcm>] [--language <lang>] [--gpu | --no-gpu] [--keep-loaded-seconds <-1..86400>] [--include-gpu-engine] [--rationale <reason>] [flags]",
    ],
    arguments: [
      "<action>  Local TTS action: download, cancel, remove, load, unload, or configure.",
    ],
    options: {
      "--model": {
        description:
          "Local TTS model ID (required for download, cancel, remove, and load).",
      },
      "--voice": {
        description: "Default voice ID to configure on the local TTS runtime.",
      },
      "--speed": {
        description: "Default playback speed multiplier (0.5 to 2.0).",
      },
      "--format": {
        description: "Default audio output format: wav or pcm.",
      },
      "--language": {
        description:
          'Preferred TTS language ("auto" or BCP-47 tag such as en, zh, zh-CN).',
      },
      "--gpu": {
        description: "Prefer GPU acceleration when loading or configuring TTS.",
        boolean: true,
      },
      "--no-gpu": {
        description: "Force CPU execution when loading or configuring TTS.",
        boolean: true,
      },
      "--keep-loaded-seconds": {
        description:
          "Idle residency timeout in seconds (-1 keeps loaded until unloaded; 0-86400).",
      },
      "--include-gpu-engine": {
        description:
          "Also download optional GPU runtime engine assets when downloading.",
        boolean: true,
      },
      "--rationale": {
        description:
          "Optional reason shown on the Sponsor confirmation card (1-240 characters).",
      },
    },
    examples: [
      'teamhub briefing tts action configure --model kokoro-82m --voice af_heart --speed 1.0 --rationale "Set briefing narrator voice" --json',
    ],
    notes: [
      "Tier C protected action: posts a Sponsor confirmation card and exits with code 6.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          enum: ["download", "cancel", "remove", "load", "unload", "configure"],
        },
        model_id: { type: "string", pattern: MODEL_ID_RE.source },
        voice: { type: "string", pattern: VOICE_ID_RE.source },
        speed: { type: "number", minimum: 0.5, maximum: 2.0 },
        response_format: { enum: ["wav", "pcm"] },
        use_gpu: { type: "boolean" },
        keep_loaded_seconds: { type: "integer", minimum: -1, maximum: 86400 },
        language: {
          type: "string",
          pattern: LANGUAGE_RE.source,
          maxLength: 32,
        },
        include_gpu_engine: { type: "boolean" },
        rationale: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: pendingConfirmationOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const action = parseSpeechAction(args.positionals[0]!);
      const modelId = parseOptionalModelId(option(args, "--model"));
      if (MODEL_REQUIRED_ACTIONS.has(action) && !modelId) {
        throw invalidFlag(
          "--model",
          "missing",
          `--model is required for action "${action}".`,
        );
      }
      const voice = parseOptionalVoiceId(option(args, "--voice"));
      const rawSpeed = option(args, "--speed");
      const speed =
        rawSpeed !== undefined
          ? parseBriefingFloat(rawSpeed, "--speed", 0.5, 2.0)
          : undefined;
      const responseFormat = parseOptionalTtsFormat(option(args, "--format"));
      const language = parseOptionalLanguage(option(args, "--language"));
      const useGpu = parseBooleanFlagPair(args, "--gpu", "--no-gpu");
      const rawKeep = option(args, "--keep-loaded-seconds");
      const keepLoadedSeconds =
        rawKeep !== undefined
          ? parseBriefingInt(rawKeep, "--keep-loaded-seconds", -1, 86400)
          : undefined;
      const includeGpuEngine =
        args.options["--include-gpu-engine"] !== undefined ? true : undefined;
      const rationale = parseBriefingRationale(option(args, "--rationale"));
      return {
        input: {
          action,
          ...(modelId !== undefined ? { model_id: modelId } : {}),
          ...(voice !== undefined ? { voice } : {}),
          ...(speed !== undefined ? { speed } : {}),
          ...(responseFormat !== undefined
            ? { response_format: responseFormat }
            : {}),
          ...(useGpu !== undefined ? { use_gpu: useGpu } : {}),
          ...(keepLoadedSeconds !== undefined
            ? { keep_loaded_seconds: keepLoadedSeconds }
            : {}),
          ...(language !== undefined ? { language } : {}),
          ...(includeGpuEngine !== undefined
            ? { include_gpu_engine: includeGpuEngine }
            : {}),
          ...(rationale !== undefined ? { rationale } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/briefing/tts/action", {
          body: {
            ...(input as BriefingSchemas["AgentBriefingTtsActionRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: renderPendingConfirmation,
  },
  {
    command: ["briefing", "tts", "speak"],
    toolName: "briefing_tts_speak",
    description:
      "Synthesize speech on your Sponsor's local TTS runtime; returns stripped metadata by default or writes binary audio strictly to -o <path>.",
    readOnly: false,
    approval: "allow",
    judgeFlags: ["-o", "--output"],
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: BRIEFING_MUTATION_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "briefing",
      "tts",
      "speak",
      "synthesize",
      "audio",
      "wav",
      "voice",
      "speech",
    ],
    discoveryAliases: [
      "synthesize speech locally",
      "local text to speech",
      "generate wav audio from text",
      "speak text with local tts",
    ],
    usage: [
      "(--text <text> | --text-file <path>) [--model <model-id>] [--voice <voice-id>] [--speed <0.5-2.0>] [--format <wav|pcm>] [--gpu | --no-gpu] [--keep-loaded-seconds <-1..86400>] [--instructions <text>] [-o <path> | --output <path>] [flags]",
    ],
    arguments: [],
    options: {
      "--text": {
        description: "Text to synthesize (1 to 4096 characters).",
      },
      "--text-file": {
        description: "Read synthesis text from a UTF-8 file or - for stdin.",
      },
      "--model": {
        description: "Optional local TTS model ID override.",
      },
      "--voice": {
        description: "Optional voice ID override (for example af_heart).",
      },
      "--speed": {
        description: "Optional playback speed multiplier (0.5 to 2.0).",
      },
      "--format": {
        description: "Optional output format: wav or pcm.",
      },
      "--gpu": {
        description: "Prefer GPU acceleration for synthesis.",
        boolean: true,
      },
      "--no-gpu": {
        description: "Force CPU synthesis.",
        boolean: true,
      },
      "--keep-loaded-seconds": {
        description: "Idle residency timeout in seconds (-1 to 86400).",
      },
      "--instructions": {
        description:
          "Optional style or delivery instructions (up to 1000 characters).",
      },
      "-o": {
        description:
          "Save binary WAV/PCM audio to this local path (never overwrites existing files).",
      },
      "--output": {
        description:
          "Save binary WAV/PCM audio to this local path (never overwrites existing files).",
      },
    },
    examples: [
      'teamhub briefing tts speak --text "Good morning, CI is green." -o ./playground/hello.wav --json',
      'teamhub briefing tts speak --text "Metadata dry check" --json',
    ],
    notes: [
      "Never prints inline base64 audio to stdout; omit -o for metadata-only synthesis or pass -o <path> to write binary audio directly to disk.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["input"],
      properties: {
        input: { type: "string", minLength: 1, maxLength: 4096 },
        model_id: { type: "string", pattern: MODEL_ID_RE.source },
        voice: { type: "string", pattern: VOICE_ID_RE.source },
        speed: { type: "number", minimum: 0.5, maximum: 2.0 },
        response_format: { enum: ["wav", "pcm"] },
        use_gpu: { type: "boolean" },
        keep_loaded_seconds: { type: "integer", minimum: -1, maximum: 86400 },
        instructions: { type: "string", maxLength: 1000 },
        output: { type: "string", minLength: 1 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "audio_bytes",
        "audio_stripped",
        "content_type",
        "sample_rate",
        "duration_seconds",
        "model",
        "voice",
        "requested_device",
      ],
      properties: {
        output_path: { type: "string", minLength: 1 },
        audio_bytes: { type: "integer", minimum: 0 },
        audio_stripped: { type: "boolean" },
        content_type: { type: "string", minLength: 1, maxLength: 64 },
        sample_rate: { type: "integer", minimum: 8000, maximum: 192000 },
        duration_seconds: { type: "number", minimum: 0 },
        model: { type: "string", minLength: 1, maxLength: 160 },
        voice: { type: "string", minLength: 1, maxLength: 200 },
        requested_device: { type: "string", minLength: 1, maxLength: 32 },
        effective_device: { type: "string", maxLength: 32 },
        fallback_reason: { type: "string", maxLength: 64 },
      },
    },
    async normalize(args, reader) {
      assertPositionals(args, 0);
      const inlineText = option(args, "--text");
      const textFile = option(args, "--text-file");
      oneOf(args, ["--text", "--text-file"]);
      if (textFile !== undefined) {
        await assertSafeBriefingInputPath(textFile, reader, "--text-file");
      }
      const text = (
        inlineText ?? (await reader.text(textFile!, "--text-file"))
      ).trim();
      if (!text || [...text].length > 4096) {
        throw invalidFlag(
          inlineText !== undefined ? "--text" : "--text-file",
          "out_of_range",
          "Synthesis text must be 1 to 4096 characters.",
        );
      }
      const modelId = parseOptionalModelId(option(args, "--model"));
      const voice = parseOptionalVoiceId(option(args, "--voice"));
      const rawSpeed = option(args, "--speed");
      const speed =
        rawSpeed !== undefined
          ? parseBriefingFloat(rawSpeed, "--speed", 0.5, 2.0)
          : undefined;
      const responseFormat = parseOptionalTtsFormat(option(args, "--format"));
      const useGpu = parseBooleanFlagPair(args, "--gpu", "--no-gpu");
      const rawKeep = option(args, "--keep-loaded-seconds");
      const keepLoadedSeconds =
        rawKeep !== undefined
          ? parseBriefingInt(rawKeep, "--keep-loaded-seconds", -1, 86400)
          : undefined;
      const rawInstructions = option(args, "--instructions");
      let instructions: string | undefined;
      if (rawInstructions !== undefined) {
        const trimmed = rawInstructions.trim();
        if (!trimmed || [...trimmed].length > 1000) {
          throw invalidFlag(
            "--instructions",
            "out_of_range",
            "Instructions must be 1 to 1000 characters.",
          );
        }
        instructions = trimmed;
      }
      const output = parseBriefingOutputOption(args, reader, false);
      return {
        input: {
          input: text,
          ...(modelId !== undefined ? { model_id: modelId } : {}),
          ...(voice !== undefined ? { voice } : {}),
          ...(speed !== undefined ? { speed } : {}),
          ...(responseFormat !== undefined
            ? { response_format: responseFormat }
            : {}),
          ...(useGpu !== undefined ? { use_gpu: useGpu } : {}),
          ...(keepLoadedSeconds !== undefined
            ? { keep_loaded_seconds: keepLoadedSeconds }
            : {}),
          ...(instructions !== undefined ? { instructions } : {}),
          ...(output !== undefined ? { output } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      const { output, ...rest } = input;
      const body: BriefingSchemas["AgentBriefingTtsSpeakRequest"] = {
        ...(rest as BriefingSchemas["AgentBriefingTtsSpeakRequest"]),
        ...(operationId ? { operation_id: operationId } : {}),
      };
      if (typeof output === "string") {
        const response = await postBriefingAudioDownload(
          client,
          "/api/agent/v1/briefing/tts/speak?download=true",
          body,
          operationId,
        );
        const bytes = new Uint8Array(await response.arrayBuffer());
        const saved = await saveBriefingAudioFile(output, bytes);
        const contentType =
          (response.headers.get("content-type") ?? "audio/wav")
            .split(";")[0]!
            .trim() || "audio/wav";
        const effectiveDevice =
          response.headers.get("x-teamhub-audio-effective-device")?.trim() ||
          undefined;
        const fallbackReason =
          response.headers.get("x-teamhub-audio-fallback-reason")?.trim() ||
          undefined;
        return {
          output_path: saved.outputPath,
          audio_bytes: saved.bytesWritten,
          audio_stripped: false,
          content_type: contentType,
          sample_rate: parseHeaderInt(
            response.headers.get("x-teamhub-audio-sample-rate"),
            24000,
          ),
          duration_seconds: parseHeaderFloat(
            response.headers.get("x-teamhub-audio-duration-seconds"),
            0,
          ),
          model:
            response.headers.get("x-teamhub-audio-model")?.trim() ||
            body.model_id ||
            "local-tts",
          voice:
            response.headers.get("x-teamhub-audio-voice")?.trim() ||
            body.voice ||
            "default",
          requested_device:
            response.headers.get("x-teamhub-audio-requested-device")?.trim() ||
            "auto",
          ...(effectiveDevice ? { effective_device: effectiveDevice } : {}),
          ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
        };
      }
      return (await teamHubData(
        client.api.POST("/api/agent/v1/briefing/tts/speak", {
          body,
          headers: operationHeaders(operationId),
        }),
      )) as BriefingJson;
    },
    render: renderTtsSpeak,
  },
];
