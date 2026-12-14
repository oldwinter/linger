import type { components as MessagePinsApiComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import type {
  CommandArguments,
  CommandDefinition,
} from "./command-definition.js";
import { assertPositionals, option } from "./command-input.js";
import { displayText } from "./display-text.js";
import { operationHeaders, teamHubData } from "./http-client.js";
import { inputIssue, invalidFlag, invalidInput } from "./input-issues.js";

type Json = Record<string, unknown>;

const MESSAGE_PIN_UNAVAILABLE_IN_TASK =
  "Message pin mutations are unavailable inside a Task context; ask your Sponsor's AnotherMe in its Meta chat instead.";

const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

function parseOptionalRoomFlag(args: CommandArguments): string | undefined {
  const raw = option(args, "--room-id");
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /\s/u.test(trimmed)) {
    throw invalidFlag(
      "--room-id",
      "invalid_value",
      "must be 1 to 128 non-whitespace characters.",
    );
  }
  return trimmed;
}

function parseMessageId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /\s/u.test(trimmed)) {
    throw invalidInput("Provide a valid Message ID of 1 to 128 characters.", [
      inputIssue(
        "message_id",
        "invalid_value",
        "must be 1 to 128 non-whitespace characters.",
      ),
    ]);
  }
  return trimmed;
}

const pinMutationOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["room_id", "message_id", "pinned"],
  properties: {
    room_id: { type: "string", minLength: 1, maxLength: 128 },
    message_id: { type: "string", minLength: 1, maxLength: 128 },
    pinned: { type: "boolean" },
  },
} as const;

const pinsListOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["room_id", "items"],
  properties: {
    room_id: { type: "string", minLength: 1, maxLength: 128 },
    items: {
      type: "array",
      maxItems: 50,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "message_id",
          "room_id",
          "room_seq",
          "body",
          "author",
          "pinned_by_actor_id",
          "pinned_at",
          "created_at",
        ],
        properties: {
          message_id: { type: "string", minLength: 1, maxLength: 128 },
          room_id: { type: "string", minLength: 1, maxLength: 128 },
          room_seq: { type: "integer", minimum: 0 },
          body: { type: "string", maxLength: 32000 },
          message_kind: { type: "string", maxLength: 64 },
          reply_to_message_id: { type: "string", minLength: 1, maxLength: 128 },
          author: {
            type: "object",
            additionalProperties: false,
            required: ["id", "kind", "display_name"],
            properties: {
              id: { type: "string", minLength: 1, maxLength: 128 },
              kind: { type: "string", minLength: 1, maxLength: 32 },
              display_name: { type: "string", maxLength: 200 },
            },
          },
          pinned_by_actor_id: { type: "string", minLength: 1, maxLength: 128 },
          pinned_at: { type: "string", format: "date-time" },
          created_at: { type: "string", format: "date-time" },
        },
      },
    },
  },
} as const;

export const messagePinCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["message", "pins"],
    toolName: "message_pins_list",
    description:
      "List pinned messages in a Room, newest pin first (defaults to the current Room).",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "message",
      "messages",
      "pins",
      "pinned",
      "list",
      "highlights",
      "announcement",
    ],
    discoveryAliases: [
      "list pinned messages",
      "show pinned messages",
      "room message pins",
    ],
    usage: ["[--room-id <room-id>] [flags]"],
    arguments: [],
    options: {
      "--room-id": {
        description: "Target Room ID (defaults to the current Room context).",
      },
    },
    examples: [
      "teamhub message pins --json",
      "teamhub message pins --room-id room_123 --json",
    ],
    notes: [
      "Returns up to 50 pinned conversation messages ordered newest pin first.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        room_id: { type: "string", minLength: 1, maxLength: 128 },
      },
    },
    outputSchema: pinsListOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const roomId = parseOptionalRoomFlag(args);
      return {
        input: {
          ...(roomId !== undefined ? { room_id: roomId } : {}),
        },
      };
    },
    async execute(input, { client }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/messages/pins/list", {
          body: input,
        }),
      );
    },
    render(result) {
      const items = Array.isArray(result.items) ? (result.items as Json[]) : [];
      const lines = [
        `Pinned messages in ${line(result.room_id)}: ${items.length}`,
      ];
      for (const item of items) {
        const author = (item.author ?? {}) as Json;
        const snippet = line(item.body).slice(0, 120);
        lines.push(
          `  - ${line(item.message_id)} (#${line(item.room_seq)}) ${line(author.display_name)}: ${snippet}`,
        );
      }
      return lines.join("\n");
    },
  },
  {
    command: ["message", "pin"],
    toolName: "message_pin_add",
    description:
      "Pin one conversation message to the Room's Pinned list (idempotent; defaults to the current Room).",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: MESSAGE_PIN_UNAVAILABLE_IN_TASK,
    discoveryTags: ["message", "pin", "highlight", "stick", "announcement"],
    discoveryAliases: ["pin message", "stick message", "highlight message"],
    usage: ["<message-id> [--room-id <room-id>] [flags]"],
    arguments: ["<message-id>  ID of the conversation message to pin."],
    options: {
      "--room-id": {
        description: "Target Room ID (defaults to the current Room context).",
      },
    },
    examples: [
      "teamhub message pin msg_123 --json",
      "teamhub message pin msg_123 --room-id room_123 --json",
    ],
    notes: [
      "Idempotent: pinning an already-pinned message preserves its original pinner and timestamp.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["message_id"],
      properties: {
        room_id: { type: "string", minLength: 1, maxLength: 128 },
        message_id: { type: "string", minLength: 1, maxLength: 128 },
      },
    },
    outputSchema: pinMutationOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const messageId = parseMessageId(args.positionals[0]!);
      const roomId = parseOptionalRoomFlag(args);
      return {
        input: {
          message_id: messageId,
          ...(roomId !== undefined ? { room_id: roomId } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/messages/pin", {
          body: {
            ...(input as MessagePinsApiComponents["schemas"]["AgentMessagePinMutationRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return `Pinned message ${line(result.message_id)} in room ${line(result.room_id)}.`;
    },
  },
  {
    command: ["message", "unpin"],
    toolName: "message_pin_remove",
    description:
      "Remove one message from the Room's Pinned list (idempotent; defaults to the current Room).",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: MESSAGE_PIN_UNAVAILABLE_IN_TASK,
    discoveryTags: ["message", "unpin", "remove", "pin"],
    discoveryAliases: ["unpin message", "remove pinned message"],
    usage: ["<message-id> [--room-id <room-id>] [flags]"],
    arguments: ["<message-id>  ID of the pinned message to unpin."],
    options: {
      "--room-id": {
        description: "Target Room ID (defaults to the current Room context).",
      },
    },
    examples: [
      "teamhub message unpin msg_123 --json",
      "teamhub message unpin msg_123 --room-id room_123 --json",
    ],
    notes: [
      "Idempotent: unpinning a message that is not pinned succeeds without error.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["message_id"],
      properties: {
        room_id: { type: "string", minLength: 1, maxLength: 128 },
        message_id: { type: "string", minLength: 1, maxLength: 128 },
      },
    },
    outputSchema: pinMutationOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const messageId = parseMessageId(args.positionals[0]!);
      const roomId = parseOptionalRoomFlag(args);
      return {
        input: {
          message_id: messageId,
          ...(roomId !== undefined ? { room_id: roomId } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/messages/unpin", {
          body: {
            ...(input as MessagePinsApiComponents["schemas"]["AgentMessagePinMutationRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return `Unpinned message ${line(result.message_id)} in room ${line(result.room_id)}.`;
    },
  },
];
