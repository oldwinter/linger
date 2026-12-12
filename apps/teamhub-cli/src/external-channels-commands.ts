import type {
  CommandArguments,
  CommandDefinition,
  CommandOption,
} from "./command-definition.js";
import { assertPositionals, option } from "./command-input.js";
import { displayText } from "./display-text.js";
import { teamHubData } from "./http-client.js";
import {
  conflictingFlags,
  echo,
  flagOutOfRange,
  invalidFlag,
  missingFlag,
} from "./input-issues.js";

type Json = Record<string, unknown>;

const channelProviders = ["slack", "github", "linear"] as const;

const channelUnavailableInTask =
  "A Task cannot modify external channel bindings, askers, or thread subscriptions. Say what you need in your final reply; the Meta can manage external channels.";

const flag = (description: string): CommandOption => ({ description });

const optional = (field: string, value: unknown): Json =>
  value === undefined ? {} : { [field]: value };

const line = (value: unknown) =>
  displayText(value ?? "—")
    .replace(/\s+/gu, " ")
    .trim();

function parseProvider(
  raw: string | undefined,
): (typeof channelProviders)[number] {
  if (raw === undefined) throw missingFlag(["--provider"]);
  const normalized = raw.trim().toLowerCase();
  if (!(channelProviders as readonly string[]).includes(normalized)) {
    throw invalidFlag(
      "--provider",
      "invalid_value",
      `expected one of ${channelProviders.join(", ")}; got ${echo(raw)}.`,
    );
  }
  return normalized as (typeof channelProviders)[number];
}

function parseRequiredString(
  raw: string | undefined,
  flagName: string,
  maxLength: number,
): string {
  if (raw === undefined) throw missingFlag([flagName]);
  const trimmed = raw.trim();
  if (!trimmed || [...trimmed].length > maxLength) {
    throw invalidFlag(
      flagName,
      "out_of_range",
      `must be 1-${maxLength} characters.`,
    );
  }
  return trimmed;
}

function parseOptionalString(
  raw: string | undefined,
  flagName: string,
  maxLength: number,
): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || [...trimmed].length > maxLength) {
    throw invalidFlag(
      flagName,
      "out_of_range",
      `must be 1-${maxLength} characters.`,
    );
  }
  return trimmed;
}

function parseIntegerFlag(
  value: string | undefined,
  label: string,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (
    !/^(?:0|[1-9]\d*)$/u.test(value) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) < min ||
    Number(value) > max
  ) {
    throw flagOutOfRange(label, min, max, value);
  }
  return Number(value);
}

const askerSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    tenant_id: { type: "string" },
    agent_actor_id: { type: "string" },
    provider: { enum: [...channelProviders] },
    workspace_id: { type: "string" },
    external_user_id: { type: "string" },
    display_name: { type: "string" },
    granted_by_actor_id: { type: "string" },
    status: { enum: ["active", "revoked"] },
    created_at: { type: "string" },
    updated_at: { type: "string" },
    revoked_at: { type: "string" },
  },
  required: [
    "id",
    "provider",
    "workspace_id",
    "external_user_id",
    "display_name",
    "status",
  ],
};

const bindingSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    provider: { enum: [...channelProviders] },
    workspace_id: { type: "string" },
    workspace_name: { type: "string" },
    external_bot_id: { type: "string" },
    external_bot_handle: { type: "string" },
    owner_external_user_id: { type: "string" },
    default_room_id: { type: "string" },
    relay_route_id: { type: "string" },
    mirror_owner_replies: { type: "boolean" },
    enabled: { type: "boolean" },
  },
  required: ["id", "provider", "workspace_id", "relay_route_id", "enabled"],
};

const threadLinkSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    provider: { enum: [...channelProviders] },
    workspace_id: { type: "string" },
    channel_id: { type: "string" },
    thread_id: { type: "string" },
    room_id: { type: "string" },
    task_id: { type: "string" },
    trigger_external_user_id: { type: "string" },
    trigger_display_name: { type: "string" },
    triggered_by_owner: { type: "boolean" },
    muted_at: { type: "string" },
    deep_link: {
      type: "object",
      properties: {
        label: { type: "string" },
        url: { type: "string" },
      },
      required: ["label", "url"],
    },
  },
  required: [
    "id",
    "provider",
    "workspace_id",
    "channel_id",
    "thread_id",
    "room_id",
  ],
};

function renderAsker(asker: Json): string {
  return `${line(asker.id)}  ${line(asker.provider)}  ${line(asker.workspace_id)}  ${line(asker.external_user_id)} (${line(asker.display_name)})  [${line(asker.status)}]`;
}

function renderBinding(binding: Json): string {
  const status = binding.enabled ? "enabled" : "disabled";
  const mirror = binding.mirror_owner_replies
    ? "mirror-owner:on"
    : "mirror-owner:off";
  return `${line(binding.id)}  ${line(binding.provider)}  ${line(binding.workspace_id)}  route=${line(binding.relay_route_id)}  [${status}, ${mirror}]`;
}

function renderThreadLink(link: Json): string {
  const state = link.muted_at ? "muted" : "active";
  const asker = link.triggered_by_owner
    ? "owner"
    : line(link.trigger_display_name || link.trigger_external_user_id);
  const deepLink = (link.deep_link as Json | undefined)?.url;
  const itemPart = link.task_id ? `  item=${line(link.task_id)}` : "";
  return `${line(link.id)}  ${line(link.provider)}  ${line(link.workspace_id)}/${line(link.channel_id)}:${line(link.thread_id)}  room=${line(link.room_id)}${itemPart}  asker=${asker}  [${state}]${deepLink ? `  ${line(deepLink)}` : ""}`;
}

const channelAskersList: CommandDefinition = {
  command: ["channel", "askers", "list"],
  toolName: "list_external_askers",
  operationId: false,
  readOnly: true,
  description: 'List external users on this Agent\'s "Who can ask" allowlist.',
  usage: ["teamhub channel askers list [--include-revoked]"],
  options: {
    "--include-revoked": {
      description: "Include revoked external asker entries.",
      boolean: true,
    },
  },
  examples: [
    "teamhub channel askers list",
    "teamhub channel askers list --include-revoked --json",
  ],
  inputSchema: {
    type: "object",
    properties: {
      include_revoked: { type: "boolean" },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      items: { type: "array", items: askerSchema },
      active_count: { type: "integer" },
      max_active: { type: "integer" },
    },
    required: ["items", "active_count", "max_active"],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    return {
      input: {
        ...(option(args, "--include-revoked") !== undefined
          ? { include_revoked: true }
          : {}),
      },
    };
  },
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.POST("/api/agent/v1/external-channels/askers/query", {
        body: input as never,
      }),
    ),
  render: (result) => {
    const items = (result.items as Json[] | undefined) ?? [];
    const header = `External askers: ${line(result.active_count)}/${line(result.max_active)} active`;
    if (!items.length) return `${header}\nNo external askers configured.`;
    return [header, ...items.map(renderAsker)].join("\n");
  },
};

const channelAskersAllow: CommandDefinition = {
  command: ["channel", "askers", "allow"],
  toolName: "allow_external_asker",
  operationId: false,
  readOnly: false,
  unavailableInTask: channelUnavailableInTask,
  description:
    "Grant an external user permission to ask this Agent (capped at 200 active askers).",
  usage: [
    "teamhub channel askers allow --provider <slack|github|linear> --workspace <id> --user <id> [--name <display-name>]",
  ],
  options: {
    "--provider": flag("External provider: slack, github, or linear."),
    "--workspace": flag("External workspace, org, or repository identifier."),
    "--user": flag("External user ID or handle."),
    "--name": flag("Optional display name for attribution watermarks."),
  },
  examples: [
    'teamhub channel askers allow --provider slack --workspace T012345 --user U99999 --name "Alice Smith"',
    "teamhub channel askers allow --provider github --workspace acme/core --user alice",
  ],
  inputSchema: {
    type: "object",
    properties: {
      provider: { enum: [...channelProviders] },
      workspace_id: { type: "string", minLength: 1, maxLength: 160 },
      external_user_id: { type: "string", minLength: 1, maxLength: 160 },
      display_name: { type: "string", maxLength: 160 },
    },
    required: ["provider", "workspace_id", "external_user_id"],
    additionalProperties: false,
  },
  outputSchema: askerSchema,
  normalize: async (args) => {
    assertPositionals(args, 0);
    const provider = parseProvider(option(args, "--provider"));
    const workspaceId = parseRequiredString(
      option(args, "--workspace"),
      "--workspace",
      160,
    );
    const externalUserId = parseRequiredString(
      option(args, "--user"),
      "--user",
      160,
    );
    const displayName = parseOptionalString(
      option(args, "--name"),
      "--name",
      160,
    );
    return {
      input: {
        provider,
        workspace_id: workspaceId,
        external_user_id: externalUserId,
        ...optional("display_name", displayName),
      },
    };
  },
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.POST("/api/agent/v1/external-channels/askers/allow", {
        body: input as never,
      }),
    ),
  render: (result) => `Allowed external asker: ${renderAsker(result)}`,
};

const channelAskersRevoke: CommandDefinition = {
  command: ["channel", "askers", "revoke"],
  toolName: "revoke_external_asker",
  operationId: false,
  readOnly: false,
  unavailableInTask: channelUnavailableInTask,
  description:
    'Revoke an external user from this Agent\'s "Who can ask" allowlist.',
  usage: [
    "teamhub channel askers revoke <asker-id>",
    "teamhub channel askers revoke --provider <slack|github|linear> --workspace <id> --user <id>",
  ],
  arguments: ["<asker-id>  Optional external asker ID (eask_...)."],
  options: {
    "--provider": flag("External provider when revoking by external identity."),
    "--workspace": flag(
      "External workspace ID when revoking by external identity.",
    ),
    "--user": flag("External user ID when revoking by external identity."),
  },
  examples: [
    "teamhub channel askers revoke eask_0123456789abcdef0123456789abcdef",
    "teamhub channel askers revoke --provider slack --workspace T012345 --user U99999",
  ],
  inputSchema: {
    type: "object",
    properties: {
      asker_id: { type: "string", minLength: 1, maxLength: 64 },
      provider: { enum: [...channelProviders] },
      workspace_id: { type: "string", minLength: 1, maxLength: 160 },
      external_user_id: { type: "string", minLength: 1, maxLength: 160 },
    },
    additionalProperties: false,
  },
  outputSchema: askerSchema,
  normalize: async (args) => {
    const pos = args.positionals[0]?.trim();
    const hasIdentity =
      option(args, "--provider") !== undefined ||
      option(args, "--workspace") !== undefined ||
      option(args, "--user") !== undefined;
    if (args.positionals.length > 1) {
      assertPositionals(args, 1);
    }
    if (pos && hasIdentity) {
      throw conflictingFlags(["<asker-id>", "--provider/--workspace/--user"]);
    }
    if (pos) {
      return { input: { asker_id: pos } };
    }
    const provider = parseProvider(option(args, "--provider"));
    const workspaceId = parseRequiredString(
      option(args, "--workspace"),
      "--workspace",
      160,
    );
    const externalUserId = parseRequiredString(
      option(args, "--user"),
      "--user",
      160,
    );
    return {
      input: {
        provider,
        workspace_id: workspaceId,
        external_user_id: externalUserId,
      },
    };
  },
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.POST("/api/agent/v1/external-channels/askers/revoke", {
        body: input as never,
      }),
    ),
  render: (result) => `Revoked external asker: ${renderAsker(result)}`,
};

const channelBindingsList: CommandDefinition = {
  command: ["channel", "bindings", "list"],
  toolName: "list_external_channel_bindings",
  operationId: false,
  readOnly: true,
  description:
    "List connected external channel bindings (Slack, GitHub, Linear) for this Agent.",
  usage: ["teamhub channel bindings list"],
  options: {},
  examples: [
    "teamhub channel bindings list",
    "teamhub channel bindings list --json",
  ],
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  outputSchema: {
    type: "object",
    properties: {
      items: { type: "array", items: bindingSchema },
    },
    required: ["items"],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    return { input: {} };
  },
  execute: async (_input, context) =>
    await teamHubData(
      context.client.api.POST(
        "/api/agent/v1/external-channels/bindings/query",
        {},
      ),
    ),
  render: (result) => {
    const items = (result.items as Json[] | undefined) ?? [];
    if (!items.length) return "No external channel bindings configured.";
    return items.map(renderBinding).join("\n");
  },
};

const channelBindingsAdd: CommandDefinition = {
  command: ["channel", "bindings", "add"],
  toolName: "upsert_external_channel_binding",
  operationId: false,
  readOnly: false,
  unavailableInTask: channelUnavailableInTask,
  description:
    "Connect a Slack, GitHub, or Linear channel binding to this Agent (secrets are encrypted at rest).",
  usage: [
    "teamhub channel bindings add --provider <slack|github|linear> --workspace <id> [flags]",
  ],
  options: {
    "--provider": flag("External provider: slack, github, or linear."),
    "--workspace": flag("Workspace ID, GitHub owner/repo, or Linear org ID."),
    "--workspace-name": flag("Human-readable workspace or repository label."),
    "--bot-id": flag("External bot user/app ID (e.g., Slack U... ID)."),
    "--bot-handle": flag("Mention handle used on GitHub or Linear."),
    "--owner-user": flag(
      "Sponsor's own external user ID (recognized as Owner without attribution watermark).",
    ),
    "--default-room": flag("Optional Linger Room ID for newly linked threads."),
    "--signing-secret": flag(
      "Provider webhook signing secret (encrypted via secretbox, never returned).",
    ),
    "--no-mirror-owner": {
      description:
        "Disable mirroring Owner replies back to the external thread.",
      boolean: true,
    },
    "--disabled": {
      description: "Create the binding in a disabled state.",
      boolean: true,
    },
  },
  examples: [
    'teamhub channel bindings add --provider slack --workspace T012345 --workspace-name "Acme" --bot-id UBOT01 --owner-user UOWNER01',
    "teamhub channel bindings add --provider github --workspace acme/core --bot-handle codebot",
  ],
  inputSchema: {
    type: "object",
    properties: {
      provider: { enum: [...channelProviders] },
      workspace_id: { type: "string", minLength: 1, maxLength: 160 },
      workspace_name: { type: "string", maxLength: 160 },
      external_bot_id: { type: "string", maxLength: 160 },
      external_bot_handle: { type: "string", maxLength: 120 },
      owner_external_user_id: { type: "string", maxLength: 160 },
      default_room_id: { type: "string", maxLength: 128 },
      signing_secret: { type: "string", maxLength: 512 },
      mirror_owner_replies: { type: "boolean" },
      enabled: { type: "boolean" },
    },
    required: ["provider", "workspace_id"],
    additionalProperties: false,
  },
  outputSchema: bindingSchema,
  normalize: async (args) => {
    assertPositionals(args, 0);
    const provider = parseProvider(option(args, "--provider"));
    const workspaceId = parseRequiredString(
      option(args, "--workspace"),
      "--workspace",
      160,
    );
    const workspaceName = parseOptionalString(
      option(args, "--workspace-name"),
      "--workspace-name",
      160,
    );
    const botId = parseOptionalString(
      option(args, "--bot-id"),
      "--bot-id",
      160,
    );
    const botHandle = parseOptionalString(
      option(args, "--bot-handle"),
      "--bot-handle",
      120,
    );
    const ownerUser = parseOptionalString(
      option(args, "--owner-user"),
      "--owner-user",
      160,
    );
    const defaultRoom = parseOptionalString(
      option(args, "--default-room"),
      "--default-room",
      128,
    );
    const signingSecret = parseOptionalString(
      option(args, "--signing-secret"),
      "--signing-secret",
      512,
    );
    return {
      input: {
        provider,
        workspace_id: workspaceId,
        ...optional("workspace_name", workspaceName),
        ...optional("external_bot_id", botId),
        ...optional("external_bot_handle", botHandle),
        ...optional("owner_external_user_id", ownerUser),
        ...optional("default_room_id", defaultRoom),
        ...optional("signing_secret", signingSecret),
        ...(option(args, "--no-mirror-owner") !== undefined
          ? { mirror_owner_replies: false }
          : {}),
        ...(option(args, "--disabled") !== undefined ? { enabled: false } : {}),
      },
    };
  },
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.POST("/api/agent/v1/external-channels/bindings", {
        body: input as never,
      }),
    ),
  render: (result) =>
    `Connected external channel binding: ${renderBinding(result)}`,
};

const channelBindingsRemove: CommandDefinition = {
  command: ["channel", "bindings", "remove"],
  toolName: "delete_external_channel_binding",
  operationId: false,
  readOnly: false,
  unavailableInTask: channelUnavailableInTask,
  description: "Remove an external channel binding from this Agent.",
  usage: ["teamhub channel bindings remove <binding-id>"],
  arguments: ["<binding-id>  External channel binding ID (echb_...)."],
  options: {},
  examples: [
    "teamhub channel bindings remove echb_0123456789abcdef0123456789abcdef",
  ],
  inputSchema: {
    type: "object",
    properties: {
      binding_id: { type: "string", minLength: 1, maxLength: 64 },
    },
    required: ["binding_id"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      removed: { type: "boolean" },
      binding_id: { type: "string" },
    },
    required: ["removed", "binding_id"],
  },
  normalize: async (args) => {
    assertPositionals(args, 1);
    const bindingId = parseRequiredString(
      args.positionals[0],
      "<binding-id>",
      64,
    );
    return { input: { binding_id: bindingId } };
  },
  execute: async (input, context) => {
    await teamHubData(
      context.client.api.POST(
        "/api/agent/v1/external-channels/bindings/deletion",
        { body: input as never },
      ),
    );
    return { removed: true, binding_id: input.binding_id };
  },
  render: (result) =>
    `Removed external channel binding ${line(result.binding_id)}.`,
};

const channelThreadsList: CommandDefinition = {
  command: ["channel", "threads", "list"],
  toolName: "list_external_conversation_links",
  operationId: false,
  readOnly: true,
  description:
    "List bidirectional external thread links for this Agent, with Open in Linger deep links.",
  usage: [
    "teamhub channel threads list [--include-muted] [--limit <1-200>] [--work-item <work-item-id>]",
  ],
  options: {
    "--include-muted": {
      description: "Include threads muted via --leave-thread.",
      boolean: true,
    },
    "--limit": flag("Maximum number of links to return (1-200, default 50)."),
    "--work-item": flag(
      "Filter to external threads bound to a specific Work Item ID.",
    ),
  },
  examples: [
    "teamhub channel threads list",
    "teamhub channel threads list --include-muted --limit 25",
    "teamhub channel threads list --work-item wi_0123456789abcdef",
  ],
  inputSchema: {
    type: "object",
    properties: {
      include_muted: { type: "boolean" },
      limit: { type: "integer", minimum: 1, maximum: 200 },
      work_item_id: { type: "string", minLength: 1, maxLength: 64 },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      items: { type: "array", items: threadLinkSchema },
    },
    required: ["items"],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const limit = parseIntegerFlag(option(args, "--limit"), "--limit", 1, 200);
    const workItemId = parseOptionalString(
      option(args, "--work-item"),
      "--work-item",
      64,
    );
    return {
      input: {
        ...(option(args, "--include-muted") !== undefined
          ? { include_muted: true }
          : {}),
        ...optional("limit", limit),
        ...optional("work_item_id", workItemId),
      },
    };
  },
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.POST("/api/agent/v1/external-channels/threads/query", {
        body: input as never,
      }),
    ),
  render: (result) => {
    const items = (result.items as Json[] | undefined) ?? [];
    if (!items.length) return "No linked external threads found.";
    return items.map(renderThreadLink).join("\n");
  },
};

function resolveLeaveLinkId(args: CommandArguments): string {
  const fromFlag = option(args, "--leave-thread")?.trim();
  const fromPos = args.positionals[0]?.trim();
  if (args.positionals.length > 1) {
    assertPositionals(args, 1);
  }
  if (fromFlag && fromPos) {
    throw conflictingFlags(["<link-id>", "--leave-thread"]);
  }
  const id = fromFlag ?? fromPos;
  if (!id) {
    throw missingFlag(["--leave-thread"]);
  }
  if ([...id].length > 64) {
    throw invalidFlag(
      "--leave-thread",
      "out_of_range",
      "must be 1-64 characters.",
    );
  }
  return id;
}

const channelThreadsLeave: CommandDefinition = {
  command: ["channel", "threads", "leave"],
  toolName: "leave_external_thread",
  operationId: false,
  readOnly: false,
  unavailableInTask: channelUnavailableInTask,
  description:
    "Mute a linked external thread (--leave-thread) so this Agent stops routing and mirroring it.",
  usage: [
    "teamhub channel threads leave <link-id>",
    "teamhub channel threads leave --leave-thread <link-id>",
  ],
  arguments: ["<link-id>  External conversation link ID (ecl_...)."],
  options: {
    "--leave-thread": flag(
      "External conversation link ID to mute (alternative to positional <link-id>).",
    ),
  },
  examples: [
    "teamhub channel threads leave ecl_0123456789abcdef0123456789abcdef",
    "teamhub channel threads leave --leave-thread ecl_0123456789abcdef0123456789abcdef",
  ],
  inputSchema: {
    type: "object",
    properties: {
      link_id: { type: "string", minLength: 1, maxLength: 64 },
    },
    required: ["link_id"],
    additionalProperties: false,
  },
  outputSchema: threadLinkSchema,
  normalize: async (args) => ({ input: { link_id: resolveLeaveLinkId(args) } }),
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.POST("/api/agent/v1/external-channels/threads/leave", {
        body: input as never,
      }),
    ),
  render: (result) =>
    `Left and muted external thread: ${renderThreadLink(result)}`,
};

const channelThreadsBind: CommandDefinition = {
  command: ["channel", "threads", "bind"],
  toolName: "bind_external_thread",
  operationId: false,
  readOnly: false,
  unavailableInTask: channelUnavailableInTask,
  description:
    "Bind a linked external thread to a Work Item so follow-up messages route deterministically to that Work Item's dedicated Room or Side Chat.",
  usage: ["teamhub channel threads bind <link-id> --work-item <work-item-id>"],
  arguments: ["<link-id>  External conversation link ID (ecl_...)."],
  options: {
    "--work-item": flag("Work Item ID to bind this external thread to."),
  },
  examples: [
    "teamhub channel threads bind ecl_0123456789abcdef0123456789abcdef --work-item wi_0123456789abcdef",
  ],
  inputSchema: {
    type: "object",
    properties: {
      link_id: { type: "string", minLength: 1, maxLength: 64 },
      work_item_id: { type: "string", minLength: 1, maxLength: 64 },
    },
    required: ["link_id", "work_item_id"],
    additionalProperties: false,
  },
  outputSchema: threadLinkSchema,
  normalize: async (args) => {
    assertPositionals(args, 1);
    const linkId = parseRequiredString(args.positionals[0], "<link-id>", 64);
    const workItemId = parseRequiredString(
      option(args, "--work-item"),
      "--work-item",
      64,
    );
    return { input: { link_id: linkId, work_item_id: workItemId } };
  },
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.POST(
        "/api/agent/v1/external-channels/threads/bind-work-item",
        { body: input as never },
      ),
    ),
  render: (result) =>
    `Bound external thread to Work Item: ${renderThreadLink(result)}`,
};

const channelReplyPrepare: CommandDefinition = {
  command: ["channel", "reply-prepare"],
  toolName: "prepare_external_reply",
  operationId: false,
  readOnly: false,
  description:
    "Format an outbound reply for a linked external thread with Open in Linger deep link and deterministic non-Owner attribution watermark.",
  usage: [
    "teamhub channel reply-prepare <link-id> --body <text> [--owner-reply] [--no-deep-link]",
  ],
  arguments: ["<link-id>  External conversation link ID (ecl_...)."],
  options: {
    "--body": flag("Reply text to format for the external thread."),
    "--owner-reply": {
      description:
        "Mark the reply as authored by the Owner (honors mirror_owner_replies).",
      boolean: true,
    },
    "--no-deep-link": {
      description:
        "Omit the Open in Linger deep link footer from the formatted body.",
      boolean: true,
    },
  },
  examples: [
    'teamhub channel reply-prepare ecl_0123456789abcdef0123456789abcdef --body "Fixed in PR #42."',
  ],
  inputSchema: {
    type: "object",
    properties: {
      link_id: { type: "string", minLength: 1, maxLength: 64 },
      body: { type: "string", minLength: 1, maxLength: 16000 },
      authored_by_owner: { type: "boolean" },
      include_deep_link: { type: "boolean" },
    },
    required: ["link_id", "body"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      link_id: { type: "string" },
      provider: { enum: [...channelProviders] },
      workspace_id: { type: "string" },
      channel_id: { type: "string" },
      thread_id: { type: "string" },
      body: { type: "string" },
      attribution_applied: { type: "boolean" },
      attribution_footer: { type: "string" },
      skipped_mirror_policy: { type: "boolean" },
    },
    required: ["link_id", "provider", "body", "attribution_applied"],
  },
  normalize: async (args) => {
    assertPositionals(args, 1);
    const linkId = parseRequiredString(args.positionals[0], "<link-id>", 64);
    const body = parseRequiredString(option(args, "--body"), "--body", 16000);
    return {
      input: {
        link_id: linkId,
        body,
        ...(option(args, "--owner-reply") !== undefined
          ? { authored_by_owner: true }
          : {}),
        ...(option(args, "--no-deep-link") !== undefined
          ? { include_deep_link: false }
          : {}),
      },
    };
  },
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.POST(
        "/api/agent/v1/external-channels/replies/prepare",
        { body: input as never },
      ),
    ),
  render: (result) => {
    if (result.skipped_mirror_policy) {
      return `Skipped mirroring Owner reply for ${line(result.link_id)} (mirror_owner_replies is off).`;
    }
    return typeof result.body === "string" ? result.body : "";
  },
};

export const externalChannelCommandDefinitions: readonly CommandDefinition[] = [
  channelAskersList,
  channelAskersAllow,
  channelAskersRevoke,
  channelBindingsList,
  channelBindingsAdd,
  channelBindingsRemove,
  channelThreadsList,
  channelThreadsLeave,
  channelThreadsBind,
  channelReplyPrepare,
];
