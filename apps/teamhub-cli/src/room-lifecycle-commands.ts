import type { components as RoomLifecycleApiComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import type {
  CommandArguments,
  CommandDefinition,
} from "./command-definition.js";
import { assertPositionals, option, values } from "./command-input.js";
import { pendingConfirmationOutputSchema } from "./confirmation-contract.js";
import { displayText } from "./display-text.js";
import {
  dryRunCommandOptions,
  dryRunInputSchemaProperties,
  isDryRunPlanResult,
  parseDryRunFlags,
  renderDryRunPlan,
  withDryRunOutputSchema,
} from "./dry-run-contract.js";
import { operationHeaders, teamHubData } from "./http-client.js";
import {
  conflictingFlags,
  inputIssue,
  invalidFlag,
  invalidInput,
} from "./input-issues.js";

type Json = Record<string, unknown>;

const ROOM_LIFECYCLE_UNAVAILABLE_IN_TASK =
  "Room lifecycle mutations are unavailable inside a Task context; ask your Sponsor's AnotherMe in its Meta chat instead.";

const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

function validateRoomId(raw: string, path: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /\s/u.test(trimmed)) {
    throw invalidInput("Provide a valid Room ID of 1 to 128 characters.", [
      inputIssue(
        path,
        "invalid_value",
        "must be 1 to 128 non-whitespace characters.",
      ),
    ]);
  }
  return trimmed;
}

const ROUTINE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;

function parsePauseRoutineFlags(args: CommandArguments): {
  readonly keep_routines_paused?: true;
  readonly pause_routine_ids?: readonly string[];
} {
  const keepPaused = option(args, "--keep-routines-paused") !== undefined;
  const rawPauseIds = values(args, "--pause-routine");
  if (keepPaused && rawPauseIds.length > 0)
    throw conflictingFlags(["--keep-routines-paused", "--pause-routine"]);
  if (rawPauseIds.length > 200)
    throw invalidFlag(
      "--pause-routine",
      "out_of_range",
      "specify at most 200 routine IDs.",
    );
  const seen = new Set<string>();
  const pauseIds: string[] = [];
  for (const raw of rawPauseIds) {
    const id = raw.trim();
    if (!ROUTINE_ID_PATTERN.test(id))
      throw invalidFlag(
        "--pause-routine",
        "invalid_value",
        "must be 1 to 128 ASCII identifier characters.",
      );
    if (!seen.has(id)) {
      seen.add(id);
      pauseIds.push(id);
    }
  }
  return {
    ...(keepPaused ? { keep_routines_paused: true as const } : {}),
    ...(pauseIds.length > 0 ? { pause_routine_ids: pauseIds } : {}),
  };
}

function parseOptionalRoomSelector(args: CommandArguments): string | undefined {
  if (args.positionals.length > 1) {
    assertPositionals(args, 1);
  }
  const positional = args.positionals[0];
  const flagRoom = option(args, "--room-id");
  if (positional !== undefined && flagRoom !== undefined) {
    throw conflictingFlags(["<room-id>", "--room-id"]);
  }
  if (positional !== undefined) {
    return validateRoomId(positional, "room_id");
  }
  if (flagRoom !== undefined) {
    return validateRoomId(flagRoom, "--room-id");
  }
  return undefined;
}

const actorSummarySchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "kind", "display_name"],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 128 },
    kind: { type: "string", minLength: 1, maxLength: 32 },
    display_name: { type: "string", maxLength: 200 },
  },
} as const;

const roomDetailOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "tenant_id",
    "name",
    "kind",
    "archived",
    "created_at",
    "updated_at",
  ],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 128 },
    tenant_id: { type: "string", minLength: 1, maxLength: 128 },
    name: { type: "string", maxLength: 200 },
    description: { type: "string", maxLength: 2000 },
    kind: { enum: ["room", "direct", "thread"] },
    archived: { type: "boolean" },
    archived_at: { type: "string", format: "date-time" },
    parent_room_id: { type: "string", minLength: 1, maxLength: 128 },
    root_message_id: { type: "string", minLength: 1, maxLength: 128 },
    side_chat_of_room_id: { type: "string", minLength: 1, maxLength: 128 },
    side_chat_kind: { type: "string", maxLength: 32 },
    channel: { type: "string", maxLength: 64 },
    participation: { type: "string", maxLength: 32 },
    created_by: actorSummarySchema,
    direct_peer: actorSummarySchema,
    direct_peer_active: { type: "boolean" },
    direct_peer_archived: { type: "boolean" },
    snapshot_room_seq: { type: "integer", minimum: 0 },
    created_at: { type: "string", format: "date-time" },
    updated_at: { type: "string", format: "date-time" },
  },
} as const;

function renderRoomDetail(result: Json): string {
  const archived =
    result.archived === true
      ? `archived (${line(result.archived_at)})`
      : "active";
  const lines = [
    `Room: ${line(result.name)} (${line(result.id)})  kind=${line(result.kind)}  status=${archived}`,
  ];
  if (typeof result.description === "string" && result.description.trim()) {
    lines.push(`Description: ${line(result.description)}`);
  }
  if (typeof result.parent_room_id === "string") {
    lines.push(`Parent room: ${line(result.parent_room_id)}`);
  }
  if (result.direct_peer && typeof result.direct_peer === "object") {
    const peer = result.direct_peer as Json;
    lines.push(
      `Direct peer: ${line(peer.display_name)} (${line(peer.id)} [${line(peer.kind)}])`,
    );
  }
  if (typeof result.participation === "string") {
    lines.push(`Participation: ${line(result.participation)}`);
  }
  return lines.join("\n");
}

export const roomLifecycleCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["room", "get"],
    toolName: "room_get",
    description:
      "Read a Room's metadata, description, subtype, and archive state (defaults to the current Room).",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "room",
      "get",
      "show",
      "info",
      "metadata",
      "details",
      "archive",
      "status",
    ],
    discoveryAliases: [
      "show room",
      "room info",
      "room details",
      "get room metadata",
    ],
    usage: ["[<room-id>] [--room-id <room-id>] [flags]"],
    arguments: [
      "[<room-id>]  Optional Room ID; defaults to the current Room context when omitted.",
    ],
    options: {
      "--room-id": {
        description: "Target Room ID (defaults to the current Room context).",
      },
    },
    examples: ["teamhub room get --json", "teamhub room get room_123 --json"],
    notes: [
      "Scoped strictly to your Sponsor's active Tenant; Rooms in other Tenants are reported as not found.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        room_id: { type: "string", minLength: 1, maxLength: 128 },
      },
    },
    outputSchema: roomDetailOutputSchema,
    async normalize(args) {
      const roomId = parseOptionalRoomSelector(args);
      return {
        input: {
          ...(roomId !== undefined ? { room_id: roomId } : {}),
        },
      };
    },
    async execute(input, { client }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/rooms/get", {
          body: input,
        }),
      );
    },
    render: renderRoomDetail,
  },
  {
    command: ["room", "update"],
    toolName: "room_update",
    description:
      "Rename a Room or update its description for its owner (defaults to the current Room).",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: ROOM_LIFECYCLE_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "room",
      "update",
      "rename",
      "edit",
      "title",
      "description",
      "metadata",
    ],
    discoveryAliases: [
      "rename room",
      "edit room",
      "update room description",
      "change room name",
    ],
    usage: [
      "[<room-id>] [--room-id <room-id>] [--name <name>] [--description <desc>] [--dry-run] [--expected-version <token>] [flags]",
    ],
    arguments: [
      "[<room-id>]  Optional Room ID; defaults to the current Room context when omitted.",
    ],
    options: {
      "--room-id": {
        description: "Target Room ID (defaults to the current Room context).",
      },
      "--name": {
        description: "New Room display name (1-120 characters).",
      },
      "--description": {
        description: "New Room description (0-2000 characters).",
      },
      ...dryRunCommandOptions,
    },
    examples: [
      'teamhub room update room_123 --name "Release Ops" --description "Daily release checklist" --dry-run --json',
      'teamhub room update room_123 --name "Release Ops" --description "Daily release checklist" --expected-version roomupd1:0123456789abcdef --json',
      'teamhub room update --name "Sprint Planning" --json',
    ],
    notes: [
      "Requires Room owner authority; Direct Rooms, Channel Rooms, and Threads cannot have their metadata changed.",
      "Supports Plan -> Verify -> Apply via --dry-run and --expected-version (returns HTTP 409 version_conflict on state drift).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        room_id: { type: "string", minLength: 1, maxLength: 128 },
        name: { type: "string", minLength: 1, maxLength: 120 },
        description: { type: "string", maxLength: 2000 },
        ...dryRunInputSchemaProperties,
      },
    },
    outputSchema: withDryRunOutputSchema(roomDetailOutputSchema),
    async normalize(args) {
      const roomId = parseOptionalRoomSelector(args);
      const rawName = option(args, "--name");
      const rawDescription = option(args, "--description");
      const dryRunFlags = parseDryRunFlags(args);
      if (rawName === undefined && rawDescription === undefined) {
        throw invalidInput(
          "Provide --name or --description to update the Room.",
          [
            inputIssue(
              "--name",
              "missing",
              "specify at least one of --name or --description.",
            ),
          ],
        );
      }
      let name: string | undefined;
      if (rawName !== undefined) {
        const trimmed = rawName.trim();
        if (!trimmed || [...trimmed].length > 120) {
          throw invalidFlag(
            "--name",
            "invalid_value",
            "must be 1 to 120 characters.",
          );
        }
        name = trimmed;
      }
      if (rawDescription !== undefined && [...rawDescription].length > 2000) {
        throw invalidFlag(
          "--description",
          "invalid_value",
          "must be at most 2000 characters.",
        );
      }
      return {
        input: {
          ...(roomId !== undefined ? { room_id: roomId } : {}),
          ...(name !== undefined ? { name } : {}),
          ...(rawDescription !== undefined
            ? { description: rawDescription }
            : {}),
          ...dryRunFlags,
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/rooms/update", {
          body: {
            ...(input as RoomLifecycleApiComponents["schemas"]["AgentRoomUpdateRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return isDryRunPlanResult(result)
        ? renderDryRunPlan(result, { command: ["room", "update"] })
        : renderRoomDetail(result);
    },
  },
  {
    command: ["room", "archive"],
    toolName: "room_archive",
    description:
      "Archive a Room for its owner so it becomes read-only and leaves the active list (defaults to the current Room).",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: ROOM_LIFECYCLE_UNAVAILABLE_IN_TASK,
    discoveryTags: ["room", "archive", "close", "freeze", "hide"],
    discoveryAliases: ["archive room", "freeze room", "close group chat"],
    usage: [
      "[<room-id>] [--room-id <room-id>] [--dry-run] [--expected-version <token>] [flags]",
    ],
    arguments: [
      "[<room-id>]  Optional Room ID; defaults to the current Room context when omitted.",
    ],
    options: {
      "--room-id": {
        description: "Target Room ID (defaults to the current Room context).",
      },
      ...dryRunCommandOptions,
    },
    examples: [
      "teamhub room archive room_123 --dry-run --json",
      "teamhub room archive room_123 --expected-version roomarc1:0123456789abcdef --json",
      "teamhub room archive --json",
    ],
    notes: [
      "Idempotent: archiving an already-archived Room preserves its original archived_at timestamp.",
      "Work Rooms, Threads, and active Direct Rooms cannot be archived directly.",
      "Supports Plan -> Verify -> Apply via --dry-run and --expected-version (returns HTTP 409 version_conflict on state drift).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["archived"],
      properties: {
        room_id: { type: "string", minLength: 1, maxLength: 128 },
        archived: { const: true },
        ...dryRunInputSchemaProperties,
      },
    },
    outputSchema: withDryRunOutputSchema(roomDetailOutputSchema),
    async normalize(args) {
      const roomId = parseOptionalRoomSelector(args);
      const dryRunFlags = parseDryRunFlags(args);
      return {
        input: {
          ...(roomId !== undefined ? { room_id: roomId } : {}),
          archived: true,
          ...dryRunFlags,
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/rooms/archive", {
          body: {
            ...(input as RoomLifecycleApiComponents["schemas"]["AgentRoomArchiveRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return isDryRunPlanResult(result)
        ? renderDryRunPlan(result, { command: ["room", "archive"] })
        : renderRoomDetail(result);
    },
  },
  {
    command: ["room", "unarchive"],
    toolName: "room_unarchive",
    description:
      "Restore an archived Room for its owner (defaults to the current Room).",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: ROOM_LIFECYCLE_UNAVAILABLE_IN_TASK,
    discoveryTags: ["room", "unarchive", "restore", "reopen", "activate"],
    discoveryAliases: ["unarchive room", "restore room", "reopen room"],
    usage: [
      "[<room-id>] [--room-id <room-id>] [--keep-routines-paused | --pause-routine <id>...] [--dry-run] [--expected-version <token>] [flags]",
    ],
    arguments: [
      "[<room-id>]  Optional Room ID; defaults to the current Room context when omitted.",
    ],
    options: {
      "--room-id": {
        description: "Target Room ID (defaults to the current Room context).",
      },
      "--keep-routines-paused": {
        description:
          "Restore the Room while keeping all associated Routines paused.",
        boolean: true,
      },
      "--pause-routine": {
        description:
          "Routine ID in this Room to keep paused on restore (repeatable, up to 200).",
        repeatable: true,
      },
      ...dryRunCommandOptions,
    },
    examples: [
      "teamhub room unarchive room_123 --dry-run --json",
      "teamhub room unarchive room_123 --keep-routines-paused --json",
      "teamhub room unarchive room_123 --pause-routine routine_1 --pause-routine routine_2 --json",
    ],
    notes: [
      "Idempotent: restoring an active Room returns its current state.",
      "Use --keep-routines-paused or repeatable --pause-routine <id> to keep Routines paused atomically on restore.",
      "Supports Plan -> Verify -> Apply via --dry-run and --expected-version (returns HTTP 409 version_conflict on state drift).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["archived"],
      properties: {
        room_id: { type: "string", minLength: 1, maxLength: 128 },
        archived: { const: false },
        keep_routines_paused: { type: "boolean" },
        pause_routine_ids: {
          type: "array",
          maxItems: 200,
          items: { type: "string", minLength: 1, maxLength: 128 },
        },
        ...dryRunInputSchemaProperties,
      },
    },
    outputSchema: withDryRunOutputSchema(roomDetailOutputSchema),
    async normalize(args) {
      const roomId = parseOptionalRoomSelector(args);
      const dryRunFlags = parseDryRunFlags(args);
      const routineFlags = parsePauseRoutineFlags(args);
      return {
        input: {
          ...(roomId !== undefined ? { room_id: roomId } : {}),
          archived: false,
          ...routineFlags,
          ...dryRunFlags,
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/rooms/archive", {
          body: {
            ...(input as RoomLifecycleApiComponents["schemas"]["AgentRoomArchiveRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return isDryRunPlanResult(result)
        ? renderDryRunPlan(result, { command: ["room", "unarchive"] })
        : renderRoomDetail(result);
    },
  },
  {
    command: ["room", "delete"],
    toolName: "room_delete",
    description:
      "Request irreversible Room deletion behind a Sponsor confirmation card (Tier C, exits with code 6).",
    readOnly: false,
    approval: "confirm",
    tier: "C",
    schema: true,
    operationId: true,
    unavailableInTask: ROOM_LIFECYCLE_UNAVAILABLE_IN_TASK,
    discoveryTags: ["room", "delete", "remove", "destroy", "irreversible"],
    discoveryAliases: ["delete room", "remove room", "destroy group chat"],
    usage: [
      "<room-id> [--rationale <reason>] [--dry-run] [--expected-version <token>] [flags]",
    ],
    arguments: [
      "<room-id>  Explicit Room ID to permanently delete (never defaults to the current Room).",
    ],
    options: {
      "--rationale": {
        description:
          "Optional short reason shown on the Sponsor confirmation card (1-240 characters).",
      },
      ...dryRunCommandOptions,
    },
    examples: [
      "teamhub room delete room_old --dry-run --json",
      'teamhub room delete room_old --rationale "Project completed and archived" --expected-version roomv1:0123456789abcdef --json',
    ],
    notes: [
      "Always requires explicit Sponsor approval via a cli_action_confirmation card and exits with code 6.",
      "Pre-flight checks reject non-owners, Work Rooms, Threads, active Direct/Channel Rooms, and Rooms with pending creation cards before posting a card.",
      "Use --dry-run to inspect the deletion plan and state version without creating a confirmation card (exits with code 0); pass --expected-version on apply to enforce TOCTOU.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["room_id"],
      properties: {
        room_id: { type: "string", minLength: 1, maxLength: 128 },
        rationale: { type: "string", minLength: 1, maxLength: 240 },
        ...dryRunInputSchemaProperties,
      },
    },
    outputSchema: withDryRunOutputSchema(pendingConfirmationOutputSchema),
    async normalize(args) {
      assertPositionals(args, 1);
      const roomId = validateRoomId(args.positionals[0]!, "room_id");
      const dryRunFlags = parseDryRunFlags(args);
      const rawRationale = option(args, "--rationale");
      let rationale: string | undefined;
      if (rawRationale !== undefined) {
        const trimmed = rawRationale.trim();
        if (!trimmed || [...trimmed].length > 240) {
          throw invalidFlag(
            "--rationale",
            "invalid_value",
            "must be 1 to 240 characters.",
          );
        }
        rationale = trimmed;
      }
      return {
        input: {
          room_id: roomId,
          ...(rationale !== undefined ? { rationale } : {}),
          ...dryRunFlags,
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/rooms/delete", {
          body: {
            ...(input as RoomLifecycleApiComponents["schemas"]["AgentRoomDeleteRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return isDryRunPlanResult(result)
        ? renderDryRunPlan(result, { command: ["room", "delete"] })
        : `Room deletion requested (${line(result.approval_request_id)}).`;
    },
  },
];
