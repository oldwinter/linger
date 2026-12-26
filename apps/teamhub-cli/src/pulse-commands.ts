import type { components as PulseApiComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals, option } from "./command-input.js";
import { displayText } from "./display-text.js";
import { teamHubData } from "./http-client.js";
import { invalidFlag } from "./input-issues.js";

type PulseJson = Record<string, unknown>;
type PersonalGoalsQueryRequest =
  PulseApiComponents["schemas"]["AgentPersonalGoalsQueryRequest"];
type PersonalGoalStatusFilter = NonNullable<
  PersonalGoalsQueryRequest["status"]
>;

const GOAL_STATUS_FILTERS: readonly PersonalGoalStatusFilter[] = [
  "all",
  "active",
  "paused",
  "achieved",
  "archived",
];
const GOAL_STATUS_FILTER_SET = new Set<string>(GOAL_STATUS_FILTERS);

const pulseText = (value: unknown): string =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

function parseGoalStatusFlag(raw: string): PersonalGoalStatusFilter {
  const normalized = raw.trim().toLowerCase();
  if (!GOAL_STATUS_FILTER_SET.has(normalized)) {
    throw invalidFlag(
      "--status",
      "invalid_value",
      `must be one of ${GOAL_STATUS_FILTERS.join(", ")}.`,
    );
  }
  return normalized as PersonalGoalStatusFilter;
}

const personalGoalCheckpointSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "title", "kind", "verified"],
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    kind: { type: "string" },
    verified: { type: "boolean" },
    ready_to_verify: { type: "boolean" },
    work_item_id: { type: "string" },
    evidence_note: { type: "string" },
  },
} as const;

const personalGoalBoundariesSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    write_policy: { type: "string" },
    budget_cap: { type: "string" },
    quiet_hours: { type: "string" },
    notes: { type: "string" },
  },
} as const;

const personalGoalsOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["goals"],
  properties: {
    goals: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "id",
          "title",
          "outcome",
          "status",
          "health",
          "cadence",
          "contract_locked",
          "contract_revision",
          "progress_percent",
          "checkpoints",
          "boundaries",
          "linked_work_item_ids",
        ],
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          outcome: { type: "string" },
          status: { type: "string" },
          health: { type: "string" },
          health_reason: { type: "string" },
          cadence: { type: "string" },
          target_date: { type: "string" },
          contract_locked: { type: "boolean" },
          contract_revision: { type: "integer" },
          progress_percent: { type: "integer" },
          checkpoints: {
            type: "array",
            items: personalGoalCheckpointSchema,
          },
          boundaries: personalGoalBoundariesSchema,
          linked_work_item_ids: {
            type: "array",
            items: { type: "string" },
          },
        },
      },
    },
  },
} as const;

function renderBoundariesSummary(raw: unknown): string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "";
  const bounds = raw as PulseJson;
  const parts: string[] = [];
  if (typeof bounds.write_policy === "string" && bounds.write_policy.trim()) {
    parts.push(`write=${pulseText(bounds.write_policy)}`);
  }
  if (typeof bounds.budget_cap === "string" && bounds.budget_cap.trim()) {
    parts.push(`budget=${pulseText(bounds.budget_cap)}`);
  }
  if (typeof bounds.quiet_hours === "string" && bounds.quiet_hours.trim()) {
    parts.push(`quiet=${pulseText(bounds.quiet_hours)}`);
  }
  if (typeof bounds.notes === "string" && bounds.notes.trim()) {
    parts.push(`notes=${pulseText(bounds.notes)}`);
  }
  return parts.join(", ");
}

function renderPersonalGoals(result: PulseJson): string {
  const goals = Array.isArray(result.goals)
    ? (result.goals as PulseJson[])
    : [];
  if (goals.length === 0) {
    return "No Personal Goals found.";
  }
  const lines = [`Personal Goals (${goals.length}):`];
  for (const goal of goals) {
    const lockTag =
      goal.contract_locked === true
        ? `locked v${pulseText(goal.contract_revision)}`
        : `unlocked v${pulseText(goal.contract_revision)}`;
    const targetDate =
      typeof goal.target_date === "string" && goal.target_date.trim()
        ? `  due=${pulseText(goal.target_date)}`
        : "";
    const checkpoints = Array.isArray(goal.checkpoints)
      ? (goal.checkpoints as PulseJson[])
      : [];
    const verifiedCount = checkpoints.filter(
      (cp) => cp.verified === true,
    ).length;
    lines.push(
      `- ${pulseText(goal.id)} [${pulseText(goal.status)}/${pulseText(goal.health)}] ${pulseText(goal.title)} (${pulseText(goal.progress_percent)}%, ${lockTag}, checkpoints=${verifiedCount}/${checkpoints.length}${targetDate})`,
    );
    if (typeof goal.outcome === "string" && goal.outcome.trim()) {
      lines.push(`  Outcome: ${pulseText(goal.outcome)}`);
    }
    const boundaries = renderBoundariesSummary(goal.boundaries);
    if (boundaries) {
      lines.push(`  Boundaries: ${boundaries}`);
    }
    const linked = Array.isArray(goal.linked_work_item_ids)
      ? (goal.linked_work_item_ids as unknown[])
          .map((item) => pulseText(item))
          .filter(Boolean)
      : [];
    if (linked.length > 0) {
      lines.push(`  Linked Work Items: ${linked.join(", ")}`);
    }
  }
  return lines.join("\n");
}

export const pulseCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["pulse", "goals"],
    toolName: "get_personal_goals",
    description:
      "Read your Sponsor's Personal Goals, host-locked acceptance checkpoints, and execution boundaries (read-only; AnotherMe only).",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "pulse",
      "personal-pulse",
      "goals",
      "goal",
      "objectives",
      "checkpoints",
      "acceptance",
      "boundaries",
      "contracts",
      "progress",
    ],
    discoveryAliases: [
      "personal goals",
      "list goals",
      "pulse goals",
      "personal pulse goals",
      "goal checkpoints",
      "goal contracts",
    ],
    usage: ["[--status <all|active|paused|achieved|archived>] [flags]"],
    arguments: [],
    options: {
      "--status": {
        description:
          "Filter goals by status: all, active (default), paused, achieved, or archived.",
      },
    },
    examples: [
      "teamhub pulse goals --json",
      "teamhub pulse goals --status all --json",
    ],
    notes: [
      "Read-only AnotherMe query backed by POST /api/agent/v1/personal-pulse/goals/query (queryAgentPersonalGoals).",
      "Creating, editing, locking, or deleting Personal Goals remains strictly human-only in the UI.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        status: {
          type: "string",
          enum: [...GOAL_STATUS_FILTERS],
        },
      },
    },
    outputSchema: personalGoalsOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const rawStatus = option(args, "--status");
      const status =
        rawStatus !== undefined ? parseGoalStatusFlag(rawStatus) : undefined;
      return {
        input: status !== undefined ? { status } : {},
      };
    },
    async execute(input, { client }) {
      const body: PersonalGoalsQueryRequest = {
        status:
          typeof input.status === "string"
            ? (input.status as PersonalGoalStatusFilter)
            : "active",
      };
      return await teamHubData(
        client.api.POST("/api/agent/v1/personal-pulse/goals/query", {
          body,
        }),
      );
    },
    render: renderPersonalGoals,
  },
];
