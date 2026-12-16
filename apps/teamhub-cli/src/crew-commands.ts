import type { components as CrewApiComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import type { CommandDefinition } from "./command-definition.js";
import {
  assertPositionals,
  option,
  requiredOption,
  values,
} from "./command-input.js";
import { displayText } from "./display-text.js";
import { teamHubData } from "./http-client.js";
import { invalidFlag } from "./input-issues.js";

type Json = Record<string, unknown>;
type CrewDiagnoseBody =
  CrewApiComponents["schemas"]["AgentCrewDiagnoseRequest"];
type CrewDryRunBody = CrewApiComponents["schemas"]["CrewDryRunRequest"];
type CrewResolveBody = CrewApiComponents["schemas"]["CrewResolveRouteRequest"];
type CrewTemplateLens = CrewApiComponents["schemas"]["CrewTemplateLens"];
type CrewLifeWheelArea = CrewApiComponents["schemas"]["CrewLifeWheelArea"];

const TEMPLATE_LENSES = new Set<CrewTemplateLens>([
  "auto",
  "by_purpose",
  "expert_panel",
  "life_assistant",
  "life_wheel",
]);

const LIFE_WHEEL_AREAS: readonly CrewLifeWheelArea[] = [
  "health",
  "career",
  "finances",
  "growth",
  "family",
  "intimacy",
  "friends",
  "leisure",
];
const LIFE_WHEEL_AREA_SET = new Set<string>(LIFE_WHEEL_AREAS);

function parseFocusAreasFlag(
  rawValues: readonly string[],
): CrewLifeWheelArea[] {
  const deduped: CrewLifeWheelArea[] = [];
  for (const raw of rawValues) {
    const trimmed = raw.trim();
    if (!LIFE_WHEEL_AREA_SET.has(trimmed)) {
      throw invalidFlag(
        "--focus-area",
        "invalid_value",
        `expected one of ${LIFE_WHEEL_AREAS.join(", ")}.`,
      );
    }
    const area = trimmed as CrewLifeWheelArea;
    if (!deduped.includes(area)) {
      deduped.push(area);
    }
  }
  return deduped;
}

const line = (value: unknown): string =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

function parseIntegerFlag(
  raw: string,
  flag: string,
  min: number,
  max: number,
): number {
  if (!/^-?\d+$/u.test(raw.trim())) {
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

function renderCrewOverview(result: Json): string {
  const version = line(result.crew_state_version ?? 0);
  const avail = (result.availability as Json | undefined) ?? {};
  const groups = Array.isArray(result.groups) ? result.groups : [];
  const scenarios = Array.isArray(result.scenarios) ? result.scenarios : [];
  const helpers = Array.isArray(result.helpers) ? result.helpers : [];
  const rows = [
    `Crew state: v${version}  availability=${line(avail.status || "unknown")}`,
    `Helpers: ${helpers.length}  Groups: ${groups.length}  Scenarios: ${scenarios.length}`,
  ];
  if (
    result.active_suggestion &&
    typeof result.active_suggestion === "object"
  ) {
    const sug = result.active_suggestion as Json;
    rows.push(
      `Active suggestion: ${line(sug.id)} [${line(sug.status)} / ${line(sug.verdict)}] ${line(sug.headline)}`,
    );
  }
  return rows.join("\n");
}

function renderCrewDiagnosis(result: Json): string {
  const sug = (result.suggestion as Json | undefined) ?? {};
  const ops = Array.isArray(sug.operations) ? sug.operations : [];
  const rows = [
    `Suggestion: ${line(sug.id)} [${line(sug.verdict)} / ${line(sug.recommended_template)}]`,
    `Headline: ${line(sug.headline)}`,
    `Summary: ${line(sug.summary)}`,
    `Proposed operations: ${ops.length} (requires explicit human confirmation in Linger)`,
  ];
  if (sug.clarifying_question) {
    rows.push(`Clarifying question: ${line(sug.clarifying_question)}`);
  }
  return rows.join("\n");
}

function renderCrewDryRun(result: Json): string {
  const beforeRoute = (result.before_route as Json | undefined) ?? {};
  const afterRoute = (result.after_route as Json | undefined) ?? {};
  const rows = [
    `Dry run (dispatched=false): ${line(result.sample_request)}`,
    `Before [${line(beforeRoute.mode)}]: ${line(beforeRoute.summary)}`,
    `After  [${line(afterRoute.mode)}]: ${line(afterRoute.summary)}`,
  ];
  return rows.join("\n");
}

function renderCrewResolve(result: Json): string {
  const mode = line(result.route_mode || "single_helper_direct");
  const entry = result.entry_agent_actor_id
    ? ` entry=${line(result.entry_agent_actor_id)}`
    : "";
  const scenario = result.scenario_name
    ? ` scenario=${line(result.scenario_name)}`
    : "";
  return `Crew route: ${mode}${scenario}${entry} (v${line(result.crew_state_version ?? 0)})`;
}

const crewStatus: CommandDefinition = {
  command: ["crew", "status"],
  toolName: "get_crew_overview",
  operationId: false,
  readOnly: true,
  description:
    "Inspect the owner's current crew groups, active scenarios, available helpers, active suggestion, and diagnosis availability (AnotherMe only).",
  usage: ["teamhub crew status"],
  options: {},
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      crew_state_version: { type: "integer" },
      availability: { type: "object" },
      helpers: { type: "array" },
      groups: { type: "array" },
      scenarios: { type: "array" },
    },
    required: [
      "crew_state_version",
      "availability",
      "helpers",
      "groups",
      "scenarios",
    ],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    return { input: {} };
  },
  execute: async (_input, context) =>
    await teamHubData(context.client.api.GET("/api/agent/v1/crew/overview")),
  render: renderCrewOverview,
};

const crewDiagnose: CommandDefinition = {
  command: ["crew", "diagnose"],
  toolName: "diagnose_crew",
  operationId: false,
  readOnly: false,
  description:
    "Run evidence-based crew diagnosis for the owner and create a previewable proposal (AnotherMe only; never applies changes without human confirmation).",
  usage: [
    "teamhub crew diagnose [--template <auto|by_purpose|expert_panel|life_assistant|life_wheel>] [--focus-area <area> ...] [--focus <text>] [--window-days <7-90>]",
  ],
  options: {
    "--template": {
      description:
        "Template lens: auto, by_purpose, expert_panel, life_assistant, or life_wheel.",
    },
    "--focus-area": {
      description:
        "Optional life_wheel focus area (repeatable): health, career, finances, growth, family, intimacy, friends, leisure.",
      repeatable: true,
    },
    "--focus": {
      description:
        "Optional brief user goal or scenario focus (at most 400 characters).",
    },
    "--window-days": {
      description: "Structured usage evidence window in days (7-90).",
    },
  },
  inputSchema: {
    type: "object",
    properties: {
      template_lens: {
        type: "string",
        enum: [
          "auto",
          "by_purpose",
          "expert_panel",
          "life_assistant",
          "life_wheel",
        ],
      },
      focus_areas: {
        type: "array",
        maxItems: 8,
        items: { type: "string", enum: [...LIFE_WHEEL_AREAS] },
      },
      focus_prompt: { type: "string", minLength: 1, maxLength: 400 },
      window_days: { type: "integer", minimum: 7, maximum: 90 },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      crew_state_version: { type: "integer" },
      suggestion: { type: "object" },
      model_used: { type: "string" },
    },
    required: ["crew_state_version", "suggestion"],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const body: CrewDiagnoseBody = {};
    const template = option(args, "--template");
    if (template !== undefined) {
      if (!TEMPLATE_LENSES.has(template as CrewTemplateLens)) {
        throw invalidFlag(
          "--template",
          "invalid_value",
          'expected "auto", "by_purpose", "expert_panel", "life_assistant", or "life_wheel".',
        );
      }
      body.template_lens = template as CrewTemplateLens;
    }
    const focusAreas = values(args, "--focus-area");
    if (focusAreas.length > 0) {
      body.focus_areas = parseFocusAreasFlag(focusAreas);
    }
    const focus = option(args, "--focus");
    if (focus !== undefined) {
      const trimmed = focus.trim();
      if (!trimmed || [...trimmed].length > 400) {
        throw invalidFlag(
          "--focus",
          "out_of_range",
          "must be between 1 and 400 characters.",
        );
      }
      body.focus_prompt = trimmed;
    }
    const windowDays = option(args, "--window-days");
    if (windowDays !== undefined) {
      body.window_days = parseIntegerFlag(windowDays, "--window-days", 7, 90);
    }
    return { input: body };
  },
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.POST("/api/agent/v1/crew/diagnose", {
        body: input,
      }),
    ),
  render: renderCrewDiagnosis,
};

const crewDryRun: CommandDefinition = {
  command: ["crew", "dry-run"],
  toolName: "dry_run_crew",
  operationId: false,
  readOnly: true,
  description:
    "Rehearse a proposed crew suggestion or selected subset of operations against a sample request with zero side effects (AnotherMe only).",
  usage: [
    'teamhub crew dry-run --sample-request "<text>" [--suggestion-id <id>] [--scenario-key <key>] [--focus-area <area> ...] [--op <op-id> ...] [--override-json <json>]',
  ],
  options: {
    "--sample-request": {
      description:
        "Representative sample request to trace through the before and after crew routes (1-500 characters).",
    },
    "--suggestion-id": {
      description:
        "Optional crew suggestion ID returned by crew diagnose or crew status.",
    },
    "--scenario-key": {
      description: "Optional scenario key to focus the rehearsal on.",
    },
    "--focus-area": {
      description:
        "Optional life_wheel focus area filter for the rehearsal (repeatable).",
      repeatable: true,
    },
    "--op": {
      description:
        "Proposed operation ID to include in the rehearsal (repeatable).",
      repeatable: true,
    },
    "--override-json": {
      description:
        "Optional JSON array of CrewOperationOverride objects for swapping helpers or handoff mode.",
    },
  },
  inputSchema: {
    type: "object",
    properties: {
      sample_request: { type: "string", minLength: 1, maxLength: 500 },
      suggestion_id: { type: "string", minLength: 1, maxLength: 64 },
      scenario_key: { type: "string", minLength: 1, maxLength: 80 },
      focus_areas: {
        type: "array",
        maxItems: 8,
        items: { type: "string", enum: [...LIFE_WHEEL_AREAS] },
      },
      selected_operation_ids: {
        type: "array",
        items: { type: "string", minLength: 1, maxLength: 64 },
      },
      operation_overrides: { type: "array" },
    },
    required: ["sample_request"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      dispatched: { type: "boolean", const: false },
      sample_request: { type: "string" },
      before_route: { type: "object" },
      after_route: { type: "object" },
      single_helper_direct_preserved: { type: "boolean" },
      unchanged_guarantees: { type: "array" },
    },
    required: [
      "dispatched",
      "sample_request",
      "before_route",
      "after_route",
      "single_helper_direct_preserved",
      "unchanged_guarantees",
    ],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const sampleRequest = requiredOption(args, "--sample-request").trim();
    if (!sampleRequest || [...sampleRequest].length > 500) {
      throw invalidFlag(
        "--sample-request",
        "out_of_range",
        "must be between 1 and 500 characters.",
      );
    }
    const body: CrewDryRunBody = { sample_request: sampleRequest };
    const suggestionId = option(args, "--suggestion-id");
    if (suggestionId !== undefined) body.suggestion_id = suggestionId;
    const scenarioKey = option(args, "--scenario-key");
    if (scenarioKey !== undefined) body.scenario_key = scenarioKey;
    const focusAreas = values(args, "--focus-area");
    if (focusAreas.length > 0) {
      body.focus_areas = parseFocusAreasFlag(focusAreas);
    }
    const ops = values(args, "--op");
    if (ops.length > 0) {
      body.selected_operation_ids = [...ops];
    }
    const rawOverrides = option(args, "--override-json");
    if (rawOverrides !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawOverrides);
      } catch {
        throw invalidFlag(
          "--override-json",
          "invalid_type",
          "must be valid JSON.",
        );
      }
      if (!Array.isArray(parsed)) {
        throw invalidFlag(
          "--override-json",
          "invalid_type",
          "must be a JSON array.",
        );
      }
      body.operation_overrides =
        parsed as CrewDryRunBody["operation_overrides"];
    }
    return { input: body };
  },
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.POST("/api/agent/v1/crew/dry-run", {
        body: input as CrewDryRunBody,
      }),
    ),
  render: renderCrewDryRun,
};

const crewResolve: CommandDefinition = {
  command: ["crew", "resolve"],
  toolName: "resolve_crew_route",
  operationId: false,
  readOnly: true,
  description:
    "Resolve the live active crew scenario entry helper and role plan for a new task, or confirm single-helper direct Q&A (AnotherMe only).",
  usage: [
    "teamhub crew resolve [--scenario-id <id>] [--scenario-key <key>] [--target-actor-id <id>] [--direct-qa]",
  ],
  options: {
    "--scenario-id": { description: "Active crew scenario ID." },
    "--scenario-key": { description: "Active crew scenario key." },
    "--target-actor-id": {
      description:
        "Optional helper actor ID when resolving a direct Q&A check.",
    },
    "--direct-qa": {
      description: "Confirm direct single-helper Q&A bypass.",
      boolean: true,
    },
  },
  inputSchema: {
    type: "object",
    properties: {
      scenario_id: { type: "string", minLength: 1, maxLength: 64 },
      scenario_key: { type: "string", minLength: 1, maxLength: 64 },
      target_actor_id: { type: "string", minLength: 1, maxLength: 64 },
      direct_qa: { type: "boolean" },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      route_mode: {
        type: "string",
        enum: ["crew_scenario", "single_helper_direct"],
      },
      crew_state_version: { type: "integer" },
      single_helper_direct_preserved: { type: "boolean" },
      role_plan: { type: "array" },
    },
    required: [
      "route_mode",
      "crew_state_version",
      "single_helper_direct_preserved",
      "role_plan",
    ],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const body: CrewResolveBody = {};
    const scenarioId = option(args, "--scenario-id");
    if (scenarioId !== undefined) body.scenario_id = scenarioId;
    const scenarioKey = option(args, "--scenario-key");
    if (scenarioKey !== undefined) body.scenario_key = scenarioKey;
    const targetActorId = option(args, "--target-actor-id");
    if (targetActorId !== undefined) body.target_actor_id = targetActorId;
    if (option(args, "--direct-qa") !== undefined) body.direct_qa = true;
    return { input: body };
  },
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.POST("/api/agent/v1/crew/resolve", {
        body: input,
      }),
    ),
  render: renderCrewResolve,
};

export const crewCommandDefinitions: readonly CommandDefinition[] = [
  crewStatus,
  crewDiagnose,
  crewDryRun,
  crewResolve,
];
