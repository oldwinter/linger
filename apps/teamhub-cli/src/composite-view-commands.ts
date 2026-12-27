import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals, option, requiredOption } from "./command-input.js";
import { displayText } from "./display-text.js";
import { parseCliDurationMs } from "./duration.js";
import { teamHubData } from "./http-client.js";
import { echo, invalidFlag } from "./input-issues.js";

type Json = Record<string, unknown>;

const BRIEF_MIN_WINDOW_HOURS = 1;
const BRIEF_MAX_WINDOW_HOURS = 168;
const BRIEF_MIN_LIMIT = 1;
const BRIEF_MAX_LIMIT = 25;

const CATCHUP_MIN_SINCE_MS = 60_000;
const CATCHUP_MAX_SINCE_MS = 168 * 3_600_000;
const CATCHUP_MIN_LIMIT = 1;
const CATCHUP_MAX_LIMIT = 100;

const ROOM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

const line = (value: unknown): string =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

function parseBoundedIntegerFlag(
  raw: string,
  flag: string,
  min: number,
  max: number,
): number {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) {
    throw invalidFlag(
      flag,
      "invalid_value",
      `must be an integer between ${min} and ${max}; got ${echo(raw)}.`,
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw invalidFlag(
      flag,
      "out_of_range",
      `must be between ${min} and ${max}; got ${echo(raw)}.`,
    );
  }
  return parsed;
}

const briefConfirmationItemSchema = {
  type: "object",
  additionalProperties: false,
  required: ["request_id", "action", "room_id", "status"],
  properties: {
    request_id: { type: "string", minLength: 1, maxLength: 128 },
    action: { type: "string", minLength: 1, maxLength: 128 },
    room_id: { type: "string", minLength: 1, maxLength: 128 },
    status: {
      enum: ["pending", "approved", "rejected", "expired", "cancelled"],
    },
    summary: { type: "string", maxLength: 512 },
    expires_at: { type: "string", format: "date-time" },
  },
} as const;

const briefWorkItemSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "title", "status", "updated_at"],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 128 },
    room_id: { type: "string", minLength: 1, maxLength: 128 },
    title: { type: "string", maxLength: 240 },
    status: { type: "string", minLength: 1, maxLength: 64 },
    updated_at: { type: "string", format: "date-time" },
  },
} as const;

const briefFailedRunSchema = {
  type: "object",
  additionalProperties: false,
  required: ["run_id", "status", "updated_at"],
  properties: {
    run_id: { type: "string", minLength: 1, maxLength: 128 },
    room_id: { type: "string", minLength: 1, maxLength: 128 },
    status: { type: "string", minLength: 1, maxLength: 64 },
    error_summary: { type: "string", maxLength: 240 },
    updated_at: { type: "string", format: "date-time" },
  },
} as const;

const briefGoalSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "title", "status", "health", "progress_percent"],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 128 },
    title: { type: "string", maxLength: 240 },
    status: { type: "string", minLength: 1, maxLength: 64 },
    health: { type: "string", minLength: 1, maxLength: 64 },
    progress_percent: { type: "integer", minimum: 0, maximum: 100 },
    target_date: { type: "string", maxLength: 64 },
  },
} as const;

const briefTodayOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "generated_at",
    "window_hours",
    "pending_confirmations",
    "active_work_items",
    "recent_failed_runs",
    "active_goals",
    "summary_counts",
  ],
  properties: {
    generated_at: { type: "string", format: "date-time" },
    window_hours: {
      type: "integer",
      minimum: BRIEF_MIN_WINDOW_HOURS,
      maximum: BRIEF_MAX_WINDOW_HOURS,
    },
    pending_confirmations: {
      type: "array",
      maxItems: BRIEF_MAX_LIMIT,
      items: briefConfirmationItemSchema,
    },
    active_work_items: {
      type: "array",
      maxItems: BRIEF_MAX_LIMIT,
      items: briefWorkItemSchema,
    },
    recent_failed_runs: {
      type: "array",
      maxItems: BRIEF_MAX_LIMIT,
      items: briefFailedRunSchema,
    },
    active_goals: {
      type: "array",
      maxItems: BRIEF_MAX_LIMIT,
      items: briefGoalSchema,
    },
    summary_counts: {
      type: "object",
      additionalProperties: false,
      required: [
        "pending_confirmations",
        "active_work_items",
        "recent_failed_runs",
        "active_goals",
        "truncated",
      ],
      properties: {
        pending_confirmations: { type: "integer", minimum: 0 },
        active_work_items: { type: "integer", minimum: 0 },
        recent_failed_runs: { type: "integer", minimum: 0 },
        active_goals: { type: "integer", minimum: 0 },
        truncated: { type: "boolean" },
      },
    },
  },
} as const;

const roomCatchupOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "room",
    "window",
    "highlights",
    "open_work_items",
    "pending_confirmations",
    "recent_runs",
  ],
  properties: {
    room: {
      type: "object",
      additionalProperties: false,
      required: ["id", "name", "kind"],
      properties: {
        id: { type: "string", minLength: 1, maxLength: 128 },
        name: { type: "string", maxLength: 200 },
        kind: { enum: ["room", "direct", "thread"] },
      },
    },
    window: {
      type: "object",
      additionalProperties: false,
      required: ["since", "until", "message_count", "truncated"],
      properties: {
        since: { type: "string", format: "date-time" },
        until: { type: "string", format: "date-time" },
        message_count: { type: "integer", minimum: 0 },
        truncated: { type: "boolean" },
      },
    },
    highlights: {
      type: "array",
      maxItems: CATCHUP_MAX_LIMIT,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "message_id",
          "author_actor_id",
          "author_display_name",
          "author_kind",
          "message_kind",
          "excerpt",
          "created_at",
        ],
        properties: {
          message_id: { type: "string", minLength: 1, maxLength: 128 },
          author_actor_id: { type: "string", minLength: 1, maxLength: 128 },
          author_display_name: { type: "string", maxLength: 120 },
          author_kind: { type: "string", minLength: 1, maxLength: 32 },
          message_kind: { type: "string", minLength: 1, maxLength: 64 },
          excerpt: { type: "string", maxLength: 400 },
          created_at: { type: "string", format: "date-time" },
        },
      },
    },
    open_work_items: {
      type: "array",
      maxItems: 25,
      items: briefWorkItemSchema,
    },
    pending_confirmations: {
      type: "array",
      maxItems: 25,
      items: briefConfirmationItemSchema,
    },
    recent_runs: {
      type: "array",
      maxItems: 25,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["run_id", "status", "updated_at"],
        properties: {
          run_id: { type: "string", minLength: 1, maxLength: 128 },
          agent_actor_id: { type: "string", minLength: 1, maxLength: 128 },
          status: { type: "string", minLength: 1, maxLength: 64 },
          summary: { type: "string", maxLength: 240 },
          updated_at: { type: "string", format: "date-time" },
        },
      },
    },
  },
} as const;

function renderBriefToday(result: Json): string {
  const counts = (result.summary_counts ?? {}) as Json;
  const confirmations = Array.isArray(result.pending_confirmations)
    ? (result.pending_confirmations as Json[])
    : [];
  const workItems = Array.isArray(result.active_work_items)
    ? (result.active_work_items as Json[])
    : [];
  const failedRuns = Array.isArray(result.recent_failed_runs)
    ? (result.recent_failed_runs as Json[])
    : [];
  const goals = Array.isArray(result.active_goals)
    ? (result.active_goals as Json[])
    : [];

  const truncatedSuffix = counts.truncated === true ? " (truncated)" : "";
  const lines = [
    `Daily Brief (window=${line(result.window_hours)}h, generated=${line(result.generated_at)})${truncatedSuffix}`,
    `Counts: confirmations=${line(counts.pending_confirmations ?? confirmations.length)}, work_items=${line(counts.active_work_items ?? workItems.length)}, failed_runs=${line(counts.recent_failed_runs ?? failedRuns.length)}, goals=${line(counts.active_goals ?? goals.length)}`,
  ];

  if (confirmations.length > 0) {
    lines.push("Pending Confirmations:");
    for (const item of confirmations) {
      const summary =
        typeof item.summary === "string" && item.summary.trim()
          ? ` - ${line(item.summary)}`
          : "";
      lines.push(
        `  - ${line(item.request_id)} [${line(item.action)}] room=${line(item.room_id)} status=${line(item.status)}${summary}`,
      );
    }
  }
  if (workItems.length > 0) {
    lines.push("Active Work Items:");
    for (const item of workItems) {
      const roomPart =
        typeof item.room_id === "string" && item.room_id.trim()
          ? ` room=${line(item.room_id)}`
          : "";
      lines.push(
        `  - ${line(item.id)} [${line(item.status)}]${roomPart} ${line(item.title)}`,
      );
    }
  }
  if (failedRuns.length > 0) {
    lines.push("Recent Failed Runs:");
    for (const item of failedRuns) {
      const errPart =
        typeof item.error_summary === "string" && item.error_summary.trim()
          ? ` - ${line(item.error_summary)}`
          : "";
      lines.push(
        `  - ${line(item.run_id)} [${line(item.status)}]${typeof item.room_id === "string" && item.room_id ? ` room=${line(item.room_id)}` : ""}${errPart}`,
      );
    }
  }
  if (goals.length > 0) {
    lines.push("Active Goals:");
    for (const goal of goals) {
      const due =
        typeof goal.target_date === "string" && goal.target_date.trim()
          ? ` due=${line(goal.target_date)}`
          : "";
      lines.push(
        `  - ${line(goal.id)} [${line(goal.status)}/${line(goal.health)}] ${line(goal.title)} (${line(goal.progress_percent)}%${due})`,
      );
    }
  }
  return lines.join("\n");
}

function renderRoomCatchup(result: Json): string {
  const room = (result.room ?? {}) as Json;
  const win = (result.window ?? {}) as Json;
  const highlights = Array.isArray(result.highlights)
    ? (result.highlights as Json[])
    : [];
  const workItems = Array.isArray(result.open_work_items)
    ? (result.open_work_items as Json[])
    : [];
  const confirmations = Array.isArray(result.pending_confirmations)
    ? (result.pending_confirmations as Json[])
    : [];
  const runs = Array.isArray(result.recent_runs)
    ? (result.recent_runs as Json[])
    : [];

  const truncatedSuffix = win.truncated === true ? " (truncated)" : "";
  const lines = [
    `Room Catchup: ${line(room.name)} (${line(room.id)}, ${line(room.kind)})`,
    `Window: ${line(win.since)} -> ${line(win.until)}  messages=${line(win.message_count ?? highlights.length)}${truncatedSuffix}`,
  ];

  if (highlights.length > 0) {
    lines.push("Highlights:");
    for (const h of highlights) {
      lines.push(
        `  - [${line(h.created_at)}] ${line(h.author_display_name)}: ${line(h.excerpt)}`,
      );
    }
  } else {
    lines.push("Highlights: none in window.");
  }
  if (workItems.length > 0) {
    lines.push("Open Work Items:");
    for (const item of workItems) {
      lines.push(
        `  - ${line(item.id)} [${line(item.status)}] ${line(item.title)}`,
      );
    }
  }
  if (confirmations.length > 0) {
    lines.push("Pending Confirmations:");
    for (const item of confirmations) {
      lines.push(
        `  - ${line(item.request_id)} [${line(item.action)}] status=${line(item.status)}`,
      );
    }
  }
  if (runs.length > 0) {
    lines.push("Recent Runs:");
    for (const run of runs) {
      const summary =
        typeof run.summary === "string" && run.summary.trim()
          ? ` - ${line(run.summary)}`
          : "";
      lines.push(`  - ${line(run.run_id)} [${line(run.status)}]${summary}`);
    }
  }
  return lines.join("\n");
}

export const compositeViewCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["brief", "today"],
    toolName: "brief_today",
    description:
      "Fetch a single server-aggregated daily brief covering caller-owned pending confirmations, active work items, recent failed runs, and authorized Personal Pulse goals.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "brief",
      "today",
      "daily",
      "digest",
      "summary",
      "confirmations",
      "work-items",
      "failed-runs",
      "goals",
      "composite",
    ],
    discoveryAliases: [
      "daily brief",
      "today brief",
      "morning brief",
      "agent digest",
      "status summary",
    ],
    usage: ["[--window-hours <n>] [--limit <n>] [flags]"],
    arguments: [],
    options: {
      "--window-hours": {
        description:
          "Lookback window in hours for recent failed runs (default 24, range 1..168).",
        rejectLeadingHyphen: true,
      },
      "--limit": {
        description:
          "Maximum items returned per brief section (default 10, range 1..25).",
        rejectLeadingHyphen: true,
      },
    },
    examples: [
      "teamhub brief today --json",
      "teamhub brief today --window-hours 48 --limit 5 --compact --json",
      "teamhub brief today --fields summary_counts,pending_confirmations --json",
    ],
    notes: [
      "Read-only Tier A composite view backed by GET /api/agent/v1/brief/today with Cache-Control: no-store.",
      "Personal Pulse active_goals are populated only when authorized for get_personal_goals (AnotherMe outside Task Context); other callers receive an empty array.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        window_hours: {
          type: "integer",
          minimum: BRIEF_MIN_WINDOW_HOURS,
          maximum: BRIEF_MAX_WINDOW_HOURS,
        },
        limit: {
          type: "integer",
          minimum: BRIEF_MIN_LIMIT,
          maximum: BRIEF_MAX_LIMIT,
        },
      },
    },
    outputSchema: briefTodayOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const rawWindowHours = option(args, "--window-hours");
      const rawLimit = option(args, "--limit");
      const windowHours =
        rawWindowHours !== undefined
          ? parseBoundedIntegerFlag(
              rawWindowHours,
              "--window-hours",
              BRIEF_MIN_WINDOW_HOURS,
              BRIEF_MAX_WINDOW_HOURS,
            )
          : undefined;
      const limit =
        rawLimit !== undefined
          ? parseBoundedIntegerFlag(
              rawLimit,
              "--limit",
              BRIEF_MIN_LIMIT,
              BRIEF_MAX_LIMIT,
            )
          : undefined;
      return {
        input: {
          ...(windowHours !== undefined ? { window_hours: windowHours } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      };
    },
    async execute(input, { client }) {
      const query: { window_hours?: number; limit?: number } = {};
      if (typeof input.window_hours === "number") {
        query.window_hours = input.window_hours;
      }
      if (typeof input.limit === "number") {
        query.limit = input.limit;
      }
      return await teamHubData(
        client.api.GET("/api/agent/v1/brief/today", {
          params: { query },
        }),
      );
    },
    render: renderBriefToday,
  },
  {
    command: ["room", "catchup"],
    toolName: "room_catchup",
    description:
      "Fetch a sanitized, noise-filtered Room catchup projection with recent highlights, open work items, caller-owned pending confirmations, and recent runs.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "room",
      "catchup",
      "recap",
      "summary",
      "highlights",
      "digest",
      "messages",
      "runs",
      "work-items",
    ],
    discoveryAliases: [
      "room catchup",
      "catchup room",
      "room recap",
      "room summary",
      "room digest",
    ],
    usage: ["--room-id <id> [--since <dur>] [--limit <n>] [flags]"],
    arguments: [],
    options: {
      "--room-id": {
        description: "Authorized Room ID to catch up on (required).",
        rejectLeadingHyphen: true,
      },
      "--since": {
        description:
          "Lookback duration such as 24h, 6h, or 30m (default 24h, range 1m..168h).",
        rejectLeadingHyphen: true,
      },
      "--limit": {
        description:
          "Maximum recent message highlights to return (default 30, range 1..100).",
        rejectLeadingHyphen: true,
      },
    },
    examples: [
      "teamhub room catchup --room-id room_123 --json",
      "teamhub room catchup --room-id room_123 --since 6h --limit 20 --compact --json",
      "teamhub room catchup --room-id room_123 --since 30m --fields room,window,highlights --json",
    ],
    notes: [
      "Read-only Tier A composite view backed by GET /api/agent/v1/rooms/{roomId}/catchup with Cache-Control: no-store.",
      "Verifies Room membership in your authenticated Tenant before reading any data and returns only caller-owned pending confirmations.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["room_id"],
      properties: {
        room_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$",
        },
        since_ms: {
          type: "integer",
          minimum: CATCHUP_MIN_SINCE_MS,
          maximum: CATCHUP_MAX_SINCE_MS,
        },
        limit: {
          type: "integer",
          minimum: CATCHUP_MIN_LIMIT,
          maximum: CATCHUP_MAX_LIMIT,
        },
      },
    },
    outputSchema: roomCatchupOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const rawRoomId = requiredOption(args, "--room-id").trim();
      if (!ROOM_ID_RE.test(rawRoomId)) {
        throw invalidFlag(
          "--room-id",
          "invalid_value",
          `must be 1 to 128 identifier characters; got ${echo(rawRoomId)}.`,
        );
      }
      const rawSince = option(args, "--since");
      const sinceMs =
        rawSince !== undefined
          ? parseCliDurationMs(rawSince, "--since", {
              minMs: CATCHUP_MIN_SINCE_MS,
              maxMs: CATCHUP_MAX_SINCE_MS,
              minLabel: "1m",
              maxLabel: "168h",
            })
          : undefined;
      const rawLimit = option(args, "--limit");
      const limit =
        rawLimit !== undefined
          ? parseBoundedIntegerFlag(
              rawLimit,
              "--limit",
              CATCHUP_MIN_LIMIT,
              CATCHUP_MAX_LIMIT,
            )
          : undefined;
      return {
        input: {
          room_id: rawRoomId,
          ...(sinceMs !== undefined ? { since_ms: sinceMs } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      };
    },
    async execute(input, { client }) {
      const roomId = String(input.room_id);
      const query: { since_hours?: number; since?: string; limit?: number } =
        {};
      if (typeof input.since_ms === "number") {
        if (input.since_ms % 3_600_000 === 0) {
          query.since_hours = input.since_ms / 3_600_000;
        } else {
          query.since = new Date(Date.now() - input.since_ms).toISOString();
        }
      }
      if (typeof input.limit === "number") {
        query.limit = input.limit;
      }
      return await teamHubData(
        client.api.GET("/api/agent/v1/rooms/{roomId}/catchup", {
          params: {
            path: { roomId },
            query,
          },
        }),
      );
    },
    render: renderRoomCatchup,
  },
];
