import type { components as SidebarApiComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import type {
  CommandArguments,
  CommandDefinition,
} from "./command-definition.js";
import { assertPositionals, option, values } from "./command-input.js";
import { displayText } from "./display-text.js";
import { operationHeaders, teamHubData } from "./http-client.js";
import {
  conflictingFlags,
  inputIssue,
  invalidFlag,
  invalidInput,
} from "./input-issues.js";

type Json = Record<string, unknown>;
type SortMode = SidebarApiComponents["schemas"]["AgentSidebarSortMode"];

const SORT_MODES = new Set<SortMode>(["default", "running-first", "manual"]);

const SIDEBAR_UNAVAILABLE_IN_TASK =
  "Sidebar mutations are unavailable inside a Task context; ask your Sponsor's AnotherMe in its Meta chat instead.";

const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

const hasFlag = (args: CommandArguments, name: string) =>
  args.options[name] !== undefined;

function parseIdList(
  args: CommandArguments,
  flag: string,
  maxItems = 500,
): string[] {
  const rawValues = values(args, flag);
  const items: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawValues) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) {
        throw invalidFlag(flag, "invalid_value", "must not contain empty IDs.");
      }
      if (trimmed.length > 128) {
        throw invalidFlag(
          flag,
          "invalid_value",
          "each identifier must be 1 to 128 characters.",
        );
      }
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        items.push(trimmed);
      }
    }
  }
  if (items.length > maxItems) {
    throw invalidFlag(
      flag,
      "out_of_range",
      `must specify at most ${maxItems} unique identifiers.`,
    );
  }
  return items;
}

function parseGroupName(raw: string, field = "name"): string {
  const trimmed = raw.trim();
  const runeCount = [...trimmed].length;
  if (!trimmed || runeCount > 48) {
    throw invalidInput("Provide a group name of 1 to 48 characters.", [
      inputIssue(field, "invalid_value", "must be 1 to 48 characters."),
    ]);
  }
  return trimmed;
}

function parseGroupSelector(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || [...trimmed].length > 64) {
    throw invalidInput(
      "Provide a sidebar group ID or name of 1 to 64 characters.",
      [inputIssue("group", "invalid_value", "must be 1 to 64 characters.")],
    );
  }
  return trimmed;
}

const roomSummarySchema = {
  type: "object",
  additionalProperties: false,
  required: ["room_id", "name", "kind", "pinned"],
  properties: {
    room_id: { type: "string", minLength: 1, maxLength: 128 },
    name: { type: "string", maxLength: 200 },
    kind: { enum: ["direct", "group", "thread"] },
    direct_agent_actor_id: { type: "string", minLength: 1, maxLength: 128 },
    pinned: { type: "boolean" },
  },
} as const;

const customSectionSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "name", "room_ids", "collapsed", "rooms"],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 64 },
    name: { type: "string", minLength: 1, maxLength: 48 },
    room_ids: {
      type: "array",
      maxItems: 500,
      items: { type: "string", minLength: 1, maxLength: 128 },
    },
    collapsed: { type: "boolean" },
    rooms: {
      type: "array",
      maxItems: 500,
      items: roomSummarySchema,
    },
  },
} as const;

const sidebarOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "sort_mode",
    "pinned_order",
    "manual_order",
    "custom_sections",
    "collapsed_sections",
    "pinned_rooms",
    "ungrouped_rooms",
  ],
  properties: {
    sort_mode: { enum: ["default", "running-first", "manual"] },
    pinned_order: {
      type: "array",
      maxItems: 500,
      items: { type: "string", minLength: 1, maxLength: 128 },
    },
    manual_order: {
      type: "array",
      maxItems: 500,
      items: { type: "string", minLength: 1, maxLength: 128 },
    },
    custom_sections: {
      type: "array",
      maxItems: 50,
      items: customSectionSchema,
    },
    collapsed_sections: {
      type: "object",
      additionalProperties: { type: "boolean" },
    },
    pinned_rooms: {
      type: "array",
      maxItems: 500,
      items: roomSummarySchema,
    },
    ungrouped_rooms: {
      type: "array",
      maxItems: 500,
      items: roomSummarySchema,
    },
    updated_at: { type: "string", format: "date-time" },
    replayed: { type: "boolean" },
    affected_section_id: { type: "string", minLength: 1, maxLength: 64 },
    resolved_room_ids: {
      type: "array",
      maxItems: 500,
      items: { type: "string", minLength: 1, maxLength: 128 },
    },
  },
} as const;

function renderRoomItem(room: Json): string {
  const kind = line(room.kind);
  const name = line(room.name) || line(room.room_id);
  const agent =
    typeof room.direct_agent_actor_id === "string" &&
    room.direct_agent_actor_id.length > 0
      ? ` agent=${line(room.direct_agent_actor_id)}`
      : "";
  return `    - ${name} (${line(room.room_id)} [${kind}]${agent})`;
}

function renderSidebarOrganization(result: Json): string {
  const sections = Array.isArray(result.custom_sections)
    ? (result.custom_sections as Json[])
    : [];
  const pinnedRooms = Array.isArray(result.pinned_rooms)
    ? (result.pinned_rooms as Json[])
    : [];
  const ungroupedRooms = Array.isArray(result.ungrouped_rooms)
    ? (result.ungrouped_rooms as Json[])
    : [];
  const lines = [
    `Sidebar: sort=${line(result.sort_mode)}  groups=${sections.length}  pinned=${pinnedRooms.length}  ungrouped=${ungroupedRooms.length}${result.replayed === true ? "  (replayed)" : ""}`,
  ];
  if (typeof result.affected_section_id === "string") {
    lines.push(`Affected group: ${line(result.affected_section_id)}`);
  }
  if (pinnedRooms.length > 0) {
    lines.push("Pinned:");
    for (const room of pinnedRooms) lines.push(renderRoomItem(room));
  }
  if (sections.length > 0) {
    lines.push("Custom groups:");
    for (const section of sections) {
      const collapsed = section.collapsed === true ? " [collapsed]" : "";
      const rooms = Array.isArray(section.rooms)
        ? (section.rooms as Json[])
        : [];
      const roomIds = Array.isArray(section.room_ids)
        ? (section.room_ids as string[])
        : [];
      lines.push(
        `  ${line(section.name)} (${line(section.id)}, ${roomIds.length} room(s))${collapsed}`,
      );
      for (const room of rooms) lines.push(renderRoomItem(room));
    }
  }
  if (ungroupedRooms.length > 0) {
    lines.push("Ungrouped rooms:");
    for (const room of ungroupedRooms) lines.push(renderRoomItem(room));
  }
  return lines.join("\n");
}

export const sidebarCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["sidebar", "show"],
    toolName: "sidebar_organization_get",
    description:
      "Read your Sponsor's sidebar sort mode, pinned rooms, custom groups, and ungrouped accessible rooms.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "sidebar",
      "group",
      "groups",
      "section",
      "sections",
      "rooms",
      "sort",
      "pin",
      "pinned",
      "organization",
      "layout",
    ],
    discoveryAliases: [
      "sidebar group list",
      "list sidebar groups",
      "show sidebar organization",
      "room groups",
    ],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub sidebar show --json"],
    notes: [
      "Returns the synchronized layout shared across Web, Desktop, and Mobile, including room_id and direct_agent_actor_id for every accessible Room.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: sidebarOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client }) {
      return await teamHubData(client.api.GET("/api/agent/v1/sidebar"));
    },
    render: renderSidebarOrganization,
  },
  {
    command: ["sidebar", "group", "create"],
    toolName: "sidebar_group_create",
    description:
      "Atomically create a custom sidebar group and optionally assign Rooms or Sponsor-owned Agents' Direct Rooms.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: SIDEBAR_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "sidebar",
      "group",
      "section",
      "create",
      "new",
      "folder",
      "organize",
      "rooms",
      "agents",
    ],
    discoveryAliases: [
      "create sidebar group",
      "new sidebar group",
      "create room group",
      "group rooms",
    ],
    usage: [
      "<name> [--room-id <room-id>...] [--agent-id <agent-id>...] [--id <group-id>] [--collapsed] [flags]",
    ],
    arguments: [
      "<name>  Display name of the new custom sidebar group (1-48 characters).",
    ],
    options: {
      "--room-id": {
        description:
          "Room ID to assign into the group (repeatable or comma-separated).",
        repeatable: true,
      },
      "--agent-id": {
        description:
          "Sponsor-owned Agent Actor ID or Agent ID whose Direct Room should be assigned (repeatable or comma-separated).",
        repeatable: true,
      },
      "--id": {
        description:
          "Optional stable group ID (1-64 characters); auto-generated if omitted.",
      },
      "--collapsed": {
        description: "Start the newly created group collapsed.",
        boolean: true,
      },
    },
    examples: [
      'teamhub sidebar group create "Daily Life" --agent-id actor_bot_1 --agent-id actor_bot_2 --room-id room_family --json',
    ],
    notes: [
      "Preserves all existing custom groups, pinned rooms, and sort settings.",
      "Passing --agent-id resolves the Sponsor's active Direct Room automatically.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["name"],
      properties: {
        id: { type: "string", minLength: 1, maxLength: 64 },
        name: { type: "string", minLength: 1, maxLength: 48 },
        room_ids: {
          type: "array",
          maxItems: 500,
          items: { type: "string", minLength: 1, maxLength: 128 },
        },
        agent_ids: {
          type: "array",
          maxItems: 500,
          items: { type: "string", minLength: 1, maxLength: 128 },
        },
        collapsed: { type: "boolean" },
      },
    },
    outputSchema: sidebarOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const name = parseGroupName(args.positionals[0]!);
      const id = option(args, "--id")?.trim();
      if (id !== undefined && (!id || [...id].length > 64)) {
        throw invalidFlag(
          "--id",
          "invalid_value",
          "must be 1 to 64 characters.",
        );
      }
      const roomIds = parseIdList(args, "--room-id");
      const agentIds = parseIdList(args, "--agent-id");
      const collapsed = hasFlag(args, "--collapsed");
      return {
        input: {
          name,
          ...(id !== undefined ? { id } : {}),
          ...(roomIds.length > 0 ? { room_ids: roomIds } : {}),
          ...(agentIds.length > 0 ? { agent_ids: agentIds } : {}),
          ...(collapsed ? { collapsed: true } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/sidebar/groups", {
          body: input as SidebarApiComponents["schemas"]["AgentSidebarGroupCreateRequest"],
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: renderSidebarOrganization,
  },
  {
    command: ["sidebar", "group", "rename"],
    toolName: "sidebar_group_rename",
    description:
      "Atomically rename an existing custom sidebar group without changing its Rooms.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: SIDEBAR_UNAVAILABLE_IN_TASK,
    discoveryTags: ["sidebar", "group", "section", "rename", "title"],
    discoveryAliases: ["rename sidebar group", "rename room group"],
    usage: ["<group> <new-name> [flags]"],
    arguments: [
      "<group>     Existing custom group ID or unique group name.",
      "<new-name>  New display name (1-48 characters).",
    ],
    options: {},
    examples: ['teamhub sidebar group rename sec_life "Life & Home" --json'],
    notes: ["Preserves the group's ID, room list, and collapsed state."],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["group", "name"],
      properties: {
        group: { type: "string", minLength: 1, maxLength: 64 },
        name: { type: "string", minLength: 1, maxLength: 48 },
      },
    },
    outputSchema: sidebarOutputSchema,
    async normalize(args) {
      assertPositionals(args, 2);
      return {
        input: {
          group: parseGroupSelector(args.positionals[0]!),
          name: parseGroupName(args.positionals[1]!),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/sidebar/groups/rename", {
          body: input as SidebarApiComponents["schemas"]["AgentSidebarGroupRenameRequest"],
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: renderSidebarOrganization,
  },
  {
    command: ["sidebar", "group", "delete"],
    toolName: "sidebar_group_delete",
    description:
      "Remove a custom sidebar group container only; never deletes or leaves any Room.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: SIDEBAR_UNAVAILABLE_IN_TASK,
    discoveryTags: ["sidebar", "group", "section", "delete", "remove"],
    discoveryAliases: ["delete sidebar group", "remove sidebar group"],
    usage: ["<group> [flags]"],
    arguments: ["<group>  Custom group ID or unique group name to remove."],
    options: {},
    examples: ["teamhub sidebar group delete sec_life --json"],
    notes: [
      "Removes only the sidebar group container; every Room stays intact and returns to the default Agents or Groups section.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["group"],
      properties: {
        group: { type: "string", minLength: 1, maxLength: 64 },
      },
    },
    outputSchema: sidebarOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      return {
        input: {
          group: parseGroupSelector(args.positionals[0]!),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/sidebar/groups/delete", {
          body: input as SidebarApiComponents["schemas"]["AgentSidebarGroupDeleteRequest"],
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: renderSidebarOrganization,
  },
  {
    command: ["sidebar", "group", "add"],
    toolName: "sidebar_group_add",
    description:
      "Add or move Rooms and Sponsor-owned Agents' Direct Rooms into a custom sidebar group.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: SIDEBAR_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "sidebar",
      "group",
      "section",
      "add",
      "move",
      "assign",
      "rooms",
      "agents",
    ],
    discoveryAliases: [
      "add room to sidebar group",
      "move room to group",
      "assign agent to sidebar group",
    ],
    usage: [
      "<group> [--room-id <room-id>...] [--agent-id <agent-id>...] [flags]",
    ],
    arguments: ["<group>  Target custom group ID or unique group name."],
    options: {
      "--room-id": {
        description:
          "Room ID to add or move into the group (repeatable or comma-separated).",
        repeatable: true,
      },
      "--agent-id": {
        description:
          "Sponsor-owned Agent Actor ID or Agent ID whose Direct Room should be added (repeatable or comma-separated).",
        repeatable: true,
      },
    },
    examples: [
      "teamhub sidebar group add sec_life --agent-id actor_bot_1 --room-id room_family --json",
    ],
    notes: [
      "Each Room belongs to at most one custom group, so adding a Room moves it cleanly out of any previous custom group.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["group"],
      properties: {
        group: { type: "string", minLength: 1, maxLength: 64 },
        room_ids: {
          type: "array",
          maxItems: 500,
          items: { type: "string", minLength: 1, maxLength: 128 },
        },
        agent_ids: {
          type: "array",
          maxItems: 500,
          items: { type: "string", minLength: 1, maxLength: 128 },
        },
      },
    },
    outputSchema: sidebarOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const group = parseGroupSelector(args.positionals[0]!);
      const roomIds = parseIdList(args, "--room-id");
      const agentIds = parseIdList(args, "--agent-id");
      if (roomIds.length === 0 && agentIds.length === 0) {
        throw invalidInput(
          "Provide at least one --room-id or --agent-id identifier.",
          [
            inputIssue(
              "room_ids",
              "missing",
              "specify at least one --room-id or --agent-id.",
            ),
          ],
        );
      }
      return {
        input: {
          group,
          ...(roomIds.length > 0 ? { room_ids: roomIds } : {}),
          ...(agentIds.length > 0 ? { agent_ids: agentIds } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/sidebar/groups/rooms/add", {
          body: input as SidebarApiComponents["schemas"]["AgentSidebarGroupRoomsRequest"],
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: renderSidebarOrganization,
  },
  {
    command: ["sidebar", "group", "remove"],
    toolName: "sidebar_group_remove",
    description:
      "Remove Rooms or Sponsor-owned Agents' Direct Rooms from a custom sidebar group without deleting them.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: SIDEBAR_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "sidebar",
      "group",
      "section",
      "remove",
      "ungroup",
      "rooms",
      "agents",
    ],
    discoveryAliases: [
      "remove room from sidebar group",
      "ungroup room",
      "remove agent from group",
    ],
    usage: [
      "<group> [--room-id <room-id>...] [--agent-id <agent-id>...] [flags]",
    ],
    arguments: ["<group>  Custom group ID or unique group name."],
    options: {
      "--room-id": {
        description:
          "Room ID to remove from the group (repeatable or comma-separated).",
        repeatable: true,
      },
      "--agent-id": {
        description:
          "Sponsor-owned Agent Actor ID or Agent ID whose Direct Room should be removed (repeatable or comma-separated).",
        repeatable: true,
      },
    },
    examples: [
      "teamhub sidebar group remove sec_life --agent-id actor_bot_1 --json",
    ],
    notes: [
      "Only unassigns the Room from the group; the Room itself stays intact in Agents or Groups.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["group"],
      properties: {
        group: { type: "string", minLength: 1, maxLength: 64 },
        room_ids: {
          type: "array",
          maxItems: 500,
          items: { type: "string", minLength: 1, maxLength: 128 },
        },
        agent_ids: {
          type: "array",
          maxItems: 500,
          items: { type: "string", minLength: 1, maxLength: 128 },
        },
      },
    },
    outputSchema: sidebarOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const group = parseGroupSelector(args.positionals[0]!);
      const roomIds = parseIdList(args, "--room-id");
      const agentIds = parseIdList(args, "--agent-id");
      if (roomIds.length === 0 && agentIds.length === 0) {
        throw invalidInput(
          "Provide at least one --room-id or --agent-id identifier.",
          [
            inputIssue(
              "room_ids",
              "missing",
              "specify at least one --room-id or --agent-id.",
            ),
          ],
        );
      }
      return {
        input: {
          group,
          ...(roomIds.length > 0 ? { room_ids: roomIds } : {}),
          ...(agentIds.length > 0 ? { agent_ids: agentIds } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/sidebar/groups/rooms/remove", {
          body: input as SidebarApiComponents["schemas"]["AgentSidebarGroupRoomsRequest"],
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: renderSidebarOrganization,
  },
  {
    command: ["sidebar", "sort"],
    toolName: "sidebar_sort",
    description:
      "Set the sidebar sort mode (default, running-first, or manual) and optionally update manual room order.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: SIDEBAR_UNAVAILABLE_IN_TASK,
    discoveryTags: ["sidebar", "sort", "order", "manual", "running-first"],
    discoveryAliases: ["set sidebar sort", "sidebar order", "sort rooms"],
    usage: [
      "<default|running-first|manual> [--manual-order <room-id>...] [--manual-agent <agent-id>...] [flags]",
    ],
    arguments: [
      "<mode>  Sidebar sort mode: default, running-first, or manual.",
    ],
    options: {
      "--manual-order": {
        description:
          "Optional ordered Room IDs for manual sort mode (repeatable or comma-separated).",
        repeatable: true,
      },
      "--manual-agent": {
        description:
          "Optional ordered Sponsor-owned Agent IDs for manual sort mode (repeatable or comma-separated).",
        repeatable: true,
      },
    },
    examples: [
      "teamhub sidebar sort running-first --json",
      "teamhub sidebar sort manual --manual-order room_a,room_b --json",
    ],
    notes: [
      "Preserves all custom groups, pinned rooms, and collapsed section states.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["sort_mode"],
      properties: {
        sort_mode: { enum: ["default", "running-first", "manual"] },
        manual_order: {
          type: "array",
          maxItems: 500,
          items: { type: "string", minLength: 1, maxLength: 128 },
        },
        manual_agent_ids: {
          type: "array",
          maxItems: 500,
          items: { type: "string", minLength: 1, maxLength: 128 },
        },
      },
    },
    outputSchema: sidebarOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const mode = args.positionals[0]!.trim() as SortMode;
      if (!SORT_MODES.has(mode)) {
        throw invalidInput(
          "Use default, running-first, or manual for the sort mode.",
          [
            inputIssue(
              "sort_mode",
              "invalid_value",
              `must be one of default, running-first, manual; got ${JSON.stringify(mode)}.`,
            ),
          ],
        );
      }
      const manualOrder = parseIdList(args, "--manual-order");
      const manualAgentIds = parseIdList(args, "--manual-agent");
      return {
        input: {
          sort_mode: mode,
          ...(hasFlag(args, "--manual-order")
            ? { manual_order: manualOrder }
            : {}),
          ...(hasFlag(args, "--manual-agent")
            ? { manual_agent_ids: manualAgentIds }
            : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/sidebar/sort", {
          body: input as SidebarApiComponents["schemas"]["AgentSidebarSortRequest"],
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: renderSidebarOrganization,
  },
  {
    command: ["sidebar", "collapse"],
    toolName: "sidebar_collapse",
    description:
      "Collapse or expand a built-in sidebar section (pinned, running, groups, agents, all) or custom group.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: SIDEBAR_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "sidebar",
      "collapse",
      "expand",
      "fold",
      "section",
      "group",
    ],
    discoveryAliases: [
      "collapse sidebar section",
      "expand sidebar group",
      "fold sidebar group",
    ],
    usage: ["<section> [--expanded] [flags]"],
    arguments: [
      "<section>  Built-in section (pinned, running, groups, agents, all), custom:<id>, or custom group ID/name.",
    ],
    options: {
      "--expanded": {
        description: "Expand the section instead of collapsing it.",
        boolean: true,
      },
    },
    examples: [
      "teamhub sidebar collapse sec_life --json",
      "teamhub sidebar collapse sec_life --expanded --json",
    ],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["section", "collapsed"],
      properties: {
        section: { type: "string", minLength: 1, maxLength: 128 },
        collapsed: { type: "boolean" },
      },
    },
    outputSchema: sidebarOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const section = args.positionals[0]!.trim();
      if (!section || [...section].length > 128) {
        throw invalidInput(
          "Provide a sidebar section identifier of 1 to 128 characters.",
          [
            inputIssue(
              "section",
              "invalid_value",
              "must be 1 to 128 characters.",
            ),
          ],
        );
      }
      return {
        input: {
          section,
          collapsed: !hasFlag(args, "--expanded"),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/sidebar/collapse", {
          body: input as SidebarApiComponents["schemas"]["AgentSidebarCollapseRequest"],
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: renderSidebarOrganization,
  },
  {
    command: ["sidebar", "pin"],
    toolName: "sidebar_organization_pin",
    description:
      "Pin, unpin, or reorder pinned Rooms and Sponsor-owned Agents' Direct Rooms in the sidebar.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: SIDEBAR_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "sidebar",
      "pin",
      "unpin",
      "pinned",
      "order",
      "top",
      "rooms",
      "agents",
    ],
    discoveryAliases: [
      "pin room",
      "unpin room",
      "pin agent",
      "reorder pinned rooms",
    ],
    usage: [
      "[--room-id <room-id>...] [--agent-id <agent-id>...] [--unpin | --order] [flags]",
    ],
    arguments: [],
    options: {
      "--room-id": {
        description:
          "Room ID to pin, unpin, or place first in pinned order (repeatable or comma-separated).",
        repeatable: true,
      },
      "--agent-id": {
        description:
          "Sponsor-owned Agent Actor ID or Agent ID whose Direct Room should be pinned/unpinned (repeatable or comma-separated).",
        repeatable: true,
      },
      "--unpin": {
        description: "Unpin the specified Rooms instead of pinning them.",
        boolean: true,
      },
      "--order": {
        description:
          "Only update pinned_order priority for the specified Rooms without toggling pin status.",
        boolean: true,
      },
    },
    examples: [
      "teamhub sidebar pin --agent-id actor_bot_1 --room-id room_family --json",
      "teamhub sidebar pin --room-id room_family --unpin --json",
      "teamhub sidebar pin --room-id room_b,room_a --order --json",
    ],
    notes: [
      "Updates both Room pin status and synchronized pinned_order atomically without disturbing custom groups.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["pinned"],
      properties: {
        room_ids: {
          type: "array",
          maxItems: 500,
          items: { type: "string", minLength: 1, maxLength: 128 },
        },
        agent_ids: {
          type: "array",
          maxItems: 500,
          items: { type: "string", minLength: 1, maxLength: 128 },
        },
        pinned: { type: "boolean" },
        order_only: { type: "boolean" },
      },
    },
    outputSchema: sidebarOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const unpin = hasFlag(args, "--unpin");
      const orderOnly = hasFlag(args, "--order");
      if (unpin && orderOnly) {
        throw conflictingFlags(["--unpin", "--order"]);
      }
      const roomIds = parseIdList(args, "--room-id");
      const agentIds = parseIdList(args, "--agent-id");
      if (roomIds.length === 0 && agentIds.length === 0) {
        throw invalidInput(
          "Provide at least one --room-id or --agent-id identifier.",
          [
            inputIssue(
              "room_ids",
              "missing",
              "specify at least one --room-id or --agent-id.",
            ),
          ],
        );
      }
      return {
        input: {
          ...(roomIds.length > 0 ? { room_ids: roomIds } : {}),
          ...(agentIds.length > 0 ? { agent_ids: agentIds } : {}),
          pinned: !unpin,
          ...(orderOnly ? { order_only: true } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/sidebar/pin", {
          body: input as SidebarApiComponents["schemas"]["AgentSidebarPinRequest"],
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: renderSidebarOrganization,
  },
];
