import type { components as AlchemyApiComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals, option, requiredOption } from "./command-input.js";
import { displayText } from "./display-text.js";
import { operationHeaders, teamHubData } from "./http-client.js";
import { inputIssue, invalidFlag, invalidInput } from "./input-issues.js";

type AlchemyJson = Record<string, unknown>;
type StampKind = AlchemyApiComponents["schemas"]["AgentAlchemyStampKind"];
type FlashbackAction =
  AlchemyApiComponents["schemas"]["AgentAlchemyFlashbackActionKind"];
type UndercurrentAction =
  AlchemyApiComponents["schemas"]["AgentAlchemyUndercurrentActionKind"];

const ALCHEMY_UNAVAILABLE_IN_TASK =
  "Life Alchemy write actions are unavailable inside a Task context; ask your Sponsor's AnotherMe in its Meta chat instead.";

const VALID_STAMPS = new Set<StampKind>([
  "paper",
  "compass",
  "lantern",
  "sprout",
  "archive",
  "spark",
]);
const VALID_FLASHBACK_ACTIONS = new Set<FlashbackAction>(["skip", "save_note"]);
const VALID_UNDERCURRENT_ACTIONS = new Set<UndercurrentAction>([
  "try",
  "dismiss",
  "mute",
  "unmute",
]);
const ALCHEMY_DAY_RE = /^\d{4}-\d{2}-\d{2}$/u;
const ALCHEMY_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/u;

const alchemyLine = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

function validateOpaqueId(raw: string, field: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /\s/u.test(trimmed)) {
    throw invalidInput(`Provide a valid ${field} of 1 to 128 characters.`, [
      inputIssue(
        field,
        "invalid_value",
        "Expected 1 to 128 non-whitespace characters.",
      ),
    ]);
  }
  return trimmed;
}

const ticketOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "tenant_id",
    "owner_actor_id",
    "month_key",
    "serial_no",
    "title",
    "redacted_title",
    "subtitle",
    "stamp_kind",
    "stats_json",
    "highlights",
    "source_refs",
    "redaction_count",
    "flipped_note",
    "is_sample",
    "redacted",
    "generated_at",
    "updated_at",
  ],
  properties: {
    id: { type: "string" },
    tenant_id: { type: "string" },
    owner_actor_id: { type: "string" },
    month_key: { type: "string" },
    serial_no: { type: "string" },
    title: { type: "string" },
    redacted_title: { type: "string" },
    subtitle: { type: "string" },
    stamp_kind: { type: "string" },
    stats_json: { type: "object" },
    highlights: { type: "array", items: { type: "object" } },
    source_refs: { type: "array", items: { type: "object" } },
    redaction_count: { type: "integer" },
    flipped_note: { type: "string" },
    is_sample: { type: "boolean" },
    redacted: { type: "boolean" },
    generated_at: { type: "string", format: "date-time" },
    updated_at: { type: "string", format: "date-time" },
  },
} as const;

function renderTicket(t: AlchemyJson): string {
  const lines = [
    `Life Ticket ${alchemyLine(t.id)} [${alchemyLine(t.month_key)} · ${alchemyLine(t.serial_no)}] stamp=${alchemyLine(t.stamp_kind)} redacted=${alchemyLine(t.redacted)}`,
    `Title: ${alchemyLine(t.title)} — ${alchemyLine(t.subtitle)}`,
  ];
  if (typeof t.flipped_note === "string" && t.flipped_note.trim()) {
    lines.push(`Flipped note: ${alchemyLine(t.flipped_note)}`);
  }
  return lines.join("\n");
}

function renderOverview(result: AlchemyJson): string {
  const tickets = Array.isArray(result.tickets)
    ? (result.tickets as AlchemyJson[])
    : [];
  const uc = (result.undercurrent ?? {}) as AlchemyJson;
  const rows = [
    `Life Alchemy (${alchemyLine(result.reference_day)})  redacted=${alchemyLine(result.redacted)}  tickets=${tickets.length}/${alchemyLine(result.max_tickets)}  undercurrent=${alchemyLine(uc.status)} (${alchemyLine(uc.evidence_days)}/${alchemyLine(uc.required_days)}d)`,
  ];
  for (const t of tickets) {
    rows.push(
      `- ${alchemyLine(t.id)} [${alchemyLine(t.month_key)}] ${alchemyLine(t.title)} (stamp=${alchemyLine(t.stamp_kind)})`,
    );
  }
  const fb = result.slow_flashback as AlchemyJson | undefined;
  if (fb && typeof fb === "object") {
    rows.push(
      `Slow flashback (${alchemyLine(fb.source_date)}, ${alchemyLine(fb.days_ago)}d ago): ${alchemyLine(fb.excerpt)}`,
    );
  }
  return rows.join("\n");
}

function renderExperiment(exp: AlchemyJson): string {
  return [
    `Undercurrent ${alchemyLine(exp.id)} [${alchemyLine(exp.status)}] (${alchemyLine(exp.evidence_days)}/${alchemyLine(exp.required_days)}d)`,
    `Title: ${alchemyLine(exp.title)}`,
    `Hypothesis: ${alchemyLine(exp.hypothesis)}`,
  ].join("\n");
}

export const alchemyCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["alchemy", "status"],
    toolName: "alchemy_status",
    description:
      "Read your Sponsor's Life Alchemy overview (monthly Life Tickets, Slow Flashback, and Undercurrent status), redacted by default.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "alchemy",
      "life-alchemy",
      "status",
      "overview",
      "tickets",
      "flashback",
      "undercurrent",
    ],
    discoveryAliases: [
      "life alchemy overview",
      "monthly life tickets",
      "slow flashback status",
      "undercurrent status",
    ],
    usage: ["[--months <1-24>] [--day <YYYY-MM-DD>] [--unredacted] [flags]"],
    arguments: [],
    options: {
      "--months": {
        description:
          "Number of recent months of Life Tickets to return (1-24).",
      },
      "--day": {
        description:
          "Reference UTC calendar date (YYYY-MM-DD) for slow flashback lookup.",
      },
      "--unredacted": {
        description:
          "Request editorial unredacted output (direct AnotherMe only; rejected in restricted contexts).",
        boolean: true,
      },
    },
    examples: [
      "teamhub alchemy status --json",
      "teamhub alchemy status --months 6 --day 2026-12-14 --json",
    ],
    notes: [
      "Defaults to redact=true; restricted contexts (read_only_sweep, Task, General Agent) reject --unredacted.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        redact: { type: "boolean" },
        months: { type: "integer", minimum: 1, maximum: 24 },
        day: { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "reference_day",
        "redacted",
        "sample_preview",
        "max_tickets",
        "tickets",
        "undercurrent",
      ],
      properties: {
        reference_day: { type: "string" },
        redacted: { type: "boolean" },
        sample_preview: { type: "boolean" },
        max_tickets: { type: "integer" },
        tickets: { type: "array", items: ticketOutputSchema },
        slow_flashback: { type: "object" },
        undercurrent: { type: "object" },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      const rawMonths = option(args, "--months");
      let months: number | undefined;
      if (rawMonths !== undefined) {
        const trimmed = rawMonths.trim();
        const parsed = Number.parseInt(trimmed, 10);
        if (!/^\d+$/u.test(trimmed) || parsed < 1 || parsed > 24) {
          throw invalidFlag(
            "--months",
            "out_of_range",
            "Expected an integer between 1 and 24.",
          );
        }
        months = parsed;
      }
      const rawDay = option(args, "--day");
      let day: string | undefined;
      if (rawDay !== undefined) {
        const trimmed = rawDay.trim();
        if (!ALCHEMY_DAY_RE.test(trimmed)) {
          throw invalidFlag(
            "--day",
            "invalid_format",
            "Expected YYYY-MM-DD calendar date.",
          );
        }
        day = trimmed;
      }
      const unredacted = args.options["--unredacted"] !== undefined;
      return {
        input: {
          ...(months !== undefined ? { months } : {}),
          ...(day !== undefined ? { day } : {}),
          ...(unredacted ? { redact: false } : {}),
        },
      };
    },
    async execute(input, { client }) {
      const query: { redact?: boolean; months?: number; day?: string } = {};
      if (typeof input.redact === "boolean") query.redact = input.redact;
      if (typeof input.months === "number") query.months = input.months;
      if (typeof input.day === "string") query.day = input.day;
      return await teamHubData(
        client.api.GET("/api/agent/v1/alchemy/status", {
          params: { query },
        }),
      );
    },
    render: renderOverview,
  },
  {
    command: ["alchemy", "tickets", "generate"],
    toolName: "alchemy_tickets_generate",
    description:
      "Generate or refresh one monthly Life Ticket stub for your Sponsor.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: ALCHEMY_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "alchemy",
      "tickets",
      "generate",
      "monthly",
      "stub",
      "summary",
    ],
    discoveryAliases: [
      "generate life ticket",
      "create monthly life stub",
      "refresh alchemy ticket",
    ],
    usage: ["[--month <YYYY-MM>] [--unredacted] [flags]"],
    arguments: [],
    options: {
      "--month": {
        description:
          "Target month in YYYY-MM format (defaults to current UTC month).",
      },
      "--unredacted": {
        description:
          "Return unredacted display projection (direct AnotherMe only).",
        boolean: true,
      },
    },
    examples: [
      "teamhub alchemy tickets generate --json",
      "teamhub alchemy tickets generate --month 2026-12 --json",
    ],
    notes: [
      "Secrets and filesystem paths are permanently scrubbed even when --unredacted is passed.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        month_key: { type: "string", pattern: "^[0-9]{4}-(0[1-9]|1[0-2])$" },
        redact: { type: "boolean" },
      },
    },
    outputSchema: ticketOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const rawMonth = option(args, "--month");
      let monthKey: string | undefined;
      if (rawMonth !== undefined) {
        const trimmed = rawMonth.trim();
        if (!ALCHEMY_MONTH_RE.test(trimmed)) {
          throw invalidFlag(
            "--month",
            "invalid_format",
            "Expected YYYY-MM month key (for example 2026-12).",
          );
        }
        monthKey = trimmed;
      }
      const unredacted = args.options["--unredacted"] !== undefined;
      return {
        input: {
          ...(monthKey !== undefined ? { month_key: monthKey } : {}),
          ...(unredacted ? { redact: false } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/alchemy/tickets/generate", {
          body: {
            ...(input as AlchemyApiComponents["schemas"]["AgentAlchemyGenerateTicketRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: renderTicket,
  },
  {
    command: ["alchemy", "tickets", "update"],
    toolName: "alchemy_tickets_update",
    description:
      "Update the flipped reflection note or stamp emblem on a monthly Life Ticket stub.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: ALCHEMY_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "alchemy",
      "tickets",
      "update",
      "stamp",
      "note",
      "reflection",
    ],
    discoveryAliases: [
      "update life ticket",
      "change ticket stamp",
      "write ticket reflection note",
    ],
    usage: [
      "<ticket-id> [--note <text>] [--stamp <paper|compass|lantern|sprout|archive|spark>] [--unredacted] [flags]",
    ],
    arguments: ["<ticket-id>  Life Ticket ID to update."],
    options: {
      "--note": {
        description:
          "Short reflection note stored on the back of the ticket (0-280 characters).",
      },
      "--stamp": {
        description:
          "Woodcut stamp emblem: paper, compass, lantern, sprout, archive, or spark.",
      },
      "--unredacted": {
        description:
          "Return unredacted ticket projection (direct AnotherMe only).",
        boolean: true,
      },
    },
    examples: [
      'teamhub alchemy tickets update ltick_123 --stamp lantern --note "Shipped CLI parity" --json',
    ],
    notes: ["Provide at least one of --note or --stamp."],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["ticket_id"],
      properties: {
        ticket_id: { type: "string", minLength: 1, maxLength: 128 },
        flipped_note: { type: "string", maxLength: 280 },
        stamp_kind: {
          enum: ["paper", "compass", "lantern", "sprout", "archive", "spark"],
        },
        redact: { type: "boolean" },
      },
    },
    outputSchema: ticketOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const ticketId = validateOpaqueId(args.positionals[0]!, "ticket_id");
      const rawNote = option(args, "--note");
      let flippedNote: string | undefined;
      if (rawNote !== undefined) {
        if ([...rawNote].length > 280) {
          throw invalidFlag(
            "--note",
            "out_of_range",
            "Flipped note must be at most 280 characters.",
          );
        }
        flippedNote = rawNote;
      }
      const rawStamp = option(args, "--stamp");
      let stampKind: StampKind | undefined;
      if (rawStamp !== undefined) {
        const trimmed = rawStamp.trim() as StampKind;
        if (!VALID_STAMPS.has(trimmed)) {
          throw invalidFlag(
            "--stamp",
            "invalid_value",
            "Expected one of paper, compass, lantern, sprout, archive, or spark.",
          );
        }
        stampKind = trimmed;
      }
      if (flippedNote === undefined && stampKind === undefined) {
        throw invalidInput("Provide --note or --stamp to update the ticket.", [
          inputIssue("update", "missing", "specify --note or --stamp."),
        ]);
      }
      const unredacted = args.options["--unredacted"] !== undefined;
      return {
        input: {
          ticket_id: ticketId,
          ...(flippedNote !== undefined ? { flipped_note: flippedNote } : {}),
          ...(stampKind !== undefined ? { stamp_kind: stampKind } : {}),
          ...(unredacted ? { redact: false } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/alchemy/tickets/update", {
          body: {
            ...(input as AlchemyApiComponents["schemas"]["AgentAlchemyUpdateTicketRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: renderTicket,
  },
  {
    command: ["alchemy", "flashback", "act"],
    toolName: "alchemy_flashback_act",
    description:
      "Record a Slow Flashback action (skip or save_note into today's Pocket Note).",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: ALCHEMY_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "alchemy",
      "flashback",
      "act",
      "skip",
      "save_note",
      "pocket-note",
    ],
    discoveryAliases: [
      "skip slow flashback",
      "save flashback to pocket note",
      "act on alchemy flashback",
    ],
    usage: [
      "--source-ref <ref> --action <skip|save_note> [--date <YYYY-MM-DD>] [--note <excerpt>] [flags]",
    ],
    arguments: [],
    options: {
      "--source-ref": {
        description:
          "Opaque flashback source_ref returned by teamhub alchemy status.",
      },
      "--action": {
        description: "Flashback action: skip or save_note.",
      },
      "--date": {
        description: "Optional flashback date in YYYY-MM-DD format.",
      },
      "--note": {
        description:
          "Optional short scrubbed excerpt saved into Pocket Notes when --action save_note (0-280 chars).",
      },
    },
    examples: [
      'teamhub alchemy flashback act --source-ref mem_1 --action save_note --note "Revisit design note" --json',
    ],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["source_ref", "action"],
      properties: {
        source_ref: { type: "string", minLength: 1, maxLength: 160 },
        action: { enum: ["skip", "save_note"] },
        flashback_date: {
          type: "string",
          pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$",
        },
        note_excerpt: { type: "string", maxLength: 280 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["source_ref", "action", "flashback_date", "saved_to_pocket"],
      properties: {
        source_ref: { type: "string" },
        action: { enum: ["skip", "save_note"] },
        flashback_date: { type: "string" },
        saved_to_pocket: { type: "boolean" },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      const sourceRef = requiredOption(args, "--source-ref").trim();
      if (!sourceRef || sourceRef.length > 160) {
        throw invalidFlag(
          "--source-ref",
          "invalid_value",
          "Expected 1 to 160 characters.",
        );
      }
      const action = requiredOption(args, "--action").trim() as FlashbackAction;
      if (!VALID_FLASHBACK_ACTIONS.has(action)) {
        throw invalidFlag(
          "--action",
          "invalid_value",
          "Expected skip or save_note.",
        );
      }
      const rawDate = option(args, "--date");
      let flashbackDate: string | undefined;
      if (rawDate !== undefined) {
        const trimmed = rawDate.trim();
        if (!ALCHEMY_DAY_RE.test(trimmed)) {
          throw invalidFlag(
            "--date",
            "invalid_format",
            "Expected YYYY-MM-DD calendar date.",
          );
        }
        flashbackDate = trimmed;
      }
      const rawNote = option(args, "--note");
      let noteExcerpt: string | undefined;
      if (rawNote !== undefined) {
        if ([...rawNote].length > 280) {
          throw invalidFlag(
            "--note",
            "out_of_range",
            "Note excerpt must be at most 280 characters.",
          );
        }
        noteExcerpt = rawNote;
      }
      return {
        input: {
          source_ref: sourceRef,
          action,
          ...(flashbackDate !== undefined
            ? { flashback_date: flashbackDate }
            : {}),
          ...(noteExcerpt !== undefined ? { note_excerpt: noteExcerpt } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/alchemy/flashback/act", {
          body: {
            ...(input as AlchemyApiComponents["schemas"]["AgentAlchemyFlashbackActionRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return `Flashback action recorded: ${alchemyLine(result.action)} on ${alchemyLine(result.source_ref)} (saved_to_pocket=${alchemyLine(result.saved_to_pocket)}).`;
    },
  },
  {
    command: ["alchemy", "undercurrents", "act"],
    toolName: "alchemy_undercurrents_act",
    description:
      "Apply a try, dismiss, mute, or unmute action to a Life Alchemy undercurrent experiment.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: ALCHEMY_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "alchemy",
      "undercurrents",
      "experiment",
      "try",
      "dismiss",
      "mute",
      "unmute",
    ],
    discoveryAliases: [
      "try undercurrent experiment",
      "mute life alchemy undercurrent",
      "dismiss undercurrent pattern",
    ],
    usage: [
      "<experiment-id> --action <try|dismiss|mute|unmute> [--note <feedback>] [flags]",
    ],
    arguments: ["<experiment-id>  Undercurrent experiment ID."],
    options: {
      "--action": {
        description: "Experiment action: try, dismiss, mute, or unmute.",
      },
      "--note": {
        description: "Optional reflection note (0-280 characters).",
      },
    },
    examples: [
      'teamhub alchemy undercurrents act lexp_123 --action try --note "Testing morning focus block" --json',
    ],
    notes: [
      "Starting an experiment with --action try requires at least 14 evidence days.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["experiment_id", "action"],
      properties: {
        experiment_id: { type: "string", minLength: 1, maxLength: 128 },
        action: { enum: ["try", "dismiss", "mute", "unmute"] },
        feedback_note: { type: "string", maxLength: 280 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "id",
        "pattern_key",
        "title",
        "hypothesis",
        "evidence_summary",
        "evidence_days",
        "required_days",
        "status",
        "signal",
        "feedback_note",
        "updated_at",
      ],
      properties: {
        id: { type: "string" },
        pattern_key: { type: "string" },
        title: { type: "string" },
        hypothesis: { type: "string" },
        evidence_summary: { type: "string" },
        evidence_days: { type: "integer" },
        required_days: { type: "integer" },
        status: { type: "string" },
        signal: { type: "object" },
        started_at: { type: "string", format: "date-time" },
        ends_at: { type: "string", format: "date-time" },
        feedback_note: { type: "string" },
        updated_at: { type: "string", format: "date-time" },
      },
    },
    async normalize(args) {
      assertPositionals(args, 1);
      const experimentId = validateOpaqueId(
        args.positionals[0]!,
        "experiment_id",
      );
      const action = requiredOption(
        args,
        "--action",
      ).trim() as UndercurrentAction;
      if (!VALID_UNDERCURRENT_ACTIONS.has(action)) {
        throw invalidFlag(
          "--action",
          "invalid_value",
          "Expected try, dismiss, mute, or unmute.",
        );
      }
      const rawNote = option(args, "--note");
      let feedbackNote: string | undefined;
      if (rawNote !== undefined) {
        if ([...rawNote].length > 280) {
          throw invalidFlag(
            "--note",
            "out_of_range",
            "Feedback note must be at most 280 characters.",
          );
        }
        feedbackNote = rawNote;
      }
      return {
        input: {
          experiment_id: experimentId,
          action,
          ...(feedbackNote !== undefined
            ? { feedback_note: feedbackNote }
            : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/alchemy/undercurrents/act", {
          body: {
            ...(input as AlchemyApiComponents["schemas"]["AgentAlchemyUndercurrentActionRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: renderExperiment,
  },
];
