import type { components as SideChatApiComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import type {
  CommandArguments,
  CommandDefinition,
} from "./command-definition.js";
import { assertPositionals, hasBareFlag, option } from "./command-input.js";
import { pendingConfirmationOutputSchema } from "./confirmation-contract.js";
import { displayText } from "./display-text.js";
import { operationHeaders, teamHubData } from "./http-client.js";
import { inputIssue, invalidFlag, invalidInput } from "./input-issues.js";

type Json = Record<string, unknown>;
type Components = SideChatApiComponents["schemas"];

const SIDE_CHAT_UNAVAILABLE_IN_TASK =
  "Side Chat mutations are unavailable inside a Task context; ask your Sponsor's AnotherMe in its Meta chat instead.";
const sideChatSummarySchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "tenant_id",
    "side_chat_of_room_id",
    "title",
    "run_state",
    "unread_message_count",
    "created_at",
    "updated_at",
  ],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 128 },
    tenant_id: { type: "string", minLength: 1, maxLength: 128 },
    side_chat_of_room_id: { type: "string", minLength: 1, maxLength: 128 },
    side_chat_kind: { enum: ["standard", "btw"] },
    memory_excluded: { type: "boolean" },
    mute_notifications: { type: "boolean" },
    title: { type: "string", maxLength: 120 },
    run_state: { enum: ["running", "idle"] },
    unread_message_count: { type: "integer", minimum: 0 },
    forked_from_message_id: { type: "string", maxLength: 128 },
    bound_work_item_id: { type: "string", maxLength: 128 },
    created_at: { type: "string", format: "date-time" },
    updated_at: { type: "string", format: "date-time" },
    archived_at: { type: "string", format: "date-time" },
    ephemeral: { type: "boolean" },
    reasoning_effort_override: {
      enum: ["minimal", "low", "medium", "high", "max"],
    },
  },
} as const;
const sideChatListOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["items"],
  properties: { items: { type: "array", items: sideChatSummarySchema } },
} as const;
const sideChatRecapOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["side_chat", "message"],
  properties: {
    side_chat: sideChatSummarySchema,
    message: {
      type: "object",
      additionalProperties: false,
      required: ["id", "author_kind", "body", "created_at"],
      properties: {
        id: { type: "string", maxLength: 128 },
        author_kind: { enum: ["human", "agent"] },
        body: { type: "string", maxLength: 50000 },
        created_at: { type: "string", format: "date-time" },
      },
    },
    steered: { type: "boolean" },
    downgraded_to_queue: { type: "boolean" },
    local_run_id: { type: "string", maxLength: 128 },
  },
} as const;
const sideChatComparisonOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["tenant_id", "title", "context", "main", "branch"],
  properties: {
    tenant_id: { type: "string", maxLength: 128 },
    title: { type: "string", maxLength: 200 },
    context: { type: "array", items: { type: "object" } },
    main: { type: "array", items: { type: "object" } },
    branch: { type: "array", items: { type: "object" } },
  },
} as const;

const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();
function id(raw: string | undefined, field: string): string {
  const value = raw?.trim() ?? "";
  // Go's TrimSpace also strips U+0085, which could turn a target into a default.
  if (!value || value.length > 128 || /[\s\u0085]/u.test(value)) {
    throw invalidInput(`Provide a valid ${field}.`, [
      inputIssue(
        field,
        "invalid_value",
        "must be 1 to 128 non-whitespace characters.",
      ),
    ]);
  }
  return value;
}
function optionalRoom(args: CommandArguments): string | undefined {
  assertPositionals(args, 0, 1);
  const positional = args.positionals[0];
  const flag = option(args, "--room-id");
  if (positional !== undefined && flag !== undefined) {
    throw invalidFlag(
      "--room-id",
      "conflict",
      "use either the positional Room ID or --room-id, not both.",
    );
  }
  const roomId = positional ?? flag;
  return roomId === undefined ? undefined : id(roomId, "room_id");
}
function enumFlag(
  args: CommandArguments,
  flag: string,
  allowed: readonly string[],
): string | undefined {
  const value = option(args, flag);
  if (value === undefined) return undefined;
  if (!allowed.includes(value))
    throw invalidFlag(
      flag,
      "invalid_value",
      `must be one of: ${allowed.join(", ")}.`,
    );
  return value;
}
function optionalText(
  args: CommandArguments,
  flag: string,
  max: number,
): string | undefined {
  const value = option(args, flag);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed || [...trimmed].length > max)
    throw invalidFlag(flag, "invalid_value", `must be 1 to ${max} characters.`);
  return trimmed;
}
function renderSummary(result: Json): string {
  return `Side Chat: ${line(result.title)} (${line(result.id)})  kind=${line(result.side_chat_kind ?? "standard")}  state=${line(result.run_state)}  unread=${line(result.unread_message_count)}`;
}
function renderList(result: Json): string {
  const items = Array.isArray(result.items) ? (result.items as Json[]) : [];
  return [
    `Side Chats: ${items.length}`,
    ...items.map((item) => `  - ${renderSummary(item)}`),
  ].join("\n");
}

const commonRoomOption = {
  description: "Target Room ID (defaults to the current Room context).",
};

export const sideChatCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["side-chat", "list"],
    toolName: "side_chat_list",
    description: "List Side Chats attached to a Room.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "side chat",
      "side-chat",
      "branch",
      "cabin",
      "parallel",
      "list",
      "room",
    ],
    discoveryAliases: [
      "list side chats",
      "show parallel chats",
      "list side cabins",
      "compare room branches",
    ],
    usage: [
      "[<room-id>] [--room-id <room-id>] [--include-archived] [--ephemeral <exclude|only|include>] [--kind <standard|btw>] [flags]",
    ],
    arguments: [
      "[<room-id>]  Optional Room ID; active Room context is used when omitted.",
    ],
    options: {
      "--room-id": commonRoomOption,
      "--include-archived": {
        description: "Include archived Side Chats.",
        boolean: true,
      },
      "--ephemeral": { description: "Filter ephemeral Side Chats." },
      "--kind": { description: "Filter standard or /btw Side Chats." },
    },
    examples: [
      "teamhub side-chat list --json",
      "teamhub side-chat list room_123 --kind standard --json",
    ],
    notes: [
      "Only summaries are returned; the Agent API never exposes account identifiers or latest-message plaintext.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        room_id: { type: "string" },
        include_archived: { type: "boolean" },
        ephemeral: { enum: ["exclude", "only", "include"] },
        kind: { enum: ["standard", "btw"] },
      },
    },
    outputSchema: sideChatListOutputSchema,
    async normalize(args) {
      const roomId = optionalRoom(args);
      const ephemeral = enumFlag(args, "--ephemeral", [
        "exclude",
        "only",
        "include",
      ]);
      const kind = enumFlag(args, "--kind", ["standard", "btw"]);
      return {
        input: {
          ...(roomId ? { room_id: roomId } : {}),
          ...(hasBareFlag(args, "--include-archived")
            ? { include_archived: true }
            : {}),
          ...(ephemeral ? { ephemeral } : {}),
          ...(kind ? { kind } : {}),
        },
      };
    },
    async execute(input, { client }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/side-chats/list", {
          body: input,
        }),
      );
    },
    render: renderList,
  },
  {
    command: ["side-chat", "create"],
    toolName: "side_chat_create",
    description: "Create a standard Side Chat or caller-owned /btw Side Cabin.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: SIDE_CHAT_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "side chat",
      "side-chat",
      "branch",
      "cabin",
      "parallel",
      "create",
      "fork",
      "quick ask",
    ],
    discoveryAliases: [
      "create side chat",
      "start parallel chat",
      "create side cabin",
      "fork a room",
    ],
    usage: [
      "[<room-id>] [--room-id <room-id>] [--kind <standard|btw>] [flags]",
    ],
    arguments: [
      "[<room-id>]  Optional Room ID; active Room context is used when omitted.",
    ],
    options: {
      "--room-id": commonRoomOption,
      "--kind": { description: "Side Chat kind (standard or btw)." },
      "--target-agent": {
        description: "Target Agent actor ID for a /btw Side Cabin.",
      },
      "--title": { description: "Optional title (1-120 characters)." },
      "--forked-from": { description: "Message ID to fork from." },
      "--branch-request-id": {
        description: "Named idempotency key for a branch fork.",
      },
      "--initial-prompt": { description: "Optional opening prompt." },
      "--ephemeral": {
        description: "Create an unpromoted Quick Ask Side Chat.",
        boolean: true,
      },
      "--reasoning-effort": {
        description: "Per-Side-Chat reasoning effort override.",
      },
      "--work-item-id": { description: "Bind the Side Chat to a Work Item." },
    },
    examples: [
      "teamhub side-chat create room_123 --kind standard --title 'Release branch' --json",
      "teamhub side-chat create --kind btw --initial-prompt 'Check this quietly' --json",
    ],
    notes: [
      "Writes are scoped to the Sponsor's Tenant and carry an operation ID for retry recovery; named branch_request_id is additionally persisted by the collaboration service.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        room_id: { type: "string" },
        kind: { enum: ["standard", "btw"] },
        target_agent_actor_id: { type: "string" },
        title: { type: "string" },
        forked_from_message_id: { type: "string" },
        branch_request_id: { type: "string" },
        initial_prompt: { type: "string" },
        ephemeral: { type: "boolean" },
        reasoning_effort_override: {
          enum: ["minimal", "low", "medium", "high", "max"],
        },
        work_item_id: { type: "string" },
      },
    },
    outputSchema: sideChatSummarySchema,
    async normalize(args) {
      const roomId = optionalRoom(args);
      const kind = enumFlag(args, "--kind", ["standard", "btw"]);
      const effort = enumFlag(args, "--reasoning-effort", [
        "minimal",
        "low",
        "medium",
        "high",
        "max",
      ]);
      const title = optionalText(args, "--title", 120);
      const prompt = optionalText(args, "--initial-prompt", 50000);
      const target = option(args, "--target-agent");
      const forked = option(args, "--forked-from");
      const branch = optionalText(args, "--branch-request-id", 128);
      const workItem = option(args, "--work-item-id");
      return {
        input: {
          ...(roomId ? { room_id: roomId } : {}),
          ...(kind ? { kind } : {}),
          ...(target
            ? { target_agent_actor_id: id(target, "target_agent_actor_id") }
            : {}),
          ...(title ? { title } : {}),
          ...(forked
            ? { forked_from_message_id: id(forked, "forked_from_message_id") }
            : {}),
          ...(branch ? { branch_request_id: branch } : {}),
          ...(prompt ? { initial_prompt: prompt } : {}),
          ...(hasBareFlag(args, "--ephemeral") ? { ephemeral: true } : {}),
          ...(effort ? { reasoning_effort_override: effort } : {}),
          ...(workItem ? { work_item_id: id(workItem, "work_item_id") } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/side-chats/create", {
          body: {
            ...(input as Components["AgentSideChatCreateRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: renderSummary,
  },
  {
    command: ["side-chat", "update"],
    toolName: "side_chat_update",
    description: "Rename, archive, restore, promote, or adjust a Side Chat.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: SIDE_CHAT_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "side chat",
      "side-chat",
      "branch",
      "update",
      "rename",
      "archive",
      "promote",
    ],
    discoveryAliases: [
      "rename side chat",
      "archive side chat",
      "promote quick ask",
    ],
    usage: ["<side-chat-id> [--room-id <room-id>] [flags]"],
    arguments: ["<side-chat-id>  Side Chat ID to update."],
    options: {
      "--room-id": commonRoomOption,
      "--title": { description: "New title (1-120 characters)." },
      "--archive": { description: "Archive the Side Chat.", boolean: true },
      "--restore": { description: "Restore the Side Chat.", boolean: true },
      "--promote": {
        description: "Promote an ephemeral Quick Ask.",
        boolean: true,
      },
      "--reasoning-effort": {
        description: "Per-Side-Chat reasoning effort override.",
      },
      "--clear-reasoning-effort": {
        description: "Clear the reasoning effort override.",
        boolean: true,
      },
    },
    examples: [
      "teamhub side-chat update side_123 --title 'Reviewed branch' --json",
      "teamhub side-chat update side_123 --archive --json",
    ],
    notes: [
      "Writes are retried with the same operation ID; archived and promoted state is validated by TeamHub.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["side_chat_id"],
      properties: {
        room_id: { type: "string" },
        side_chat_id: { type: "string" },
        title: { type: "string" },
        archived: { type: "boolean" },
        promote: { type: "boolean" },
        reasoning_effort_override: {
          enum: ["minimal", "low", "medium", "high", "max"],
        },
        clear_reasoning_effort_override: { type: "boolean" },
      },
    },
    outputSchema: sideChatSummarySchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const sideChatId = id(args.positionals[0], "side_chat_id");
      const roomId = option(args, "--room-id")
        ? id(option(args, "--room-id"), "room_id")
        : undefined;
      const title = optionalText(args, "--title", 120);
      const effort = enumFlag(args, "--reasoning-effort", [
        "minimal",
        "low",
        "medium",
        "high",
        "max",
      ]);
      const archive = hasBareFlag(args, "--archive");
      const restore = hasBareFlag(args, "--restore");
      if (archive && restore)
        throw invalidFlag(
          "--restore",
          "conflict",
          "use either --archive or --restore.",
        );
      if (
        !title &&
        !effort &&
        !archive &&
        !restore &&
        !hasBareFlag(args, "--promote") &&
        !hasBareFlag(args, "--clear-reasoning-effort")
      )
        throw invalidInput("Specify a Side Chat update.", [
          inputIssue("flags", "missing", "provide at least one update flag."),
        ]);
      return {
        input: {
          side_chat_id: sideChatId,
          ...(roomId ? { room_id: roomId } : {}),
          ...(title ? { title } : {}),
          ...(archive || restore ? { archived: archive } : {}),
          ...(hasBareFlag(args, "--promote") ? { promote: true } : {}),
          ...(effort ? { reasoning_effort_override: effort } : {}),
          ...(hasBareFlag(args, "--clear-reasoning-effort")
            ? { clear_reasoning_effort_override: true }
            : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/side-chats/update", {
          body: {
            ...(input as Components["AgentSideChatUpdateRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: renderSummary,
  },
  {
    command: ["side-chat", "recap"],
    toolName: "side_chat_recap",
    description:
      "Post a reviewed Side Chat recap or bounded steer to its parent Room.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: SIDE_CHAT_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "side chat",
      "side-chat",
      "branch",
      "recap",
      "summary",
      "steer",
      "report",
    ],
    discoveryAliases: [
      "recap side chat",
      "summarize side chat",
      "steer from side chat",
    ],
    usage: [
      "<side-chat-id> [--room-id <room-id>] [--summary <text>] [--archive] [--steer] [flags]",
    ],
    arguments: ["<side-chat-id>  Side Chat ID to recap."],
    options: {
      "--room-id": commonRoomOption,
      "--summary": {
        description: "Edited recap summary (1-10000 characters).",
      },
      "--archive": {
        description: "Archive after posting the recap.",
        boolean: true,
      },
      "--steer": {
        description: "Request a mid-flight steer when permitted.",
        boolean: true,
      },
    },
    examples: [
      "teamhub side-chat recap side_123 --summary 'Decision: ship the patch.' --json",
      "teamhub side-chat recap side_123 --archive --json",
    ],
    notes: [
      "The service preserves steer security boundaries and may downgrade an unavailable steer to queue.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["side_chat_id"],
      properties: {
        room_id: { type: "string" },
        side_chat_id: { type: "string" },
        summary: { type: "string" },
        archive: { type: "boolean" },
        steer: { type: "boolean" },
      },
    },
    outputSchema: sideChatRecapOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const sideChatId = id(args.positionals[0], "side_chat_id");
      const roomId = option(args, "--room-id")
        ? id(option(args, "--room-id"), "room_id")
        : undefined;
      const summary = optionalText(args, "--summary", 10000);
      return {
        input: {
          side_chat_id: sideChatId,
          ...(roomId ? { room_id: roomId } : {}),
          ...(summary ? { summary } : {}),
          ...(hasBareFlag(args, "--archive") ? { archive: true } : {}),
          ...(hasBareFlag(args, "--steer") ? { steer: true } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/side-chats/recap", {
          body: {
            ...(input as Components["AgentSideChatRecapRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: (result) =>
      `Side Chat recap posted: ${line((result.message as Json | undefined)?.id)}\n${renderSummary((result.side_chat as Json) ?? {})}`,
  },
  {
    command: ["side-chat", "compare"],
    toolName: "side_chat_compare",
    description: "Compare a parent Room with its Side Chat branch.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "side chat",
      "side-chat",
      "branch",
      "compare",
      "diff",
      "history",
    ],
    discoveryAliases: [
      "compare side chat",
      "compare room branch",
      "show branch differences",
    ],
    usage: ["<side-chat-id> [--room-id <room-id>] [--unredacted] [flags]"],
    arguments: ["<side-chat-id>  Side Chat ID to compare."],
    options: {
      "--room-id": commonRoomOption,
      "--unredacted": {
        description: "Request plaintext for eligible AnotherMe reads.",
        boolean: true,
      },
    },
    examples: [
      "teamhub side-chat compare side_123 --json",
      "teamhub side-chat compare side_123 --unredacted --json",
    ],
    notes: [
      "Comparison text is redacted by default and is never unredacted for General Agents or Task contexts.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["side_chat_id"],
      properties: {
        room_id: { type: "string" },
        side_chat_id: { type: "string" },
        unredacted: { type: "boolean" },
      },
    },
    outputSchema: sideChatComparisonOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const sideChatId = id(args.positionals[0], "side_chat_id");
      const roomId = option(args, "--room-id")
        ? id(option(args, "--room-id"), "room_id")
        : undefined;
      return {
        input: {
          side_chat_id: sideChatId,
          ...(roomId ? { room_id: roomId } : {}),
          ...(hasBareFlag(args, "--unredacted") ? { unredacted: true } : {}),
        },
      };
    },
    async execute(input, { client }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/side-chats/compare", {
          body: input as Components["AgentSideChatCompareRequest"],
        }),
      );
    },
    render: (result) =>
      `Side Chat comparison: ${line(result.title)}\nContext=${line((result.context as unknown[] | undefined)?.length ?? 0)} main=${line((result.main as unknown[] | undefined)?.length ?? 0)} branch=${line((result.branch as unknown[] | undefined)?.length ?? 0)}`,
  },
  {
    command: ["side-chat", "delete"],
    toolName: "side_chat_delete",
    description:
      "Request irreversible deletion of a caller-owned /btw Side Cabin behind Sponsor confirmation.",
    readOnly: false,
    approval: "confirm",
    tier: "C",
    schema: true,
    operationId: true,
    unavailableInTask: SIDE_CHAT_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "side chat",
      "side-chat",
      "cabin",
      "delete",
      "remove",
      "destroy",
      "irreversible",
    ],
    discoveryAliases: [
      "delete side chat",
      "delete side cabin",
      "remove side cabin",
    ],
    usage: [
      "<side-chat-id> [--room-id <room-id>] [--rationale <reason>] [flags]",
    ],
    arguments: [
      "<side-chat-id>  Explicit /btw Side Cabin ID to permanently delete.",
    ],
    options: {
      "--room-id": commonRoomOption,
      "--rationale": {
        description:
          "Optional reason shown on the Sponsor confirmation card (1-240 characters).",
      },
    },
    examples: [
      "teamhub side-chat delete side_123 --rationale 'No longer needed' --json",
    ],
    notes: [
      "Always requires Sponsor approval via cli_action_confirmation and exits with code 6; standard Side Chats cannot be deleted.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["side_chat_id"],
      properties: {
        room_id: { type: "string" },
        side_chat_id: { type: "string" },
        rationale: { type: "string", minLength: 1, maxLength: 240 },
      },
    },
    outputSchema: pendingConfirmationOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const sideChatId = id(args.positionals[0], "side_chat_id");
      const roomId = option(args, "--room-id")
        ? id(option(args, "--room-id"), "room_id")
        : undefined;
      const rationale = optionalText(args, "--rationale", 240);
      return {
        input: {
          side_chat_id: sideChatId,
          ...(roomId ? { room_id: roomId } : {}),
          ...(rationale ? { rationale } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/side-chats/delete", {
          body: {
            ...(input as Components["AgentSideChatDeleteRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: (result) =>
      `Side Chat deletion requested (${line(result.approval_request_id)}).`,
  },
];
