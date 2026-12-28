import type { components as GalleryApiComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import type {
  CommandArguments,
  CommandDefinition,
} from "./command-definition.js";
import { assertPositionals, option } from "./command-input.js";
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
import { inputIssue, invalidFlag, invalidInput } from "./input-issues.js";

type GalleryJson = Record<string, unknown>;
type GalleryOriginFilter =
  GalleryApiComponents["schemas"]["AgentLibraryGalleryOriginFilter"];

const GALLERY_UNAVAILABLE_IN_TASK =
  "Library Image Gallery commands are unavailable inside a Task context; ask your Sponsor's AnotherMe in its Meta chat instead.";

const OPAQUE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

const VALID_ORIGINS: ReadonlySet<string> = new Set<GalleryOriginFilter>([
  "all",
  "generated",
  "uploaded",
]);

const cleanLine = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

const hasFlag = (args: CommandArguments, name: string) =>
  args.options[name] !== undefined;

function isGalleryOriginFilter(value: string): value is GalleryOriginFilter {
  return VALID_ORIGINS.has(value);
}

function parseOriginFlag(raw: string): GalleryOriginFilter {
  const trimmed = raw.trim();
  if (!isGalleryOriginFilter(trimmed)) {
    throw invalidFlag(
      "--origin",
      "invalid_value",
      "must be one of all, generated, or uploaded.",
    );
  }
  return trimmed;
}

function parseRoomIdFlag(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || !OPAQUE_ID_PATTERN.test(trimmed)) {
    throw invalidFlag(
      "--room-id",
      "invalid_value",
      "must be a valid 1-64 character opaque Room ID.",
    );
  }
  return trimmed;
}

function parseDocumentVersionId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || !OPAQUE_ID_PATTERN.test(trimmed)) {
    throw invalidInput(
      "Provide a valid 1-64 character opaque document_version_id.",
      [
        inputIssue(
          "document_version_id",
          "invalid_value",
          "must be 1 to 64 letters, digits, underscores, or hyphens starting with a letter or digit.",
        ),
      ],
    );
  }
  return trimmed;
}

function parseLimitFlag(raw: string): number {
  const trimmed = raw.trim();
  if (!/^-?\d+$/u.test(trimmed)) {
    throw invalidFlag("--limit", "invalid_type", "must be an integer.");
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw invalidFlag(
      "--limit",
      "out_of_range",
      "must be an integer from 1 to 100.",
    );
  }
  return value;
}

function parseOptionalRationale(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (raw.includes("\0")) {
    throw invalidFlag(
      "--rationale",
      "invalid_value",
      "must not contain NUL bytes.",
    );
  }
  const trimmed = raw.trim();
  if (!trimmed || [...trimmed].length > 240) {
    throw invalidFlag(
      "--rationale",
      "out_of_range",
      "must be 1 to 240 characters.",
    );
  }
  return trimmed;
}

const galleryListOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["items", "total_count", "hidden_count", "rooms", "has_more"],
  properties: {
    items: {
      type: "array",
      maxItems: 100,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "document_version_id",
          "document_id",
          "message_id",
          "room_id",
          "room_name",
          "filename",
          "media_type",
          "size_bytes",
          "sha256",
          "origin",
          "author",
          "created_at",
        ],
        properties: {
          document_version_id: { type: "string", minLength: 1, maxLength: 64 },
          document_id: { type: "string", minLength: 1, maxLength: 64 },
          message_id: { type: "string", minLength: 1, maxLength: 64 },
          room_id: { type: "string", minLength: 1, maxLength: 64 },
          room_name: { type: "string", maxLength: 200 },
          parent_room_id: { type: "string", minLength: 1, maxLength: 64 },
          filename: { type: "string", maxLength: 255 },
          media_type: { type: "string", maxLength: 128 },
          size_bytes: { type: "integer", minimum: 0 },
          sha256: { type: "string", maxLength: 64 },
          image_width: { type: "integer", minimum: 1 },
          image_height: { type: "integer", minimum: 1 },
          origin: { enum: ["generated", "uploaded"] },
          author: {
            type: "object",
            additionalProperties: false,
            required: ["id", "kind", "display_name"],
            properties: {
              id: { type: "string", minLength: 1, maxLength: 64 },
              kind: { enum: ["human", "agent"] },
              display_name: { type: "string", maxLength: 120 },
            },
          },
          created_at: { type: "string", format: "date-time" },
        },
      },
    },
    total_count: { type: "integer", minimum: 0 },
    hidden_count: { type: "integer", minimum: 0 },
    rooms: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "name", "image_count"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 64 },
          name: { type: "string", maxLength: 200 },
          image_count: { type: "integer", minimum: 0 },
        },
      },
    },
    has_more: { type: "boolean" },
    next_cursor: { type: "string", minLength: 1, maxLength: 1024 },
  },
} as const;

const galleryHideResultOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["document_version_id", "hidden"],
  properties: {
    document_version_id: { type: "string", minLength: 1, maxLength: 64 },
    hidden: { type: "boolean" },
  },
} as const;

const galleryRestoreResultOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["document_version_id", "restored"],
  properties: {
    document_version_id: { type: "string", minLength: 1, maxLength: 64 },
    restored: { type: "boolean" },
  },
} as const;

const galleryRestoreAllResultOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["restored_count"],
  properties: {
    restored_count: { type: "integer", minimum: 0 },
  },
} as const;

function renderGalleryList(result: GalleryJson): string {
  const items = Array.isArray(result.items)
    ? (result.items as GalleryJson[])
    : [];
  const totalCount =
    typeof result.total_count === "number" ? result.total_count : items.length;
  const hiddenCount =
    typeof result.hidden_count === "number" ? result.hidden_count : 0;
  const lines = [
    `Library Gallery: total=${totalCount}  hidden=${hiddenCount}  shown=${items.length}`,
  ];
  if (items.length === 0) {
    lines.push("No gallery images matched the current filter.");
  } else {
    for (const item of items) {
      const dims =
        typeof item.image_width === "number" &&
        typeof item.image_height === "number"
          ? ` ${item.image_width}x${item.image_height}`
          : "";
      lines.push(
        `- ${cleanLine(item.document_version_id)}  [${cleanLine(item.origin)}]  ${cleanLine(item.filename)} (${cleanLine(item.media_type)}${dims})  room=${cleanLine(item.room_name)} (${cleanLine(item.room_id)})  at=${cleanLine(item.created_at)}`,
      );
    }
  }
  if (
    result.has_more === true &&
    typeof result.next_cursor === "string" &&
    result.next_cursor
  ) {
    lines.push(`Next cursor: ${cleanLine(result.next_cursor)}`);
  }
  return lines.join("\n");
}

function readOptionalString(
  input: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = input[key];
  return typeof value === "string" ? value : undefined;
}

function readOptionalBoolean(
  input: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = input[key];
  return typeof value === "boolean" ? value : undefined;
}

export const galleryCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["gallery", "list"],
    toolName: "gallery_list",
    description:
      "List cross-conversation Library Gallery raster images visible or soft-hidden for your Sponsor.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    unavailableInTask: GALLERY_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "gallery",
      "library",
      "images",
      "photos",
      "album",
      "list",
      "browse",
      "attachments",
      "hidden",
    ],
    discoveryAliases: [
      "list gallery images",
      "browse image gallery",
      "library image gallery",
      "list hidden gallery images",
      "cross-conversation images",
    ],
    usage: [
      "[--origin all|generated|uploaded] [--room-id <id>] [--query <text>] [--hidden-only] [--limit <1-100>] [--cursor <token>] [flags]",
    ],
    arguments: [],
    options: {
      "--origin": {
        description:
          "Filter by image origin: all (default), generated, or uploaded.",
        rejectLeadingHyphen: true,
      },
      "--room-id": {
        description: "Optional Room ID filter.",
        rejectLeadingHyphen: true,
      },
      "--query": {
        description:
          "Optional filename or room search substring (up to 200 characters; use --query=<text> for values starting with '-').",
        rejectLeadingHyphen: "separate-token",
      },
      "--hidden-only": {
        description:
          "List only soft-hidden gallery images instead of visible images.",
        boolean: true,
      },
      "--limit": {
        description: "Maximum images per page (1-100, default 30).",
        rejectLeadingHyphen: true,
      },
      "--cursor": {
        description: "Opaque pagination cursor returned by a previous page.",
        rejectLeadingHyphen: true,
      },
    },
    examples: [
      "teamhub gallery list --json",
      "teamhub gallery list --origin generated --limit 20 --json",
      "teamhub gallery list --hidden-only --fields items,total_count,hidden_count --json",
    ],
    notes: [
      "AnotherMe-only read-only Tier A query backed by GET /api/agent/v1/library/gallery with Cache-Control: no-store.",
      "Supports global output budget flags (--fields, --compact, --max-tokens).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        origin: { enum: ["all", "generated", "uploaded"] },
        room_id: { type: "string", minLength: 1, maxLength: 64 },
        query: { type: "string", maxLength: 200 },
        hidden_only: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        cursor: { type: "string", minLength: 1, maxLength: 1024 },
      },
    },
    outputSchema: galleryListOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const rawOrigin = option(args, "--origin");
      const origin =
        rawOrigin !== undefined ? parseOriginFlag(rawOrigin) : undefined;
      const rawRoomId = option(args, "--room-id");
      const roomId =
        rawRoomId !== undefined ? parseRoomIdFlag(rawRoomId) : undefined;
      const rawQuery = option(args, "--query");
      let query: string | undefined;
      if (rawQuery !== undefined) {
        if (rawQuery.includes("\0")) {
          throw invalidFlag(
            "--query",
            "invalid_value",
            "must not contain NUL bytes.",
          );
        }
        const trimmed = rawQuery.trim();
        if ([...trimmed].length > 200) {
          throw invalidFlag(
            "--query",
            "out_of_range",
            "must be at most 200 characters.",
          );
        }
        if (trimmed.length > 0) {
          query = trimmed;
        }
      }
      const hiddenOnly = hasFlag(args, "--hidden-only");
      const rawLimit = option(args, "--limit");
      const limit =
        rawLimit !== undefined ? parseLimitFlag(rawLimit) : undefined;
      const rawCursor = option(args, "--cursor");
      let cursor: string | undefined;
      if (rawCursor !== undefined) {
        if (
          rawCursor.length === 0 ||
          Buffer.byteLength(rawCursor, "utf8") > 1024 ||
          rawCursor.includes("\0")
        ) {
          throw invalidFlag(
            "--cursor",
            "invalid_value",
            "must be 1 to 1024 bytes without NUL characters.",
          );
        }
        cursor = rawCursor;
      }
      return {
        input: {
          ...(origin !== undefined ? { origin } : {}),
          ...(roomId !== undefined ? { room_id: roomId } : {}),
          ...(query !== undefined ? { query } : {}),
          ...(hiddenOnly ? { hidden_only: true } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
        },
      };
    },
    async execute(input, { client }) {
      const originRaw = readOptionalString(input, "origin");
      const query: {
        origin?: GalleryOriginFilter;
        room_id?: string;
        q?: string;
        hidden_only?: boolean;
        limit?: number;
        cursor?: string;
      } = {};
      if (originRaw && isGalleryOriginFilter(originRaw)) {
        query.origin = originRaw;
      }
      const roomId = readOptionalString(input, "room_id");
      if (roomId !== undefined) query.room_id = roomId;
      const q =
        readOptionalString(input, "query") ?? readOptionalString(input, "q");
      if (q !== undefined) query.q = q;
      const hiddenOnly = readOptionalBoolean(input, "hidden_only");
      if (hiddenOnly !== undefined) query.hidden_only = hiddenOnly;
      if (typeof input.limit === "number") query.limit = input.limit;
      const cursor = readOptionalString(input, "cursor");
      if (cursor !== undefined) query.cursor = cursor;

      return await teamHubData(
        client.api.GET("/api/agent/v1/library/gallery", {
          params: { query },
        }),
      );
    },
    render: renderGalleryList,
  },
  {
    command: ["gallery", "hide"],
    toolName: "gallery_hide",
    description:
      "Soft-hide one accessible image version from your Sponsor's Library Gallery without altering source messages.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: GALLERY_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "gallery",
      "library",
      "image",
      "hide",
      "soft-hide",
      "remove",
    ],
    discoveryAliases: [
      "hide gallery image",
      "soft-hide gallery item",
      "remove image from gallery",
    ],
    usage: [
      "<document-version-id> [--dry-run] [--expected-version <token>] [flags]",
    ],
    arguments: [
      "<document-version-id>  Accessible raster image Document Version ID to soft-hide.",
    ],
    options: {
      ...dryRunCommandOptions,
    },
    examples: [
      "teamhub gallery hide doc_ver_01 --dry-run --json",
      "teamhub gallery hide doc_ver_01 --json",
    ],
    notes: [
      "Reversible via `teamhub gallery restore <document-version-id>` or `teamhub gallery restore-all`; source conversations and documents remain untouched.",
      "Supports Plan -> Verify -> Apply via --dry-run and --expected-version.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["document_version_id"],
      properties: {
        document_version_id: { type: "string", minLength: 1, maxLength: 64 },
        ...dryRunInputSchemaProperties,
      },
    },
    outputSchema: withDryRunOutputSchema(galleryHideResultOutputSchema),
    async normalize(args) {
      assertPositionals(args, 1);
      const documentVersionId = parseDocumentVersionId(args.positionals[0]!);
      const dryRunFlags = parseDryRunFlags(args);
      return {
        input: {
          document_version_id: documentVersionId,
          ...dryRunFlags,
        },
      };
    },
    async execute(input, { client, operationId }) {
      const body: GalleryApiComponents["schemas"]["AgentLibraryGalleryHideRequest"] =
        {
          document_version_id: readOptionalString(
            input,
            "document_version_id",
          )!,
          ...(readOptionalBoolean(input, "dry_run") === true
            ? { dry_run: true }
            : {}),
          ...(readOptionalString(input, "expected_state_version") !== undefined
            ? {
                expected_state_version: readOptionalString(
                  input,
                  "expected_state_version",
                ),
              }
            : {}),
          ...(operationId ? { operation_id: operationId } : {}),
        };
      return await teamHubData(
        client.api.POST("/api/agent/v1/library/gallery/hide", {
          body,
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return isDryRunPlanResult(result)
        ? renderDryRunPlan(result, { command: ["gallery", "hide"] })
        : `Soft-hid gallery image ${cleanLine(result.document_version_id)}.`;
    },
  },
  {
    command: ["gallery", "restore"],
    toolName: "gallery_restore",
    description:
      "Restore one soft-hidden raster image version to your Sponsor's Library Gallery.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: GALLERY_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "gallery",
      "library",
      "image",
      "restore",
      "unhide",
      "recover",
    ],
    discoveryAliases: [
      "restore gallery image",
      "unhide gallery item",
      "recover hidden image",
    ],
    usage: [
      "<document-version-id> [--dry-run] [--expected-version <token>] [flags]",
    ],
    arguments: [
      "<document-version-id>  Soft-hidden raster image Document Version ID to restore.",
    ],
    options: {
      ...dryRunCommandOptions,
    },
    examples: [
      "teamhub gallery restore doc_ver_01 --dry-run --json",
      "teamhub gallery restore doc_ver_01 --json",
    ],
    notes: [
      "Supports Plan -> Verify -> Apply via --dry-run and --expected-version.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["document_version_id"],
      properties: {
        document_version_id: { type: "string", minLength: 1, maxLength: 64 },
        ...dryRunInputSchemaProperties,
      },
    },
    outputSchema: withDryRunOutputSchema(galleryRestoreResultOutputSchema),
    async normalize(args) {
      assertPositionals(args, 1);
      const documentVersionId = parseDocumentVersionId(args.positionals[0]!);
      const dryRunFlags = parseDryRunFlags(args);
      return {
        input: {
          document_version_id: documentVersionId,
          ...dryRunFlags,
        },
      };
    },
    async execute(input, { client, operationId }) {
      const body: GalleryApiComponents["schemas"]["AgentLibraryGalleryRestoreRequest"] =
        {
          document_version_id: readOptionalString(
            input,
            "document_version_id",
          )!,
          ...(readOptionalBoolean(input, "dry_run") === true
            ? { dry_run: true }
            : {}),
          ...(readOptionalString(input, "expected_state_version") !== undefined
            ? {
                expected_state_version: readOptionalString(
                  input,
                  "expected_state_version",
                ),
              }
            : {}),
          ...(operationId ? { operation_id: operationId } : {}),
        };
      return await teamHubData(
        client.api.POST("/api/agent/v1/library/gallery/restore", {
          body,
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      if (isDryRunPlanResult(result)) {
        return renderDryRunPlan(result, { command: ["gallery", "restore"] });
      }
      return result.restored === true
        ? `Restored gallery image ${cleanLine(result.document_version_id)}.`
        : `Gallery image ${cleanLine(result.document_version_id)} was already visible.`;
    },
  },
  {
    command: ["gallery", "restore-all"],
    toolName: "gallery_restore_all",
    description:
      "Restore all soft-hidden Library Gallery images for your Sponsor in the authenticated Tenant.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: GALLERY_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "gallery",
      "library",
      "images",
      "restore",
      "restore-all",
      "unhide",
      "recover",
    ],
    discoveryAliases: [
      "restore all gallery images",
      "unhide all gallery images",
      "recover all hidden gallery items",
    ],
    usage: ["[--dry-run] [--expected-version <token>] [flags]"],
    arguments: [],
    options: {
      ...dryRunCommandOptions,
    },
    examples: [
      "teamhub gallery restore-all --dry-run --json",
      "teamhub gallery restore-all --json",
    ],
    notes: [
      "Supports Plan -> Verify -> Apply via --dry-run and --expected-version.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ...dryRunInputSchemaProperties,
      },
    },
    outputSchema: withDryRunOutputSchema(galleryRestoreAllResultOutputSchema),
    async normalize(args) {
      assertPositionals(args, 0);
      const dryRunFlags = parseDryRunFlags(args);
      return {
        input: {
          ...dryRunFlags,
        },
      };
    },
    async execute(input, { client, operationId }) {
      const body: GalleryApiComponents["schemas"]["AgentLibraryGalleryRestoreAllRequest"] =
        {
          ...(readOptionalBoolean(input, "dry_run") === true
            ? { dry_run: true }
            : {}),
          ...(readOptionalString(input, "expected_state_version") !== undefined
            ? {
                expected_state_version: readOptionalString(
                  input,
                  "expected_state_version",
                ),
              }
            : {}),
          ...(operationId ? { operation_id: operationId } : {}),
        };
      return await teamHubData(
        client.api.POST("/api/agent/v1/library/gallery/restore-all", {
          body,
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return isDryRunPlanResult(result)
        ? renderDryRunPlan(result, { command: ["gallery", "restore-all"] })
        : `Restored ${cleanLine(result.restored_count)} hidden Library Gallery image(s).`;
    },
  },
  {
    command: ["gallery", "clear"],
    toolName: "gallery_clear",
    description:
      "Request bulk soft-hide of visible Library Gallery images behind a Sponsor confirmation card (Tier C, exits with code 6).",
    readOnly: false,
    approval: "confirm",
    tier: "C",
    schema: true,
    operationId: true,
    unavailableInTask: GALLERY_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "gallery",
      "library",
      "images",
      "clear",
      "bulk-hide",
      "hide-all",
      "clean",
    ],
    discoveryAliases: [
      "clear image gallery",
      "clear gallery",
      "bulk hide gallery images",
      "hide all gallery images",
    ],
    usage: [
      "[--origin all|generated|uploaded] [--room-id <id>] [--rationale <reason>] [--dry-run] [--expected-version <token>] [flags]",
    ],
    arguments: [],
    options: {
      "--origin": {
        description:
          "Optional origin scope to soft-hide: all (default), generated, or uploaded.",
        rejectLeadingHyphen: true,
      },
      "--room-id": {
        description: "Optional Room ID scope to soft-hide.",
        rejectLeadingHyphen: true,
      },
      "--rationale": {
        description:
          "Optional reason displayed on the Sponsor's confirmation card (1-240 characters).",
        rejectLeadingHyphen: true,
      },
      ...dryRunCommandOptions,
    },
    examples: [
      "teamhub gallery clear --origin generated --dry-run --json",
      'teamhub gallery clear --room-id room_01 --rationale "Declutter generated drafts" --json',
    ],
    notes: [
      "Requires explicit Sponsor approval on a cli_action_confirmation card (action_code: gallery.clear, exits with code 6).",
      "Soft-hiding is reversible via `teamhub gallery restore-all`; source conversations remain untouched.",
      "Use --dry-run to inspect the affected count and state version without creating a confirmation card (exits with code 0).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        origin: { enum: ["all", "generated", "uploaded"] },
        room_id: { type: "string", minLength: 1, maxLength: 64 },
        rationale: { type: "string", minLength: 1, maxLength: 240 },
        ...dryRunInputSchemaProperties,
      },
    },
    outputSchema: withDryRunOutputSchema(pendingConfirmationOutputSchema),
    async normalize(args) {
      assertPositionals(args, 0);
      const rawOrigin = option(args, "--origin");
      const origin =
        rawOrigin !== undefined ? parseOriginFlag(rawOrigin) : undefined;
      const rawRoomId = option(args, "--room-id");
      const roomId =
        rawRoomId !== undefined ? parseRoomIdFlag(rawRoomId) : undefined;
      const rationale = parseOptionalRationale(option(args, "--rationale"));
      const dryRunFlags = parseDryRunFlags(args);
      return {
        input: {
          ...(origin !== undefined ? { origin } : {}),
          ...(roomId !== undefined ? { room_id: roomId } : {}),
          ...(rationale !== undefined ? { rationale } : {}),
          ...dryRunFlags,
        },
      };
    },
    async execute(input, { client, operationId }) {
      const originRaw = readOptionalString(input, "origin");
      const body: GalleryApiComponents["schemas"]["AgentLibraryGalleryClearRequest"] =
        {
          ...(originRaw && isGalleryOriginFilter(originRaw)
            ? { origin: originRaw }
            : {}),
          ...(readOptionalString(input, "room_id") !== undefined
            ? { room_id: readOptionalString(input, "room_id") }
            : {}),
          ...(readOptionalString(input, "rationale") !== undefined
            ? { rationale: readOptionalString(input, "rationale") }
            : {}),
          ...(readOptionalBoolean(input, "dry_run") === true
            ? { dry_run: true }
            : {}),
          ...(readOptionalString(input, "expected_state_version") !== undefined
            ? {
                expected_state_version: readOptionalString(
                  input,
                  "expected_state_version",
                ),
              }
            : {}),
          ...(operationId ? { operation_id: operationId } : {}),
        };
      return await teamHubData(
        client.api.POST("/api/agent/v1/library/gallery/clear", {
          body,
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return isDryRunPlanResult(result)
        ? renderDryRunPlan(result, { command: ["gallery", "clear"] })
        : `Library Gallery clear requested (${cleanLine(result.approval_request_id)}).`;
    },
  },
];
