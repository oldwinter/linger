import type { components as WikiApiComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import type {
  CommandArguments,
  CommandDefinition,
} from "./command-definition.js";
import { assertPositionals, option, values } from "./command-input.js";
import { displayText } from "./display-text.js";
import { operationHeaders, teamHubData } from "./http-client.js";
import { inputIssue, invalidFlag, invalidInput } from "./input-issues.js";

type WikiJson = Record<string, unknown>;
type WikiMemoryKind = WikiApiComponents["schemas"]["AgentWikiMemoryEntryKind"];

const WIKI_REFRESH_UNAVAILABLE_IN_TASK =
  "Personal Wiki refresh mutations are unavailable inside a Task context; ask your Sponsor's AnotherMe in its Meta chat instead.";

const VALID_MEMORY_KINDS = new Set<WikiMemoryKind>([
  "daily",
  "weekly",
  "meeting",
]);
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const DOC_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const MEMORY_ID_PATTERN = /^memory_[a-f0-9]{24}$/u;

const compactText = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

function parseWikiInt(
  raw: string,
  flag: string,
  min: number,
  max: number,
): number {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) {
    throw invalidFlag(flag, "invalid_type", "Expected a positive integer.");
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw invalidFlag(
      flag,
      "out_of_range",
      `Expected an integer between ${min} and ${max}.`,
    );
  }
  return parsed;
}

function collectCleanStrings(
  args: CommandArguments,
  flag: string,
  maxItems: number,
  maxLen: number,
): string[] | undefined {
  const rawList = values(args, flag);
  if (rawList.length === 0) return undefined;
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawList) {
    const item = raw.trim();
    if (!item || item.length > maxLen) {
      throw invalidFlag(
        flag,
        "invalid_value",
        `Each value must be 1 to ${maxLen} characters.`,
      );
    }
    if (!seen.has(item)) {
      seen.add(item);
      deduped.push(item);
    }
  }
  if (deduped.length > maxItems) {
    throw invalidFlag(
      flag,
      "out_of_range",
      `Provide at most ${maxItems} values.`,
    );
  }
  return deduped;
}

const wikiStatusOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["tenant_id", "owner_actor_id", "published_generation", "state"],
  properties: {
    id: { type: "string" },
    tenant_id: { type: "string" },
    owner_actor_id: { type: "string" },
    published_generation: { type: "integer", minimum: 0 },
    state: { type: "string", enum: ["idle", "refreshing", "failed"] },
    failure_reason: { type: "string" },
    preview_revision: { type: "integer", minimum: 0 },
    latest_refresh_id: { type: "string" },
    current_revision_id: { type: "string" },
    created_at: { type: "string", format: "date-time" },
    updated_at: { type: "string", format: "date-time" },
    diagnostics: { type: "object" },
  },
} as const;

const wikiMemoryEntryOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "kind", "path", "title", "summary", "updated_at", "content"],
  properties: {
    id: { type: "string" },
    kind: { type: "string", enum: ["daily", "weekly", "meeting"] },
    meeting: { type: "object" },
    path: { type: "string" },
    title: { type: "string" },
    summary: { type: "string" },
    updated_at: { type: "string", format: "date-time" },
    date: { type: "string" },
    content: { type: "string" },
  },
} as const;

function renderWikiStatus(result: WikiJson): string {
  const lines = [
    `Personal Wiki: state=${compactText(result.state)}  generation=${compactText(result.published_generation)}`,
  ];
  if (typeof result.current_revision_id === "string") {
    lines.push(`Current revision: ${compactText(result.current_revision_id)}`);
  }
  if (typeof result.latest_refresh_id === "string") {
    lines.push(`Latest refresh: ${compactText(result.latest_refresh_id)}`);
  }
  if (typeof result.failure_reason === "string") {
    lines.push(`Failure reason: ${compactText(result.failure_reason)}`);
  }
  const diag = result.diagnostics as WikiJson | undefined;
  if (diag && typeof diag === "object") {
    const src = diag.sources as WikiJson | undefined;
    if (src) {
      lines.push(
        `Sources: usable=${compactText(src.usable_count)} published=${compactText(src.published_count)} pending=${compactText(src.pending_count)} deferred=${compactText(src.deferred_count)} excluded=${compactText(src.excluded_count)}`,
      );
    }
    const cols = diag.collections as WikiJson | undefined;
    if (cols) {
      lines.push(
        `Pages: total=${compactText(cols.total)} (projects=${compactText(cols.projects)} topics=${compactText(cols.topics)} contacts=${compactText(cols.contacts)} clients=${compactText(cols.clients)} sessions=${compactText(cols.sessions)} adrs=${compactText(cols.adrs)} runbooks=${compactText(cols.runbooks)} ideas=${compactText(cols.ideas)})`,
      );
    }
  }
  return lines.join("\n");
}

function renderWikiPreview(result: WikiJson): string {
  const pages = Array.isArray(result.pages) ? (result.pages as WikiJson[]) : [];
  const header = `Wiki preview: state=${compactText(result.wiki_state)}  revision=${compactText(result.preview_revision)}  pages=${pages.length}${result.truncated === true ? " (truncated)" : ""}`;
  if (pages.length === 0) {
    return `${header}\nNo completed preview pages available.`;
  }
  const blocks = [header];
  for (const page of pages) {
    blocks.push(
      `--- ${compactText(page.page_key)} (${compactText(page.bytes)} bytes) ---\n${displayText(page.markdown ?? "")}`,
    );
  }
  return blocks.join("\n\n");
}

function renderWikiGraph(result: WikiJson): string {
  const summary = `Personal Knowledge Graph: available=${compactText(result.available)}  bytes=${compactText(result.bytes)}  sha256=${compactText(result.sha256)}  html_included=${compactText(result.html_included)}`;
  if (result.html_included === true && typeof result.html === "string") {
    return `${summary}\n\n${result.html}`;
  }
  return summary;
}

function renderWikiRelated(result: WikiJson): string {
  const items = Array.isArray(result.items) ? (result.items as WikiJson[]) : [];
  const head = `Related Wiki pages: mode=${compactText(result.mode)}${typeof result.source_page_key === "string" ? `  source=${compactText(result.source_page_key)}` : ""}  count=${items.length}`;
  if (items.length === 0) {
    return `${head}\nNo related pages found.`;
  }
  const rows = [head];
  for (const item of items) {
    const score =
      typeof item.similarity === "number"
        ? item.similarity.toFixed(3)
        : "0.000";
    rows.push(
      `- [${compactText(item.collection)}] ${compactText(item.title)} (${compactText(item.page_key)}${typeof item.document_id === "string" ? ` · ${compactText(item.document_id)}` : ""}) score=${score} (${compactText(item.match_mode)})\n  ${compactText(item.summary)}`,
    );
  }
  return rows.join("\n");
}

function renderWikiMemoryList(result: WikiJson): string {
  const items = Array.isArray(result.items) ? (result.items as WikiJson[]) : [];
  if (items.length === 0) {
    return "No Personal Memory entries found.";
  }
  const rows = [`Personal Memory entries (${items.length}):`];
  for (const item of items) {
    const stamp =
      typeof item.date === "string"
        ? compactText(item.date)
        : compactText(item.updated_at);
    rows.push(
      `- ${compactText(item.id)}  [${compactText(item.kind)}]  ${stamp}  ${compactText(item.title)}  (${compactText(item.path)})\n  ${compactText(item.summary)}`,
    );
  }
  if (typeof result.next_cursor === "string") {
    rows.push(`Next cursor: ${compactText(result.next_cursor)}`);
  }
  return rows.join("\n");
}

function renderWikiMemoryEntry(result: WikiJson): string {
  const rows = [
    `${compactText(result.title)} (${compactText(result.id)})`,
    `Kind: ${compactText(result.kind)}  Path: ${compactText(result.path)}${typeof result.date === "string" ? `  Date: ${compactText(result.date)}` : ""}`,
  ];
  const meeting = result.meeting as WikiJson | undefined;
  if (meeting && typeof meeting === "object") {
    rows.push(
      `Meeting capture: ${compactText(meeting.capture_id)}  recording=${compactText(meeting.recording_document_id)}  transcript=${compactText(meeting.transcript_document_id)}  summary_ready=${compactText(meeting.summary_ready)}`,
    );
  }
  if (typeof result.content === "string" && result.content.trim()) {
    rows.push("", displayText(result.content));
  }
  return rows.join("\n");
}

export const wikiPersonalCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["wiki", "status"],
    toolName: "wiki_status",
    description:
      "Read your Sponsor's Personal Wiki status, published generation watermark, source pipeline health, and collection page counts.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "wiki",
      "status",
      "diagnostics",
      "generation",
      "collections",
      "refresh",
      "health",
    ],
    discoveryAliases: [
      "personal wiki status",
      "wiki diagnostics",
      "wiki health",
      "check wiki refresh status",
    ],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub wiki status --json"],
    notes: [
      "Read-only status check scoped strictly to your Sponsor's Personal Wiki in the active Tenant.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: wikiStatusOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client }) {
      return await teamHubData(client.api.GET("/api/agent/v1/wiki/status", {}));
    },
    render: renderWikiStatus,
  },
  {
    command: ["wiki", "refresh"],
    toolName: "wiki_refresh",
    description:
      "Trigger a full or targeted Personal Wiki synthesis refresh from Memory for your Sponsor.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: WIKI_REFRESH_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "wiki",
      "refresh",
      "rebuild",
      "synthesize",
      "regenerate",
      "sync",
      "update",
    ],
    discoveryAliases: [
      "refresh wiki",
      "rebuild personal wiki",
      "trigger wiki synthesis",
      "regenerate wiki pages",
    ],
    usage: [
      "[--date <YYYY-MM-DD>] [--page <page-key>...] [--doc <document-id>...] [flags]",
    ],
    arguments: [],
    options: {
      "--date": {
        description:
          "Optional UTC business date (YYYY-MM-DD) scoping refresh idempotency.",
      },
      "--page": {
        description:
          "Target Wiki page key to refresh incrementally (repeatable, up to 50).",
        repeatable: true,
      },
      "--doc": {
        description:
          "Target source Document ID to include in a targeted refresh (repeatable, up to 100).",
        repeatable: true,
      },
    },
    examples: [
      "teamhub wiki refresh --json",
      "teamhub wiki refresh --page projects/lingerx --doc doc_123 --json",
    ],
    notes: [
      "When a full refresh is already running, reports outcome=in_progress with the active refresh_id instead of queueing a duplicate run.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        date: { type: "string", format: "date" },
        page_keys: {
          type: "array",
          maxItems: 50,
          items: { type: "string", minLength: 1, maxLength: 512 },
        },
        document_ids: {
          type: "array",
          maxItems: 100,
          items: { type: "string", minLength: 1, maxLength: 128 },
        },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["outcome"],
      properties: {
        outcome: {
          type: "string",
          enum: ["accepted", "already_latest", "in_progress", "no_sources"],
        },
        refresh_id: { type: "string" },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      const rawDate = option(args, "--date");
      let date: string | undefined;
      if (rawDate !== undefined) {
        const trimmed = rawDate.trim();
        if (!DATE_PATTERN.test(trimmed)) {
          throw invalidFlag(
            "--date",
            "invalid_format",
            "Expected YYYY-MM-DD calendar date.",
          );
        }
        date = trimmed;
      }
      const pageKeys = collectCleanStrings(args, "--page", 50, 512);
      const docIds = collectCleanStrings(args, "--doc", 100, 128);
      return {
        input: {
          ...(date !== undefined ? { date } : {}),
          ...(pageKeys !== undefined ? { page_keys: pageKeys } : {}),
          ...(docIds !== undefined ? { document_ids: docIds } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/wiki/refresh", {
          body: {
            ...(input as WikiApiComponents["schemas"]["AgentWikiRefreshRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      const id =
        typeof result.refresh_id === "string"
          ? ` (refresh_id=${compactText(result.refresh_id)})`
          : "";
      return `Personal Wiki refresh outcome: ${compactText(result.outcome)}${id}`;
    },
  },
  {
    command: ["wiki", "preview"],
    toolName: "wiki_preview",
    description:
      "Read completed Markdown preview pages from an active Personal Wiki refresh.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: ["wiki", "preview", "draft", "refresh", "staging", "pages"],
    discoveryAliases: [
      "wiki refresh preview",
      "preview staging wiki pages",
      "inspect active wiki refresh",
    ],
    usage: ["[--refresh-id <refresh-id>] [flags]"],
    arguments: [],
    options: {
      "--refresh-id": {
        description:
          "Optional active refresh ID (defaults to the Wiki's latest refresh ID).",
      },
    },
    examples: [
      "teamhub wiki preview --json",
      "teamhub wiki preview --refresh-id wref_123 --json",
    ],
    notes: ["Returns an empty page list when no refresh is actively staging."],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        refresh_id: { type: "string", minLength: 1, maxLength: 128 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["wiki_state", "preview_revision", "pages", "truncated"],
      properties: {
        wiki_state: { type: "string", enum: ["idle", "refreshing", "failed"] },
        refresh_id: { type: "string" },
        preview_revision: { type: "integer", minimum: 0 },
        pages: { type: "array", items: { type: "object" } },
        truncated: { type: "boolean" },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      const rawId = option(args, "--refresh-id");
      let refreshId: string | undefined;
      if (rawId !== undefined) {
        const trimmed = rawId.trim();
        if (!trimmed || trimmed.length > 128 || /\s/u.test(trimmed)) {
          throw invalidFlag(
            "--refresh-id",
            "invalid_value",
            "Expected 1 to 128 non-whitespace characters.",
          );
        }
        refreshId = trimmed;
      }
      return {
        input: {
          ...(refreshId !== undefined ? { refresh_id: refreshId } : {}),
        },
      };
    },
    async execute(input, { client }) {
      const query: { refresh_id?: string } = {};
      if (typeof input.refresh_id === "string") {
        query.refresh_id = input.refresh_id;
      }
      return await teamHubData(
        client.api.GET("/api/agent/v1/wiki/preview", {
          params: { query },
        }),
      );
    },
    render: renderWikiPreview,
  },
  {
    command: ["wiki", "graph"],
    toolName: "wiki_graph",
    description:
      "Read metadata and optional rendered HTML for your Sponsor's Personal Knowledge Graph visualization.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "wiki",
      "graph",
      "knowledge-graph",
      "visualization",
      "map",
      "network",
      "relations",
    ],
    discoveryAliases: [
      "knowledge graph",
      "wiki graph visualization",
      "personal knowledge graph",
      "wiki network map",
    ],
    usage: ["[--include-html] [flags]"],
    arguments: [],
    options: {
      "--include-html": {
        description:
          "Include the full rendered Knowledge Graph HTML payload (metadata only when omitted).",
        boolean: true,
      },
    },
    examples: [
      "teamhub wiki graph --json",
      "teamhub wiki graph --include-html --json",
    ],
    notes: [
      "Defaults to metadata-only (bytes, SHA-256 digest, content type) to keep agent context compact; pass --include-html to fetch the rendered HTML.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        include_html: { type: "boolean" },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "available",
        "content_type",
        "bytes",
        "sha256",
        "html_included",
      ],
      properties: {
        available: { type: "boolean" },
        content_type: { type: "string" },
        bytes: { type: "integer", minimum: 0 },
        sha256: { type: "string" },
        html_included: { type: "boolean" },
        html: { type: "string" },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      const includeHtml = args.options["--include-html"] !== undefined;
      return {
        input: {
          ...(includeHtml ? { include_html: true } : {}),
        },
      };
    },
    async execute(input, { client }) {
      const query: { include_html?: boolean } = {};
      if (input.include_html === true) {
        query.include_html = true;
      }
      return await teamHubData(
        client.api.GET("/api/agent/v1/wiki/graph", {
          params: { query },
        }),
      );
    },
    render: renderWikiGraph,
  },
  {
    command: ["wiki", "related"],
    toolName: "wiki_related",
    description:
      "Find Top-K semantically or lexically related published Personal Wiki pages for a Wiki Document.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "wiki",
      "related",
      "similar",
      "links",
      "backlinks",
      "semantic",
      "recommendations",
    ],
    discoveryAliases: [
      "related wiki pages",
      "similar wiki pages",
      "find linked wiki notes",
      "wiki recommendations",
    ],
    usage: [
      "<document-id> [--page <page-key>] [--exclude <page-key>...] [--limit <1-20>] [flags]",
    ],
    arguments: [
      "<document-id>  Published Wiki Document ID to find related pages for.",
    ],
    options: {
      "--page": {
        description: "Optional source page key hint (1-512 characters).",
      },
      "--exclude": {
        description:
          "Page key to exclude from recommendations (repeatable, up to 200).",
        repeatable: true,
      },
      "--limit": {
        description: "Maximum related pages to return (1-20).",
      },
    },
    examples: [
      "teamhub wiki related doc_123 --limit 5 --json",
      "teamhub wiki related doc_123 --page projects/lingerx --exclude contacts/alice --json",
    ],
    notes: [
      "Automatically degrades from semantic vector similarity to lexical matching when local embeddings are unavailable.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["document_id"],
      properties: {
        document_id: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$",
        },
        page_key: { type: "string", minLength: 1, maxLength: 512 },
        exclude: {
          type: "array",
          maxItems: 200,
          items: { type: "string", minLength: 1, maxLength: 512 },
        },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["mode", "items"],
      properties: {
        mode: { type: "string", enum: ["semantic", "lexical", "unavailable"] },
        source_page_key: { type: "string" },
        items: { type: "array", items: { type: "object" } },
      },
    },
    async normalize(args) {
      assertPositionals(args, 1);
      const docId = args.positionals[0]!.trim();
      if (!DOC_ID_PATTERN.test(docId)) {
        throw invalidInput("Provide a valid Wiki Document ID.", [
          inputIssue(
            "document_id",
            "invalid_format",
            "Expected 1 to 64 alphanumeric, underscore, or hyphen characters.",
          ),
        ]);
      }
      const rawPage = option(args, "--page");
      let pageKey: string | undefined;
      if (rawPage !== undefined) {
        const trimmed = rawPage.trim();
        if (!trimmed || trimmed.length > 512) {
          throw invalidFlag(
            "--page",
            "invalid_value",
            "Expected 1 to 512 characters.",
          );
        }
        pageKey = trimmed;
      }
      const exclude = collectCleanStrings(args, "--exclude", 200, 512);
      const rawLimit = option(args, "--limit");
      const limit =
        rawLimit !== undefined
          ? parseWikiInt(rawLimit, "--limit", 1, 20)
          : undefined;
      return {
        input: {
          document_id: docId,
          ...(pageKey !== undefined ? { page_key: pageKey } : {}),
          ...(exclude !== undefined ? { exclude } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      };
    },
    async execute(input, { client }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/wiki/related", {
          body: input as WikiApiComponents["schemas"]["AgentWikiRelatedRequest"],
        }),
      );
    },
    render: renderWikiRelated,
  },
  {
    command: ["wiki", "memory", "list"],
    toolName: "wiki_memory_list",
    description:
      "List displayable Personal Memory entries (daily summaries, weekly reports, and meetings) for your Sponsor.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "wiki",
      "memory",
      "list",
      "daily",
      "weekly",
      "meeting",
      "timeline",
      "summaries",
    ],
    discoveryAliases: [
      "list personal memory",
      "browse daily weekly meeting memories",
      "memory timeline list",
      "wiki memory browser",
    ],
    usage: [
      "[--kind <daily|weekly|meeting>] [--cursor <cursor>] [--limit <1-100>] [flags]",
    ],
    arguments: [],
    options: {
      "--kind": {
        description: "Filter by Memory entry kind: daily, weekly, or meeting.",
      },
      "--cursor": {
        description: "Pagination cursor from a previous list response.",
      },
      "--limit": {
        description: "Maximum entries to return (1-100).",
      },
    },
    examples: [
      "teamhub wiki memory list --json",
      "teamhub wiki memory list --kind meeting --limit 20 --json",
    ],
    notes: [
      "Returns list summaries with empty content; call teamhub wiki memory get <entry-id> to read the full Markdown body.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        kind: { type: "string", enum: ["daily", "weekly", "meeting"] },
        cursor: { type: "string", minLength: 1, maxLength: 1024 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["items"],
      properties: {
        items: { type: "array", items: wikiMemoryEntryOutputSchema },
        next_cursor: { type: "string" },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      const rawKind = option(args, "--kind");
      let kind: WikiMemoryKind | undefined;
      if (rawKind !== undefined) {
        const trimmed = rawKind.trim() as WikiMemoryKind;
        if (!VALID_MEMORY_KINDS.has(trimmed)) {
          throw invalidFlag(
            "--kind",
            "invalid_value",
            "Expected one of daily, weekly, or meeting.",
          );
        }
        kind = trimmed;
      }
      const rawCursor = option(args, "--cursor");
      let cursor: string | undefined;
      if (rawCursor !== undefined) {
        const trimmed = rawCursor.trim();
        if (!trimmed || trimmed.length > 1024) {
          throw invalidFlag(
            "--cursor",
            "invalid_value",
            "Expected 1 to 1024 characters.",
          );
        }
        cursor = trimmed;
      }
      const rawLimit = option(args, "--limit");
      const limit =
        rawLimit !== undefined
          ? parseWikiInt(rawLimit, "--limit", 1, 100)
          : undefined;
      return {
        input: {
          ...(kind !== undefined ? { kind } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      };
    },
    async execute(input, { client }) {
      const query: {
        kind?: WikiMemoryKind;
        cursor?: string;
        limit?: number;
      } = {};
      if (typeof input.kind === "string") {
        query.kind = input.kind as WikiMemoryKind;
      }
      if (typeof input.cursor === "string") {
        query.cursor = input.cursor;
      }
      if (typeof input.limit === "number") {
        query.limit = input.limit;
      }
      return await teamHubData(
        client.api.GET("/api/agent/v1/wiki/memory", {
          params: { query },
        }),
      );
    },
    render: renderWikiMemoryList,
  },
  {
    command: ["wiki", "memory", "get"],
    toolName: "wiki_memory_get",
    description:
      "Read one displayable Personal Memory entry (daily, weekly, or meeting note) with full Markdown body and meeting links.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "wiki",
      "memory",
      "get",
      "read",
      "show",
      "daily",
      "weekly",
      "meeting",
    ],
    discoveryAliases: [
      "read personal memory entry",
      "get memory note",
      "show daily report",
      "show meeting summary",
    ],
    usage: ["<entry-id> [flags]"],
    arguments: [
      "<entry-id>  Personal Memory entry ID (memory_<24 hex characters>).",
    ],
    options: {},
    examples: [
      "teamhub wiki memory get memory_0123456789abcdef01234567 --json",
    ],
    notes: ["Entry IDs are returned by teamhub wiki memory list."],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["entry_id"],
      properties: {
        entry_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          pattern: "^memory_[a-f0-9]{24}$",
        },
      },
    },
    outputSchema: wikiMemoryEntryOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const entryId = args.positionals[0]!.trim();
      if (!MEMORY_ID_PATTERN.test(entryId)) {
        throw invalidInput(
          "Provide a valid Memory entry ID matching memory_<24 hex characters>.",
          [
            inputIssue(
              "entry_id",
              "invalid_format",
              "must match memory_<24 hex characters>.",
            ),
          ],
        );
      }
      return { input: { entry_id: entryId } };
    },
    async execute(input, { client }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/wiki/memory/get", {
          body: input as WikiApiComponents["schemas"]["AgentWikiMemoryGetRequest"],
        }),
      );
    },
    render: renderWikiMemoryEntry,
  },
];
