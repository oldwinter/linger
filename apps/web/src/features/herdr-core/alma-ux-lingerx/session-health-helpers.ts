import { HerdrCoreApiError } from "../api";
import type {
  HerdrCoreLoginSession,
  HerdrCorePtyUsage,
  HerdrCoreStatusResponse,
} from "../types";

export const FEATURE_PANE_HEALTH_V1 = "herdr_core_pane_health_v1";
export const DEFAULT_SESSION_REPAIR_COOLDOWN_SECONDS = 60;

export const INTERACTIVE_TUI_SLASH_COMMANDS = [
  "/model",
  "/diff",
  "/config",
  "/permissions",
  "/login",
  "/rewind",
  "/status",
] as const;

export type InteractiveTuiSlashCommand =
  (typeof INTERACTIVE_TUI_SLASH_COMMANDS)[number];

const INTERACTIVE_SLASH_SET = new Set<string>(INTERACTIVE_TUI_SLASH_COMMANDS);

export function hasPaneHealthFeature(
  status: HerdrCoreStatusResponse | null | undefined,
): boolean {
  return Boolean(
    Array.isArray(status?.features) &&
    status.features.includes(FEATURE_PANE_HEALTH_V1),
  );
}

/**
 * Returns true when `login_session` is reported by the daemon and either the
 * host session is not an Aqua GUI session or retired SSH holders remain.
 * Silently returns false on older daemons that omit `login_session`.
 */
export function needsLoginSessionRepair(
  loginSession: HerdrCoreLoginSession | null | undefined,
): boolean {
  if (!loginSession) return false;
  return loginSession.gui === false || loginSession.retired_ssh_holders > 0;
}

/**
 * Returns true when `pty_usage` is present with `max > 0` and remaining host
 * PTY slots are at or below the safety reserve margin.
 */
export function isPtyCapacityLow(
  ptyUsage: HerdrCorePtyUsage | null | undefined,
): boolean {
  if (!ptyUsage || ptyUsage.max <= 0) return false;
  const remaining = Math.max(0, ptyUsage.max - ptyUsage.used);
  return remaining <= ptyUsage.reserve;
}

export function getPtyRemainingSlots(
  ptyUsage: HerdrCorePtyUsage | null | undefined,
): number {
  if (!ptyUsage || ptyUsage.max <= 0) return 0;
  return Math.max(0, ptyUsage.max - ptyUsage.used);
}

interface ErrorInspectionResult {
  readonly status?: number;
  readonly code?: string;
  readonly retryAfterSeconds?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readNestedErrorMeta(value: unknown, depth = 0): ErrorInspectionResult {
  if (depth > 4 || !value) return {};
  if (value instanceof HerdrCoreApiError) {
    return {
      status: value.status,
      code: value.code,
      retryAfterSeconds: value.retryAfterSeconds,
    };
  }
  const obj = asRecord(value);
  if (!obj) return {};

  let status =
    typeof obj.status === "number" && Number.isFinite(obj.status)
      ? obj.status
      : typeof obj.statusCode === "number" && Number.isFinite(obj.statusCode)
        ? obj.statusCode
        : undefined;
  let code = typeof obj.code === "string" ? obj.code : undefined;
  let retryAfterSeconds =
    typeof obj.retryAfterSeconds === "number" &&
    Number.isFinite(obj.retryAfterSeconds) &&
    obj.retryAfterSeconds > 0
      ? Math.ceil(obj.retryAfterSeconds)
      : typeof obj.retry_after_seconds === "number" &&
          Number.isFinite(obj.retry_after_seconds) &&
          obj.retry_after_seconds > 0
        ? Math.ceil(obj.retry_after_seconds)
        : undefined;

  const nestedCandidates = [
    obj.error,
    obj.data,
    obj.body,
    obj.response,
    obj.cause,
  ];
  for (const candidate of nestedCandidates) {
    if (!candidate) continue;
    const nested = readNestedErrorMeta(candidate, depth + 1);
    if (status === undefined && nested.status !== undefined) {
      status = nested.status;
    }
    if (code === undefined && nested.code !== undefined) {
      code = nested.code;
    }
    if (
      retryAfterSeconds === undefined &&
      nested.retryAfterSeconds !== undefined
    ) {
      retryAfterSeconds = nested.retryAfterSeconds;
    }
  }

  return { status, code, retryAfterSeconds };
}

/**
 * Detects HTTP 503 + structured error code `pty_exhausted` (case-insensitive),
 * including nested API error payloads across TeamHub and Desktop local-bridge.
 */
export function isPtyExhaustedError(error: unknown): boolean {
  const meta = readNestedErrorMeta(error);
  const code = meta.code?.trim().toLowerCase();
  return (
    code === "pty_exhausted" &&
    (meta.status === undefined || meta.status === 503)
  );
}

export function isNonGuiSessionError(error: unknown): boolean {
  const meta = readNestedErrorMeta(error);
  return (
    meta.code?.trim().toUpperCase() === "HERDR_CORE_NON_GUI_SESSION" ||
    (meta.status === 409 &&
      meta.code?.trim().toLowerCase() === "non_gui_session")
  );
}

export function isRepairCooldownError(error: unknown): boolean {
  const meta = readNestedErrorMeta(error);
  return (
    meta.status === 429 ||
    meta.code?.trim().toUpperCase() === "HERDR_CORE_REPAIR_COOLDOWN"
  );
}

export function resolveRepairCooldownSeconds(error: unknown): number {
  const meta = readNestedErrorMeta(error);
  if (
    typeof meta.retryAfterSeconds === "number" &&
    Number.isFinite(meta.retryAfterSeconds) &&
    meta.retryAfterSeconds > 0
  ) {
    return Math.ceil(meta.retryAfterSeconds);
  }
  return DEFAULT_SESSION_REPAIR_COOLDOWN_SECONDS;
}

/**
 * Computes whole remaining seconds until an ISO-8601 `reset_at` timestamp.
 * Returns null if `resetAt` is missing or unparseable, and 0 once elapsed.
 */
export function computeRemainingSecondsFromIso(
  resetAt: string | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (!resetAt || typeof resetAt !== "string") return null;
  const trimmed = resetAt.trim();
  if (!trimmed) return null;
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return null;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return 0;
  return Math.ceil(diffMs / 1_000);
}

/**
 * Formats a non-negative second duration compactly for tabular-nums display
 * (e.g. "2h 15m", "4m 30s", "45s").
 */
export function formatCountdownDuration(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const days = Math.floor(clamped / 86_400);
  const hours = Math.floor((clamped % 86_400) / 3_600);
  const minutes = Math.floor((clamped % 3_600) / 60);
  const seconds = clamped % 60;

  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (minutes > 0) {
    return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  return `${seconds}s`;
}

/**
 * Detects whether the user's draft begins with an interactive TUI slash command
 * that opens an interactive picker (`/model`, `/diff`, `/config`,
 * `/permissions`, `/login`, `/rewind`, `/status`), while ignoring normal
 * prompts, file paths, and text-only commands like `/help`.
 */
export function detectInteractiveSlashCommand(
  input: string,
): InteractiveTuiSlashCommand | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) return null;
  const firstToken = trimmed.split(/\s+/u, 1)[0]?.toLowerCase() ?? "";
  if (INTERACTIVE_SLASH_SET.has(firstToken)) {
    return firstToken as InteractiveTuiSlashCommand;
  }
  return null;
}
