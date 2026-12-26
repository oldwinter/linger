import type { QueryClient } from "@tanstack/react-query";

import { HerdrCoreApiError, type HerdrCoreClient } from "../api";
import type {
  HerdrCoreConversationAgentV2,
  HerdrCorePermissionMode,
  HerdrCoreStatusResponse,
  HerdrCoreTerminal,
  HerdrCoreTerminalsResponse,
} from "../types";
import { hasSearchFeature } from "./wave-3a-capabilities";

/**
 * Wave B3 advertises scheduled send/resume, permission mode, models catalog,
 * recap/replies, and zero-write Landed detection under `herdr_core_search_v1`.
 */
export function hasWave3BFeature(
  status: HerdrCoreStatusResponse | null | undefined,
): boolean {
  return hasSearchFeature(status);
}

/**
 * Returns true when an error indicates an older daemon or relay lacking a B3
 * endpoint (HTTP 404 / 501 or `not_implemented`), so callers can silently
 * degrade without noisy console errors or toasts.
 */
export function isUnsupportedEndpointError(error: unknown): boolean {
  if (error instanceof HerdrCoreApiError) {
    return (
      error.kind === "not_implemented" ||
      error.status === 404 ||
      error.status === 501
    );
  }
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    return status === 404 || status === 501;
  }
  return false;
}

/**
 * Returns true for HTTP 400 / 401 / 403 responses that MUST never trigger
 * automatic retry loops.
 */
export function isNonRetryableHttpError(error: unknown): boolean {
  if (error instanceof HerdrCoreApiError) {
    return error.status === 400 || error.status === 401 || error.status === 403;
  }
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    return status === 400 || status === 401 || status === 403;
  }
  return false;
}

/**
 * Formats an ISO-8601 timestamp into concise local `HH:MM` (or `MM-DD HH:MM`
 * when not today) for `tabular-nums` badges.
 */
export function formatShortClockTime(
  iso: string | undefined,
  nowMs: number = Date.now(),
): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  const now = new Date(nowMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return `${hh}:${mm}`;
  }
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${month}-${day} ${hh}:${mm}`;
}

/**
 * Formats a local Date into `YYYY-MM-DDTHH:MM` suitable for `<input type="datetime-local">`.
 */
export function toDatetimeLocalValue(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${year}-${month}-${day}T${hours}:${minutes}`;
}

const KNOWN_AGENTS = new Set<string>([
  "claude",
  "codex",
  "pi",
  "omp",
  "agy",
  "opencode",
  "grok",
]);

/**
 * Infers the coding assistant identifier from v2 transcript metadata,
 * foreground command, argv, or template so `GET /models?agent=...` scopes cleanly.
 */
export function inferTerminalAgent(
  terminal: HerdrCoreTerminal,
  v2Agent?: HerdrCoreConversationAgentV2,
): string | undefined {
  if (v2Agent && KNOWN_AGENTS.has(v2Agent)) return v2Agent;
  const candidates = [
    terminal.foreground?.name,
    terminal.argv?.[0],
    terminal.template,
    terminal.labels?.["herdr.agent"],
  ];
  for (const raw of candidates) {
    if (!raw || typeof raw !== "string") continue;
    const base = raw
      .trim()
      .split(/[/\\]/u)
      .pop()
      ?.replace(/\.exe$/iu, "")
      .toLowerCase();
    if (!base) continue;
    if (KNOWN_AGENTS.has(base)) return base;
    if (base.includes("claude")) return "claude";
    if (base.includes("codex")) return "codex";
    if (base.includes("opencode")) return "opencode";
    if (base.includes("grok")) return "grok";
  }
  return undefined;
}

/**
 * Resolves a terminal's active permission mode from live terminal metadata or
 * v2 conversation settings.
 */
export function resolveTerminalPermissionMode(
  terminal: HerdrCoreTerminal,
  settingsMode?: string,
): HerdrCorePermissionMode {
  if (
    terminal.permission_mode === "ask" ||
    terminal.permission_mode === "auto" ||
    terminal.permission_mode === "bypass"
  ) {
    return terminal.permission_mode;
  }
  if (
    settingsMode === "ask" ||
    settingsMode === "auto" ||
    settingsMode === "bypass"
  ) {
    return settingsMode;
  }
  return "ask";
}

/**
 * Surgically updates ONLY `permission_mode` on the target terminal inside
 * every matching React Query `terminals` cache entry using functional
 * `setQueryData`, preserving all concurrent SSE mutations to other fields or
 * sibling terminals. When `options.expectedCurrent` is provided (rollback),
 * only reverts the entry if its cached `permission_mode` still strictly equals
 * `expectedCurrent` so concurrent SSE updates are never overwritten.
 */
export function patchTerminalPermissionModeCache(
  queryClient: QueryClient,
  client: Pick<HerdrCoreClient, "computerId" | "transportMode">,
  address: string,
  mode: HerdrCorePermissionMode | undefined,
  options?: { readonly expectedCurrent?: HerdrCorePermissionMode },
): void {
  const matches = queryClient.getQueriesData<HerdrCoreTerminalsResponse>({
    queryKey: [
      "herdr-core",
      "terminals",
      client.computerId,
      client.transportMode,
    ],
  });
  for (const [queryKey] of matches) {
    queryClient.setQueryData<HerdrCoreTerminalsResponse>(queryKey, (curr) => {
      if (!curr || !Array.isArray(curr.terminals)) return curr;
      let changed = false;
      const nextTerminals = curr.terminals.map((item) => {
        if (item.address !== address) return item;
        if (
          options?.expectedCurrent !== undefined &&
          item.permission_mode !== options.expectedCurrent
        ) {
          return item;
        }
        if (item.permission_mode === mode) return item;
        changed = true;
        if (mode === undefined) {
          const rest = { ...item };
          delete (rest as { permission_mode?: HerdrCorePermissionMode })
            .permission_mode;
          return rest;
        }
        return { ...item, permission_mode: mode };
      });
      return changed ? { ...curr, terminals: nextTerminals } : curr;
    });
  }
}
