import type { components } from "@linger/wire-contracts/teamhub-agent-api/types";
import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals, option, requiredOption } from "./command-input.js";
import { pendingConfirmationOutputSchema } from "./confirmation-contract.js";
import { displayText } from "./display-text.js";
import { operationHeaders, teamHubData } from "./http-client.js";
import { inputIssue, invalidFlag, invalidInput } from "./input-issues.js";

type Json = Record<string, unknown>;
type CustomSource = components["schemas"]["AgentModelsCustomSource"];
type CustomCategory = components["schemas"]["AgentModelsCustomCategory"];
type MultimodalTargetType = NonNullable<
  components["schemas"]["AgentModelsMultimodalTargetRequest"]["target_type"]
>;

const CUSTOM_SOURCES = new Set<CustomSource>([
  "huggingface",
  "modelscope",
  "auto",
]);
const CUSTOM_CATEGORIES = new Set<CustomCategory>([
  "llm",
  "vlm",
  "embedding",
  "reranker",
  "asr",
  "tts",
  "ocr",
  "image",
  "video",
  "other",
]);
const MULTIMODAL_TARGET_TYPES = new Set<MultimodalTargetType>([
  "engine",
  "model",
]);
const CUSTOM_ID_RE = /^custom-[a-z0-9][a-z0-9._-]{1,62}$/u;
const REPO_ID_RE =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const TARGET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u;

const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

function parseOptionalReason(
  args: Parameters<CommandDefinition["normalize"]>[0],
): string | undefined {
  const raw = option(args, "--reason");
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > 240) {
    throw invalidFlag("--reason", "out_of_range", "must be at most 240 chars.");
  }
  return trimmed;
}

function parseBoolOption(
  args: Parameters<CommandDefinition["normalize"]>[0],
  flag: string,
): boolean {
  const raw = requiredOption(args, flag).trim().toLowerCase();
  if (raw === "true" || raw === "1" || raw === "on") return true;
  if (raw === "false" || raw === "0" || raw === "off") return false;
  throw invalidFlag(flag, "invalid_value", "must be true or false.");
}

function parseRepoIdPositional(
  args: Parameters<CommandDefinition["normalize"]>[0],
): string {
  assertPositionals(args, 1);
  const repoId = args.positionals[0]!.trim();
  if (
    !REPO_ID_RE.test(repoId) ||
    repoId.includes("..") ||
    repoId.includes("://") ||
    repoId.includes("@")
  ) {
    throw invalidInput("Provide a valid repository ID in owner/name format.", [
      inputIssue("repo_id", "invalid_format", "must be owner/name."),
    ]);
  }
  return repoId;
}

function parseCustomIdPositional(
  args: Parameters<CommandDefinition["normalize"]>[0],
): string {
  assertPositionals(args, 1);
  const id = args.positionals[0]!.trim();
  if (!CUSTOM_ID_RE.test(id)) {
    throw invalidInput("Provide a valid custom model ID.", [
      inputIssue(
        "model_id",
        "invalid_format",
        "must match ^custom-[a-z0-9][a-z0-9._-]{1,62}$.",
      ),
    ]);
  }
  return id;
}

function parseMultimodalTargetIdPositional(
  args: Parameters<CommandDefinition["normalize"]>[0],
): string {
  assertPositionals(args, 1);
  const id = args.positionals[0]!.trim();
  if (!TARGET_ID_RE.test(id)) {
    throw invalidInput("Provide a valid multimodal engine or model ID.", [
      inputIssue(
        "target_id",
        "invalid_format",
        "must be an engine or built-in model ID.",
      ),
    ]);
  }
  return id;
}

function parseOptionalCustomSource(
  args: Parameters<CommandDefinition["normalize"]>[0],
): CustomSource | undefined {
  const raw = option(args, "--source");
  if (raw === undefined) return undefined;
  const norm = raw.trim().toLowerCase() as CustomSource;
  if (!CUSTOM_SOURCES.has(norm)) {
    throw invalidFlag(
      "--source",
      "invalid_value",
      "must be huggingface, modelscope, or auto.",
    );
  }
  return norm;
}

function parseOptionalCustomCategory(
  args: Parameters<CommandDefinition["normalize"]>[0],
): CustomCategory | undefined {
  const raw = option(args, "--category");
  if (raw === undefined) return undefined;
  const norm = raw.trim().toLowerCase() as CustomCategory;
  if (!CUSTOM_CATEGORIES.has(norm)) {
    throw invalidFlag(
      "--category",
      "invalid_value",
      "must be llm, vlm, embedding, reranker, asr, tts, ocr, image, video, or other.",
    );
  }
  return norm;
}

function parseOptionalCustomModelIdFlag(
  args: Parameters<CommandDefinition["normalize"]>[0],
): string | undefined {
  const raw = option(args, "--model-id");
  if (raw === undefined) return undefined;
  const id = raw.trim();
  if (!CUSTOM_ID_RE.test(id)) {
    throw invalidFlag(
      "--model-id",
      "invalid_format",
      "must match ^custom-[a-z0-9][a-z0-9._-]{1,62}$.",
    );
  }
  return id;
}

function parseOptionalDisplayName(
  args: Parameters<CommandDefinition["normalize"]>[0],
): string | undefined {
  const raw = option(args, "--name");
  if (raw === undefined) return undefined;
  const name = raw.trim();
  if (name.length === 0) return undefined;
  if (name.length > 128) {
    throw invalidFlag("--name", "out_of_range", "must be at most 128 chars.");
  }
  return name;
}

function formatGiB(bytes: unknown): string {
  const num = typeof bytes === "number" ? bytes : 0;
  if (num <= 0) return "0 B";
  const gib = num / (1024 * 1024 * 1024);
  if (gib >= 1) return `${gib.toFixed(2)} GiB`;
  const mib = num / (1024 * 1024);
  if (mib >= 1) return `${mib.toFixed(1)} MiB`;
  return `${Math.round(num / 1024)} KiB`;
}

export const modelsP4CommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["models", "accel", "get"],
    toolName: "models_accel_get",
    description:
      "Read GPU hardware acceleration settings and active execution provider on your bound Computer.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: ["models", "accel", "gpu", "hardware", "metal", "cuda"],
    discoveryAliases: ["hardware acceleration", "gpu status"],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub models accel get --json"],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "computer_id",
        "online",
        "enabled",
        "detected_backend",
        "effective_backend",
        "device_label",
      ],
      properties: {
        computer_id: { type: "string" },
        online: { type: "boolean" },
        enabled: { type: "boolean" },
        detected_backend: { type: "string" },
        effective_backend: { type: "string" },
        device_label: { type: "string" },
        available_providers: { type: "array", items: { type: "string" } },
        voice_use_gpu_synced: { type: "boolean" },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client }) {
      const response = client.api.GET("/api/agent/v1/models/accel");
      return await teamHubData(response);
    },
    render(result) {
      return `Hardware acceleration (${line(result.computer_id)}): enabled=${line(result.enabled)} effective=${line(result.effective_backend)} detected=${line(result.detected_backend)} device=${line(result.device_label)}`;
    },
  },
  {
    command: ["models", "accel", "set"],
    toolName: "models_accel_set",
    description:
      "Enable or disable GPU hardware acceleration on your bound Computer (synced with VoiceSettings.use_gpu).",
    readOnly: false,
    tier: "B",
    schema: true,
    operationId: true,
    discoveryTags: ["models", "accel", "gpu", "hardware", "configure"],
    usage: ["--enabled <true|false>"],
    arguments: [],
    options: {
      "--enabled": {
        description: "Set true to enable GPU acceleration or false for CPU.",
      },
    },
    examples: [
      "teamhub models accel set --enabled true --json",
      "teamhub models accel set --enabled false --json",
    ],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["enabled"],
      properties: {
        enabled: { type: "boolean" },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "computer_id",
        "online",
        "enabled",
        "detected_backend",
        "effective_backend",
        "device_label",
      ],
      properties: {
        computer_id: { type: "string" },
        online: { type: "boolean" },
        enabled: { type: "boolean" },
        detected_backend: { type: "string" },
        effective_backend: { type: "string" },
        device_label: { type: "string" },
        available_providers: { type: "array", items: { type: "string" } },
        voice_use_gpu_synced: { type: "boolean" },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: { enabled: parseBoolOption(args, "--enabled") } };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.PUT("/api/agent/v1/models/accel", {
        headers: operationHeaders(operationId),
        body: {
          enabled: Boolean(input.enabled),
          ...(operationId ? { operation_id: operationId } : {}),
        },
      });
      return await teamHubData(response);
    },
    render(result) {
      return `Hardware acceleration updated (${line(result.computer_id)}): enabled=${line(result.enabled)} effective=${line(result.effective_backend)}`;
    },
  },
  {
    command: ["models", "multimodal", "list"],
    toolName: "models_multimodal_list",
    description:
      "List managed multimodal engines (oMLX, mflux, mlx-video, onnx-runtime, sherpa-onnx, mlx-audio), built-in models, and live ONNX/Audio resident memory.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "models",
      "multimodal",
      "onnx",
      "audio",
      "asr",
      "tts",
      "ocr",
      "image",
      "video",
    ],
    discoveryAliases: ["multimodal models", "audio engines", "onnx models"],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub models multimodal list --json"],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["computer_id", "online", "available", "engines", "models"],
      properties: {
        computer_id: { type: "string" },
        online: { type: "boolean" },
        available: { type: "boolean" },
        onnx_resident_bytes: { type: "integer", minimum: 0 },
        audio_resident_bytes: { type: "integer", minimum: 0 },
        engines: { type: "array", items: { type: "object" } },
        models: { type: "array", items: { type: "object" } },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client }) {
      const response = client.api.GET("/api/agent/v1/models/multimodal");
      return await teamHubData(response);
    },
    render(result) {
      const engines = Array.isArray(result.engines)
        ? (result.engines as Json[])
        : [];
      const models = Array.isArray(result.models)
        ? (result.models as Json[])
        : [];
      const lines = [
        `Multimodal (${line(result.computer_id)}): available=${line(result.available)} onnx_mem=${formatGiB(result.onnx_resident_bytes)} audio_mem=${formatGiB(result.audio_resident_bytes)}`,
      ];
      for (const e of engines) {
        lines.push(
          `  engine ${line(e.id)} [${line(e.modality)}] state=${line(e.state)} installed=${line(e.installed)}`,
        );
      }
      for (const m of models) {
        lines.push(
          `  model  ${line(m.id)} [${line(m.modality)}/${line(m.engine)}] state=${line(m.state)} disk=${formatGiB(m.disk_bytes)}`,
        );
      }
      return lines.join("\n");
    },
  },
  {
    command: ["models", "multimodal", "install"],
    toolName: "models_multimodal_install",
    description:
      "Request Sponsor confirmation (exit 6) to install a managed multimodal engine or built-in model.",
    readOnly: false,
    tier: "C",
    approval: "confirm",
    schema: true,
    operationId: true,
    discoveryTags: ["models", "multimodal", "install", "download"],
    usage: ["<target-id> [--type engine|model] [--reason <text>]"],
    arguments: [
      "<target-id>  Engine ID (e.g. sherpa-onnx, onnx-runtime) or built-in model ID (e.g. lx-kokoro-v1.1-multi, pp-ocrv6-medium).",
    ],
    options: {
      "--type": {
        description: "Optional explicit target type: engine or model.",
      },
      "--reason": {
        description: "Optional rationale shown on the confirmation card.",
      },
    },
    examples: [
      "teamhub models multimodal install lx-kokoro-v1.1-multi --json",
      "teamhub models multimodal install sherpa-onnx --type engine --json",
    ],
    notes: [
      "Always requires Sponsor approval via cli_action_confirmation (exit code 6).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["target_id"],
      properties: {
        target_id: { type: "string", minLength: 1, maxLength: 80 },
        target_type: { enum: ["engine", "model"] },
        reason: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: pendingConfirmationOutputSchema,
    async normalize(args) {
      const targetId = parseMultimodalTargetIdPositional(args);
      const input: Json = { target_id: targetId };
      const rawType = option(args, "--type");
      if (rawType !== undefined) {
        const norm = rawType.trim().toLowerCase() as MultimodalTargetType;
        if (!MULTIMODAL_TARGET_TYPES.has(norm)) {
          throw invalidFlag(
            "--type",
            "invalid_value",
            "must be engine or model.",
          );
        }
        input.target_type = norm;
      }
      const reason = parseOptionalReason(args);
      if (reason !== undefined) input.reason = reason;
      return { input };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.POST(
        "/api/agent/v1/models/multimodal/install",
        {
          headers: operationHeaders(operationId),
          body: {
            target_id: String(input.target_id),
            ...(typeof input.target_type === "string"
              ? { target_type: input.target_type as MultimodalTargetType }
              : {}),
            ...(typeof input.reason === "string"
              ? { reason: input.reason }
              : {}),
            ...(operationId ? { operation_id: operationId } : {}),
          },
        },
      );
      return await teamHubData(response);
    },
  },
  {
    command: ["models", "multimodal", "remove"],
    toolName: "models_multimodal_remove",
    description:
      "Request Sponsor confirmation (exit 6) to remove an installed multimodal engine or built-in model.",
    readOnly: false,
    tier: "C",
    approval: "confirm",
    schema: true,
    operationId: true,
    discoveryTags: ["models", "multimodal", "remove", "uninstall", "delete"],
    usage: ["<target-id> [--type engine|model] [--reason <text>]"],
    arguments: [
      "<target-id>  Managed multimodal engine ID or built-in model ID.",
    ],
    options: {
      "--type": {
        description: "Optional explicit target type: engine or model.",
      },
      "--reason": {
        description: "Optional rationale shown on the confirmation card.",
      },
    },
    examples: ["teamhub models multimodal remove lx-kokoro-v1.1-multi --json"],
    notes: [
      "Always requires Sponsor approval via cli_action_confirmation (exit code 6).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["target_id"],
      properties: {
        target_id: { type: "string", minLength: 1, maxLength: 80 },
        target_type: { enum: ["engine", "model"] },
        reason: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: pendingConfirmationOutputSchema,
    async normalize(args) {
      const targetId = parseMultimodalTargetIdPositional(args);
      const input: Json = { target_id: targetId };
      const rawType = option(args, "--type");
      if (rawType !== undefined) {
        const norm = rawType.trim().toLowerCase() as MultimodalTargetType;
        if (!MULTIMODAL_TARGET_TYPES.has(norm)) {
          throw invalidFlag(
            "--type",
            "invalid_value",
            "must be engine or model.",
          );
        }
        input.target_type = norm;
      }
      const reason = parseOptionalReason(args);
      if (reason !== undefined) input.reason = reason;
      return { input };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.POST(
        "/api/agent/v1/models/multimodal/remove",
        {
          headers: operationHeaders(operationId),
          body: {
            target_id: String(input.target_id),
            ...(typeof input.target_type === "string"
              ? { target_type: input.target_type as MultimodalTargetType }
              : {}),
            ...(typeof input.reason === "string"
              ? { reason: input.reason }
              : {}),
            ...(operationId ? { operation_id: operationId } : {}),
          },
        },
      );
      return await teamHubData(response);
    },
  },
  {
    command: ["models", "custom", "list"],
    toolName: "models_custom_list",
    description:
      "List user-registered custom local models (remote installs and read-only local directory imports).",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: ["models", "custom", "list", "huggingface", "modelscope"],
    discoveryAliases: ["custom models", "imported models"],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub models custom list --json"],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["computer_id", "online", "models"],
      properties: {
        computer_id: { type: "string" },
        online: { type: "boolean" },
        models: { type: "array", items: { type: "object" } },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client }) {
      const response = client.api.GET("/api/agent/v1/models/custom");
      return await teamHubData(response);
    },
    render(result) {
      const models = Array.isArray(result.models)
        ? (result.models as Json[])
        : [];
      if (models.length === 0) {
        return `Custom models (${line(result.computer_id)}): none registered.`;
      }
      const lines = [
        `Custom models (${line(result.computer_id)}): ${models.length}`,
      ];
      for (const m of models) {
        lines.push(
          `  ${line(m.id)} [${line(m.origin)}/${line(m.category)}/${line(m.format)}→${line(m.engine)}] state=${line(m.state)} disk=${formatGiB(m.disk_bytes)}`,
        );
      }
      return lines.join("\n");
    },
  },
  {
    command: ["models", "custom", "probe"],
    toolName: "models_custom_probe",
    description:
      "Probe a HuggingFace or ModelScope repository to detect weight format, category, engine, disk size, and memory fit.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: ["models", "custom", "probe", "huggingface", "modelscope"],
    usage: ["<owner/repo> [--source auto|huggingface|modelscope]"],
    arguments: [
      "<owner/repo>  Safe HuggingFace or ModelScope owner/name repository ID.",
    ],
    options: {
      "--source": {
        description:
          "Repository hub source: auto (default), huggingface, or modelscope.",
      },
    },
    examples: ["teamhub models custom probe BAAI/bge-m3-onnx --json"],
    notes: ["Blocked with AIRGAP_BLOCKED when Air-Gapped Mode is enabled."],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["repo_id"],
      properties: {
        repo_id: { type: "string", minLength: 3, maxLength: 256 },
        source: { enum: ["huggingface", "modelscope", "auto"] },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "computer_id",
        "repo_id",
        "source",
        "suggested_id",
        "detected_format",
        "suggested_category",
        "suggested_engine",
        "estimated_disk_bytes",
        "file_count",
        "has_weights",
      ],
      properties: {
        computer_id: { type: "string" },
        repo_id: { type: "string" },
        source: { type: "string" },
        suggested_id: { type: "string" },
        suggested_name: { type: "string" },
        detected_format: { type: "string" },
        suggested_category: { type: "string" },
        suggested_engine: { type: "string" },
        estimated_disk_bytes: { type: "integer", minimum: 0 },
        estimated_peak_bytes: { type: "integer", minimum: 0 },
        file_count: { type: "integer", minimum: 0 },
        has_weights: { type: "boolean" },
        fit: { type: "string" },
      },
    },
    async normalize(args) {
      const repoId = parseRepoIdPositional(args);
      const source = parseOptionalCustomSource(args);
      return {
        input: {
          repo_id: repoId,
          ...(source !== undefined ? { source } : {}),
        },
      };
    },
    async execute(input, { client }) {
      const response = client.api.POST("/api/agent/v1/models/custom/probe", {
        body: {
          repo_id: String(input.repo_id),
          ...(typeof input.source === "string"
            ? { source: input.source as CustomSource }
            : {}),
        },
      });
      return await teamHubData(response);
    },
    render(result) {
      return `Probe ${line(result.repo_id)} (${line(result.source)}): format=${line(result.detected_format)} category=${line(result.suggested_category)} engine=${line(result.suggested_engine)} size=${formatGiB(result.estimated_disk_bytes)} fit=${line(result.fit || "unknown")} weights=${line(result.has_weights)}`;
    },
  },
  {
    command: ["models", "custom", "install"],
    toolName: "models_custom_install",
    description:
      "Request Sponsor confirmation (exit 6) to download and register a custom HuggingFace or ModelScope model.",
    readOnly: false,
    tier: "C",
    approval: "confirm",
    schema: true,
    operationId: true,
    discoveryTags: ["models", "custom", "install", "download", "huggingface"],
    usage: [
      "<owner/repo> [--source auto|huggingface|modelscope] [--category <cat>] [--name <label>] [--model-id <custom-id>] [--reason <text>]",
    ],
    arguments: [
      "<owner/repo>  Safe HuggingFace or ModelScope owner/name repository ID.",
    ],
    options: {
      "--source": {
        description: "Hub source: auto, huggingface, or modelscope.",
      },
      "--category": {
        description:
          "Override category: llm, vlm, embedding, reranker, asr, tts, ocr, image, video, or other.",
      },
      "--name": { description: "Optional display name." },
      "--model-id": {
        description:
          "Optional custom ID matching ^custom-[a-z0-9][a-z0-9._-]{1,62}$.",
      },
      "--reason": {
        description: "Optional rationale shown on the confirmation card.",
      },
    },
    examples: [
      "teamhub models custom install BAAI/bge-m3-onnx --category embedding --json",
    ],
    notes: [
      "Always requires Sponsor approval via cli_action_confirmation (exit code 6).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["repo_id"],
      properties: {
        repo_id: { type: "string", minLength: 3, maxLength: 256 },
        source: { enum: ["huggingface", "modelscope", "auto"] },
        category: { enum: [...CUSTOM_CATEGORIES] },
        name: { type: "string", maxLength: 128 },
        model_id: { type: "string", maxLength: 80 },
        reason: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: pendingConfirmationOutputSchema,
    async normalize(args) {
      const repoId = parseRepoIdPositional(args);
      const source = parseOptionalCustomSource(args);
      const category = parseOptionalCustomCategory(args);
      const name = parseOptionalDisplayName(args);
      const modelId = parseOptionalCustomModelIdFlag(args);
      const reason = parseOptionalReason(args);
      return {
        input: {
          repo_id: repoId,
          ...(source !== undefined ? { source } : {}),
          ...(category !== undefined ? { category } : {}),
          ...(name !== undefined ? { name } : {}),
          ...(modelId !== undefined ? { model_id: modelId } : {}),
          ...(reason !== undefined ? { reason } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.POST("/api/agent/v1/models/custom/install", {
        headers: operationHeaders(operationId),
        body: {
          repo_id: String(input.repo_id),
          ...(typeof input.source === "string"
            ? { source: input.source as CustomSource }
            : {}),
          ...(typeof input.category === "string"
            ? { category: input.category as CustomCategory }
            : {}),
          ...(typeof input.name === "string" ? { name: input.name } : {}),
          ...(typeof input.model_id === "string"
            ? { model_id: input.model_id }
            : {}),
          ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
          ...(operationId ? { operation_id: operationId } : {}),
        },
      });
      return await teamHubData(response);
    },
  },
  {
    command: ["models", "custom", "import"],
    toolName: "models_custom_import",
    description:
      "Register an existing local weights directory in non-destructive read-only reference mode (removing never deletes your files).",
    readOnly: false,
    tier: "B",
    schema: true,
    operationId: true,
    discoveryTags: ["models", "custom", "import", "local", "directory"],
    usage: [
      "<dir> [--category <cat>] [--name <label>] [--model-id <custom-id>]",
    ],
    arguments: ["<dir>  Absolute path to an existing local weights directory."],
    options: {
      "--category": {
        description:
          "Override category: llm, vlm, embedding, reranker, asr, tts, ocr, image, video, or other.",
      },
      "--name": { description: "Optional display name." },
      "--model-id": {
        description:
          "Optional custom ID matching ^custom-[a-z0-9][a-z0-9._-]{1,62}$.",
      },
    },
    examples: [
      "teamhub models custom import /Users/demo/models/my-onnx --category embedding --json",
    ],
    notes: [
      "Non-destructive reference import: removing this model only deletes its registry entry and never touches your directory.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["local_path"],
      properties: {
        local_path: { type: "string", minLength: 1, maxLength: 4096 },
        category: { enum: [...CUSTOM_CATEGORIES] },
        name: { type: "string", maxLength: 128 },
        model_id: { type: "string", maxLength: 80 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["computer_id", "accepted", "model"],
      properties: {
        computer_id: { type: "string" },
        accepted: { type: "boolean" },
        model: { type: "object" },
      },
    },
    async normalize(args) {
      assertPositionals(args, 1);
      const localPath = args.positionals[0]!.trim();
      if (localPath.length === 0 || localPath.length > 4096) {
        throw invalidInput("Provide a local weights directory path.", [
          inputIssue("local_path", "missing", "must be a non-empty path."),
        ]);
      }
      const category = parseOptionalCustomCategory(args);
      const name = parseOptionalDisplayName(args);
      const modelId = parseOptionalCustomModelIdFlag(args);
      return {
        input: {
          local_path: localPath,
          ...(category !== undefined ? { category } : {}),
          ...(name !== undefined ? { name } : {}),
          ...(modelId !== undefined ? { model_id: modelId } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.POST("/api/agent/v1/models/custom/import", {
        headers: operationHeaders(operationId),
        body: {
          local_path: String(input.local_path),
          ...(typeof input.category === "string"
            ? { category: input.category as CustomCategory }
            : {}),
          ...(typeof input.name === "string" ? { name: input.name } : {}),
          ...(typeof input.model_id === "string"
            ? { model_id: input.model_id }
            : {}),
          ...(operationId ? { operation_id: operationId } : {}),
        },
      });
      return await teamHubData(response);
    },
    render(result) {
      const m = (result.model ?? {}) as Json;
      return `Imported custom model ${line(m.id)} (${line(m.name)}): format=${line(m.format)} engine=${line(m.engine)} read-only reference`;
    },
  },
  {
    command: ["models", "custom", "remove"],
    toolName: "models_custom_remove",
    description:
      "Request Sponsor confirmation (exit 6) to remove a managed custom model or unregister a local directory import.",
    readOnly: false,
    tier: "C",
    approval: "confirm",
    schema: true,
    operationId: true,
    discoveryTags: ["models", "custom", "remove", "unregister", "delete"],
    usage: ["<custom-model-id> [--reason <text>]"],
    arguments: [
      "<custom-model-id>  Custom model ID matching ^custom-[a-z0-9][a-z0-9._-]{1,62}$.",
    ],
    options: {
      "--reason": {
        description: "Optional rationale shown on the confirmation card.",
      },
    },
    examples: ["teamhub models custom remove custom-baai-bge-m3-onnx --json"],
    notes: [
      "Always requires Sponsor approval via cli_action_confirmation (exit code 6).",
      "For local directory imports, only the registry entry is removed; your original folder is never deleted.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["model_id"],
      properties: {
        model_id: { type: "string", minLength: 8, maxLength: 80 },
        reason: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: pendingConfirmationOutputSchema,
    async normalize(args) {
      const modelId = parseCustomIdPositional(args);
      const reason = parseOptionalReason(args);
      return {
        input: {
          model_id: modelId,
          ...(reason !== undefined ? { reason } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.POST("/api/agent/v1/models/custom/remove", {
        headers: operationHeaders(operationId),
        body: {
          model_id: String(input.model_id),
          ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
          ...(operationId ? { operation_id: operationId } : {}),
        },
      });
      return await teamHubData(response);
    },
  },
];
