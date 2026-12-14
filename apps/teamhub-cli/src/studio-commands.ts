import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals, option } from "./command-input.js";
import { displayText } from "./display-text.js";
import { teamHubData } from "./http-client.js";
import { invalidFlag } from "./input-issues.js";

type StudioJson = Record<string, unknown>;

const studioText = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

function parseRfc3339Flag(raw: string, flag: string): string {
  const trimmed = raw.trim();
  const parsed = Date.parse(trimmed);
  if (!trimmed || Number.isNaN(parsed) || !trimmed.includes("T")) {
    throw invalidFlag(
      flag,
      "invalid_format",
      "Expected an RFC3339 UTC timestamp (for example 2026-12-14T08:00:00Z).",
    );
  }
  return new Date(parsed).toISOString();
}

function renderStudioSnapshot(result: StudioJson): string {
  const agents = Array.isArray(result.agents)
    ? (result.agents as StudioJson[])
    : [];
  const edges = Array.isArray(result.handoff_edges)
    ? (result.handoff_edges as StudioJson[])
    : [];
  const rows = [
    `Live Studio snapshot: lighting=${studioText(result.studio_lighting)}  redacted=${studioText(result.redacted)}  agents=${agents.length}  handoffs=${edges.length}`,
  ];
  for (const agent of agents) {
    const activity =
      typeof agent.activity_label === "string" && agent.activity_label
        ? ` — ${studioText(agent.activity_label)}`
        : "";
    rows.push(
      `- ${studioText(agent.display_name)} (${studioText(agent.actor_id)}) [${studioText(agent.state)}] errors=${studioText(agent.error_streak)}${activity}`,
    );
  }
  return rows.join("\n");
}

function renderStudioTimelapse(result: StudioJson): string {
  const summary = (result.summary ?? {}) as StudioJson;
  const events = Array.isArray(result.events)
    ? (result.events as StudioJson[])
    : [];
  const rows = [
    `Live Studio timelapse: ${studioText(result.window_start)} .. ${studioText(result.window_end)}  redacted=${studioText(result.redacted)}`,
    `Summary: active=${studioText(summary.active_duration_sec)}s  work_items=${studioText(summary.completed_work_items)}  merged_prs=${studioText(summary.merged_prs)}  look_around=${studioText(summary.look_around_sweeps)}  quota_waits=${studioText(summary.quota_waits)}`,
  ];
  for (const ev of events) {
    rows.push(
      `- [${studioText(ev.occurred_at)}] ${studioText(ev.display_name)} (${studioText(ev.event_kind)}): ${studioText(ev.label)}`,
    );
  }
  return rows.join("\n");
}

export const studioCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["studio", "snapshot"],
    toolName: "studio_snapshot",
    description:
      "Read your Sponsor's Live Studio agent state snapshot and handoff graph (redacted by default).",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "studio",
      "snapshot",
      "live",
      "agents",
      "activity",
      "handoff",
      "status",
    ],
    discoveryAliases: [
      "live studio snapshot",
      "studio status",
      "agent floor snapshot",
      "studio handoffs",
    ],
    usage: ["[--unredacted] [flags]"],
    arguments: [],
    options: {
      "--unredacted": {
        description:
          "Request non-redacted activity labels (direct AnotherMe only; rejected in restricted contexts).",
        boolean: true,
      },
    },
    examples: ["teamhub studio snapshot --json"],
    notes: [
      "Defaults to redact=true to suppress raw sensitive activity and handoff labels; restricted contexts reject --unredacted.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        redact: { type: "boolean" },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "generated_at",
        "studio_lighting",
        "redacted",
        "agents",
        "handoff_edges",
      ],
      properties: {
        generated_at: { type: "string", format: "date-time" },
        studio_lighting: { type: "string", enum: ["day", "night_quota_wait"] },
        redacted: { type: "boolean" },
        quota_reset_at: { type: "string", format: "date-time" },
        agents: { type: "array", items: { type: "object" } },
        handoff_edges: { type: "array", items: { type: "object" } },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      const unredacted = args.options["--unredacted"] !== undefined;
      return {
        input: unredacted ? { redact: false } : {},
      };
    },
    async execute(input, { client }) {
      const query: { redact?: boolean } = {};
      if (typeof input.redact === "boolean") {
        query.redact = input.redact;
      }
      return await teamHubData(
        client.api.GET("/api/agent/v1/studio/snapshot", {
          params: { query },
        }),
      );
    },
    render: renderStudioSnapshot,
  },
  {
    command: ["studio", "timelapse"],
    toolName: "studio_timelapse",
    description:
      "Read your Sponsor's Live Studio timelapse summary and activity event timeline (up to 72 hours, redacted by default).",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "studio",
      "timelapse",
      "timeline",
      "history",
      "summary",
      "savings",
      "activity",
    ],
    discoveryAliases: [
      "live studio timelapse",
      "agent work recap",
      "studio event history",
    ],
    usage: ["[--from <RFC3339>] [--to <RFC3339>] [--unredacted] [flags]"],
    arguments: [],
    options: {
      "--from": {
        description:
          "Window start timestamp in RFC3339 format (defaults to 24h before --to; max span 72h).",
      },
      "--to": {
        description:
          "Window end timestamp in RFC3339 format (defaults to current UTC time).",
      },
      "--unredacted": {
        description:
          "Request non-redacted event labels (direct AnotherMe only; rejected in restricted contexts).",
        boolean: true,
      },
    },
    examples: [
      "teamhub studio timelapse --json",
      "teamhub studio timelapse --from 2026-12-13T00:00:00Z --to 2026-12-14T00:00:00Z --json",
    ],
    notes: ["Defaults to redact=true; window span must not exceed 72 hours."],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        from: { type: "string", format: "date-time" },
        to: { type: "string", format: "date-time" },
        redact: { type: "boolean" },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["window_start", "window_end", "redacted", "summary", "events"],
      properties: {
        window_start: { type: "string", format: "date-time" },
        window_end: { type: "string", format: "date-time" },
        redacted: { type: "boolean" },
        summary: { type: "object" },
        events: { type: "array", items: { type: "object" } },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      const rawFrom = option(args, "--from");
      const rawTo = option(args, "--to");
      const from =
        rawFrom !== undefined ? parseRfc3339Flag(rawFrom, "--from") : undefined;
      const to =
        rawTo !== undefined ? parseRfc3339Flag(rawTo, "--to") : undefined;
      const unredacted = args.options["--unredacted"] !== undefined;
      return {
        input: {
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
          ...(unredacted ? { redact: false } : {}),
        },
      };
    },
    async execute(input, { client }) {
      const query: { from?: string; to?: string; redact?: boolean } = {};
      if (typeof input.from === "string") query.from = input.from;
      if (typeof input.to === "string") query.to = input.to;
      if (typeof input.redact === "boolean") query.redact = input.redact;
      return await teamHubData(
        client.api.GET("/api/agent/v1/studio/timelapse", {
          params: { query },
        }),
      );
    },
    render: renderStudioTimelapse,
  },
];
