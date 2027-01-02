import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";
import type { Middleware } from "openapi-fetch";

import { tenantRoutinesQueryOptions as routinesQueryOptions } from "@/features/routines/routines-queries";
import {
  idempotencyHeader as teamHubIdempotencyHeader,
  teamHubData,
} from "@/features/teamhub/teamhub-api";
import {
  createTeamHubIdempotencyKey,
  TeamHubError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import { hasControlCharacters } from "@/lib/garden-payload-guards";

import {
  isPlainRecord,
  normalizeLivePanelActionExecuteResponse,
  normalizeSharedPanel,
  normalizeShare,
  normalizeShareList,
  normalizeWidget,
} from "./pinned-widget-normalize";
import type { PinnedWidget } from "./pinned-widgets-api";

export type LivePanelKind = components["schemas"]["LivePanelKind"];
export type LivePanelTemplateKind =
  components["schemas"]["LivePanelTemplateKind"];
export type LivePanelBlockKind = components["schemas"]["LivePanelBlockKind"];
export type LivePanelTodoPriority =
  components["schemas"]["LivePanelTodoPriority"];
export type LivePanelTodoItem = components["schemas"]["LivePanelTodoItem"];
export type LivePanelHabitDay = components["schemas"]["LivePanelHabitDay"];
export type LivePanelHabitItem = components["schemas"]["LivePanelHabitItem"];
export type LivePanelMetric = components["schemas"]["LivePanelMetric"];
export type LivePanelChartType = components["schemas"]["LivePanelChartType"];
export type LivePanelChartPoint = components["schemas"]["LivePanelChartPoint"];
export type LivePanelActionKind = components["schemas"]["LivePanelActionKind"];
export type LivePanelActionSafetyLevel =
  components["schemas"]["LivePanelActionSafetyLevel"];
export type LivePanelActionRunStatus =
  components["schemas"]["LivePanelActionRunStatus"];
export type LivePanelAction = components["schemas"]["LivePanelAction"];
export type LivePanelBlockReply = components["schemas"]["LivePanelBlockReply"];
export type LivePanelBlock = components["schemas"]["LivePanelBlock"];
export type LivePanelSpec = components["schemas"]["LivePanelSpec"];
export type GenerateLivePanelRequest =
  components["schemas"]["GenerateLivePanelRequest"];
export type LivePanelBlockReplyOperation =
  components["schemas"]["LivePanelBlockReplyOperation"];
export type LivePanelReplyRequest =
  components["schemas"]["LivePanelReplyRequest"];
export type LivePanelReplyResponse =
  components["schemas"]["LivePanelReplyResponse"];
export type LivePanelRefreshRequest =
  components["schemas"]["LivePanelRefreshRequest"];
export type LivePanelRefreshResponse =
  components["schemas"]["LivePanelRefreshResponse"];
export type LivePanelActionExecuteRequest =
  components["schemas"]["LivePanelActionExecuteRequest"];
export type LivePanelActionApprovalPreview =
  components["schemas"]["LivePanelActionApprovalPreview"];
export type LivePanelActionExecuteResponse =
  components["schemas"]["LivePanelActionExecuteResponse"];
export type LivePanelShare = components["schemas"]["LivePanelShare"];
export type LivePanelShareListResponse =
  components["schemas"]["LivePanelShareListResponse"];
export type CreateLivePanelShareRequest =
  components["schemas"]["CreateLivePanelShareRequest"];
export type CreateLivePanelShareResponse =
  components["schemas"]["CreateLivePanelShareResponse"];
export type CompanionGardenPublishedFile =
  components["schemas"]["CompanionGardenPublishedFile"];
export type CompanionSecretFinding =
  components["schemas"]["CompanionSecretFinding"];
export type CompanionSecretBlockedResponse =
  components["schemas"]["CompanionSecretBlockedResponse"];
export type ReadSharedLivePanelResponse =
  components["schemas"]["ReadSharedLivePanelResponse"];

export type CreateLivePanelShareOutcome =
  | { readonly blocked: false; readonly data: CreateLivePanelShareResponse }
  | {
      readonly blocked: true;
      readonly response: CompanionSecretBlockedResponse;
    };

export function isLivePanel(
  widget: PinnedWidget,
): widget is PinnedWidget & { panel_spec: LivePanelSpec } {
  return widget.panel_kind === "live_panel" && isPlainRecord(widget.panel_spec);
}

export function livePanelRoutinesQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return routinesQueryOptions(client, tenantId);
}

export function livePanelSharesQueryKey(tenantId: string, widgetId: string) {
  return ["teamhub", "pinned-widgets", tenantId, widgetId, "shares"] as const;
}

export async function generateLivePanel(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  body: GenerateLivePanelRequest,
): Promise<PinnedWidget> {
  const created = normalizeWidget(
    await teamHubData(
      client.api.POST("/v0/tenants/{tenantId}/pinned-widgets/generate", {
        params: { path: { tenantId } },
        body,
      }),
    ),
  );
  if (!created) {
    throw new Error("Live Panel generation returned no payload.");
  }
  return created;
}

export async function replyLivePanelBlock(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  widgetId: string,
  body: LivePanelReplyRequest,
): Promise<LivePanelReplyResponse> {
  const raw = await teamHubData(
    client.api.POST("/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/reply", {
      params: { path: { tenantId, widgetId } },
      body,
    }),
  );
  if (!isPlainRecord(raw)) {
    throw new Error("Live Panel reply returned no payload.");
  }
  const widget = normalizeWidget(raw.widget);
  return {
    ...raw,
    widget: widget as PinnedWidget,
  };
}

export async function refreshLivePanel(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  widgetId: string,
  body: LivePanelRefreshRequest = {},
): Promise<LivePanelRefreshResponse> {
  const raw = await teamHubData(
    client.api.POST(
      "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/refresh",
      {
        params: { path: { tenantId, widgetId } },
        body,
      },
    ),
  );
  if (!isPlainRecord(raw)) {
    throw new Error("Live Panel refresh returned no payload.");
  }
  const widget = normalizeWidget(raw.widget);
  return {
    ...raw,
    widget: widget as PinnedWidget,
  };
}

export async function executeLivePanelAction(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  widgetId: string,
  actionId: string,
  body: LivePanelActionExecuteRequest = {},
): Promise<LivePanelActionExecuteResponse> {
  const raw = await teamHubData(
    client.api.POST(
      "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/actions/{actionId}/execute",
      {
        params: { path: { tenantId, widgetId, actionId } },
        body,
      },
    ),
  );
  return normalizeLivePanelActionExecuteResponse(raw, actionId);
}

export async function listLivePanelShares(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  widgetId: string,
  signal?: AbortSignal,
): Promise<LivePanelShareListResponse> {
  const raw = await teamHubData(
    client.api.GET("/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares", {
      params: { path: { tenantId, widgetId } },
      signal,
    }),
  );
  return {
    ...raw,
    items: normalizeShareList(raw?.items),
  };
}

export function livePanelSharesQueryOptions(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  widgetId: string,
) {
  return queryOptions({
    queryKey: livePanelSharesQueryKey(tenantId, widgetId),
    queryFn: ({ signal }) =>
      listLivePanelShares(client, tenantId, widgetId, signal),
    staleTime: 15_000,
    retry: false,
  });
}

function parseSecretBlocked(
  raw: unknown,
  fallbackMessage?: string,
): CompanionSecretBlockedResponse | null {
  if (!raw || typeof raw !== "object") return null;
  const root = raw as Record<string, unknown>;
  const nestedError =
    root.error && typeof root.error === "object"
      ? (root.error as Record<string, unknown>)
      : root;
  const details =
    nestedError.details && typeof nestedError.details === "object"
      ? (nestedError.details as Record<string, unknown>)
      : nestedError;
  const rawFindings = Array.isArray(details.findings)
    ? details.findings
    : Array.isArray(nestedError.findings)
      ? nestedError.findings
      : Array.isArray(root.findings)
        ? root.findings
        : [];
  const findings: CompanionSecretFinding[] = rawFindings
    .filter(isPlainRecord)
    .map((item) => ({
      file: typeof item.file === "string" ? item.file : "panel.json",
      line: typeof item.line === "number" ? item.line : 1,
      column: typeof item.column === "number" ? item.column : 1,
      rule: typeof item.rule === "string" ? item.rule : "secret_pattern",
      severity: typeof item.severity === "string" ? item.severity : "high",
      masked_location:
        typeof item.masked_location === "string"
          ? item.masked_location
          : "panel",
    }));
  const rawCode = details.code ?? nestedError.code ?? root.code;
  const isSecretCode =
    rawCode === "COMPANION_SECRET_SCAN_BLOCKED" ||
    rawCode === "GARDEN_SECRET_SCAN_BLOCKED";
  if (findings.length === 0 && !isSecretCode) return null;
  const code = isSecretCode ? rawCode : "GARDEN_SECRET_SCAN_BLOCKED";
  const rawMessage = details.message ?? nestedError.message ?? root.message;
  return {
    code,
    message:
      typeof rawMessage === "string" && rawMessage.trim()
        ? rawMessage
        : (fallbackMessage ??
          "Publishing blocked because potential secrets were detected."),
    findings,
  };
}

export async function createLivePanelShare(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  widgetId: string,
  body: CreateLivePanelShareRequest,
): Promise<CreateLivePanelShareOutcome> {
  let captured: CompanionSecretBlockedResponse | null = null;
  const captureBlocked: Middleware = {
    async onResponse({ response }) {
      if (response.status === 422) {
        try {
          captured = parseSecretBlocked(await response.clone().json());
        } catch {
          captured = null;
        }
      }
      return undefined;
    },
  };
  try {
    const result = await client.api.POST(
      "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares",
      {
        params: { path: { tenantId, widgetId } },
        body,
        middleware: [captureBlocked],
      },
    );
    if (result.response.status === 422) {
      const blocked = captured ?? parseSecretBlocked(result.error);
      if (blocked) return { blocked: true, response: blocked };
    }
    const share = normalizeShare(result.data?.share);
    if (!share) {
      throw new Error("Live Panel share creation returned no payload.");
    }
    return {
      blocked: false,
      data: { ...result.data, share },
    };
  } catch (error) {
    if (captured) return { blocked: true, response: captured };
    if (error instanceof TeamHubError && error.status === 422) {
      const blocked = parseSecretBlocked(error.details, error.message);
      if (blocked) return { blocked: true, response: blocked };
    }
    throw error;
  }
}

export async function revokeLivePanelShare(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  widgetId: string,
  shareId: string,
): Promise<void> {
  await client.api.DELETE(
    "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares/{shareId}",
    {
      params: { path: { tenantId, widgetId, shareId } },
    },
  );
}

export async function readSharedLivePanel(
  client: Pick<TeamHubClient, "api">,
  token: string,
  mode: "snapshot" | "live" = "snapshot",
  signal?: AbortSignal,
): Promise<ReadSharedLivePanelResponse> {
  const result = await client.api.POST("/v0/shared-live-panels/read", {
    body: { token, mode },
    signal,
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
  });
  if (!isPlainRecord(result.data)) {
    throw new Error("Shared Live Panel read returned no payload.");
  }
  return normalizeSharedPanel(result.data);
}

/** Creates a TeamHub Work Item synced from a Live Panel to-do entry. */
export async function syncTodoToWorkItem(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  title: string,
  priority: LivePanelTodoPriority = "medium",
): Promise<string> {
  const created = await teamHubData(
    client.api.POST("/v0/tenants/{tenantId}/work-items", {
      params: {
        path: { tenantId },
        header: teamHubIdempotencyHeader(createTeamHubIdempotencyKey()),
      },
      body: {
        kind: "task",
        title,
        description: "Synced from Live Panel checklist",
        priority,
      },
    }),
  );
  return created.id;
}

/** Mirrors a Live Panel to-do completion toggle onto its linked Work Item. */
export async function syncTodoDoneToWorkItem(
  client: Pick<TeamHubClient, "api">,
  workItemId: string,
  done: boolean,
): Promise<void> {
  const current = await teamHubData(
    client.api.GET("/v0/work-items/{workItemId}", {
      params: { path: { workItemId } },
    }),
  );
  const targetState = done ? "resolved" : "open";
  if (current.state === targetState) return;
  await teamHubData(
    client.api.POST("/v0/work-items/{workItemId}/transitions", {
      params: {
        path: { workItemId },
        header: teamHubIdempotencyHeader(createTeamHubIdempotencyKey()),
      },
      body: {
        expected_version: current.version,
        state: targetState,
        resolution: done ? "completed" : undefined,
        force: true,
        force_reason: "Synced from Live Panel checklist",
      },
    }),
  );
}

const SINGLE_LEADING_SLASH_PATTERN = /^\/(?!\/|\\)/u;
const EXPLICIT_HTTP_OR_HTTPS_AUTHORITY_PREFIX = /^https?:\/\/[^/\\?#]+/iu;
const EXPLICIT_HTTP_OR_HTTPS_AUTHORITY_AT = /^https?:\/\/[^/?#]*@/iu;
const SYNTHETIC_PARSE_ORIGIN = "https://linger.invalid";

function parseHttpOrigin(candidate: string | undefined): string | null {
  if (typeof candidate !== "string") return null;
  if (hasControlCharacters(candidate)) return null;
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin !== "null" ? parsed.origin : null;
  } catch {
    return null;
  }
}

/**
 * Validates that a Live Panel share URL resolves strictly to a same-origin
 * single-slash relative path (or an explicit credential-free same-origin
 * `http://` / `https://` URL when a browser origin is available).
 *
 * Rejects cross-origin URLs, WHATWG non-double-slash/triple-slash authority
 * normalization (`https:evil.example`, `https:/evil.example`,
 * `https:///evil.example`, `https:///@evil.example`, `https:@evil.example`),
 * credentials in the authority, protocol-relative URLs (`//...`),
 * dot-segment collapses to protocol-relative paths (`/..//evil.example/phish`),
 * backslashes, C0/DEL/C1 control characters, and non-string values.
 */
export function sanitizeSharedLivePanelUrl(
  rawUrl: unknown,
  origin?: string,
): string {
  if (typeof rawUrl !== "string") return "";
  if (hasControlCharacters(rawUrl)) return "";
  if (rawUrl.includes("\\")) return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";

  const hasExplicitOrigin = origin !== undefined;
  const explicitOrigin = hasExplicitOrigin ? parseHttpOrigin(origin) : null;
  if (hasExplicitOrigin && !explicitOrigin) return "";

  const windowOrigin =
    !hasExplicitOrigin && typeof window !== "undefined"
      ? parseHttpOrigin(window.location?.origin)
      : null;
  const realOrigin = explicitOrigin ?? windowOrigin;
  const baseOrigin = realOrigin ?? SYNTHETIC_PARSE_ORIGIN;

  if (SINGLE_LEADING_SLASH_PATTERN.test(trimmed)) {
    try {
      const resolved = new URL(trimmed, baseOrigin);
      if (
        resolved.origin !== baseOrigin ||
        !resolved.pathname.startsWith("/")
      ) {
        return "";
      }
      const normalizedPath = `${resolved.pathname}${resolved.search}${resolved.hash}`;
      if (!SINGLE_LEADING_SLASH_PATTERN.test(normalizedPath)) {
        return "";
      }
      return realOrigin ? resolved.href : normalizedPath;
    } catch {
      return "";
    }
  }

  if (!realOrigin) return "";
  if (!EXPLICIT_HTTP_OR_HTTPS_AUTHORITY_PREFIX.test(trimmed)) return "";
  if (EXPLICIT_HTTP_OR_HTTPS_AUTHORITY_AT.test(trimmed)) return "";

  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !parsed.hostname ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.origin === "null" ||
      parsed.origin !== realOrigin
    ) {
      return "";
    }
    const normalizedPath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    if (!SINGLE_LEADING_SLASH_PATTERN.test(normalizedPath)) {
      return "";
    }
    return parsed.href;
  } catch {
    return "";
  }
}

/** Builds a browser-safe same-origin URL for a Live Panel share link. */
export function buildSharedLivePanelUrl(
  share: LivePanelShare,
  origin?: string,
): string {
  if (!share || typeof share !== "object") return "";
  const rawShareUrl: unknown = share.share_url;
  if (typeof rawShareUrl === "string" && rawShareUrl.trim()) {
    return sanitizeSharedLivePanelUrl(rawShareUrl, origin);
  }
  if (
    rawShareUrl !== undefined &&
    rawShareUrl !== null &&
    (typeof rawShareUrl !== "string" || hasControlCharacters(rawShareUrl))
  ) {
    return "";
  }
  const rawToken: unknown = share.share_token;
  if (typeof rawToken === "string" && rawToken.trim()) {
    if (hasControlCharacters(rawToken)) return "";
    return sanitizeSharedLivePanelUrl(
      `/s/panel/${encodeURIComponent(rawToken.trim())}`,
      origin,
    );
  }
  return "";
}

export function todayIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function makeBlockItemId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}
