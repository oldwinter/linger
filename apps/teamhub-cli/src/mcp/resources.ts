import { runCli } from "../cli.js";
import { loadConfig } from "../config.js";
import { createFileBackend } from "../file-backend.js";
import { formatCommandError } from "../command-errors.js";
import { CliError } from "../errors.js";
import { createTeamHubClient } from "../http-client.js";
import {
  JSONRPC_ERROR,
  McpProtocolError,
  isPlainObject,
  sanitizeSingleLineText,
} from "./protocol.js";
import type { McpExecutionEnvironment } from "./tools.js";

export interface McpResourceDescriptor {
  readonly uri: string;
  readonly name: string;
  readonly description: string;
  readonly mimeType: "application/json";
}

export interface McpResourceTemplateDescriptor {
  readonly uriTemplate: string;
  readonly name: string;
  readonly description: string;
  readonly mimeType: "application/json";
}

export interface McpResourceReadResult {
  readonly contents: readonly [
    {
      readonly uri: string;
      readonly mimeType: "application/json";
      readonly text: string;
    },
  ];
}

export const STATIC_MCP_RESOURCES: readonly McpResourceDescriptor[] = [
  {
    uri: "linger://whoami/capabilities",
    name: "Whoami Capabilities",
    description:
      "Authenticated Agent identity, effective policy mode, allowed tiers, and SandboxPassport.",
    mimeType: "application/json",
  },
  {
    uri: "linger://models/status",
    name: "Models Status",
    description:
      "Active inference source, loaded local models, memory headroom, and multimodal readiness.",
    mimeType: "application/json",
  },
  {
    uri: "linger://rooms",
    name: "Authorized Rooms",
    description:
      "Authorized Rooms and sidebar organization visible to the authenticated Agent.",
    mimeType: "application/json",
  },
  {
    uri: "linger://pulse/goals",
    name: "Personal Pulse Goals",
    description:
      "Sponsor Personal Goals, host-locked acceptance checkpoints, and execution boundaries.",
    mimeType: "application/json",
  },
  {
    uri: "linger://brief/today",
    name: "Today Brief",
    description:
      "Server-aggregated daily brief covering caller-owned confirmations, active work items, recent failed runs, and authorized goals.",
    mimeType: "application/json",
  },
];

export const MCP_RESOURCE_TEMPLATES: readonly McpResourceTemplateDescriptor[] =
  [
    {
      uriTemplate: "linger://rooms/{roomId}/recent",
      name: "Recent Room Messages",
      description:
        "Most recent messages (bounded to 20) from an authorized Room.",
      mimeType: "application/json",
    },
    {
      uriTemplate: "linger://docs/{docId}",
      name: "Document Content",
      description:
        "Read-only Markdown export and metadata of an authorized Native Document.",
      mimeType: "application/json",
    },
    {
      uriTemplate: "linger://wiki/memory/{entryId}",
      name: "Personal Wiki Memory Entry",
      description:
        "Read-only Personal Memory entry (daily, weekly, or meeting note) with full Markdown body.",
      mimeType: "application/json",
    },
  ];

const ROOM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u;
const DOC_ID_RE = /^document_[a-zA-Z0-9_-]{1,119}$/u;
const WIKI_MEMORY_ID_RE = /^memory_[a-f0-9]{24}$/u;
const MAX_URI_LENGTH = 512;
const RECENT_MESSAGES_LIMIT = 20;
const MAX_DOC_TEXT_BYTES = 256 * 1024;

export type ParsedLingerUri =
  | { readonly kind: "whoami_capabilities" }
  | { readonly kind: "models_status" }
  | { readonly kind: "rooms" }
  | { readonly kind: "pulse_goals" }
  | { readonly kind: "brief_today" }
  | { readonly kind: "room_recent"; readonly roomId: string }
  | { readonly kind: "doc"; readonly docId: string }
  | { readonly kind: "wiki_memory"; readonly entryId: string };

const MCP_RESOURCE_KIND_TO_COMMAND: Readonly<
  Record<ParsedLingerUri["kind"], string>
> = {
  whoami_capabilities: "whoami",
  models_status: "models status",
  rooms: "sidebar show",
  pulse_goals: "pulse goals",
  brief_today: "brief today",
  room_recent: "message read",
  doc: "docs get",
  wiki_memory: "wiki memory get",
};

const MCP_RESOURCE_TEMPLATE_TO_COMMAND: Readonly<Record<string, string>> = {
  "linger://rooms/{roomId}/recent": "message read",
  "linger://docs/{docId}": "docs get",
  "linger://wiki/memory/{entryId}": "wiki memory get",
};

export function resolveMcpResourceBackingCommand(
  rawUri: string,
): string | undefined {
  if (typeof rawUri !== "string") return undefined;
  const trimmed = rawUri.trim();
  if (!trimmed) return undefined;
  if (Object.hasOwn(MCP_RESOURCE_TEMPLATE_TO_COMMAND, trimmed)) {
    return MCP_RESOURCE_TEMPLATE_TO_COMMAND[trimmed];
  }
  try {
    const parsed = parseLingerResourceUri(trimmed);
    return MCP_RESOURCE_KIND_TO_COMMAND[parsed.kind];
  } catch {
    return undefined;
  }
}

function decodeSegmentOnce(rawSegment: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      "Invalid percent-encoding in linger:// URI.",
    );
  }
  if (
    !decoded ||
    decoded === "." ||
    decoded === ".." ||
    decoded.includes("..") ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    /[\p{Cc}\s]/u.test(decoded)
  ) {
    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      "Unsafe path segment or traversal sequence in linger:// URI.",
    );
  }
  return decoded;
}

export function parseLingerResourceUri(rawUri: string): ParsedLingerUri {
  if (
    typeof rawUri !== "string" ||
    !rawUri ||
    rawUri.length > MAX_URI_LENGTH ||
    /[\p{Cc}\s]/u.test(rawUri)
  ) {
    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      "Resource URI must be a non-empty single-line string without whitespace or control characters.",
    );
  }
  if (!rawUri.startsWith("linger://")) {
    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      "Only linger:// resource URIs are supported.",
    );
  }
  if (
    rawUri.includes("?") ||
    rawUri.includes("#") ||
    rawUri.includes("@") ||
    rawUri.includes("\\")
  ) {
    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      "Query strings, fragments, userinfo, and backslashes are not permitted in linger:// URIs.",
    );
  }

  const remainder = rawUri.slice("linger://".length);
  if (!remainder || remainder.startsWith("/") || remainder.endsWith("/")) {
    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      "Malformed linger:// resource path.",
    );
  }

  const rawSegments = remainder.split("/");
  if (rawSegments.length > 6) {
    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      "Resource URI path depth exceeds limit.",
    );
  }
  const segments = rawSegments.map(decodeSegmentOnce);

  if (
    segments.length === 2 &&
    segments[0] === "whoami" &&
    segments[1] === "capabilities"
  ) {
    return { kind: "whoami_capabilities" };
  }
  if (
    segments.length === 2 &&
    segments[0] === "models" &&
    segments[1] === "status"
  ) {
    return { kind: "models_status" };
  }
  if (segments.length === 1 && segments[0] === "rooms") {
    return { kind: "rooms" };
  }
  if (
    segments.length === 2 &&
    segments[0] === "pulse" &&
    segments[1] === "goals"
  ) {
    return { kind: "pulse_goals" };
  }
  if (
    segments.length === 2 &&
    segments[0] === "brief" &&
    segments[1] === "today"
  ) {
    return { kind: "brief_today" };
  }
  if (
    segments.length === 3 &&
    segments[0] === "rooms" &&
    segments[2] === "recent"
  ) {
    const roomId = segments[1]!;
    if (!ROOM_ID_RE.test(roomId)) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        "Invalid roomId in linger://rooms/{roomId}/recent URI.",
      );
    }
    return { kind: "room_recent", roomId };
  }
  if (segments.length === 2 && segments[0] === "docs") {
    const docId = segments[1]!;
    if (!DOC_ID_RE.test(docId)) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        "Invalid docId in linger://docs/{docId} URI; expected document_<id>.",
      );
    }
    return { kind: "doc", docId };
  }
  if (
    segments.length === 3 &&
    segments[0] === "wiki" &&
    segments[1] === "memory"
  ) {
    const entryId = segments[2]!;
    if (!WIKI_MEMORY_ID_RE.test(entryId)) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        "Invalid entryId in linger://wiki/memory/{entryId} URI; expected memory_<24 hex chars>.",
      );
    }
    return { kind: "wiki_memory", entryId };
  }

  throw new McpProtocolError(
    JSONRPC_ERROR.RESOURCE_NOT_FOUND,
    `Unknown resource URI: ${sanitizeSingleLineText(rawUri, 160)}`,
  );
}

function mapCliErrorToResourceRpcError(
  err: Record<string, unknown>,
  uri: string,
): McpProtocolError {
  const code = typeof err.code === "string" ? err.code : "internal_error";
  const httpStatus =
    isPlainObject(err.details) && typeof err.details.http_status === "number"
      ? err.details.http_status
      : undefined;
  const message =
    typeof err.message === "string"
      ? sanitizeSingleLineText(err.message, 512)
      : `Failed to read resource ${sanitizeSingleLineText(uri, 160)}.`;
  const data = {
    uri,
    code,
    ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
    next_action:
      typeof err.next_action === "string" ? err.next_action : "inspect_error",
    ...(typeof err.suggested_command === "string"
      ? { suggested_command: err.suggested_command }
      : {}),
    retryable: typeof err.retryable === "boolean" ? err.retryable : false,
  };

  if (code === "not_found" || httpStatus === 404) {
    return new McpProtocolError(
      JSONRPC_ERROR.RESOURCE_NOT_FOUND,
      message,
      data,
    );
  }
  if (
    code === "unauthenticated" ||
    code === "agent_credential_invalid" ||
    code === "forbidden" ||
    code === "operation_forbidden" ||
    code === "configuration_error" ||
    httpStatus === 401 ||
    httpStatus === 403
  ) {
    return new McpProtocolError(JSONRPC_ERROR.UNAUTHORIZED, message, data);
  }
  return new McpProtocolError(JSONRPC_ERROR.SERVER_ERROR, message, data);
}

async function runReadOnlyCliResource(
  argv: readonly string[],
  uri: string,
  runtime: McpExecutionEnvironment,
): Promise<unknown> {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const exitCode = await runCli([...argv, "--json"], {
    cwd: runtime.cwd,
    env: runtime.env,
    fetch: runtime.fetch,
    stdout: (chunk) => {
      stdoutChunks.push(chunk);
    },
    stderr: (chunk) => {
      stderrChunks.push(chunk);
    },
    ...(runtime.timing ? { timing: runtime.timing } : {}),
    ...(runtime.lookupHost ? { lookupHost: runtime.lookupHost } : {}),
    ...(runtime.sleep ? { sleep: runtime.sleep } : {}),
    ...(runtime.signal ? { signal: runtime.signal } : {}),
  });

  if (exitCode === 0) {
    const raw = stdoutChunks.join("").trim();
    try {
      return raw ? JSON.parse(raw) : {};
    } catch {
      throw new McpProtocolError(
        JSONRPC_ERROR.SERVER_ERROR,
        `Upstream resource "${sanitizeSingleLineText(uri, 160)}" returned invalid JSON.`,
      );
    }
  }

  let parsedErr: Record<string, unknown> = {
    code: "internal_error",
    message: `Resource read failed with exit code ${exitCode}.`,
    next_action: "inspect_error",
    retryable: false,
  };
  try {
    const decoded: unknown = JSON.parse(stderrChunks.join("").trim());
    if (isPlainObject(decoded) && isPlainObject(decoded.error)) {
      parsedErr = decoded.error;
    }
  } catch {
    // Use sanitized fallback.
  }
  throw mapCliErrorToResourceRpcError(parsedErr, uri);
}

async function readDocumentResourceInMemory(
  docId: string,
  uri: string,
  runtime: McpExecutionEnvironment,
): Promise<Record<string, unknown>> {
  if (runtime.signal?.aborted) {
    throw new McpProtocolError(
      JSONRPC_ERROR.SERVER_ERROR,
      `Resource read cancelled: ${sanitizeSingleLineText(uri, 160)}`,
    );
  }
  try {
    const config = await loadConfig(runtime.env, runtime.timing);
    const client = createTeamHubClient(config, {
      fetch: runtime.fetch,
      timing: runtime.timing,
      ...(runtime.signal ? { signal: runtime.signal } : {}),
    });
    const backend = createFileBackend(client);
    const downloaded = await backend.download(docId, "markdown");
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(
        downloaded.content,
      );
    } catch {
      throw new CliError(
        "invalid_response",
        "Document content is not valid UTF-8 text.",
      );
    }
    const totalBytes = Buffer.byteLength(text, "utf8");
    let truncated = false;
    if (totalBytes > MAX_DOC_TEXT_BYTES) {
      truncated = true;
      const buf = Buffer.from(text, "utf8");
      let end = MAX_DOC_TEXT_BYTES;
      while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
        end -= 1;
      }
      text = buf.subarray(0, end).toString("utf8");
    }
    return {
      document_id: downloaded.documentId,
      version_id: downloaded.versionId,
      name: downloaded.name,
      read_only: downloaded.readOnly,
      sha256: downloaded.sha256,
      format: "markdown",
      content: text,
      ...(truncated ? { truncated: true, total_bytes: totalBytes } : {}),
    };
  } catch (error) {
    const cliErr =
      error instanceof CliError
        ? error
        : new CliError(
            "internal_error",
            "Failed to read Document resource from TeamHub.",
          );
    const formatted = formatCommandError(cliErr, { command: "docs get" });
    throw mapCliErrorToResourceRpcError(
      formatted as unknown as Record<string, unknown>,
      uri,
    );
  }
}

export async function readMcpResource(
  uri: string,
  runtime: McpExecutionEnvironment,
): Promise<McpResourceReadResult> {
  const parsed = parseLingerResourceUri(uri);
  let data: unknown;

  switch (parsed.kind) {
    case "whoami_capabilities":
      data = await runReadOnlyCliResource(
        ["whoami", "--capabilities"],
        uri,
        runtime,
      );
      break;
    case "models_status":
      data = await runReadOnlyCliResource(["models", "status"], uri, runtime);
      break;
    case "rooms":
      data = await runReadOnlyCliResource(["sidebar", "show"], uri, runtime);
      break;
    case "pulse_goals":
      data = await runReadOnlyCliResource(["pulse", "goals"], uri, runtime);
      break;
    case "brief_today":
      data = await runReadOnlyCliResource(["brief", "today"], uri, runtime);
      break;
    case "room_recent":
      data = await runReadOnlyCliResource(
        [
          "message",
          "read",
          "--inbox",
          `room:${parsed.roomId}`,
          "--limit",
          String(RECENT_MESSAGES_LIMIT),
        ],
        uri,
        runtime,
      );
      break;
    case "doc":
      data = await readDocumentResourceInMemory(parsed.docId, uri, runtime);
      break;
    case "wiki_memory":
      data = await runReadOnlyCliResource(
        ["wiki", "memory", "get", parsed.entryId],
        uri,
        runtime,
      );
      break;
    default: {
      const _exhaustive: never = parsed;
      throw new McpProtocolError(
        JSONRPC_ERROR.RESOURCE_NOT_FOUND,
        `Unhandled resource: ${String(_exhaustive)}`,
      );
    }
  }

  return {
    contents: [
      {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(data),
      },
    ],
  };
}
