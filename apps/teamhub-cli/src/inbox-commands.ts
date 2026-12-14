import type { components as InboxApiComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import type {
  CommandArguments,
  CommandDefinition,
} from "./command-definition.js";
import { assertPositionals, option, requiredOption } from "./command-input.js";
import { displayText } from "./display-text.js";
import { operationHeaders, teamHubData } from "./http-client.js";
import {
  conflictingFlags,
  inputIssue,
  invalidFlag,
  invalidInput,
  missingFlag,
} from "./input-issues.js";

type Json = Record<string, unknown>;
type InboxItemKind =
  InboxApiComponents["schemas"]["AgentNeedsYouInboxItemKind"];

const ITEM_KINDS = new Set<InboxItemKind>([
  "decision",
  "work_item",
  "herdr_terminal",
  "tracking_item",
]);

const INBOX_UNAVAILABLE_IN_TASK =
  "Needs You inbox snooze mutations are unavailable inside a Task context; ask your Sponsor's AnotherMe in its Meta chat instead.";

const MAX_SNOOZE_MS = 365 * 24 * 60 * 60 * 1000;
const MIN_SNOOZE_MS = 60 * 1000;

const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

const hasFlag = (args: CommandArguments, name: string) =>
  args.options[name] !== undefined;

function parseBoundedInt(
  raw: string,
  flag: string,
  min: number,
  max: number,
): number {
  const trimmed = raw.trim();
  if (!/^-?\d+$/u.test(trimmed)) {
    throw invalidFlag(flag, "invalid_type", "must be an integer.");
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw invalidFlag(
      flag,
      "out_of_range",
      `must be an integer between ${min} and ${max}.`,
    );
  }
  return value;
}

function parseItemKind(raw: string): InboxItemKind {
  const normalized = raw.trim() as InboxItemKind;
  if (!ITEM_KINDS.has(normalized)) {
    throw invalidFlag(
      "--kind",
      "invalid_value",
      "must be one of decision, work_item, herdr_terminal, or tracking_item.",
    );
  }
  return normalized;
}

function parseItemId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || [...trimmed].length > 320) {
    throw invalidFlag("--id", "invalid_value", "must be 1 to 320 characters.");
  }
  return trimmed;
}

/**
 * Parses a positive human-friendly duration such as `30m`, `2h`, `1d`, `1w`,
 * or compound `1h30m` into milliseconds.
 */
export function parseSnoozeDurationMs(raw: string): number {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    throw invalidFlag(
      "--for",
      "invalid_value",
      "must be a positive duration like 30m, 2h, 1d, or 1h30m.",
    );
  }
  const partPattern = /(\d+)([mhdw])/gu;
  let totalMs = 0;
  let consumed = 0;
  for (const match of trimmed.matchAll(partPattern)) {
    if (match.index !== consumed) {
      throw invalidFlag(
        "--for",
        "invalid_value",
        "must be a positive duration like 30m, 2h, 1d, or 1h30m.",
      );
    }
    consumed += match[0].length;
    const amount = Number.parseInt(match[1]!, 10);
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw invalidFlag(
        "--for",
        "out_of_range",
        "duration components must be positive integers.",
      );
    }
    const unit = match[2]!;
    const unitMs =
      unit === "m"
        ? 60_000
        : unit === "h"
          ? 3_600_000
          : unit === "d"
            ? 86_400_000
            : 604_800_000;
    totalMs += amount * unitMs;
  }
  if (consumed !== trimmed.length || totalMs === 0) {
    throw invalidFlag(
      "--for",
      "invalid_value",
      "must be a positive duration like 30m, 2h, 1d, or 1h30m.",
    );
  }
  if (totalMs < MIN_SNOOZE_MS || totalMs > MAX_SNOOZE_MS) {
    throw invalidFlag("--for", "out_of_range", "must be between 1m and 365d.");
  }
  return totalMs;
}

function parseRfc3339Timestamp(raw: string): string {
  const trimmed = raw.trim();
  const rfc3339Pattern =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;
  if (!rfc3339Pattern.test(trimmed)) {
    throw invalidFlag(
      "--until",
      "invalid_value",
      "must be an RFC 3339 timestamp with timezone offset (for example 2026-12-15T09:00:00Z).",
    );
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    throw invalidFlag(
      "--until",
      "invalid_value",
      "must be a valid RFC 3339 timestamp.",
    );
  }
  return new Date(parsedMs).toISOString();
}

const inboxListOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "generated_at",
    "counts",
    "decisions",
    "waiting_work_items",
    "herdr_terminals",
    "due_tracking_items",
    "decisions_read_only_note",
  ],
  properties: {
    generated_at: { type: "string", format: "date-time" },
    counts: {
      type: "object",
      additionalProperties: false,
      required: ["needs_you", "waiting", "snoozed"],
      properties: {
        needs_you: { type: "integer", minimum: 0 },
        waiting: { type: "integer", minimum: 0 },
        snoozed: { type: "integer", minimum: 0 },
      },
    },
    decisions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "decision_id",
          "message_id",
          "room_id",
          "room_name",
          "room_kind",
          "created_at",
          "snoozed",
          "room_member_decision_allowed",
          "card_kind",
          "card_title",
          "card_status",
        ],
        properties: {
          decision_id: { type: "string" },
          message_id: { type: "string" },
          room_id: { type: "string" },
          room_name: { type: "string" },
          room_kind: { enum: ["room", "direct", "thread"] },
          parent_room_id: { type: "string" },
          alter_ego_task_id: { type: "string" },
          created_at: { type: "string", format: "date-time" },
          snoozed_until: { type: "string", format: "date-time" },
          snoozed: { type: "boolean" },
          room_member_decision_allowed: { type: "boolean" },
          card_kind: { type: "string" },
          card_title: { type: "string" },
          card_status: { type: "string" },
          expires_at: { type: "string", format: "date-time" },
          requester_name: { type: "string" },
          decider_name: { type: "string" },
        },
      },
    },
    waiting_work_items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "work_item_id",
          "number",
          "kind",
          "title",
          "state",
          "priority",
          "needs_approval",
          "pending_decision_ids",
          "snoozed",
          "created_at",
          "updated_at",
        ],
        properties: {
          work_item_id: { type: "string" },
          number: { type: "integer", minimum: 1 },
          kind: { type: "string" },
          title: { type: "string" },
          state: { type: "string" },
          priority: { type: "string" },
          origin_room_id: { type: "string" },
          origin_room_name: { type: "string" },
          wait_reason: { type: "string" },
          task_status: { type: "string" },
          needs_approval: { type: "boolean" },
          pending_decision_ids: { type: "array", items: { type: "string" } },
          snoozed: { type: "boolean" },
          snoozed_until: { type: "string", format: "date-time" },
          created_at: { type: "string", format: "date-time" },
          updated_at: { type: "string", format: "date-time" },
        },
      },
    },
    herdr_terminals: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "id",
          "computer_id",
          "computer_name",
          "computer_online",
          "address",
          "turn",
          "status_ms",
          "updated_at",
          "snoozed",
        ],
        properties: {
          id: { type: "string" },
          computer_id: { type: "string" },
          computer_name: { type: "string" },
          computer_online: { type: "boolean" },
          address: { type: "string" },
          machine: { type: "string" },
          turn: { type: "integer", minimum: 0 },
          status_ms: { type: "integer", minimum: 0 },
          app: { type: "string" },
          name: { type: "string" },
          cwd: { type: "string" },
          title: { type: "string" },
          room_id: { type: "string" },
          room_name: { type: "string" },
          work_item_id: { type: "string" },
          block_kind: { type: "string" },
          block_reason: { type: "string" },
          tail: { type: "string" },
          updated_at: { type: "string", format: "date-time" },
          snoozed_until: { type: "string", format: "date-time" },
          snoozed: { type: "boolean" },
        },
      },
    },
    due_tracking_items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "id",
          "kind",
          "content",
          "due_at",
          "source_ref",
          "overdue",
          "created_at",
          "updated_at",
          "snoozed",
        ],
        properties: {
          id: { type: "string" },
          kind: { enum: ["todo", "question", "meeting"] },
          content: { type: "string" },
          due_at: { type: "string", format: "date-time" },
          due_text: { type: "string" },
          source_ref: { type: "string" },
          overdue: { type: "boolean" },
          created_at: { type: "string", format: "date-time" },
          updated_at: { type: "string", format: "date-time" },
          snoozed_until: { type: "string", format: "date-time" },
          snoozed: { type: "boolean" },
        },
      },
    },
    decisions_read_only_note: { type: "string" },
  },
} as const;

const inboxSnoozeOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["item_kind", "item_id", "snoozed"],
  properties: {
    item_kind: {
      enum: ["decision", "work_item", "herdr_terminal", "tracking_item"],
    },
    item_id: { type: "string", minLength: 1, maxLength: 320 },
    snoozed: { type: "boolean" },
    snoozed_until: { type: "string", format: "date-time" },
  },
} as const;

function renderInboxList(result: Json): string {
  const counts = (result.counts ?? {}) as Json;
  const decisions = Array.isArray(result.decisions)
    ? (result.decisions as Json[])
    : [];
  const waiting = Array.isArray(result.waiting_work_items)
    ? (result.waiting_work_items as Json[])
    : [];
  const terminals = Array.isArray(result.herdr_terminals)
    ? (result.herdr_terminals as Json[])
    : [];
  const tracking = Array.isArray(result.due_tracking_items)
    ? (result.due_tracking_items as Json[])
    : [];

  const lines = [
    `Needs You Inbox: needs_you=${line(counts.needs_you)}  waiting=${line(counts.waiting)}  snoozed=${line(counts.snoozed)}`,
  ];
  if (decisions.length > 0) {
    lines.push("Pending decisions (Human-only in UI):");
    for (const item of decisions) {
      const snooze = item.snoozed === true ? " [snoozed]" : "";
      lines.push(
        `  - ${line(item.decision_id)} [${line(item.card_kind)}] ${line(item.card_title) || "Decision"} in ${line(item.room_name)} (${line(item.room_id)})${snooze}`,
      );
    }
  }
  if (waiting.length > 0) {
    lines.push("Waiting Work Items:");
    for (const item of waiting) {
      const approval = item.needs_approval === true ? " [needs-approval]" : "";
      const snooze = item.snoozed === true ? " [snoozed]" : "";
      lines.push(
        `  - ${line(item.work_item_id)} #${line(item.number)} [${line(item.kind)}/${line(item.state)}] ${line(item.title)}${approval}${snooze}`,
      );
    }
  }
  if (terminals.length > 0) {
    lines.push("Blocked Herdr Terminals:");
    for (const item of terminals) {
      const snooze = item.snoozed === true ? " [snoozed]" : "";
      lines.push(
        `  - ${line(item.id)} (${line(item.computer_name)}) ${line(item.block_kind) || "blocked"}: ${line(item.block_reason) || line(item.title)}${snooze}`,
      );
    }
  }
  if (tracking.length > 0) {
    lines.push("Due Tracking Items:");
    for (const item of tracking) {
      const tag = item.overdue === true ? "OVERDUE" : "due";
      const snooze = item.snoozed === true ? " [snoozed]" : "";
      lines.push(
        `  - ${line(item.id)} [${line(item.kind)}/${tag}] ${line(item.content)} (due ${line(item.due_at)})${snooze}`,
      );
    }
  }
  if (
    decisions.length === 0 &&
    waiting.length === 0 &&
    terminals.length === 0 &&
    tracking.length === 0
  ) {
    lines.push("No open items.");
  }
  if (typeof result.decisions_read_only_note === "string") {
    lines.push(`Note: ${line(result.decisions_read_only_note)}`);
  }
  return lines.join("\n");
}

export const inboxCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["inbox", "list"],
    toolName: "inbox_needs_you_list",
    description:
      "Read your Sponsor's Needs You inbox: pending decisions (read-only), waiting Work Items, blocked herdr terminals, and due tracking items.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "inbox",
      "needs-you",
      "decisions",
      "waiting",
      "approvals",
      "pending",
      "snoozed",
      "alerts",
      "triage",
    ],
    discoveryAliases: [
      "needs you inbox",
      "list inbox",
      "pending approvals",
      "pending decisions",
      "waiting items",
    ],
    usage: ["[--include-snoozed] [--limit <n>] [flags]"],
    arguments: [],
    options: {
      "--include-snoozed": {
        description: "Include currently snoozed inbox items.",
        boolean: true,
      },
      "--limit": {
        description:
          "Maximum items returned per category (1-200, default 100).",
      },
    },
    examples: [
      "teamhub inbox list --json",
      "teamhub inbox list --include-snoozed --limit 50 --json",
    ],
    notes: [
      "Pending decisions are strictly read-only for Agents and must be approved or denied by the Human in the UI.",
      "Local host filesystem paths in blocked terminal details are redacted server-side.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        include_snoozed: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
    },
    outputSchema: inboxListOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const includeSnoozed = hasFlag(args, "--include-snoozed");
      const rawLimit = option(args, "--limit");
      const limit =
        rawLimit !== undefined
          ? parseBoundedInt(rawLimit, "--limit", 1, 200)
          : undefined;
      return {
        input: {
          ...(includeSnoozed ? { include_snoozed: true } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      };
    },
    async execute(input, { client }) {
      const query: { include_snoozed?: boolean; limit?: number } = {};
      if (typeof input.include_snoozed === "boolean") {
        query.include_snoozed = input.include_snoozed;
      }
      if (typeof input.limit === "number") {
        query.limit = input.limit;
      }
      return await teamHubData(
        client.api.GET("/api/agent/v1/inbox/needs-you", {
          params: { query },
        }),
      );
    },
    render: renderInboxList,
  },
  {
    command: ["inbox", "snooze"],
    toolName: "inbox_needs_you_snooze",
    description:
      "Snooze one authorized Needs You inbox item until a future UTC timestamp or relative duration.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: INBOX_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "inbox",
      "needs-you",
      "snooze",
      "defer",
      "mute",
      "postpone",
      "triage",
    ],
    discoveryAliases: [
      "snooze inbox item",
      "defer decision",
      "postpone inbox item",
    ],
    usage: [
      "--kind <decision|work_item|herdr_terminal|tracking_item> --id <id> (--until <RFC3339> | --for <duration>) [flags]",
    ],
    arguments: [],
    options: {
      "--kind": {
        description:
          "Inbox item category: decision, work_item, herdr_terminal, or tracking_item.",
      },
      "--id": {
        description:
          "Target item ID (decision ID, work item ID, <computer_id>/<address>, or tracking item ID).",
      },
      "--until": {
        description:
          "Future RFC 3339 timestamp with timezone offset (mutually exclusive with --for).",
      },
      "--for": {
        description:
          "Relative duration such as 30m, 2h, 1d, 1w, or 1h30m (mutually exclusive with --until).",
      },
    },
    examples: [
      "teamhub inbox snooze --kind decision --id dec_123 --for 2h --json",
      "teamhub inbox snooze --kind work_item --id workitem_123 --until 2026-12-15T09:00:00Z --json",
    ],
    notes: [
      "Specify exactly one of --until or --for; relative --for durations are converted to UTC RFC 3339 timestamps.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["item_kind", "item_id", "snoozed_until"],
      properties: {
        item_kind: {
          enum: ["decision", "work_item", "herdr_terminal", "tracking_item"],
        },
        item_id: { type: "string", minLength: 1, maxLength: 320 },
        snoozed_until: { type: "string", format: "date-time" },
      },
    },
    outputSchema: inboxSnoozeOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const itemKind = parseItemKind(requiredOption(args, "--kind"));
      const itemId = parseItemId(requiredOption(args, "--id"));
      const rawUntil = option(args, "--until");
      const rawFor = option(args, "--for");
      if (rawUntil !== undefined && rawFor !== undefined) {
        throw conflictingFlags(["--until", "--for"]);
      }
      if (rawUntil === undefined && rawFor === undefined) {
        throw missingFlag(["--until", "--for"]);
      }
      const snoozedUntil =
        rawUntil !== undefined
          ? parseRfc3339Timestamp(rawUntil)
          : new Date(Date.now() + parseSnoozeDurationMs(rawFor!)).toISOString();
      if (Date.parse(snoozedUntil) <= Date.now()) {
        throw invalidInput("Snooze deadline must be in the future.", [
          inputIssue(
            rawUntil !== undefined ? "--until" : "--for",
            "out_of_range",
            "must be strictly in the future.",
          ),
        ]);
      }
      return {
        input: {
          item_kind: itemKind,
          item_id: itemId,
          snoozed_until: snoozedUntil,
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/inbox/needs-you/snooze", {
          body: {
            ...(input as InboxApiComponents["schemas"]["AgentNeedsYouInboxSnoozeRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return `Snoozed ${line(result.item_kind)} ${line(result.item_id)} until ${line(result.snoozed_until)}.`;
    },
  },
  {
    command: ["inbox", "unsnooze"],
    toolName: "inbox_needs_you_unsnooze",
    description:
      "Clear the snooze deadline on one authorized Needs You inbox item immediately.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: INBOX_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "inbox",
      "needs-you",
      "unsnooze",
      "restore",
      "resume",
      "wake",
      "triage",
    ],
    discoveryAliases: [
      "unsnooze inbox item",
      "clear inbox snooze",
      "restore snoozed item",
    ],
    usage: [
      "--kind <decision|work_item|herdr_terminal|tracking_item> --id <id> [flags]",
    ],
    arguments: [],
    options: {
      "--kind": {
        description:
          "Inbox item category: decision, work_item, herdr_terminal, or tracking_item.",
      },
      "--id": {
        description:
          "Target item ID (decision ID, work item ID, <computer_id>/<address>, or tracking item ID).",
      },
    },
    examples: ["teamhub inbox unsnooze --kind decision --id dec_123 --json"],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["item_kind", "item_id"],
      properties: {
        item_kind: {
          enum: ["decision", "work_item", "herdr_terminal", "tracking_item"],
        },
        item_id: { type: "string", minLength: 1, maxLength: 320 },
      },
    },
    outputSchema: inboxSnoozeOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      return {
        input: {
          item_kind: parseItemKind(requiredOption(args, "--kind")),
          item_id: parseItemId(requiredOption(args, "--id")),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/inbox/needs-you/unsnooze", {
          body: {
            ...(input as InboxApiComponents["schemas"]["AgentNeedsYouInboxUnsnoozeRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return `Unsnoozed ${line(result.item_kind)} ${line(result.item_id)}.`;
    },
  },
];
