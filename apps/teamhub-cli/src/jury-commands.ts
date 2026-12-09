import { isRecord } from "@linger/service-kit";
import type { CommandDefinition } from "./command-definition.js";
import {
  assertPositionals,
  oneOf,
  option,
  parseJsonValue,
} from "./command-input.js";
import { displayText } from "./display-text.js";
import { operationHeaders, teamHubData } from "./http-client.js";
import {
  conflictingFlags,
  inputIssue,
  invalidFlag,
  invalidInput,
  missingFlag,
} from "./input-issues.js";

const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

const VALID_PRESET_IDS = new Set([
  "sharp_pm",
  "paranoid_security",
  "pragmatic_architect",
  "cost_controller",
  "magi_melchior",
  "magi_balthasar",
  "magi_casper",
]);

const MAGI_PRESET_IDS = new Set([
  "magi_melchior",
  "magi_balthasar",
  "magi_casper",
]);

const MAGI_PRESET_ALIASES = new Set(["magi", "magi_reading_club"]);

function assertMagiLocalOnlyInput(input: Record<string, unknown>): void {
  const isPack = input.preset_pack === "magi_reading_club";
  const personas = Array.isArray(input.personas) ? input.personas : [];
  if (isPack && personas.length > 0) {
    throw invalidInput(
      "MAGI Reading Club preset_pack cannot be combined with custom personas.",
      [
        inputIssue(
          "personas",
          "conflict",
          "omit personas when using preset_pack magi_reading_club.",
        ),
      ],
    );
  }
  const hasMagiPersona = personas.some(
    (entry) =>
      isRecord(entry) &&
      ((typeof entry.preset_id === "string" &&
        MAGI_PRESET_IDS.has(entry.preset_id)) ||
        (typeof entry.id === "string" && MAGI_PRESET_IDS.has(entry.id))),
  );
  if (!isPack && !hasMagiPersona) return;

  if (input.moderator_provider === "cloud") {
    throw invalidInput(
      "MAGI Reading Club is strictly local-only and cannot use cloud moderator_provider.",
      [
        inputIssue(
          "moderator_provider",
          "invalid_value",
          'must be "local" in MAGI mode.',
        ),
      ],
    );
  }
  for (const [idx, entry] of personas.entries()) {
    if (!isRecord(entry)) continue;
    if (entry.provider === "cloud") {
      throw invalidInput(
        "MAGI Reading Club is strictly local-only and cannot use cloud personas.",
        [
          inputIssue(
            `personas[${String(idx)}].provider`,
            "invalid_value",
            'must be "local" in MAGI mode.',
          ),
        ],
      );
    }
    if (
      typeof entry.preset_id === "string" &&
      MAGI_PRESET_IDS.has(entry.preset_id) &&
      typeof entry.system_prompt === "string" &&
      entry.system_prompt.trim().length > 0
    ) {
      throw invalidInput(
        "MAGI Reading Club sage personas do not allow custom system_prompt overrides.",
        [
          inputIssue(
            `personas[${String(idx)}].system_prompt`,
            "invalid_value",
            "omit system_prompt for built-in MAGI sages.",
          ),
        ],
      );
    }
  }
}

const juryGuardOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "host_total_memory_bytes",
    "constrained_16gb",
    "constrained_24gb",
    "max_active_debates",
    "active_debates",
    "max_concurrency",
    "max_distinct_local_models",
    "active_local_model_bytes",
    "heavy_model_single_concurrency",
    "default_max_tokens_per_turn",
    "hard_max_tokens_per_turn",
    "default_max_total_tokens",
    "hard_max_total_tokens",
    "estimated_kv_budget_ceiling_mib",
  ],
  properties: {
    host_total_memory_bytes: { type: "integer", minimum: 0 },
    constrained_16gb: { type: "boolean" },
    constrained_24gb: { type: "boolean" },
    max_active_debates: { type: "integer", minimum: 1 },
    active_debates: { type: "integer", minimum: 0 },
    max_concurrency: { type: "integer", minimum: 1 },
    max_distinct_local_models: { type: ["integer", "null"], minimum: 1 },
    active_local_model_bytes: { type: "integer", minimum: 0 },
    heavy_model_single_concurrency: { type: "boolean" },
    default_max_tokens_per_turn: { type: "integer", minimum: 1 },
    hard_max_tokens_per_turn: { type: "integer", minimum: 1 },
    default_max_total_tokens: { type: "integer", minimum: 1 },
    hard_max_total_tokens: { type: "integer", minimum: 1 },
    estimated_kv_budget_ceiling_mib: { type: "number", minimum: 0 },
  },
} as const;

const verdictCardSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "schema_version",
    "debate_id",
    "topic",
    "jury_mode",
    "summary",
    "verdict_label",
    "tallies",
    "jurors",
    "consensus",
    "divergences",
    "recommended_next_steps",
    "rounds_completed",
    "total_tokens",
    "budget_exhausted",
    "parse_mode",
    "memory_guard",
    "details_collapsed_by_default",
    "created_at",
  ],
  properties: {
    schema_version: { type: "integer", enum: [1] },
    debate_id: { type: "string", minLength: 1, maxLength: 128 },
    topic: { type: "string", minLength: 1, maxLength: 500 },
    jury_mode: {
      type: "string",
      enum: [
        "single_local_multi_persona",
        "hybrid_local_plus_cloud",
        "multi_local",
      ],
    },
    summary: { type: "string", minLength: 1, maxLength: 2000 },
    verdict_label: { type: "string", enum: ["consensus", "split", "caution"] },
    tallies: {
      type: "object",
      additionalProperties: false,
      required: ["support", "caution", "oppose", "abstain"],
      properties: {
        support: { type: "integer", minimum: 0, maximum: 16 },
        caution: { type: "integer", minimum: 0, maximum: 16 },
        oppose: { type: "integer", minimum: 0, maximum: 16 },
        abstain: { type: "integer", minimum: 0, maximum: 16 },
      },
    },
    jurors: {
      type: "array",
      minItems: 1,
      maxItems: 8,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "persona_id",
          "name",
          "role_label",
          "model_id",
          "provider",
          "stance",
          "light",
          "headline",
          "latency_ms",
        ],
        properties: {
          persona_id: { type: "string", minLength: 1, maxLength: 128 },
          name: { type: "string", minLength: 1, maxLength: 120 },
          role_label: { type: "string", minLength: 1, maxLength: 120 },
          model_id: { type: "string", minLength: 1, maxLength: 200 },
          provider: { type: "string", enum: ["local", "cloud"] },
          stance: {
            type: "string",
            enum: ["support", "caution", "oppose", "abstain"],
          },
          light: { type: "string", enum: ["green", "amber", "red", "neutral"] },
          headline: { type: "string", minLength: 1, maxLength: 320 },
          latency_ms: { type: "integer", minimum: 0 },
        },
      },
    },
    consensus: {
      type: "array",
      maxItems: 12,
      items: { type: "string", minLength: 1, maxLength: 400 },
    },
    divergences: {
      type: "array",
      maxItems: 12,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["topic", "positions"],
        properties: {
          topic: { type: "string", minLength: 1, maxLength: 240 },
          positions: {
            type: "array",
            maxItems: 8,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["personaId", "stance"],
              properties: {
                personaId: { type: "string", minLength: 1, maxLength: 128 },
                stance: { type: "string", minLength: 1, maxLength: 320 },
              },
            },
          },
        },
      },
    },
    recommended_next_steps: {
      type: "array",
      maxItems: 12,
      items: { type: "string", minLength: 1, maxLength: 400 },
    },
    rounds_completed: { type: "integer", minimum: 1, maximum: 12 },
    total_tokens: { type: "integer", minimum: 0 },
    budget_exhausted: { type: "boolean" },
    parse_mode: { type: "string", enum: ["structured", "fallback"] },
    memory_guard: {
      type: "object",
      additionalProperties: false,
      required: [
        "constrained_24gb",
        "max_active_debates",
        "effective_concurrency",
        "active_local_model_id",
        "multi_local_blocked",
        "shared_prefix_cache_enabled",
        "estimated_kv_delta_mib",
      ],
      properties: {
        constrained_24gb: { type: "boolean" },
        max_active_debates: { type: "integer", minimum: 1 },
        effective_concurrency: { type: "integer", minimum: 1 },
        active_local_model_id: {
          type: ["string", "null"],
          maxLength: 200,
        },
        multi_local_blocked: { type: "boolean" },
        shared_prefix_cache_enabled: { type: "boolean" },
        estimated_kv_delta_mib: { type: "number", minimum: 0 },
      },
    },
    details_collapsed_by_default: { type: "boolean" },
    created_at: { type: "string", format: "date-time" },
    airlock_redacted_count: { type: "integer", minimum: 0 },
  },
} as const;

const juryRunOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "debate_id",
    "topic",
    "moderator_model_id",
    "requested_rounds",
    "completed_rounds",
    "total_tokens",
    "budget_exhausted",
    "verdict_card",
  ],
  properties: {
    debate_id: { type: "string" },
    topic: { type: "string" },
    moderator_model_id: { type: "string" },
    requested_rounds: { type: "integer", minimum: 1, maximum: 3 },
    completed_rounds: { type: "integer", minimum: 0, maximum: 3 },
    total_tokens: { type: "integer", minimum: 0 },
    budget_exhausted: { type: "boolean" },
    verdict_card: verdictCardSchema,
    rounds: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["round_number", "turns"],
        properties: {
          round_number: { type: "integer", minimum: 1 },
          turns: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: [
                "turn_id",
                "round",
                "persona_id",
                "persona_name",
                "role_label",
                "model_id",
                "content",
                "prompt_tokens",
                "completion_tokens",
                "latency_ms",
                "created_at",
              ],
              properties: {
                turn_id: { type: "string" },
                round: { type: "integer", minimum: 1 },
                persona_id: { type: "string" },
                persona_name: { type: "string" },
                role_label: { type: "string" },
                model_id: { type: "string" },
                content: { type: "string" },
                prompt_tokens: { type: "integer", minimum: 0 },
                completion_tokens: { type: "integer", minimum: 0 },
                latency_ms: { type: "integer", minimum: 0 },
                created_at: { type: "string", format: "date-time" },
              },
            },
          },
        },
      },
    },
  },
} as const;

const juryPostVerdictOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "accepted",
    "room_id",
    "inbox_id",
    "message_id",
    "format",
    "verdict_card",
    "duplicate_request",
  ],
  properties: {
    accepted: { type: "boolean" },
    room_id: { type: "string" },
    inbox_id: { type: "string" },
    message_id: { type: "string" },
    format: { type: "string", enum: ["html_card", "text_summary"] },
    verdict_card: verdictCardSchema,
    duplicate_request: { type: "boolean" },
  },
} as const;

function parseBoundedRounds(raw: string | undefined): number {
  if (raw === undefined) return 1;
  if (!/^[1-3]$/u.test(raw.trim())) {
    throw invalidFlag(
      "--rounds",
      "out_of_range",
      "must be an integer from 1 to 3.",
    );
  }
  return Number.parseInt(raw.trim(), 10);
}

export const juryCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["jury", "guard"],
    toolName: "jury_guard",
    description:
      "Read the live 24 GB unified-memory guard status before running a local jury or Overnight MAGI Reading deliberation.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "jury",
      "magi",
      "local-arena",
      "memory",
      "guard",
      "reading-club",
    ],
    discoveryAliases: ["local arena guard", "magi guard", "jury memory guard"],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub jury guard --json"],
    notes: [
      "Check before starting Overnight MAGI Reading to confirm max_active_debates and KV cache headroom.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: juryGuardOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client }) {
      return await teamHubData(
        client.api.GET("/api/agent/v1/local-arena/guard"),
      );
    },
    render(result) {
      const hostGiB =
        typeof result.host_total_memory_bytes === "number" &&
        result.host_total_memory_bytes > 0
          ? Math.round(result.host_total_memory_bytes / 1024 ** 3)
          : 0;
      return [
        `Jury Memory Guard: ${hostGiB} GiB host  constrained_24gb=${line(result.constrained_24gb)}`,
        `Active debates: ${line(result.active_debates)}/${line(result.max_active_debates)}  Max concurrency: ${line(result.max_concurrency)}  KV ceiling: ${line(result.estimated_kv_budget_ceiling_mib)} MiB`,
      ].join("\n");
    },
  },
  {
    command: ["jury", "run"],
    toolName: "jury_run",
    description:
      "Run a bounded, read-only local multi-persona jury or 3-Sage Overnight MAGI Reading deliberation.",
    readOnly: false,
    tier: "B",
    schema: true,
    operationId: false,
    discoveryTags: [
      "jury",
      "magi",
      "reading-club",
      "debate",
      "local-arena",
      "deliberation",
    ],
    discoveryAliases: [
      "run magi reading club",
      "run local jury",
      "cyber debate",
    ],
    usage: ["<topic> [flags]", "--topic <topic> [flags]"],
    arguments: [
      "<topic>  Topic, paper title, or decision question (1-500 characters).",
    ],
    options: {
      "--topic": {
        description: "Topic or decision question when not passed positionally.",
      },
      "--preset": {
        description:
          "Preset pack (magi or magi_reading_club) or comma-separated preset IDs (sharp_pm, paranoid_security, pragmatic_architect, cost_controller, magi_melchior, magi_balthasar, magi_casper).",
      },
      "--model": {
        description:
          "Local model ID shared across local personas (defaults to local-default).",
      },
      "--context": {
        description:
          "Inline reading excerpt and personal Obsidian/Wiki context (max 16,000 characters).",
      },
      "--context-file": {
        description:
          "UTF-8 file path (or - for stdin) containing reading excerpt and personal notes context.",
      },
      "--rounds": {
        description: "Bounded debate rounds (1 to 3; default 1).",
      },
      "--include-transcript": {
        description:
          "Include full multi-round turn transcripts (omitted by default to stay under 700 tokens).",
        boolean: true,
      },
    },
    examples: [
      'teamhub jury run "Adaptive KV Compression Paper" --preset magi --context-file ./reading-pack.txt --json',
      'teamhub jury run "Should we ship offline indexing first?" --preset sharp_pm,paranoid_security,pragmatic_architect --rounds 1 --json',
    ],
    notes: [
      "Defaults to a compact <700-token verdict_card; pass --include-transcript only when archiving full debate notes.",
      "Under the 24 GB unified-memory guard, all 3 MAGI Sages reuse one local model and share a byte-identical oMLX KV prefix.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["topic"],
      properties: {
        topic: { type: "string", minLength: 1, maxLength: 500 },
        context: { type: "string", maxLength: 16000 },
        preset_pack: { type: "string", enum: ["magi_reading_club"] },
        model_id: { type: "string", minLength: 1, maxLength: 200 },
        personas: {
          type: "array",
          minItems: 2,
          maxItems: 8,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["model_id"],
            properties: {
              preset_id: { type: "string", enum: [...VALID_PRESET_IDS] },
              model_id: { type: "string", minLength: 1, maxLength: 200 },
              provider: { type: "string", enum: ["local", "cloud"] },
            },
          },
        },
        rounds: { type: "integer", minimum: 1, maximum: 3 },
        include_transcript: { type: "boolean" },
      },
    },
    outputSchema: juryRunOutputSchema,
    async normalize(args, reader) {
      assertPositionals(args, 0, 1);
      const positionalTopic = args.positionals[0]?.trim();
      const flagTopic = option(args, "--topic")?.trim();
      if (positionalTopic && flagTopic) {
        throw conflictingFlags(["<topic>", "--topic"]);
      }
      const topic = positionalTopic || flagTopic || "";
      if (!topic) {
        throw missingFlag(["<topic>", "--topic"]);
      }
      if (Array.from(topic).length > 500) {
        throw invalidFlag(
          "--topic",
          "out_of_range",
          "must be at most 500 characters.",
        );
      }

      const contextFlag = oneOf(args, ["--context", "--context-file"], false);
      let contextText: string | undefined;
      if (contextFlag === "--context") {
        contextText = option(args, "--context");
      } else if (contextFlag === "--context-file") {
        contextText = await reader.text(
          option(args, "--context-file")!,
          "--context-file",
        );
      }
      if (contextText !== undefined && Array.from(contextText).length > 16000) {
        throw invalidFlag(
          contextFlag ?? "--context",
          "out_of_range",
          "context must be at most 16000 characters.",
        );
      }

      const modelId = option(args, "--model")?.trim() || "local-default";
      if (modelId.length > 200) {
        throw invalidFlag(
          "--model",
          "out_of_range",
          "must be at most 200 characters.",
        );
      }

      const rounds = parseBoundedRounds(option(args, "--rounds"));
      const includeTranscript =
        option(args, "--include-transcript") !== undefined;

      const rawPreset = (option(args, "--preset") ?? "magi").trim();
      const lowerPreset = rawPreset.toLowerCase();
      const input: Record<string, unknown> = {
        topic,
        model_id: modelId,
        rounds,
        ...(contextText && contextText.trim().length > 0
          ? { context: contextText }
          : {}),
        ...(includeTranscript ? { include_transcript: true } : {}),
      };

      if (MAGI_PRESET_ALIASES.has(lowerPreset)) {
        input.preset_pack = "magi_reading_club";
      } else {
        const ids = rawPreset
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
        if (ids.length < 2 || ids.length > 8) {
          throw invalidFlag(
            "--preset",
            "out_of_range",
            "provide magi, magi_reading_club, or 2 to 8 comma-separated preset IDs.",
          );
        }
        const seen = new Set<string>();
        for (const id of ids) {
          if (!VALID_PRESET_IDS.has(id)) {
            throw invalidFlag(
              "--preset",
              "invalid_value",
              `unknown preset "${id}". Allowed: magi, ${[...VALID_PRESET_IDS].join(", ")}.`,
            );
          }
          if (seen.has(id)) {
            throw invalidFlag(
              "--preset",
              "conflict",
              `duplicate preset "${id}".`,
            );
          }
          seen.add(id);
        }
        input.personas = ids.map((presetId) => ({
          preset_id: presetId,
          model_id: modelId,
          provider: "local",
        }));
      }

      assertMagiLocalOnlyInput(input);
      return { input };
    },
    async execute(input, { client }) {
      assertMagiLocalOnlyInput(input);
      return await teamHubData(
        client.api.POST("/api/agent/v1/local-arena/debates", {
          body: input as never,
        }),
      );
    },
    render(result) {
      const card = isRecord(result.verdict_card) ? result.verdict_card : {};
      const steps = Array.isArray(card.recommended_next_steps)
        ? card.recommended_next_steps
        : [];
      const lines = [
        `Jury Verdict (${line(card.verdict_label)}): ${line(card.topic)}`,
        `Summary: ${line(card.summary)}`,
        `Rounds: ${line(result.completed_rounds)}/${line(result.requested_rounds)}  Tokens: ${line(result.total_tokens)}  Debate ID: ${line(result.debate_id)}`,
      ];
      for (const [index, step] of steps.entries()) {
        lines.push(`  ${index + 1}. ${line(step)}`);
      }
      return lines.join("\n");
    },
  },
  {
    command: ["jury", "post-verdict"],
    toolName: "jury_post_verdict",
    description:
      "Post one validated jury or Overnight MAGI Reading verdict card into the authorized Room as a single collapsed card.",
    readOnly: false,
    tier: "B",
    schema: true,
    operationId: true,
    discoveryTags: [
      "jury",
      "magi",
      "verdict",
      "card",
      "reading-club",
      "morning-card",
    ],
    discoveryAliases: [
      "post jury verdict",
      "post magi card",
      "publish jury card",
    ],
    usage: [
      "--verdict <json> [flags]",
      "--verdict-file <path-or-stdin> [flags]",
    ],
    arguments: [],
    options: {
      "--verdict": {
        description:
          "JSON JuryVerdictCard (or full output object from teamhub jury run --json).",
        json: "verdict_card",
      },
      "--verdict-file": {
        description:
          "UTF-8 JSON file path (or - for stdin) holding JuryVerdictCard or teamhub jury run --json output.",
      },
      "--format": {
        description:
          "Room card rendering format: html_card (default) or text_summary.",
      },
    },
    examples: [
      'teamhub jury run "Adaptive KV Compression" --preset magi --json | teamhub jury post-verdict --verdict-file - --json',
      "teamhub jury post-verdict --verdict-file ./verdict.json --format html_card --operation-id magi-2026-12-09 --json",
    ],
    notes: [
      "Targets the active Room from the configured Agent Context; no cross-Room targeting flag is accepted.",
      "Verdict payloads containing potential credentials are blocked with HTTP 422 sensitive_verdict_blocked.",
      "Pass --operation-id for safe idempotent retries without posting duplicate cards.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["verdict_card"],
      properties: {
        format: { type: "string", enum: ["html_card", "text_summary"] },
        verdict_card: verdictCardSchema,
      },
    },
    outputSchema: juryPostVerdictOutputSchema,
    async normalize(args, reader) {
      assertPositionals(args, 0);
      const sourceFlag = oneOf(args, ["--verdict", "--verdict-file"], true)!;
      const rawValue =
        sourceFlag === "--verdict"
          ? parseJsonValue(option(args, "--verdict")!, "--verdict")
          : await reader.json(
              option(args, "--verdict-file")!,
              "--verdict-file",
            );

      if (!isRecord(rawValue)) {
        throw invalidInput("Verdict payload must be a JSON object.", [
          inputIssue(sourceFlag, "invalid_type", "expected a JSON object."),
        ]);
      }

      const verdictCard = isRecord(rawValue.verdict_card)
        ? rawValue.verdict_card
        : rawValue;

      const format = (option(args, "--format") ?? "html_card").trim();
      if (format !== "html_card" && format !== "text_summary") {
        throw invalidFlag(
          "--format",
          "invalid_value",
          "must be html_card or text_summary.",
        );
      }

      return {
        input: {
          verdict_card: verdictCard,
          format,
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/rooms/jury-verdicts", {
          body: input as never,
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      const card = isRecord(result.verdict_card) ? result.verdict_card : {};
      const replayTag = result.duplicate_request === true ? " (replayed)" : "";
      return [
        `Posted jury verdict card${replayTag}: message=${line(result.message_id)}  room=${line(result.room_id)}  format=${line(result.format)}`,
        `Verdict (${line(card.verdict_label)}): ${line(card.topic)}`,
      ].join("\n");
    },
  },
];
