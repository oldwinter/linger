import type { components } from "@linger/wire-contracts/teamhub-agent-api/types";
import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals, option, requiredOption } from "./command-input.js";
import { pendingConfirmationOutputSchema } from "./confirmation-contract.js";
import { displayText } from "./display-text.js";
import { teamHubData } from "./http-client.js";
import { inputIssue, invalidFlag, invalidInput } from "./input-issues.js";

type Json = Record<string, unknown>;
type ListState = components["schemas"]["AgentModelsListStateFilter"];
type MirrorPref = components["schemas"]["AgentModelsMirrorPreference"];
type KitChannel = components["schemas"]["AgentModelsKitChannel"];
type SourceMode = components["schemas"]["AgentModelsSourceMode"];
type AgentRuntime = components["schemas"]["AgentModelsRuntime"];
type SwitchOnBusy = components["schemas"]["AgentModelsSwitchOnBusy"];
type SwitchScope = components["schemas"]["AgentModelsSwitchScope"];
type FallbackPolicy =
  components["schemas"]["AgentModelsMagpieTakeoverRequest"]["fallback_policy"];

const LIST_STATES = new Set<ListState>([
  "active",
  "loaded",
  "downloaded",
  "available",
  "all",
]);
const MIRROR_PREFS = new Set<MirrorPref>(["auto", "cn", "global"]);
const KIT_CHANNELS = new Set<KitChannel>(["stable", "beta"]);
const SOURCE_MODES = new Set<SourceMode>(["local", "subscription", "byok"]);
const RUNTIMES = new Set<AgentRuntime>([
  "claude",
  "codex",
  "pi",
  "antigravity",
  "gemini",
  "cursor",
  "opencode",
  "hermes",
  "dsh",
]);
const SWITCH_ON_BUSY = new Set<SwitchOnBusy>(["defer", "skip", "terminate"]);
const SWITCH_SCOPES = new Set<SwitchScope>([
  "all",
  "follow_default",
  "selected",
]);
const FALLBACK_POLICIES = new Set<NonNullable<FallbackPolicy>>([
  "fail_fast",
  "local_omlx",
  "direct",
]);
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;
const REASONING_EFFORT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,19}$/u;

const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

const hasFlag = (
  args: { readonly options: Record<string, readonly string[] | undefined> },
  name: string,
) => args.options[name] !== undefined;

function parseBoundedInt(
  raw: string,
  flag: string,
  min: number,
  max: number,
): number {
  if (!/^\d+$/u.test(raw.trim())) {
    throw invalidFlag(flag, "invalid_type", "must be an integer.");
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw invalidFlag(
      flag,
      "out_of_range",
      `must be an integer between ${min} and ${max}.`,
    );
  }
  return value;
}

function parseModelIdPositional(
  args: Parameters<CommandDefinition["normalize"]>[0],
): string {
  assertPositionals(args, 1);
  const id = args.positionals[0]!.trim();
  if (!MODEL_ID_RE.test(id)) {
    throw invalidInput("Provide a valid local model ID.", [
      inputIssue(
        "model_id",
        "invalid_value",
        "must match ^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$.",
      ),
    ]);
  }
  return id;
}

function parseOptionalReason(
  args: Parameters<CommandDefinition["normalize"]>[0],
): string | undefined {
  const raw = option(args, "--reason");
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 240) {
    throw invalidFlag(
      "--reason",
      "invalid_value",
      "must be 1 to 240 characters.",
    );
  }
  return trimmed;
}

const mirrorOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["computer_id", "online", "preference", "env_forced"],
  properties: {
    computer_id: { type: "string" },
    online: { type: "boolean" },
    preference: { enum: ["auto", "cn", "global"] },
    env_forced: { type: "boolean" },
    effective_region: { type: "string" },
    method: { type: "string" },
  },
} as const;

const actionAppliedOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["applied", "computer_id", "model_id", "action"],
  properties: {
    applied: { type: "boolean" },
    computer_id: { type: "string" },
    model_id: { type: "string" },
    action: { type: "string" },
  },
} as const;

export const modelsCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["models", "status"],
    toolName: "models_status",
    description:
      "Read a compact (<250 token) overview of active inference source, loaded local models, memory headroom, multimodal readiness, and kit status.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "models",
      "local",
      "status",
      "overview",
      "llm",
      "multimodal",
      "source",
    ],
    discoveryAliases: [
      "local models status",
      "model source status",
      "multimodal status",
    ],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub models status --json"],
    notes: [
      "Folds model source, loaded local models, multimodal status, and kit state into one <250-token snapshot.",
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
        "computer_id",
        "online",
        "available",
        "mode",
        "runtime",
        "runtime_model",
        "byok_configured",
        "byok_key_saved",
        "loaded_models",
        "downloaded_count",
        "free_memory_gb",
        "total_memory_gb",
        "disk_free_gb",
        "multimodal",
      ],
      properties: {
        computer_id: { type: "string" },
        online: { type: "boolean" },
        available: { type: "boolean" },
        mode: { enum: ["local", "subscription", "byok", "unknown"] },
        runtime: { type: "string" },
        runtime_model: { type: "string" },
        direct_pi: { type: "boolean" },
        byok_configured: { type: "boolean" },
        byok_key_saved: { type: "boolean" },
        loaded_models: { type: "array", items: { type: "string" } },
        downloaded_count: { type: "integer", minimum: 0 },
        free_memory_gb: { type: "number", minimum: 0 },
        total_memory_gb: { type: "number", minimum: 0 },
        disk_free_gb: { type: "number", minimum: 0 },
        multimodal: {
          type: "object",
          additionalProperties: false,
          required: ["image_ready", "video_ready", "exclusive_active"],
          properties: {
            image_ready: { type: "boolean" },
            video_ready: { type: "boolean" },
            exclusive_active: { type: "boolean" },
          },
        },
        kit_state: { type: "string" },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client }) {
      const response = client.api.GET("/api/agent/v1/models/status");
      return await teamHubData(response);
    },
    render(result) {
      const loaded = Array.isArray(result.loaded_models)
        ? (result.loaded_models as unknown[]).map(line).join(", ")
        : "";
      const mm = (result.multimodal ?? {}) as Json;
      return [
        `Models (${line(result.computer_id)}): mode=${line(result.mode)} runtime=${line(result.runtime)} model=${line(result.runtime_model || "(none)")}`,
        `Local LLMs: loaded=[${loaded || "none"}] downloaded=${line(result.downloaded_count)} free_mem=${line(result.free_memory_gb)}/${line(result.total_memory_gb)} GB disk_free=${line(result.disk_free_gb)} GB`,
        `Multimodal: image=${line(mm.image_ready)} video=${line(mm.video_ready)} exclusive=${line(mm.exclusive_active)}  BYOK saved=${line(result.byok_key_saved)}`,
      ].join("\n");
    },
  },
  {
    command: ["models", "list"],
    toolName: "models_list",
    description:
      "List local models on your bound Computer (defaults to --state active and a 9-field compact projection <400 tokens).",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: ["models", "local", "list", "catalog", "loaded", "llm"],
    discoveryAliases: ["list local models", "loaded models"],
    usage: ["[--state active|loaded|downloaded|available|all] [--limit <n>]"],
    arguments: [],
    options: {
      "--state": {
        description:
          "Filter state: active (default), loaded, downloaded, available, or all.",
      },
      "--limit": {
        description: "Maximum models to return, 1-100 (default 20).",
      },
    },
    examples: [
      "teamhub models list --json",
      "teamhub models list --state available --limit 10 --json",
    ],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        state: { enum: [...LIST_STATES] },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "computer_id",
        "online",
        "state_filter",
        "total_count",
        "returned_count",
        "models",
      ],
      properties: {
        computer_id: { type: "string" },
        online: { type: "boolean" },
        state_filter: { enum: [...LIST_STATES] },
        total_count: { type: "integer", minimum: 0 },
        returned_count: { type: "integer", minimum: 0 },
        models: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: [
              "id",
              "display_name",
              "state",
              "quantization",
              "size_gb",
              "context_length",
              "fit_status",
              "engine",
              "active_agents_count",
            ],
            properties: {
              id: { type: "string" },
              display_name: { type: "string" },
              state: { type: "string" },
              quantization: { type: "string" },
              size_gb: { type: "number", minimum: 0 },
              context_length: { type: "integer", minimum: 0 },
              fit_status: { type: "string" },
              engine: { type: "string" },
              active_agents_count: { type: "integer", minimum: 0 },
            },
          },
        },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      const input: Json = {};
      const rawState = option(args, "--state")?.trim();
      if (rawState !== undefined) {
        if (!LIST_STATES.has(rawState as ListState)) {
          throw invalidFlag(
            "--state",
            "invalid_value",
            "must be active, loaded, downloaded, available, or all.",
          );
        }
        input.state = rawState;
      }
      const rawLimit = option(args, "--limit");
      if (rawLimit !== undefined) {
        input.limit = parseBoundedInt(rawLimit, "--limit", 1, 100);
      }
      return { input };
    },
    async execute(input, { client }) {
      const response = client.api.GET("/api/agent/v1/models/list", {
        params: {
          query: {
            ...(typeof input.state === "string"
              ? { state: input.state as ListState }
              : {}),
            ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
          },
        },
      });
      return await teamHubData(response);
    },
    render(result) {
      const models = Array.isArray(result.models)
        ? (result.models as Json[])
        : [];
      const lines = [
        `Local Models (${line(result.computer_id)}, state=${line(result.state_filter)}, showing ${models.length}/${line(result.total_count)}):`,
      ];
      for (const m of models) {
        lines.push(
          `  ${line(m.id)}  [${line(m.state)}]  ${line(m.size_gb)} GB  ctx=${line(m.context_length)}  fit=${line(m.fit_status)}  agents=${line(m.active_agents_count)}`,
        );
      }
      return lines.join("\n");
    },
  },
  {
    command: ["models", "refresh"],
    toolName: "models_refresh",
    description:
      "Ask the bound Local Computer to refresh free memory and local model library status.",
    readOnly: false,
    tier: "B",
    schema: true,
    discoveryTags: ["models", "refresh", "rescan", "local"],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub models refresh --json"],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["computer_id", "accepted", "action"],
      properties: {
        computer_id: { type: "string" },
        accepted: { type: "boolean" },
        action: { const: "refresh" },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client, operationId }) {
      const response = client.api.POST("/api/agent/v1/models/refresh", {
        body: {
          ...(operationId ? { operation_id: operationId } : {}),
        },
      });
      return await teamHubData(response);
    },
    render(result) {
      return `Local models refresh requested on ${line(result.computer_id)}.`;
    },
  },
  {
    command: ["models", "load"],
    toolName: "models_load",
    description:
      "Load a downloaded local model; passing --force overrides memory headroom guard and requires Sponsor confirmation (exit 6).",
    readOnly: false,
    tier: "B",
    schema: true,
    discoveryTags: ["models", "load", "start", "local", "llm"],
    usage: [
      "<model-id> [--unload-first <id1,id2>] [--force] [--reason <text>]",
    ],
    arguments: ["<model-id>  Local model ID (for example qwen3-4b:Q4_K_M)."],
    options: {
      "--unload-first": {
        description:
          "Optional comma-separated model IDs to unload before loading.",
      },
      "--force": {
        description:
          "Override normal memory headroom guard (escalates to Tier C Sponsor confirmation, exit 6).",
        boolean: true,
      },
      "--reason": {
        description:
          "Optional rationale shown on Sponsor confirmation card when --force is used.",
      },
    },
    examples: [
      "teamhub models load qwen3-4b:Q4_K_M --json",
      'teamhub models load qwen3-32b:Q4_K_M --force --reason "Benchmark run" --json',
    ],
    notes: [
      "Normal load is Tier B; --force escalates to Tier C models.load.force_memory (exit code 6).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["model_id"],
      properties: {
        model_id: { type: "string", minLength: 1, maxLength: 160 },
        unload_first: { type: "array", items: { type: "string" } },
        force: { type: "boolean" },
        reason: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: {
      oneOf: [actionAppliedOutputSchema, pendingConfirmationOutputSchema],
    },
    async normalize(args) {
      const modelId = parseModelIdPositional(args);
      const input: Json = { model_id: modelId };
      const rawUnload = option(args, "--unload-first");
      if (rawUnload !== undefined) {
        const ids = rawUnload
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
        for (const id of ids) {
          if (!MODEL_ID_RE.test(id)) {
            throw invalidFlag(
              "--unload-first",
              "invalid_value",
              `invalid model ID "${id}".`,
            );
          }
        }
        if (ids.length) input.unload_first = ids;
      }
      if (hasFlag(args, "--force")) input.force = true;
      const reason = parseOptionalReason(args);
      if (reason !== undefined) input.reason = reason;
      return { input };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.POST("/api/agent/v1/models/load", {
        body: {
          model_id: String(input.model_id),
          ...(Array.isArray(input.unload_first)
            ? { unload_first: input.unload_first as string[] }
            : {}),
          ...(input.force === true ? { force: true } : {}),
          ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
          ...(operationId ? { operation_id: operationId } : {}),
        },
      });
      return await teamHubData(response);
    },
    render(result) {
      return `Loaded local model ${line(result.model_id)} on ${line(result.computer_id)}.`;
    },
  },
  {
    command: ["models", "unload"],
    toolName: "models_unload",
    description: "Unload a loaded local model to reclaim host memory.",
    readOnly: false,
    tier: "B",
    schema: true,
    discoveryTags: ["models", "unload", "stop", "free memory"],
    usage: ["<model-id> [flags]"],
    arguments: ["<model-id>  Local model ID to unload."],
    options: {},
    examples: ["teamhub models unload qwen3-4b:Q4_K_M --json"],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["model_id"],
      properties: {
        model_id: { type: "string", minLength: 1, maxLength: 160 },
      },
    },
    outputSchema: actionAppliedOutputSchema,
    async normalize(args) {
      return { input: { model_id: parseModelIdPositional(args) } };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.POST("/api/agent/v1/models/unload", {
        body: {
          model_id: String(input.model_id),
          ...(operationId ? { operation_id: operationId } : {}),
        },
      });
      return await teamHubData(response);
    },
    render(result) {
      return `Unloaded local model ${line(result.model_id)} on ${line(result.computer_id)}.`;
    },
  },
  {
    command: ["models", "cancel"],
    toolName: "models_cancel",
    description: "Cancel an in-progress local model download or load job.",
    readOnly: false,
    tier: "B",
    schema: true,
    discoveryTags: ["models", "cancel", "abort", "download"],
    usage: ["<model-id> [flags]"],
    arguments: ["<model-id>  Local model ID whose active job to cancel."],
    options: {},
    examples: ["teamhub models cancel qwen3-4b:Q4_K_M --json"],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["model_id"],
      properties: {
        model_id: { type: "string", minLength: 1, maxLength: 160 },
      },
    },
    outputSchema: actionAppliedOutputSchema,
    async normalize(args) {
      return { input: { model_id: parseModelIdPositional(args) } };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.POST("/api/agent/v1/models/cancel", {
        body: {
          model_id: String(input.model_id),
          ...(operationId ? { operation_id: operationId } : {}),
        },
      });
      return await teamHubData(response);
    },
    render(result) {
      return `Cancelled job for local model ${line(result.model_id)} on ${line(result.computer_id)}.`;
    },
  },
  {
    command: ["models", "download"],
    toolName: "models_download",
    description:
      "Request Sponsor confirmation (exit 6) to download local model weights onto the bound Computer.",
    readOnly: false,
    tier: "C",
    approval: "confirm",
    schema: true,
    discoveryTags: ["models", "download", "pull", "install", "weights"],
    usage: ["<model-id> [--reason <text>]"],
    arguments: ["<model-id>  Local model ID to download."],
    options: {
      "--reason": {
        description: "Optional rationale shown on the confirmation card.",
      },
    },
    examples: [
      'teamhub models download qwen3-4b:Q4_K_M --reason "Needed for offline work" --json',
    ],
    notes: [
      "Always requires Sponsor approval via cli_action_confirmation (exit code 6).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["model_id"],
      properties: {
        model_id: { type: "string", minLength: 1, maxLength: 160 },
        reason: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: pendingConfirmationOutputSchema,
    async normalize(args) {
      const modelId = parseModelIdPositional(args);
      const reason = parseOptionalReason(args);
      return {
        input: {
          model_id: modelId,
          ...(reason !== undefined ? { reason } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.POST("/api/agent/v1/models/download", {
        body: {
          model_id: String(input.model_id),
          ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
          ...(operationId ? { operation_id: operationId } : {}),
        },
      });
      return await teamHubData(response);
    },
  },
  {
    command: ["models", "remove"],
    toolName: "models_remove",
    description:
      "Request Sponsor confirmation (exit 6) to permanently remove local model weights.",
    readOnly: false,
    tier: "C",
    approval: "confirm",
    schema: true,
    discoveryTags: ["models", "remove", "delete", "uninstall", "weights"],
    usage: ["<model-id> [--reason <text>]"],
    arguments: ["<model-id>  Local model ID to remove."],
    options: {
      "--reason": {
        description: "Optional rationale shown on the confirmation card.",
      },
    },
    examples: [
      'teamhub models remove qwen3-4b:Q4_K_M --reason "Free disk space" --json',
    ],
    notes: [
      "Irreversible deletion; requires Sponsor approval via cli_action_confirmation (exit code 6).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["model_id"],
      properties: {
        model_id: { type: "string", minLength: 1, maxLength: 160 },
        reason: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: pendingConfirmationOutputSchema,
    async normalize(args) {
      const modelId = parseModelIdPositional(args);
      const reason = parseOptionalReason(args);
      return {
        input: {
          model_id: modelId,
          ...(reason !== undefined ? { reason } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.POST("/api/agent/v1/models/remove", {
        body: {
          model_id: String(input.model_id),
          ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
          ...(operationId ? { operation_id: operationId } : {}),
        },
      });
      return await teamHubData(response);
    },
  },
  {
    command: ["models", "mirror", "get"],
    toolName: "models_mirror_get",
    description:
      "Read the Local Computer's model download mirror preference and detected region.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: ["models", "mirror", "download-source", "region", "cn"],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub models mirror get --json"],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: mirrorOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client }) {
      const response = client.api.GET("/api/agent/v1/models/mirror");
      return await teamHubData(response);
    },
    render(result) {
      return `Model download mirror (${line(result.computer_id)}): preference=${line(result.preference)} region=${line(result.effective_region || "unknown")} env_forced=${line(result.env_forced)}`;
    },
  },
  {
    command: ["models", "mirror", "set"],
    toolName: "models_mirror_set",
    description:
      "Set the Local Computer's model download mirror preference (auto, cn, or global).",
    readOnly: false,
    tier: "B",
    schema: true,
    discoveryTags: ["models", "mirror", "download-source", "cn", "global"],
    usage: ["<auto|cn|global> [flags]"],
    arguments: ["<preference>  One of auto, cn, or global."],
    options: {},
    examples: ["teamhub models mirror set cn --json"],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["preference"],
      properties: {
        preference: { enum: ["auto", "cn", "global"] },
      },
    },
    outputSchema: mirrorOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const pref = args.positionals[0]!.trim();
      if (!MIRROR_PREFS.has(pref as MirrorPref)) {
        throw invalidInput("Provide a valid mirror preference.", [
          inputIssue(
            "preference",
            "invalid_value",
            "must be auto, cn, or global.",
          ),
        ]);
      }
      return { input: { preference: pref } };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.PUT("/api/agent/v1/models/mirror", {
        body: {
          preference: input.preference as MirrorPref,
          ...(operationId ? { operation_id: operationId } : {}),
        },
      });
      return await teamHubData(response);
    },
    render(result) {
      return `Set model download mirror on ${line(result.computer_id)} to ${line(result.preference)} (region=${line(result.effective_region || "unknown")}).`;
    },
  },
  {
    command: ["models", "mirror", "redetect"],
    toolName: "models_mirror_redetect",
    description:
      "Clear the automatic download mirror cache and re-probe the fastest region.",
    readOnly: false,
    tier: "B",
    schema: true,
    discoveryTags: ["models", "mirror", "redetect", "download-source"],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub models mirror redetect --json"],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: mirrorOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client, operationId }) {
      const response = client.api.POST("/api/agent/v1/models/mirror/redetect", {
        body: {
          ...(operationId ? { operation_id: operationId } : {}),
        },
      });
      return await teamHubData(response);
    },
    render(result) {
      return `Redetected model download mirror on ${line(result.computer_id)}: region=${line(result.effective_region || "unknown")}.`;
    },
  },
  {
    command: ["models", "kit", "status"],
    toolName: "models_kit_status",
    description:
      "Read the decoupled localmodels runtime kit update status on your bound Computer.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: ["models", "kit", "runtime", "update", "engine"],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub models kit status --json"],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["computer_id", "online", "supported"],
      properties: {
        computer_id: { type: "string" },
        online: { type: "boolean" },
        supported: { type: "boolean" },
        state: { type: "string" },
        current_version: { type: "string" },
        available_version: { type: "string" },
        channel: { type: "string" },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client }) {
      const response = client.api.GET("/api/agent/v1/models/kit/status");
      return await teamHubData(response);
    },
    render(result) {
      return `Models kit (${line(result.computer_id)}): supported=${line(result.supported)} state=${line(result.state || "unknown")} current=${line(result.current_version || "-")} available=${line(result.available_version || "-")}`;
    },
  },
  {
    command: ["models", "kit", "apply"],
    toolName: "models_kit_apply",
    description:
      "Request Sponsor confirmation (exit 6) to apply a decoupled localmodels runtime kit update.",
    readOnly: false,
    tier: "C",
    approval: "confirm",
    schema: true,
    discoveryTags: ["models", "kit", "apply", "update", "upgrade"],
    usage: ["[--channel stable|beta] [--force-retry] [--reason <text>]"],
    arguments: [],
    options: {
      "--channel": { description: "Optional update channel: stable or beta." },
      "--force-retry": {
        description: "Force retrying a previously failed kit update.",
        boolean: true,
      },
      "--reason": {
        description: "Optional rationale shown on the confirmation card.",
      },
    },
    examples: ["teamhub models kit apply --channel stable --json"],
    notes: [
      "Always requires Sponsor approval via cli_action_confirmation (exit code 6).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        channel: { enum: ["stable", "beta"] },
        force_retry: { type: "boolean" },
        reason: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: pendingConfirmationOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const input: Json = {};
      const rawChannel = option(args, "--channel")?.trim();
      if (rawChannel !== undefined) {
        if (!KIT_CHANNELS.has(rawChannel as KitChannel)) {
          throw invalidFlag(
            "--channel",
            "invalid_value",
            "must be stable or beta.",
          );
        }
        input.channel = rawChannel;
      }
      if (hasFlag(args, "--force-retry")) input.force_retry = true;
      const reason = parseOptionalReason(args);
      if (reason !== undefined) input.reason = reason;
      return { input };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.POST("/api/agent/v1/models/kit/apply", {
        body: {
          ...(input.channel !== undefined
            ? { channel: input.channel as KitChannel }
            : {}),
          ...(input.force_retry === true ? { force_retry: true } : {}),
          ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
          ...(operationId ? { operation_id: operationId } : {}),
        },
      });
      return await teamHubData(response);
    },
  },
  {
    command: ["models", "switch"],
    toolName: "models_source_switch",
    description:
      "Request Sponsor confirmation (exit 6) to switch the Computer's model inference source (local, subscription, or saved BYOK).",
    readOnly: false,
    tier: "C",
    approval: "confirm",
    schema: true,
    discoveryTags: [
      "models",
      "switch",
      "source",
      "local",
      "subscription",
      "byok",
    ],
    usage: [
      "--mode local|subscription|byok [--runtime <rt>] [--model <id>] [--effort <level>] [--on-busy defer|skip|terminate] [--scope all|follow_default|selected] [--agent-ids <id1,id2>] [--local-model-id <id>] [--force-terminate] [--reason <text>]",
    ],
    arguments: [],
    options: {
      "--mode": {
        description: "Target model source mode: local, subscription, or byok.",
      },
      "--runtime": {
        description: `Optional runtime harness (${[...RUNTIMES].join(", ")}).`,
      },
      "--model": {
        description:
          "Optional target model ID override for subscription or BYOK mode (reuses saved BYOK key; plaintext API keys are never accepted on CLI).",
      },
      "--effort": {
        description:
          "Optional thinking effort level validated against the Runtime model catalog (for example low, medium, high, xhigh).",
      },
      "--on-busy": {
        description:
          "How to handle busy Agents: defer (default, switch idle now and apply to busy Agents after their current turn), skip, or terminate.",
      },
      "--scope": {
        description:
          "Optional Agent target scope: all (default), follow_default, or selected.",
      },
      "--agent-ids": {
        description:
          "Comma-separated Agent actor IDs to target when --scope selected.",
      },
      "--local-model-id": {
        description: "Target local model ID when --mode local.",
      },
      "--model-id": {
        description: "Backward-compatible alias for --model.",
      },
      "--force-terminate": {
        description:
          "Backward-compatible alias for --on-busy terminate (terminates active Agent runs during the switch).",
        boolean: true,
      },
      "--reason": {
        description: "Optional rationale shown on the confirmation card.",
      },
    },
    examples: [
      "teamhub models switch --mode subscription --runtime antigravity --model gemini-4-neon --effort xhigh --on-busy defer --json",
      "teamhub models switch --mode subscription --runtime claude --on-busy skip --json",
      "teamhub models switch --mode local --local-model-id qwen3-4b:Q4_K_M --json",
    ],
    notes: [
      "Never accepts --api-key on CLI; BYOK mode strictly reuses the Computer's saved BYOK configuration after SSRF validation.",
      "Defaults to --on-busy defer so active turns are never interrupted unless --on-busy terminate or --force-terminate is explicitly requested.",
      "Always requires Sponsor approval via cli_action_confirmation (exit code 6).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["mode"],
      properties: {
        mode: { enum: ["local", "subscription", "byok"] },
        runtime: { enum: [...RUNTIMES] },
        local_model_id: { type: "string", minLength: 1, maxLength: 160 },
        model: { type: "string", minLength: 1, maxLength: 256 },
        model_id: { type: "string", minLength: 1, maxLength: 256 },
        reasoning_effort: {
          type: "string",
          minLength: 1,
          maxLength: 20,
          pattern: "^[A-Za-z0-9][A-Za-z0-9_-]*$",
        },
        agent_scope: { enum: ["all", "follow_default", "selected"] },
        agent_ids: {
          type: "array",
          minItems: 1,
          maxItems: 200,
          items: { type: "string", minLength: 1, maxLength: 128 },
        },
        on_busy: { enum: ["defer", "skip", "terminate"] },
        force_terminate: { type: "boolean" },
        reason: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: pendingConfirmationOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const mode = requiredOption(args, "--mode").trim();
      if (!SOURCE_MODES.has(mode as SourceMode)) {
        throw invalidFlag(
          "--mode",
          "invalid_value",
          "must be local, subscription, or byok.",
        );
      }
      const input: Json = { mode };
      const rawRuntime = option(args, "--runtime")?.trim();
      if (rawRuntime !== undefined) {
        if (!RUNTIMES.has(rawRuntime as AgentRuntime)) {
          throw invalidFlag(
            "--runtime",
            "invalid_value",
            `must be one of ${[...RUNTIMES].join(", ")}.`,
          );
        }
        input.runtime = rawRuntime;
      }
      const rawLocal = option(args, "--local-model-id")?.trim();
      if (rawLocal !== undefined) {
        if (!MODEL_ID_RE.test(rawLocal)) {
          throw invalidFlag(
            "--local-model-id",
            "invalid_value",
            "must be a valid local model ID.",
          );
        }
        input.local_model_id = rawLocal;
      }
      const rawModel = option(args, "--model")?.trim();
      if (rawModel !== undefined) {
        if (!rawModel || rawModel.length > 256) {
          throw invalidFlag(
            "--model",
            "invalid_value",
            "must be 1 to 256 characters.",
          );
        }
        if (mode === "subscription" && rawModel.length > 120) {
          throw invalidFlag(
            "--model",
            "invalid_value",
            "must be at most 120 characters for subscription mode.",
          );
        }
      }
      const rawModelId = option(args, "--model-id")?.trim();
      if (rawModelId !== undefined) {
        if (!rawModelId || rawModelId.length > 256) {
          throw invalidFlag(
            "--model-id",
            "invalid_value",
            "must be 1 to 256 characters.",
          );
        }
      }
      if (
        rawModel !== undefined &&
        rawModelId !== undefined &&
        rawModel !== rawModelId
      ) {
        throw invalidFlag(
          "--model",
          "conflict",
          "conflicts with --model-id when both are passed with different values.",
        );
      }
      if (rawModel !== undefined) {
        input.model = rawModel;
      } else if (rawModelId !== undefined) {
        input.model_id = rawModelId;
      }

      const rawEffort = option(args, "--effort")?.trim();
      if (rawEffort !== undefined) {
        if (!REASONING_EFFORT_RE.test(rawEffort)) {
          throw invalidFlag(
            "--effort",
            "invalid_value",
            "must be a valid thinking effort token (1 to 20 alphanumeric, _ or - characters).",
          );
        }
        input.reasoning_effort = rawEffort;
      }

      const rawOnBusy = option(args, "--on-busy")?.trim();
      if (rawOnBusy !== undefined) {
        if (!SWITCH_ON_BUSY.has(rawOnBusy as SwitchOnBusy)) {
          throw invalidFlag(
            "--on-busy",
            "invalid_value",
            "must be defer, skip, or terminate.",
          );
        }
      }
      const forceTerminate = hasFlag(args, "--force-terminate");
      if (forceTerminate) {
        if (rawOnBusy !== undefined && rawOnBusy !== "terminate") {
          throw invalidFlag(
            "--force-terminate",
            "conflict",
            "cannot be combined with --on-busy defer or skip.",
          );
        }
        input.force_terminate = true;
        input.on_busy = "terminate";
      } else {
        input.on_busy = rawOnBusy ?? "defer";
      }

      const rawScope = option(args, "--scope")?.trim();
      if (rawScope !== undefined) {
        if (!SWITCH_SCOPES.has(rawScope as SwitchScope)) {
          throw invalidFlag(
            "--scope",
            "invalid_value",
            "must be all, follow_default, or selected.",
          );
        }
      }
      const rawAgentIds = option(args, "--agent-ids");
      if (rawAgentIds !== undefined) {
        const parsedIds = [
          ...new Set(
            rawAgentIds
              .split(",")
              .map((entry) => entry.trim())
              .filter(Boolean),
          ),
        ];
        if (parsedIds.length === 0 || parsedIds.length > 200) {
          throw invalidFlag(
            "--agent-ids",
            "invalid_value",
            "must provide 1 to 200 comma-separated Agent actor IDs.",
          );
        }
        if (parsedIds.some((id) => id.length > 128)) {
          throw invalidFlag(
            "--agent-ids",
            "invalid_value",
            "each Agent actor ID must be at most 128 characters.",
          );
        }
        if (rawScope !== undefined && rawScope !== "selected") {
          throw invalidFlag(
            "--agent-ids",
            "conflict",
            "requires --scope selected (or omit --scope).",
          );
        }
        input.agent_scope = "selected";
        input.agent_ids = parsedIds;
      } else if (rawScope === "selected") {
        throw invalidFlag(
          "--agent-ids",
          "missing",
          "is required when --scope selected.",
        );
      } else if (rawScope !== undefined) {
        input.agent_scope = rawScope;
      }

      const reason = parseOptionalReason(args);
      if (reason !== undefined) input.reason = reason;
      return { input };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.POST("/api/agent/v1/models/switch", {
        body: {
          mode: input.mode as SourceMode,
          ...(input.runtime !== undefined
            ? { runtime: input.runtime as AgentRuntime }
            : {}),
          ...(typeof input.local_model_id === "string"
            ? { local_model_id: input.local_model_id }
            : {}),
          ...(typeof input.model === "string" ? { model: input.model } : {}),
          ...(typeof input.model_id === "string"
            ? { model_id: input.model_id }
            : {}),
          ...(typeof input.reasoning_effort === "string"
            ? { reasoning_effort: input.reasoning_effort }
            : {}),
          ...(input.agent_scope !== undefined
            ? { agent_scope: input.agent_scope as SwitchScope }
            : {}),
          ...(Array.isArray(input.agent_ids)
            ? { agent_ids: input.agent_ids as string[] }
            : {}),
          ...(input.on_busy !== undefined
            ? { on_busy: input.on_busy as SwitchOnBusy }
            : {}),
          ...(input.force_terminate === true ? { force_terminate: true } : {}),
          ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
          ...(operationId ? { operation_id: operationId } : {}),
        },
      });
      return await teamHubData(response);
    },
  },
  {
    command: ["models", "byok", "list"],
    toolName: "models_byok_list",
    description:
      "List models served by the Computer's already-saved BYOK endpoint (never accepts plaintext API keys).",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: ["models", "byok", "list", "custom", "endpoint"],
    usage: ["[--limit <1-100>]"],
    arguments: [],
    options: {
      "--limit": {
        description: "Maximum models to return, 1-100 (default 20).",
      },
    },
    examples: [
      "teamhub models byok list --json",
      "teamhub models byok list --limit 20 --json",
    ],
    notes: [
      "Probes only the saved BYOK endpoint with reuse_saved_key=true after SSRF/DNS-rebinding checks; never accepts --api-key.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["computer_id", "url", "total", "truncated", "models"],
      properties: {
        computer_id: { type: "string" },
        url: { type: "string" },
        total: { type: "integer", minimum: 0 },
        truncated: { type: "boolean" },
        models: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id"],
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              context_window: { type: "integer", minimum: 1 },
            },
          },
        },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      const rawLimit = option(args, "--limit");
      const limit =
        rawLimit !== undefined
          ? parseBoundedInt(rawLimit, "--limit", 1, 100)
          : undefined;
      return {
        input: {
          ...(limit !== undefined ? { limit } : {}),
        },
      };
    },
    async execute(input, { client }) {
      const response = client.api.POST("/api/agent/v1/models/byok/list", {
        body: {
          limit: typeof input.limit === "number" ? input.limit : 20,
        },
      });
      return await teamHubData(response);
    },
    render(result) {
      const models = Array.isArray(result.models)
        ? (result.models as Json[])
        : [];
      const total =
        typeof result.total === "number" ? result.total : models.length;
      const lines = [
        `BYOK models (${line(result.url)}, showing ${models.length}/${total}):`,
      ];
      for (const m of models) {
        lines.push(`  ${line(m.id)}`);
      }
      return lines.join("\n");
    },
  },
  {
    command: ["models", "byok", "test"],
    toolName: "models_byok_test",
    description:
      "Test connectivity to the Computer's already-saved BYOK endpoint without passing plaintext API keys.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: ["models", "byok", "test", "probe", "connectivity"],
    usage: ["[--model-id <id>]"],
    arguments: [],
    options: {
      "--model-id": {
        description:
          "Optional model ID to probe against the saved BYOK endpoint.",
      },
    },
    examples: [
      "teamhub models byok test --json",
      "teamhub models byok test --model-id gpt-4.1-mini --json",
    ],
    notes: [
      "Probes only the saved BYOK source after SSRF/DNS-rebinding checks; --api-key is strictly prohibited.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        model_id: { type: "string", minLength: 1, maxLength: 256 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "computer_id",
        "ok",
        "protocol",
        "url",
        "model_id",
        "context_window",
      ],
      properties: {
        computer_id: { type: "string" },
        ok: { type: "boolean" },
        protocol: { type: "string" },
        url: { type: "string" },
        model_id: { type: "string" },
        context_window: { type: "integer", minimum: 0 },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      const rawModelId = option(args, "--model-id")?.trim();
      if (
        rawModelId !== undefined &&
        (!rawModelId || rawModelId.length > 256)
      ) {
        throw invalidFlag(
          "--model-id",
          "invalid_value",
          "must be 1 to 256 characters.",
        );
      }
      return {
        input: {
          ...(rawModelId !== undefined ? { model_id: rawModelId } : {}),
        },
      };
    },
    async execute(input, { client }) {
      const response = client.api.POST("/api/agent/v1/models/byok/test", {
        body: {
          ...(typeof input.model_id === "string"
            ? { model_id: input.model_id }
            : {}),
        },
      });
      return await teamHubData(response);
    },
    render(result) {
      return `BYOK test (${line(result.url)}): ok=${line(result.ok)} model=${line(result.model_id)} protocol=${line(result.protocol)} ctx=${line(result.context_window)}`;
    },
  },
  {
    command: ["models", "magpie", "status"],
    toolName: "models_magpie_status",
    description:
      "Read sanitized Magpie local gateway status and active takeover state.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: ["models", "magpie", "gateway", "local-gateway", "status"],
    usage: ["[--force]"],
    arguments: [],
    options: {
      "--force": {
        description: "Force a fresh gateway probe on the Computer.",
        boolean: true,
      },
    },
    examples: ["teamhub models magpie status --json"],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        force: { type: "boolean" },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "computer_id",
        "online",
        "supported",
        "running",
        "active_takeover",
        "runtimes",
      ],
      properties: {
        computer_id: { type: "string" },
        online: { type: "boolean" },
        supported: { type: "boolean" },
        running: { type: "boolean" },
        active_takeover: { type: "boolean" },
        port: { type: "integer", minimum: 0, maximum: 65535 },
        fallback_policy: { type: "string" },
        airlock_active: { type: "boolean" },
        model_count: { type: "integer", minimum: 0 },
        probe_code: { type: "string" },
        default_model_id: { type: "string" },
        runtimes: { type: "array", items: { type: "string" } },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      return {
        input: {
          ...(hasFlag(args, "--force") ? { force: true } : {}),
        },
      };
    },
    async execute(input, { client }) {
      const response = client.api.GET("/api/agent/v1/models/magpie/status", {
        params: {
          query: {
            ...(input.force === true ? { force: true } : {}),
          },
        },
      });
      return await teamHubData(response);
    },
    render(result) {
      const rts = Array.isArray(result.runtimes)
        ? (result.runtimes as unknown[]).map(line).join(", ")
        : "";
      return `Magpie gateway (${line(result.computer_id)}): running=${line(result.running)} takeover=${line(result.active_takeover)} port=${line(result.port ?? "-")} runtimes=[${rts || "none"}]`;
    },
  },
  {
    command: ["models", "magpie", "models"],
    toolName: "models_magpie_models",
    description: "List models currently served by the Magpie local gateway.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: ["models", "magpie", "gateway", "models", "list"],
    usage: ["[--limit <1-100>]"],
    arguments: [],
    options: {
      "--limit": {
        description: "Maximum models to return, 1-100 (default 20).",
      },
    },
    examples: [
      "teamhub models magpie models --json",
      "teamhub models magpie models --limit 20 --json",
    ],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["computer_id", "total", "truncated", "models"],
      properties: {
        computer_id: { type: "string" },
        total: { type: "integer", minimum: 0 },
        truncated: { type: "boolean" },
        models: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "reasoning"],
            properties: {
              id: { type: "string" },
              display_name: { type: "string" },
              owned_by: { type: "string" },
              reasoning: { type: "boolean" },
              context_window: { type: "integer", minimum: 0 },
              is_local_hint: { type: "boolean" },
              local_backend: { type: "string" },
            },
          },
        },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      const rawLimit = option(args, "--limit");
      const limit =
        rawLimit !== undefined
          ? parseBoundedInt(rawLimit, "--limit", 1, 100)
          : undefined;
      return {
        input: {
          ...(limit !== undefined ? { limit } : {}),
        },
      };
    },
    async execute(input, { client }) {
      const response = client.api.GET("/api/agent/v1/models/magpie/models", {
        params: {
          query: {
            ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
          },
        },
      });
      return await teamHubData(response);
    },
    render(result) {
      const models = Array.isArray(result.models)
        ? (result.models as Json[])
        : [];
      const total =
        typeof result.total === "number" ? result.total : models.length;
      const lines = [
        `Magpie models (${line(result.computer_id)}, showing ${models.length}/${total}):`,
      ];
      for (const m of models) {
        const meta = [
          m.owned_by ? line(m.owned_by) : "",
          m.local_backend ? line(m.local_backend) : "",
        ].filter(Boolean);
        lines.push(
          `  ${line(m.id)}${meta.length ? ` (${meta.join(", ")})` : ""}`,
        );
      }
      return lines.join("\n");
    },
  },
  {
    command: ["models", "magpie", "takeover"],
    toolName: "models_magpie_takeover",
    description:
      "Request Sponsor confirmation (exit 6) for Magpie local gateway runtime takeover.",
    readOnly: false,
    tier: "C",
    approval: "confirm",
    schema: true,
    discoveryTags: ["models", "magpie", "takeover", "gateway", "proxy"],
    usage: [
      "[--runtimes claude,codex] [--port <1024-65535>] [--fallback-policy fail_fast|local_omlx|direct] [--default-model-id <id>] [--set-pi-default] [--reason <text>]",
    ],
    arguments: [],
    options: {
      "--runtimes": {
        description: "Comma-separated runtimes to take over.",
      },
      "--port": { description: "Gateway port (1024-65535)." },
      "--fallback-policy": {
        description: "Fallback policy: fail_fast, local_omlx, or direct.",
      },
      "--default-model-id": {
        description: "Default model ID served by Magpie gateway.",
      },
      "--set-pi-default": {
        description: "Also point built-in Pi runtime to Magpie.",
        boolean: true,
      },
      "--reason": {
        description: "Optional rationale shown on the confirmation card.",
      },
    },
    examples: [
      "teamhub models magpie takeover --runtimes claude,codex --fallback-policy local_omlx --json",
    ],
    notes: [
      "Always requires Sponsor approval via cli_action_confirmation (exit code 6).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        runtimes: { type: "array", items: { enum: [...RUNTIMES] } },
        port: { type: "integer", minimum: 1024, maximum: 65535 },
        fallback_policy: { enum: [...FALLBACK_POLICIES] },
        default_model_id: { type: "string", minLength: 1, maxLength: 256 },
        set_pi_default: { type: "boolean" },
        reason: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: pendingConfirmationOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const input: Json = {};
      const rawRuntimes = option(args, "--runtimes");
      if (rawRuntimes !== undefined) {
        const list = rawRuntimes
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
        for (const rt of list) {
          if (!RUNTIMES.has(rt as AgentRuntime)) {
            throw invalidFlag(
              "--runtimes",
              "invalid_value",
              `unsupported runtime "${rt}".`,
            );
          }
        }
        if (list.length) input.runtimes = list;
      }
      const rawPort = option(args, "--port");
      if (rawPort !== undefined) {
        input.port = parseBoundedInt(rawPort, "--port", 1024, 65535);
      }
      const rawPolicy = option(args, "--fallback-policy")?.trim();
      if (rawPolicy !== undefined) {
        if (!FALLBACK_POLICIES.has(rawPolicy as NonNullable<FallbackPolicy>)) {
          throw invalidFlag(
            "--fallback-policy",
            "invalid_value",
            "must be fail_fast, local_omlx, or direct.",
          );
        }
        input.fallback_policy = rawPolicy;
      }
      const rawModel = option(args, "--default-model-id")?.trim();
      if (rawModel !== undefined) {
        if (!rawModel || rawModel.length > 256) {
          throw invalidFlag(
            "--default-model-id",
            "invalid_value",
            "must be 1 to 256 characters.",
          );
        }
        input.default_model_id = rawModel;
      }
      if (hasFlag(args, "--set-pi-default")) input.set_pi_default = true;
      const reason = parseOptionalReason(args);
      if (reason !== undefined) input.reason = reason;
      return { input };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.POST("/api/agent/v1/models/magpie/takeover", {
        body: {
          ...(Array.isArray(input.runtimes)
            ? { runtimes: input.runtimes as AgentRuntime[] }
            : {}),
          ...(typeof input.port === "number" ? { port: input.port } : {}),
          ...(typeof input.fallback_policy === "string"
            ? {
                fallback_policy:
                  input.fallback_policy as NonNullable<FallbackPolicy>,
              }
            : {}),
          ...(typeof input.default_model_id === "string"
            ? { default_model_id: input.default_model_id }
            : {}),
          ...(input.set_pi_default === true ? { set_pi_default: true } : {}),
          ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
          ...(operationId ? { operation_id: operationId } : {}),
        },
      });
      return await teamHubData(response);
    },
  },
  {
    command: ["models", "magpie", "restore"],
    toolName: "models_magpie_restore",
    description:
      "Request Sponsor confirmation (exit 6) to restore runtime configs after Magpie gateway takeover.",
    readOnly: false,
    tier: "C",
    approval: "confirm",
    schema: true,
    discoveryTags: ["models", "magpie", "restore", "gateway", "revert"],
    usage: ["[--reason <text>]"],
    arguments: [],
    options: {
      "--reason": {
        description: "Optional rationale shown on the confirmation card.",
      },
    },
    examples: ["teamhub models magpie restore --json"],
    notes: [
      "Always requires Sponsor approval via cli_action_confirmation (exit code 6).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        reason: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: pendingConfirmationOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const reason = parseOptionalReason(args);
      return {
        input: {
          ...(reason !== undefined ? { reason } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.POST("/api/agent/v1/models/magpie/restore", {
        body: {
          ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
          ...(operationId ? { operation_id: operationId } : {}),
        },
      });
      return await teamHubData(response);
    },
  },
];
