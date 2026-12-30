import type { components as LibraryApiComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import type {
  CommandArguments,
  CommandDefinition,
} from "./command-definition.js";
import { assertPositionals, option, values } from "./command-input.js";
import {
  pendingConfirmationOutputSchema,
  renderPendingConfirmation,
} from "./confirmation-contract.js";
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
  missingFlag,
} from "./input-issues.js";
import {
  librarySearchOutputSchema,
  libraryStorageOutputSchema,
  libraryTrashListOutputSchema,
  libraryTrashMoveResultOutputSchema,
  libraryTrashRestoreResultOutputSchema,
} from "./library-schemas.js";

type LibraryJson = Record<string, unknown>;

const LIBRARY_UNAVAILABLE_IN_TASK =
  "Library Search, Storage, and Trash commands are unavailable inside a Task context; ask your Sponsor's AnotherMe in its Meta chat instead.";

const OPAQUE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const MAX_BATCH_DOCUMENT_IDS = 200;

const cleanLine = (value: unknown): string =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

const hasFlag = (args: CommandArguments, name: string): boolean =>
  args.options[name] !== undefined;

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

function readStringArray(
  input: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = input[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function isRecord(value: unknown): value is LibraryJson {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatBytes(bytes: unknown): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
    return "0 B";
  }
  if (bytes < 1024) return `${Math.trunc(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let val = bytes / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(val >= 10 ? 1 : 2)} ${units[idx]!}`;
}

function parseDocumentId(raw: string, fieldName = "document_id"): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || !OPAQUE_ID_PATTERN.test(trimmed)) {
    throw invalidInput(`Provide a valid 1-64 character opaque ${fieldName}.`, [
      inputIssue(
        fieldName,
        "invalid_value",
        "must be 1 to 64 letters, digits, underscores, or hyphens starting with a letter or digit.",
      ),
    ]);
  }
  return trimmed;
}

function parseUniqueDocumentIds(
  rawIds: readonly string[],
  flagLabel: string,
): string[] {
  if (rawIds.length === 0 || rawIds.length > MAX_BATCH_DOCUMENT_IDS) {
    throw invalidFlag(
      flagLabel,
      "out_of_range",
      `must contain 1 to ${MAX_BATCH_DOCUMENT_IDS} unique Document IDs.`,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawIds) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed !== raw || !OPAQUE_ID_PATTERN.test(trimmed)) {
      throw invalidFlag(
        flagLabel,
        "invalid_value",
        "must contain valid 1-64 character opaque Document IDs.",
      );
    }
    if (seen.has(trimmed)) {
      throw invalidFlag(
        flagLabel,
        "invalid_value",
        "must not contain duplicate Document IDs.",
      );
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseDocumentIdsCsv(raw: string): string[] {
  if (!raw.trim()) {
    throw invalidFlag(
      "--document-ids",
      "invalid_value",
      "must contain 1 to 200 comma-separated Document IDs.",
    );
  }
  const parts = raw.split(",");
  if (parts.some((part) => part.trim() === "" || part !== part.trim())) {
    throw invalidFlag(
      "--document-ids",
      "invalid_value",
      "must not contain blank or whitespace-padded entries.",
    );
  }
  return parseUniqueDocumentIds(parts, "--document-ids");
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

function parseCursorFlag(raw: string): string {
  if (
    raw.length === 0 ||
    Buffer.byteLength(raw, "utf8") > 4096 ||
    raw.includes("\0")
  ) {
    throw invalidFlag(
      "--cursor",
      "invalid_value",
      "must be 1 to 4096 bytes without NUL characters.",
    );
  }
  return raw;
}

function parseSearchQuery(raw: string, flagName?: string): string {
  if (raw.includes("\0")) {
    throw flagName
      ? invalidFlag(flagName, "invalid_value", "must not contain NUL bytes.")
      : invalidInput("Search query must not contain NUL bytes.", [
          inputIssue("query", "invalid_value", "must not contain NUL bytes."),
        ]);
  }
  const trimmed = raw.trim();
  const len = [...trimmed].length;
  if (len === 0 || len > 200) {
    throw flagName
      ? invalidFlag(
          flagName,
          "out_of_range",
          "must be 1 to 200 non-empty characters.",
        )
      : invalidInput("Search query must be 1 to 200 non-empty characters.", [
          inputIssue(
            "query",
            "out_of_range",
            "must be 1 to 200 non-empty characters.",
          ),
        ]);
  }
  return trimmed;
}

function parseOptionalRationale(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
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

function renderLibrarySearch(result: LibraryJson): string {
  const items = Array.isArray(result.items)
    ? result.items.filter(isRecord)
    : [];
  const lines = [`Library search results: shown=${items.length}`];
  if (items.length === 0) {
    lines.push("No accessible Library Documents matched your query.");
  } else {
    for (const item of items) {
      const owner = isRecord(item.owner)
        ? cleanLine(item.owner.display_name)
        : "";
      lines.push(
        `- ${cleanLine(item.id)}  ${cleanLine(item.title)}  [${cleanLine(item.format)}]  ${formatBytes(item.size_bytes)}  owner=${owner}  updated=${cleanLine(item.updated_at)}`,
      );
      if (
        isRecord(item.search_match) &&
        typeof item.search_match.body_snippet === "string" &&
        item.search_match.body_snippet.trim()
      ) {
        lines.push(`  snippet: ${cleanLine(item.search_match.body_snippet)}`);
      }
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

function renderLibraryStorage(result: LibraryJson): string {
  const owned = isRecord(result.owned) ? result.owned : {};
  const shared = isRecord(result.shared) ? result.shared : {};
  const topDocs = Array.isArray(result.top_large_documents)
    ? result.top_large_documents.filter(isRecord)
    : [];
  const byOwner = Array.isArray(result.by_owner)
    ? result.by_owner.filter(isRecord)
    : [];
  const lines = [
    `Library Storage Summary:`,
    `Active: docs=${cleanLine(result.active_documents_count)}  logical=${formatBytes(result.active_logical_bytes)}  unique=${formatBytes(result.active_unique_bytes)}`,
    `Owned: docs=${cleanLine(owned.documents_count)}  logical=${formatBytes(owned.logical_bytes)}  unique=${formatBytes(owned.unique_bytes)}`,
    `Shared: docs=${cleanLine(shared.documents_count)}  logical=${formatBytes(shared.logical_bytes)}  unique=${formatBytes(shared.unique_bytes)}`,
    `Trash: docs=${cleanLine(result.trash_documents_count)}  reclaimable=${formatBytes(result.trash_reclaimable_bytes)}  logical=${formatBytes(result.trash_logical_bytes)}  snapshot=${cleanLine(result.trash_snapshot_token)}`,
  ];
  if (topDocs.length > 0) {
    lines.push("Top large documents:");
    for (const doc of topDocs) {
      lines.push(
        `- ${cleanLine(doc.id)}  ${cleanLine(doc.title)}  [${cleanLine(doc.scope)}]  ${formatBytes(doc.size_bytes)}`,
      );
    }
  }
  if (byOwner.length > 0) {
    lines.push("By owner:");
    for (const entry of byOwner) {
      const owner = isRecord(entry.owner) ? entry.owner : {};
      lines.push(
        `- ${cleanLine(owner.display_name)} (${cleanLine(entry.scope)}): docs=${cleanLine(entry.documents_count)}  unique=${formatBytes(entry.unique_bytes)}`,
      );
    }
  }
  return lines.join("\n");
}

function renderLibraryTrashList(result: LibraryJson): string {
  const items = Array.isArray(result.items)
    ? result.items.filter(isRecord)
    : [];
  const lines = [
    `Library Trash: total=${cleanLine(result.total_count)}  reclaimable=${formatBytes(result.reclaimable_bytes)}  logical=${formatBytes(result.logical_bytes)}  snapshot=${cleanLine(result.snapshot_token)}`,
  ];
  if (items.length === 0) {
    lines.push("Library Trash is empty.");
  } else {
    for (const item of items) {
      const owner = isRecord(item.owner)
        ? cleanLine(item.owner.display_name)
        : "";
      lines.push(
        `- ${cleanLine(item.id)}  ${cleanLine(item.title)}  [${cleanLine(item.format)}]  ${formatBytes(item.size_bytes)}  owner=${owner}  trashed=${cleanLine(item.trashed_at)}`,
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

export const libraryCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["docs", "search"],
    toolName: "library_docs_search",
    description:
      "Full-text search accessible Library Documents for your Sponsor in the authenticated Tenant.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    unavailableInTask: LIBRARY_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "documents",
      "library",
      "search",
      "full-text",
      "find",
      "query",
      "files",
    ],
    discoveryAliases: [
      "search library documents",
      "full-text document search",
      "find documents",
      "keyword document search",
    ],
    usage: [
      "<query> [--limit <1-100>] [--cursor <token>] [flags]",
      "--query <text> [--limit <1-100>] [--cursor <token>] [flags]",
    ],
    arguments: [
      "<query>  Search keywords (1-200 characters; mutually exclusive with --query).",
    ],
    options: {
      "--query": {
        description:
          "Search keywords (1-200 characters; use --query=<text> for values starting with '-').",
        rejectLeadingHyphen: "separate-token",
      },
      "--limit": {
        description: "Maximum search hits per page (1-100, default 50).",
        rejectLeadingHyphen: true,
      },
      "--cursor": {
        description: "Opaque pagination cursor returned by a previous page.",
        rejectLeadingHyphen: true,
      },
    },
    examples: [
      'teamhub docs search "quarterly budget" --json',
      'teamhub docs search --query "roadmap" --limit 20 --json',
    ],
    notes: [
      "AnotherMe-only Tier A read backed by GET /api/agent/v1/library/documents/search with Cache-Control: no-store.",
      "Tenant is pinned server-side from your Agent credential; internal AccessV2 provenance graphs are omitted.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1, maxLength: 200 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        cursor: { type: "string", minLength: 1, maxLength: 4096 },
      },
    },
    outputSchema: librarySearchOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0, 1);
      const rawQueryFlag = option(args, "--query");
      const rawPositional = args.positionals[0];
      if (rawQueryFlag !== undefined && rawPositional !== undefined) {
        throw conflictingFlags(["<query>", "--query"]);
      }
      if (rawQueryFlag === undefined && rawPositional === undefined) {
        throw missingFlag(["<query>", "--query"]);
      }
      const query =
        rawQueryFlag !== undefined
          ? parseSearchQuery(rawQueryFlag, "--query")
          : parseSearchQuery(rawPositional!);
      const rawLimit = option(args, "--limit");
      const limit =
        rawLimit !== undefined ? parseLimitFlag(rawLimit) : undefined;
      const rawCursor = option(args, "--cursor");
      const cursor =
        rawCursor !== undefined ? parseCursorFlag(rawCursor) : undefined;
      return {
        input: {
          query,
          ...(limit !== undefined ? { limit } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
        },
      };
    },
    async execute(input, { client }) {
      const q =
        readOptionalString(input, "query") ?? readOptionalString(input, "q")!;
      const limit = typeof input.limit === "number" ? input.limit : undefined;
      const cursor = readOptionalString(input, "cursor");
      return await teamHubData(
        client.api.GET("/api/agent/v1/library/documents/search", {
          params: {
            query: {
              q,
              ...(limit !== undefined ? { limit } : {}),
              ...(cursor !== undefined ? { cursor } : {}),
            },
          },
        }),
      );
    },
    render: renderLibrarySearch,
  },
  {
    command: ["docs", "storage"],
    toolName: "library_storage_summary",
    description:
      "Show Tenant-pinned cloud Library storage usage, top large documents, owner breakdown, and Trash reclaimable footprint.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    unavailableInTask: LIBRARY_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "documents",
      "library",
      "storage",
      "quota",
      "disk",
      "space",
      "size",
      "usage",
      "trash",
    ],
    discoveryAliases: [
      "cloud storage summary",
      "library storage usage",
      "document storage footprint",
      "check storage space",
    ],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: [
      "teamhub docs storage --json",
      "teamhub docs storage --fields active_documents_count,active_unique_bytes,trash_reclaimable_bytes --json",
    ],
    notes: [
      "AnotherMe-only Tier A read backed by GET /api/agent/v1/library/storage/summary with Cache-Control: no-store.",
      "Host database size is strictly excluded from Agent responses.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: libraryStorageOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client }) {
      return await teamHubData(
        client.api.GET("/api/agent/v1/library/storage/summary", {}),
      );
    },
    render: renderLibraryStorage,
  },
  {
    command: ["docs", "trash", "list"],
    toolName: "library_trash_list",
    description:
      "List trashed Library Documents with reclaimable byte totals and a snapshot token for your Sponsor.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    unavailableInTask: LIBRARY_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "documents",
      "library",
      "trash",
      "recycle",
      "bin",
      "deleted",
      "list",
    ],
    discoveryAliases: [
      "list library trash",
      "view trashed documents",
      "show recycle bin",
      "list deleted documents",
    ],
    usage: ["[--limit <1-100>] [--cursor <token>] [flags]"],
    arguments: [],
    options: {
      "--limit": {
        description: "Maximum trashed Documents per page (1-100, default 50).",
        rejectLeadingHyphen: true,
      },
      "--cursor": {
        description: "Opaque pagination cursor returned by a previous page.",
        rejectLeadingHyphen: true,
      },
    },
    examples: [
      "teamhub docs trash list --json",
      "teamhub docs trash list --limit 25 --json",
    ],
    notes: [
      "AnotherMe-only Tier A read backed by GET /api/agent/v1/library/trash with Cache-Control: no-store.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100 },
        cursor: { type: "string", minLength: 1, maxLength: 4096 },
      },
    },
    outputSchema: libraryTrashListOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const rawLimit = option(args, "--limit");
      const limit =
        rawLimit !== undefined ? parseLimitFlag(rawLimit) : undefined;
      const rawCursor = option(args, "--cursor");
      const cursor =
        rawCursor !== undefined ? parseCursorFlag(rawCursor) : undefined;
      return {
        input: {
          ...(limit !== undefined ? { limit } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
        },
      };
    },
    async execute(input, { client }) {
      const limit = typeof input.limit === "number" ? input.limit : undefined;
      const cursor = readOptionalString(input, "cursor");
      return await teamHubData(
        client.api.GET("/api/agent/v1/library/trash", {
          params: {
            query: {
              ...(limit !== undefined ? { limit } : {}),
              ...(cursor !== undefined ? { cursor } : {}),
            },
          },
        }),
      );
    },
    render: renderLibraryTrashList,
  },
  {
    command: ["docs", "trash", "move"],
    toolName: "library_trash_move",
    description:
      "Move 1 to 200 accessible Library Documents to Trash (reversible via docs trash restore).",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: LIBRARY_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "documents",
      "library",
      "trash",
      "delete",
      "soft-delete",
      "move",
      "remove",
    ],
    discoveryAliases: [
      "move documents to trash",
      "trash document",
      "batch trash documents",
      "soft delete documents",
    ],
    usage: [
      "<document-id> [--dry-run] [--expected-version <token>] [flags]",
      "--document-id <id>... [--dry-run] [--expected-version <token>] [flags]",
      "--document-ids <id1,id2,...> [--dry-run] [--expected-version <token>] [flags]",
    ],
    arguments: [
      "<document-id>  Single Document ID to move to Trash (mutually exclusive with --document-id and --document-ids).",
    ],
    options: {
      "--document-id": {
        description:
          "Document ID to move to Trash (repeatable, 1-200 unique IDs).",
        repeatable: true,
        rejectLeadingHyphen: true,
      },
      "--document-ids": {
        description:
          "Comma-separated Document IDs to move to Trash (1-200 unique IDs).",
        rejectLeadingHyphen: true,
      },
      ...dryRunCommandOptions,
    },
    examples: [
      "teamhub docs trash move doc_01 --dry-run --json",
      "teamhub docs trash move --document-id doc_01 --document-id doc_02 --json",
    ],
    notes: [
      "Reversible Tier B write backed by POST /api/agent/v1/library/trash/move.",
      "Supports Plan -> Verify -> Apply via --dry-run, --expected-version, and --operation-id.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["document_ids"],
      properties: {
        document_ids: {
          type: "array",
          minItems: 1,
          maxItems: 200,
          uniqueItems: true,
          items: { type: "string", minLength: 1, maxLength: 64 },
        },
        ...dryRunInputSchemaProperties,
      },
    },
    outputSchema: withDryRunOutputSchema(libraryTrashMoveResultOutputSchema),
    async normalize(args) {
      assertPositionals(args, 0, 1);
      const repeated = values(args, "--document-id");
      const csv = option(args, "--document-ids");
      const positional = args.positionals[0];
      const sources: string[] = [];
      if (positional !== undefined) sources.push("<document-id>");
      if (repeated.length > 0) sources.push("--document-id");
      if (csv !== undefined) sources.push("--document-ids");
      if (sources.length === 0) {
        throw missingFlag(["<document-id>", "--document-id", "--document-ids"]);
      }
      if (sources.length > 1) {
        throw conflictingFlags(sources);
      }
      const documentIds =
        positional !== undefined
          ? [parseDocumentId(positional)]
          : repeated.length > 0
            ? parseUniqueDocumentIds(repeated, "--document-id")
            : parseDocumentIdsCsv(csv!);
      const dryRunFlags = parseDryRunFlags(args);
      return {
        input: {
          document_ids: documentIds,
          ...dryRunFlags,
        },
      };
    },
    async execute(input, { client, operationId }) {
      const documentIds = readStringArray(input, "document_ids") ?? [];
      const body: LibraryApiComponents["schemas"]["AgentLibraryTrashMoveRequest"] =
        {
          document_ids: documentIds,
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
        client.api.POST("/api/agent/v1/library/trash/move", {
          body,
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      if (isDryRunPlanResult(result)) {
        return renderDryRunPlan(result, { command: ["docs", "trash", "move"] });
      }
      const succeeded = Array.isArray(result.succeeded)
        ? result.succeeded.length
        : 0;
      const failed = Array.isArray(result.failed) ? result.failed.length : 0;
      return `Moved ${succeeded} Document(s) to Library Trash (${failed} failed). State version: ${cleanLine(result.state_version)}`;
    },
  },
  {
    command: ["docs", "trash", "restore"],
    toolName: "library_trash_restore",
    description:
      "Restore one trashed Library Document back to active status for your Sponsor.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: LIBRARY_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "documents",
      "library",
      "trash",
      "restore",
      "recover",
      "undelete",
    ],
    discoveryAliases: [
      "restore trashed document",
      "recover deleted document",
      "undelete document",
    ],
    usage: ["<document-id> [--dry-run] [--expected-version <token>] [flags]"],
    arguments: ["<document-id>  Trashed Document ID to restore."],
    options: {
      ...dryRunCommandOptions,
    },
    examples: [
      "teamhub docs trash restore doc_01 --dry-run --json",
      "teamhub docs trash restore doc_01 --json",
    ],
    notes: [
      "Reversible Tier B write backed by POST /api/agent/v1/library/trash/restore.",
      "Supports Plan -> Verify -> Apply via --dry-run, --expected-version, and --operation-id.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["document_id"],
      properties: {
        document_id: { type: "string", minLength: 1, maxLength: 64 },
        ...dryRunInputSchemaProperties,
      },
    },
    outputSchema: withDryRunOutputSchema(libraryTrashRestoreResultOutputSchema),
    async normalize(args) {
      assertPositionals(args, 1);
      const documentId = parseDocumentId(args.positionals[0]!);
      const dryRunFlags = parseDryRunFlags(args);
      return {
        input: {
          document_id: documentId,
          ...dryRunFlags,
        },
      };
    },
    async execute(input, { client, operationId }) {
      const body: LibraryApiComponents["schemas"]["AgentLibraryTrashRestoreRequest"] =
        {
          document_id: readOptionalString(input, "document_id")!,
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
        client.api.POST("/api/agent/v1/library/trash/restore", {
          body,
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      if (isDryRunPlanResult(result)) {
        return renderDryRunPlan(result, {
          command: ["docs", "trash", "restore"],
        });
      }
      return result.restored === true
        ? `Restored Library Document ${cleanLine(result.document_id)} to active status. State version: ${cleanLine(result.state_version)}`
        : `Library Document ${cleanLine(result.document_id)} was already active. State version: ${cleanLine(result.state_version)}`;
    },
  },
  {
    command: ["docs", "trash", "purge"],
    toolName: "library_trash_purge",
    description:
      "Request irreversible permanent deletion of trashed Library Documents behind a Sponsor confirmation card (Tier C, exits with code 6).",
    readOnly: false,
    approval: "confirm",
    tier: "C",
    schema: true,
    operationId: true,
    unavailableInTask: LIBRARY_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "documents",
      "library",
      "trash",
      "purge",
      "empty",
      "permanent-delete",
      "reclaim",
    ],
    discoveryAliases: [
      "empty library trash",
      "purge trashed documents",
      "permanently delete documents",
      "reclaim trash storage",
    ],
    usage: [
      "--all [--rationale <reason>] [--dry-run] [--expected-version <token>] [flags]",
      "--document-id <id>... [--rationale <reason>] [--dry-run] [--expected-version <token>] [flags]",
      "--document-ids <id1,id2,...> [--rationale <reason>] [--dry-run] [--expected-version <token>] [flags]",
    ],
    arguments: [],
    options: {
      "--all": {
        description:
          "Purge all eligible trashed Documents in your Library Trash (mutually exclusive with --document-id / --document-ids).",
        boolean: true,
      },
      "--document-id": {
        description:
          "Trashed Document ID to purge permanently (repeatable, 1-200 unique IDs).",
        repeatable: true,
        rejectLeadingHyphen: true,
      },
      "--document-ids": {
        description:
          "Comma-separated trashed Document IDs to purge permanently (1-200 unique IDs).",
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
      "teamhub docs trash purge --all --dry-run --json",
      'teamhub docs trash purge --document-id doc_01 --rationale "Reclaim storage space" --json',
    ],
    notes: [
      "Requires explicit Sponsor approval on a critical irreversible cli_action_confirmation card (action_code: docs.trash.purge, exits with code 6).",
      "Use --dry-run to inspect eligible_count, protected_count, reclaimable_bytes, and expected_state_version without creating a card (exits with code 0).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        all: {
          type: "boolean",
          description:
            "When true, purge all eligible trashed Documents in the authenticated Tenant (mutually exclusive with document_ids).",
        },
        document_ids: {
          type: "array",
          minItems: 1,
          maxItems: 200,
          uniqueItems: true,
          description:
            "Specific trashed Document IDs to purge permanently (mutually exclusive with all).",
          items: { type: "string", minLength: 1, maxLength: 64 },
        },
        rationale: { type: "string", minLength: 1, maxLength: 240 },
        ...dryRunInputSchemaProperties,
      },
    },
    outputSchema: withDryRunOutputSchema(pendingConfirmationOutputSchema),
    async normalize(args) {
      assertPositionals(args, 0);
      const all = hasFlag(args, "--all");
      const repeated = values(args, "--document-id");
      const csv = option(args, "--document-ids");
      const sources: string[] = [];
      if (all) sources.push("--all");
      if (repeated.length > 0) sources.push("--document-id");
      if (csv !== undefined) sources.push("--document-ids");
      if (sources.length === 0) {
        throw missingFlag(["--all", "--document-id", "--document-ids"]);
      }
      if (sources.length > 1) {
        throw conflictingFlags(sources);
      }
      const documentIds =
        repeated.length > 0
          ? parseUniqueDocumentIds(repeated, "--document-id")
          : csv !== undefined
            ? parseDocumentIdsCsv(csv)
            : undefined;
      const rationale = parseOptionalRationale(option(args, "--rationale"));
      const dryRunFlags = parseDryRunFlags(args);
      return {
        input: {
          ...(all ? { all: true } : {}),
          ...(documentIds !== undefined ? { document_ids: documentIds } : {}),
          ...(rationale !== undefined ? { rationale } : {}),
          ...dryRunFlags,
        },
      };
    },
    async execute(input, { client, operationId }) {
      const purgeAll = readOptionalBoolean(input, "all") === true;
      const documentIds = readStringArray(input, "document_ids");
      const rationale = readOptionalString(input, "rationale");
      const body: LibraryApiComponents["schemas"]["AgentLibraryTrashPurgeRequest"] =
        {
          ...(purgeAll ? { purge_all: true } : {}),
          ...(documentIds !== undefined ? { document_ids: documentIds } : {}),
          ...(rationale !== undefined ? { rationale } : {}),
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
        client.api.POST("/api/agent/v1/library/trash/purge", {
          body,
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return isDryRunPlanResult(result)
        ? renderDryRunPlan(result, { command: ["docs", "trash", "purge"] })
        : renderPendingConfirmation(result);
    },
  },
];
