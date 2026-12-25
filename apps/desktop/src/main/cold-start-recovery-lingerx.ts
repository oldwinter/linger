import { redact } from "@linger/local-installation/redaction";

export const COLD_START_RECOVERY_PATH = "/startup-recovery-lingerx.html";
export const COLD_START_RECOVERY_URL = `app://shell${COLD_START_RECOVERY_PATH}`;
export const COLD_START_RECOVERY_ACTION_PREFIX = "/startup-recovery/";

export const COLD_START_RECOVERY_ACTIONS = [
  "/startup-recovery/retry",
  "/startup-recovery/sync",
  "/startup-recovery/logs",
  "/startup-recovery/diagnostics",
  "/startup-recovery/send",
  "/startup-recovery/reset",
  "/startup-recovery/copy-diagnostics",
] as const;

export type ColdStartRecoveryActionPath =
  (typeof COLD_START_RECOVERY_ACTIONS)[number];

const RECOVERY_ACTION_SET = new Set<string>(COLD_START_RECOVERY_ACTIONS);

// Bounded automatic recovery delays after a recoverable cold-start timeout
// (attempt 1 -> wait 2s -> attempt 2 -> wait 5s -> attempt 3 -> exhausted).
export const COLD_START_AUTO_RETRY_DELAYS_MS = [2_000, 5_000] as const;

export type ColdStartRecoveryPhase =
  | "starting"
  | "auto-retrying"
  | "retrying"
  | "failed"
  | "exhausted";

export type ColdStartFailureReason =
  | "timeout"
  | "disk-full"
  | "service-error"
  | "interrupted"
  | "manual-recovery"
  | "replan-required";

export interface ColdStartFailureMetadata {
  readonly stage?: string;
  readonly substep?: string;
  readonly elapsedMs?: number;
  readonly timeoutMs?: number;
  readonly errorCode?: string;
  readonly causeCode?: string;
  readonly retryable?: boolean;
  readonly totalMs?: number;
  readonly reasonOverride?: ColdStartFailureReason;
}

export function isColdStartRecoveryBusyPhase(
  phase: ColdStartRecoveryPhase | undefined,
): boolean {
  return (
    phase === "starting" || phase === "auto-retrying" || phase === "retrying"
  );
}

export interface ColdStartRecoveryDiagnostics {
  readonly stage?: string;
  readonly substep?: string;
  readonly elapsedMs?: number;
  readonly timeoutMs?: number;
  readonly totalMs?: number;
  readonly errorCode?: string;
  readonly causeCode?: string;
  readonly attempt: number;
  readonly maxAutoAttempts: number;
  readonly timestampIso: string;
}

export interface ColdStartRecoveryState {
  readonly phase: ColdStartRecoveryPhase;
  readonly reason: ColdStartFailureReason;
  readonly attempt: number;
  readonly maxAutoAttempts: number;
  readonly nextRetryDelayMs?: number;
  readonly revision?: number;
  readonly syncAck?: boolean;
  readonly syncSeq?: number;
  readonly canSendDiagnostics: boolean;
  readonly diagnostics: ColdStartRecoveryDiagnostics;
  readonly diagnosticsText: string;
}

export const RECOVERY_TOKEN_PLACEHOLDER = "__LINGER_RECOVERY_TOKEN__";

const SAFE_DIAGNOSTIC_TOKEN_RE = /^[a-zA-Z0-9_.:-]+$/;

/**
 * Validates and sanitizes a structured diagnostic token (stage, substep, or
 * error code). Rejects URLs, file paths, whitespace, or free-form prose so
 * secrets and raw stderr can never enter user-facing diagnostics.
 */
export function sanitizeDiagnosticToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = redact(value).trim();
  if (!trimmed || trimmed.length > 64) return undefined;
  if (!SAFE_DIAGNOSTIC_TOKEN_RE.test(trimmed)) return undefined;
  return trimmed;
}

export function finiteNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.round(value);
}

/**
 * Extracts sanitized failure metadata from an installer `--resume` outcome's
 * `details` object without trusting arbitrary fields or matching natural prose.
 */
export function extractColdStartFailureMetadata(
  details: unknown,
  fallbackStage?: string,
): ColdStartFailureMetadata {
  const record =
    details && typeof details === "object" && !Array.isArray(details)
      ? (details as Record<string, unknown>)
      : undefined;
  const stage =
    sanitizeDiagnosticToken(record?.stage) ??
    sanitizeDiagnosticToken(fallbackStage);
  const substep = sanitizeDiagnosticToken(record?.substep);
  const errorCode = sanitizeDiagnosticToken(record?.code);
  const causeCode = sanitizeDiagnosticToken(record?.causeCode);
  const elapsedMs = finiteNonNegativeInt(record?.elapsedMs);
  const timeoutMs =
    finiteNonNegativeInt(record?.timeoutMs) ??
    finiteNonNegativeInt(record?.idleTimeoutMs);
  const retryable = record?.retryable === true;
  return {
    ...(stage ? { stage } : {}),
    ...(substep ? { substep } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(causeCode ? { causeCode } : {}),
    ...(retryable ? { retryable: true } : {}),
  };
}

const MANUAL_RECOVERY_STAGES = new Set(["before_resume", "legacy_migration"]);
const MANUAL_RECOVERY_CODES = new Set([
  "BEFORE_RESUME_FAILED",
  "LEGACY_MIGRATION_FAILED",
]);
const REPLAN_REQUIRED_CODES = new Set([
  "LOCAL_MODELS_APPROVAL_REQUIRED",
  "LOCAL_MODELS_RECOVERY_REQUIRED",
]);

function isManualRecoveryFailure(
  meta: ColdStartFailureMetadata | undefined,
): boolean {
  if (!meta) return false;
  return (
    (typeof meta.stage === "string" &&
      MANUAL_RECOVERY_STAGES.has(meta.stage)) ||
    (typeof meta.errorCode === "string" &&
      MANUAL_RECOVERY_CODES.has(meta.errorCode))
  );
}

function isReplanRequiredFailure(
  meta: ColdStartFailureMetadata | undefined,
): boolean {
  if (!meta) return false;
  return (
    typeof meta.errorCode === "string" &&
    REPLAN_REQUIRED_CODES.has(meta.errorCode)
  );
}

/**
 * Returns true only when structured failure metadata identifies a recoverable
 * cold-start timeout. Never matches natural-language error prose, and never
 * auto-retries failures requiring manual recovery or setup replanning.
 */
export function isRecoverableColdStartTimeout(
  meta: ColdStartFailureMetadata | undefined,
): boolean {
  if (!meta || isDiskFull(meta)) return false;
  if (isManualRecoveryFailure(meta) || isReplanRequiredFailure(meta)) {
    return false;
  }
  return (
    meta.causeCode === "COMMAND_TIMEOUT" ||
    meta.errorCode === "COMMAND_TIMEOUT" ||
    meta.retryable === true
  );
}

function isDiskFull(meta: ColdStartFailureMetadata): boolean {
  return meta.errorCode === "LOCAL_DISK_FULL" || meta.causeCode === "ENOSPC";
}

export function classifyColdStartFailureReason(
  meta: ColdStartFailureMetadata | undefined,
): ColdStartFailureReason {
  if (meta?.reasonOverride) return meta.reasonOverride;
  if (isManualRecoveryFailure(meta)) return "manual-recovery";
  if (isReplanRequiredFailure(meta)) return "replan-required";
  if (meta && isDiskFull(meta)) return "disk-full";
  return isRecoverableColdStartTimeout(meta) ? "timeout" : "service-error";
}

/**
 * Returns the next bounded backoff delay for `attempt` (1-indexed), or
 * `undefined` once the automatic retry budget is exhausted.
 */
export function nextColdStartAutoRetryDelayMs(
  attempt: number,
  delaysMs: readonly number[] = COLD_START_AUTO_RETRY_DELAYS_MS,
): number | undefined {
  if (!Number.isInteger(attempt) || attempt < 1) return undefined;
  const delay = delaysMs[attempt - 1];
  return typeof delay === "number" && Number.isFinite(delay) && delay >= 0
    ? Math.round(delay)
    : undefined;
}

export function formatColdStartDiagnosticsText(
  diagnostics: ColdStartRecoveryDiagnostics,
): string {
  const lines: string[] = [
    `attempt=${diagnostics.attempt}/${diagnostics.maxAutoAttempts}`,
  ];
  if (diagnostics.stage) lines.push(`stage=${diagnostics.stage}`);
  if (diagnostics.substep) lines.push(`substep=${diagnostics.substep}`);
  if (diagnostics.elapsedMs !== undefined) {
    lines.push(`elapsed_ms=${diagnostics.elapsedMs}`);
  }
  if (diagnostics.timeoutMs !== undefined) {
    lines.push(`timeout_ms=${diagnostics.timeoutMs}`);
  }
  if (diagnostics.totalMs !== undefined) {
    lines.push(`total_ms=${diagnostics.totalMs}`);
  }
  if (diagnostics.errorCode) lines.push(`error_code=${diagnostics.errorCode}`);
  if (diagnostics.causeCode) lines.push(`cause_code=${diagnostics.causeCode}`);
  lines.push(`timestamp=${diagnostics.timestampIso}`);
  return redact(lines.join("\n"));
}

export interface BuildColdStartRecoveryInput {
  readonly phase: ColdStartRecoveryPhase;
  readonly metadata?: ColdStartFailureMetadata;
  readonly attempt: number;
  readonly maxAutoAttempts: number;
  readonly nextRetryDelayMs?: number;
  readonly canSendDiagnostics?: boolean;
  readonly now?: Date;
}

export function buildColdStartRecoveryState(
  input: BuildColdStartRecoveryInput,
): ColdStartRecoveryState {
  const attempt = Math.max(1, Math.round(input.attempt));
  const maxAutoAttempts = Math.max(1, Math.round(input.maxAutoAttempts));
  const stage = sanitizeDiagnosticToken(input.metadata?.stage);
  const substep = sanitizeDiagnosticToken(input.metadata?.substep);
  const errorCode = sanitizeDiagnosticToken(input.metadata?.errorCode);
  const causeCode = sanitizeDiagnosticToken(input.metadata?.causeCode);
  const elapsedMs = finiteNonNegativeInt(input.metadata?.elapsedMs);
  const timeoutMs = finiteNonNegativeInt(input.metadata?.timeoutMs);
  const totalMs = finiteNonNegativeInt(input.metadata?.totalMs);
  const diagnostics: ColdStartRecoveryDiagnostics = {
    ...(stage ? { stage } : {}),
    ...(substep ? { substep } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(totalMs !== undefined ? { totalMs } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(causeCode ? { causeCode } : {}),
    attempt,
    maxAutoAttempts,
    timestampIso: (input.now ?? new Date()).toISOString(),
  };
  const nextRetryDelayMs = finiteNonNegativeInt(input.nextRetryDelayMs);
  return {
    phase: input.phase,
    reason: classifyColdStartFailureReason(input.metadata),
    attempt,
    maxAutoAttempts,
    ...(nextRetryDelayMs !== undefined ? { nextRetryDelayMs } : {}),
    canSendDiagnostics: input.canSendDiagnostics === true,
    diagnostics,
    diagnosticsText: formatColdStartDiagnosticsText(diagnostics),
  };
}

export function isColdStartRecoveryUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "app:" &&
      parsed.hostname === "shell" &&
      parsed.port === "" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.pathname === COLD_START_RECOVERY_PATH
    );
  } catch {
    return false;
  }
}

export function isColdStartRecoveryActionPath(
  pathname: string,
): pathname is ColdStartRecoveryActionPath {
  return RECOVERY_ACTION_SET.has(pathname);
}

export function isBlankOrErrorDocumentUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return true;
  const trimmed = rawUrl.trim().toLowerCase();
  return (
    trimmed === "" ||
    trimmed === "about:blank" ||
    trimmed.startsWith("chrome-error://")
  );
}

export type RecoveryShellTheme = "light" | "dark" | "black" | "system";

export function normalizeRecoveryShellTheme(
  value: unknown,
): RecoveryShellTheme | undefined {
  if (
    value === "light" ||
    value === "dark" ||
    value === "black" ||
    value === "system"
  ) {
    return value;
  }
  return undefined;
}

export function embedColdStartRecoveryPayload(
  pageHtml: string,
  options: {
    readonly token: string;
    readonly state: ColdStartRecoveryState;
    readonly theme?: RecoveryShellTheme;
    readonly platform?: string;
  },
): string {
  const escapedState = JSON.stringify(options.state).replace(/</gu, "\\u003c");
  let output = pageHtml.includes(RECOVERY_TOKEN_PLACEHOLDER)
    ? pageHtml.replaceAll(RECOVERY_TOKEN_PLACEHOLDER, options.token)
    : pageHtml.replace(
        /<\/head>/iu,
        `<meta name="linger-recovery-token" content="${options.token}" /></head>`,
      );
  const stateBlock = `<script type="application/json" id="linger-recovery-state">${escapedState}</script>`;
  if (
    /<script\s+type="application\/json"\s+id="linger-recovery-state">/iu.test(
      output,
    )
  ) {
    output = output.replace(
      /<script\s+type="application\/json"\s+id="linger-recovery-state">[\s\S]*?<\/script>/iu,
      stateBlock,
    );
  } else if (/<\/head>/iu.test(output)) {
    output = output.replace(/<\/head>/iu, `${stateBlock}</head>`);
  } else {
    output = `${stateBlock}${output}`;
  }
  const attrs: string[] = [];
  if (options.theme && options.theme !== "system") {
    attrs.push(`data-theme="${options.theme}"`);
  }
  if (options.platform) {
    const safePlatform = sanitizeDiagnosticToken(options.platform) ?? "unknown";
    attrs.push(`data-platform="${safePlatform}"`);
    if (safePlatform === "darwin") {
      attrs.push('data-desktop-chrome="inset"');
    } else if (safePlatform === "win32") {
      attrs.push('data-desktop-chrome="overlay"');
    }
  }
  if (attrs.length > 0) {
    output = output.replace(/<html\b([^>]*)>/iu, `<html$1 ${attrs.join(" ")}>`);
  }
  return output;
}
