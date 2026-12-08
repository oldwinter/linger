import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals } from "./command-input.js";
import { displayText } from "./display-text.js";
import { teamHubData } from "./http-client.js";

const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

const systemStatusOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "computer_id",
    "online",
    "supported",
    "memory_pressure",
    "memory_used_gb",
    "memory_total_gb",
    "disk_free_gb",
    "thermal_state",
    "bottleneck",
    "active_models_count",
  ],
  properties: {
    computer_id: { type: "string" },
    online: { type: "boolean" },
    supported: { type: "boolean" },
    memory_pressure: {
      enum: ["normal", "warning", "critical", "unknown"],
    },
    memory_used_gb: { type: "number", minimum: 0 },
    memory_total_gb: { type: "number", minimum: 0 },
    disk_free_gb: { type: "number", minimum: 0 },
    thermal_state: {
      enum: ["nominal", "fair", "serious", "critical", "unknown"],
    },
    bottleneck: {
      enum: [
        "idle",
        "healthy",
        "memory_bw_bound",
        "kv_cache_bound",
        "vram_pressure",
        "thermal_throttled",
        "prefill_compute_bound",
        "unknown",
      ],
    },
    active_models_count: { type: "integer", minimum: 0 },
  },
} as const;

export const systemCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["system", "status"],
    toolName: "system_status",
    description:
      "Read a single-shot 10-field hardware and local inference telemetry snapshot.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "system",
      "telemetry",
      "hardware",
      "memory",
      "ram",
      "vram",
      "disk",
      "thermal",
      "bottleneck",
    ],
    discoveryAliases: ["hardware status", "system telemetry", "memory status"],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub system status --json"],
    notes: [
      "Returns a compact 10-field snapshot (<250 tokens) without opening an SSE stream.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: systemStatusOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client }) {
      return await teamHubData(client.api.GET("/api/agent/v1/system/status"));
    },
    render(result) {
      const state = result.online === true ? "online" : "offline";
      return [
        `System (${line(result.computer_id)}): ${state}  supported=${line(result.supported)}`,
        `Memory: ${line(result.memory_used_gb)}/${line(result.memory_total_gb)} GB (${line(result.memory_pressure)})  Disk free: ${line(result.disk_free_gb)} GB`,
        `Thermal: ${line(result.thermal_state)}  Bottleneck: ${line(result.bottleneck)}  Active models: ${line(result.active_models_count)}`,
      ].join("\n");
    },
  },
];
